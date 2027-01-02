package com.tungsten.fcl.activity

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import com.tungsten.fcl.ui.account.ApiKeyStore
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import net.kyori.adventure.text.serializer.plain.PlainTextComponentSerializer
import org.geysermc.mcprotocollib.auth.SessionService
import org.geysermc.mcprotocollib.network.ClientSession
import org.geysermc.mcprotocollib.network.Session
import org.geysermc.mcprotocollib.network.event.session.ConnectedEvent
import org.geysermc.mcprotocollib.network.event.session.DisconnectedEvent
import org.geysermc.mcprotocollib.network.event.session.SessionAdapter
import org.geysermc.mcprotocollib.network.factory.ClientNetworkSessionFactory
import org.geysermc.mcprotocollib.network.packet.Packet
import org.geysermc.mcprotocollib.protocol.MinecraftConstants
import org.geysermc.mcprotocollib.protocol.MinecraftProtocol
import org.geysermc.mcprotocollib.protocol.packet.ingame.clientbound.ClientboundLoginPacket
import org.geysermc.mcprotocollib.protocol.packet.ingame.clientbound.ClientboundPlayerChatPacket
import org.geysermc.mcprotocollib.protocol.packet.ingame.clientbound.ClientboundSystemChatPacket
import org.geysermc.mcprotocollib.protocol.packet.ingame.serverbound.ServerboundChatPacket
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.net.InetSocketAddress
import java.net.HttpURLConnection
import java.net.URL
import java.nio.charset.StandardCharsets
import java.time.Instant
import java.util.BitSet
import java.util.concurrent.ThreadLocalRandom
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import kotlin.math.min

/**
 * Long-lived Minecraft Java server session owned by SYN Work Mode.
 *
 * The bot is an independent player session; it never takes control of the user's game account.
 * This first runtime supports the Java 26.1 protocol and offline-mode private servers only.
 * A Microsoft-authenticated server requires a separate account flow and is intentionally rejected.
 */
class SynMinecraftBotService : Service() {
    private class AiHttpException(
        statusCode: Int,
        detail: String
    ) : IllegalStateException("AI HTTP $statusCode: $detail")

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val plainText = PlainTextComponentSerializer.plainText()
    private val connecting = AtomicBoolean(false)
    // Dispatch planner requests immediately; sequence IDs protect against stale results.
    private val plannerRequestSequence = AtomicLong(0L)
    // Only duplicate idle watchdog ticks are coalesced. Urgent combat and player
    // events bypass this flag and can interrupt the current decision immediately.
    private val periodicPlannerRequestActive = AtomicBoolean(false)
    private val playerContexts = LinkedHashMap<String, MutableList<JSONObject>>()
    @Volatile private var clientSession: ClientSession? = null
    @Volatile private var nodeClient: SynMinecraftBotNodeClient? = null
    @Volatile private var autonomousMode = false
    @Volatile private var stopRequested = false
    @Volatile private var retryCount = 0
    @Volatile private var webSearchFallbackNotified = false

    override fun onCreate() {
        super.onCreate()
        createNotificationChannel()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action != ACTION_CONNECT) {
            autonomousMode = preferences().getBoolean(KEY_AUTONOMOUS, autonomousMode)
        }
        when (intent?.action) {
            ACTION_CONNECT -> {
                stopRequested = false
                val config = configFrom(intent)
                val error = config?.let(SynMinecraftBotPolicy::validate)
                    ?: if (config == null) "机器人连接配置不完整。" else null
                if (error != null) {
                    updateState("error", error)
                    stopSelf(startId)
                    return START_NOT_STICKY
                }
                autonomousMode = intent.getBooleanExtra(EXTRA_AUTONOMOUS, false)
                saveConfig(config!!, autonomousMode)
                startAsForeground(if (autonomousMode) "正在启动自主 AI 玩家…" else "正在连接 Minecraft 服务器…")
                startConnection(config)
            }
            ACTION_SEND_CHAT -> {
                startAsForeground("SYN 服务器机器人正在运行")
                val message = intent.getStringExtra(EXTRA_MESSAGE).orEmpty()
                val sent = sendChatInternal(message)
                if (!sent) updateNotification("当前未处于可聊天状态")
            }
            ACTION_SET_MISSION -> {
                startAsForeground("正在恢复自主 AI 玩家任务…")
                val mission = runCatching { JSONObject(intent.getStringExtra(EXTRA_MISSION).orEmpty()) }.getOrNull()
                if (autonomousMode && mission != null) {
                    dispatchNodeAction("mission", JSONObject().put("mission", mission))
                } else updateNotification("请先启动自主 AI 玩家。")
            }
            ACTION_SET_HOME -> {
                startAsForeground("正在记录机器人基地位置…")
                dispatchNodeAction("home")
            }
remove service PvP actions            ACTION_DISCONNECT -> {
                startAsForeground("正在停止 SYN Minecraft 机器人…")
                stopRequested = true
                preferences().edit().putBoolean(KEY_ACTIVE, false).apply()
                updateState("stopping", "正在停止机器人和本地 AI 引擎…")
                scope.launch {
                    val currentNode = nodeClient
                    nodeClient = null
                    if (currentNode != null) runCatching { currentNode.close() }
                    runCatching { clientSession?.disconnect("由 SYN 用户停止机器人") }
                    clientSession = null
                    preferences().edit()
                        .putBoolean(KEY_NODE_READY, false)
                        .putString(KEY_NODE_STATE, "stopped")
                        .apply()
                    updateState("stopped", "机器人已停止")
                    stopForeground(STOP_FOREGROUND_REMOVE)
                    stopSelf(startId)
                }
            }
            else -> {
                val config = readConfig()
                val active = preferences().getBoolean(KEY_ACTIVE, false)
                if (active && config != null) {
                    stopRequested = false
                    autonomousMode = preferences().getBoolean(KEY_AUTONOMOUS, false)
                    startAsForeground(if (autonomousMode) "正在恢复自主 AI 玩家…" else "正在恢复 Minecraft 服务器连接…")
                    startConnection(config)
                } else {
                    stopSelf(startId)
                    return START_NOT_STICKY
                }
            }
        }
        return START_STICKY
    }

    private fun startAsForeground(label: String) {
        val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE
        } else 0
        ServiceCompat.startForeground(this, NOTIFICATION_ID, buildNotification(label), type)
    }

    private fun nodeConnectionPayload(config: SynMinecraftBotPolicy.ConnectionConfig): JSONObject =
        JSONObject()
            .put("host", config.host)
            .put("port", config.port)
            .put("username", config.username)
            .put("displayName", currentDisplayName())
            .put("version", "26.1")
            .put("serverOfflineModeConfirmed", config.serverOfflineModeConfirmed)
            .put("experienceFile", File(filesDir, "syn-minecraft-experiences.json").absolutePath)

    private fun startNodeConnection(config: SynMinecraftBotPolicy.ConnectionConfig) {
        if (nodeClient != null && preferences().getString(KEY_NODE_STATE, "") == "connected") return
        if (!connecting.compareAndSet(false, true)) return
        preferences().edit().putString(KEY_NODE_STATE, "starting_node").apply()
        updateState("starting_node", "正在启动嵌入式 Node.js 24 与 Mineflayer…")
        scope.launch {
            try {
                var current = nodeClient
                if (current == null) {
                    current = SynMinecraftBotNodeClient(this@SynMinecraftBotService) { event ->
                        scope.launch { handleNodeEvent(event, config) }
                    }
                    nodeClient = current
                    current.start()
                    preferences().edit().putBoolean(KEY_NODE_READY, true).apply()
                }
                current.request("connect", nodeConnectionPayload(config), 30_000L)
                connecting.set(false)
                // spawn may arrive before these IPC requests finish. Do not overwrite
                // the authoritative connected state with a late "connecting" update.
                if (preferences().getString(KEY_NODE_STATE, "") != "connected") {
                    updateState("connecting", "自主引擎已启动，正在加入 ${config.host}:${config.port}（Java 26.1）")
                }
            } catch (error: Throwable) {
                connecting.set(false)
                preferences().edit().putString(KEY_NODE_STATE, "runtime_error").apply()
                val failed = nodeClient
                nodeClient = null
                preferences().edit().putBoolean(KEY_NODE_READY, false).putBoolean(KEY_ACTIVE, false).apply()
                if (failed != null) runCatching { failed.close() }
                updateState("runtime_error", "自主引擎启动失败：${error.message ?: error.javaClass.simpleName}".take(180))
            }
        }
    }

    private fun handleNodeEvent(event: JSONObject, config: SynMinecraftBotPolicy.ConnectionConfig) {
        when (event.optString("type")) {
            "state" -> {
                val state = event.optString("state", "running")
                val mission = event.optString("mission", "idle")
                val label = when (state) {
                    "connected" -> "AI 玩家已进入服务器 · 当前任务：$mission"
                    "mining" -> "正在自主采矿"
                    "collecting_ore" -> "正在采集 ${event.optString("block")}"
                    "searching_ore" -> "正在搜索附近矿物"
                    "defending" -> "正在防御 ${event.optString("target")}"
                    "hunting_resource" -> "正在狩猎获取 " + event.optString("resource")
                    "waiting_for_hunt_target" -> "附近暂时没有找到 " + event.optString("resource") + " 的目标"
                    "retreating" -> "检测到危险，正在撤退"
                    "following" -> "正在跟随 ${event.optString("player")}"
                    "returning_home" -> "正在返回基地"
                    "at_home" -> "已返回基地"
                    "needs_food" -> "食物不足，正在寻找食物"
                    "inventory_full" -> "背包空间不足，暂停采集"
                    "pvp_engaged" -> "正在攻击已授权目标 ${event.optString("target")}"
                    "survival" -> "正在自主生存"
                    else -> "AI 玩家状态：$state · 任务：$mission"
                }
                preferences().edit()
                    .putString(KEY_MISSION, mission)
                    .putString(KEY_NODE_STATE, state)
                    .apply()
                updateState(state, label)
            }
            "player_chat" -> appendChat(event.optString("player", "玩家"), event.optString("message"))
            "chat_filter" -> {
                if (event.optString("decision") == "ignored" &&
                    event.optString("reason") == "mention_not_matched") {
                    appendChat(
                        "SYN过滤器",
                        "检测到机器人名称，但称呼格式未匹配；这条消息没有交给 AI。可尝试“机器人名: 内容”或 !syn ask 内容。原文：" +
                            event.optString("messagePreview").take(100)
                    )
                }
            }
            "ai_request" -> {
                val player = event.optString("player", "玩家")
                val prompt = event.optString("prompt").trim()
                val sourceMessage = event.optString("message").takeIf { it.isNotBlank() }
                if (prompt.isNotBlank()) {
                    requestAiPlanner(player, prompt, config, sourceMessage = sourceMessage)
                }
            }
            "ai_decision_request" -> {
                val reason = event.optString("reason", "world_update")
                val failedGoal = event.optString("failedGoal", "")
                val failure = event.optString("failure", "")
                val completedGoal = event.optString("completedGoal", "")
                val completedStep = event.optJSONObject("completedStep")
                val actionResult = event.optJSONObject("actionResult")
                val unexecutedProposal = event.optJSONArray("unexecutedProposal")
                val observation = event.optJSONObject("observation") ?: JSONObject()
                val reward = observation.optJSONObject("reward")
                val rewardFeedback = if (reward != null) {
                    "已验证奖励状态：当前积分 ${reward.optInt("score", 0)}/${reward.optInt("maxScore", 100)}，" +
                        "奖励事件 ${reward.optJSONArray("events")?.length() ?: 0} 条。请把它作为长期发展反馈，优先考虑真实且有用的进展；" +
                        "不要为了积分冒险、重复刷资源或执行没有必要的动作。"
                } else {
                    "当前没有可用的奖励状态；请仅根据真实世界观察作出决定，不要自行编造奖励。"
                }
                val knockback = event.optJSONObject("knockback")
                val attacker = event.optString("attacker", knockback?.optString("attacker", "未知生物") ?: "未知生物")
                val feedback = buildString {
                    if (failedGoal.isNotBlank()) append("上一个目标：$failedGoal。")
                    if (failure.isNotBlank()) append("上一个动作失败信息：$failure。请根据这个具体错误更换方法或目标，不要原样重复。")
                    if (completedGoal.isNotBlank()) append("当前目标仍需验证是否真正达成：$completedGoal。请检查最新世界状态，不要把单个动作成功等同于目标完成。")
                    if (reason == "experiment_step_completed") {
                        append("刚刚只执行了一个试验动作，执行器已返回真实结果。请先分析动作前后状态变化，再决定下一次尝试；不要继续盲跑旧步骤。")
                        if (completedStep != null) append("刚完成的动作：").append(completedStep.toString()).append("。")
                        if (actionResult != null) append("执行结果：").append(actionResult.toString()).append("。")
                        if (unexecutedProposal != null && unexecutedProposal.length() > 0) {
                            append("旧计划中尚未执行的提案仅供参考，必须根据新观察重新判断：").append(unexecutedProposal.toString()).append("。")
                        }
                    }
                    if (reason == "knockback_decision") {
                        append("你刚刚被 ${attacker} 击中。系统已短暂停止主动寻路，让服务器驱动的自然击退和物理模拟先完成；没有伪造位移。")
                        if (knockback != null) {
                            append("击退观察：受击次数=${knockback.optInt("hitCount", 1)}，攻击者列表=${knockback.optJSONArray("attackers")?.toString() ?: "[$attacker]"}，是否检测到击退=${knockback.optBoolean("knockbackObserved", false)}，水平位移=${knockback.optDouble("horizontalDisplacement", 0.0)} 格，垂直位移=${knockback.optDouble("verticalDisplacement", 0.0)} 格，峰值水平速度=${knockback.optDouble("peakHorizontalSpeed", 0.0)}，物理采样 tick=${knockback.optInt("physicsTicks", 0)}，攻击者当前可见=${knockback.optBoolean("attackerVisible", false)}，攻击者距离=${knockback.optDouble("attackerDistance", -1.0)}。")
                        }
                        append("现在必须根据血量、饥饿、武器与护甲、敌人数目、地形和击退后的真实位置，主动判断反击还是撤退/重新站位。不要因为刚被打就无条件冲回去，也不要无条件逃跑；必须通过已注册的 Minecraft 原生 function tools 调用一个实际动作，不要输出旧版 action=plan JSON。")
                    }
                }
                requestAiPlanner(
                    "SYN自主决策",
                    "你现在需要作为独立 Minecraft 玩家继续自主发展。触发原因：$reason。$feedback $rewardFeedback 请基于真实状态决定当前最值得做的目标。奖励只用于帮助你判断哪些有效进展值得继续，不是强制任务，也不能凌驾于生存和合理决策之上。未验证的方法使用 mode=experiment，每次只安排一个动作，拿到结果并观察新状态后再决定下一步；只有相关经验显示相同方法在相似条件下重复成功时才使用 mode=batch。不要把教程当成保证成功的动作脚本，不要套用固定开局，不要默认一定砍树或挖矿。完成当前目标后还要根据新状态继续规划。",
                    config,
                    periodicReview = reason == "periodic_world_review"
                )
            }
            "nickname_proposed" -> handleNodeNickname(event)
            "disconnected" -> {
                connecting.set(false)
                preferences().edit().putString(KEY_NODE_STATE, "disconnected").apply()
                if (!stopRequested && preferences().getBoolean(KEY_ACTIVE, false)) {
                    updateState("reconnecting", event.optString("reason", "服务器连接断开，准备重连…"))
                    scheduleReconnect(config)
                }
            }
            "kicked" -> {
                preferences().edit().putString(KEY_NODE_STATE, "kicked").apply()
                updateState("kicked", "服务器拒绝机器人：${event.optString("reason")}".take(180))
            }
            "error", "action_error", "supervisor_error", "ipc_error" -> {
                val detail = event.optString("message", event.optString("action", "机器人发生错误"))
                updateNotification("AI 玩家：$detail".take(120))
            }
            "home_saved" -> updateState("connected", "基地坐标已保存：${event.optJSONObject("home")}")
            "home_reached" -> updateState("at_home", "AI 玩家已抵达基地。")
            "ore_collected" -> appendChat("SYN", "已采集 ${event.optString("block")}。")
            "threat_detected" -> appendChat("SYN", "受到 " + event.optString("target") + " 攻击，正在观察局势并决定应对方式。")
            "hunt_complete" -> appendChat(
                "SYN",
                "已收集 " + event.optInt("count") + " 个 " + event.optString("resource") +
                    "，恢复原任务：" + event.optString("resumedMission") + "。"
            )
            "food_missing" -> updateNotification("AI 玩家缺少食物，暂时无法恢复饥饿值。")
            "planner_applied" -> updateNotification("AI 已提交新的自主决策。")
            "autonomous_plan_started" -> {
                val goal = event.optString("goal", "自主目标")
                updateState("autonomous_planning", "AI 正在执行自主目标：$goal")
            }
            "autonomous_step_started" -> {
                val step = event.optJSONObject("step") ?: JSONObject()
                updateNotification("自主执行：${step.optString("tool", "游戏动作")} · ${event.optInt("remaining")} 步待执行")
            }
            "autonomous_step_completed" -> {
                val step = event.optJSONObject("step") ?: JSONObject()
                updateNotification("动作完成：${step.optString("tool", "游戏动作")} · AI 正在继续执行计划")
            }
            "autonomous_step_failed" -> {
                val step = event.optJSONObject("step") ?: JSONObject()
                updateNotification("动作受阻：${step.optString("tool", "游戏动作")} · AI 将重新规划")
            }
            "autonomous_plan_completed" -> {
                val goal = event.optString("goal", "当前目标")
                updateState("connected", "已完成：$goal · 正在评估下一步")
            }
            else -> Unit
        }
    }

    private fun handleNodeNickname(event: JSONObject) {
        val player = event.optString("player", "玩家")
        val proposed = event.optString("nickname").trim()
        val existing = preferences().getString(KEY_DISPLAY_NAME, "").orEmpty()
        val reply = when {
            existing.isNotBlank() -> "我已经有名字了，叫 $existing。"
            !SynMinecraftBotPolicy.isValidDisplayName(proposed) -> "这个名字无效，请使用 1–24 个字符。"
            else -> {
                preferences().edit().putString(KEY_DISPLAY_NAME, proposed).apply()
                "谢谢 $player，以后请叫我 $proposed。"
            }
        }
        appendChat("SYN", reply)
        scope.launch {
            runCatching {
                nodeClient?.request("display_name", JSONObject().put("name", currentDisplayName()))
                nodeClient?.request("chat", JSONObject().put("message", reply))
            }
        }
    }

    private fun requestAiPlanner(
        player: String,
        prompt: String,
        config: SynMinecraftBotPolicy.ConnectionConfig,
        periodicReview: Boolean = false,
        sourceMessage: String? = null
    ) {
        if (periodicReview && !periodicPlannerRequestActive.compareAndSet(false, true)) return
        val requestId = plannerRequestSequence.incrementAndGet()
        scope.launch {
            try {
                val node = nodeClient ?: return@launch
                val registration = node.request(
                    "planner_request_started",
                    JSONObject().put("requestId", requestId),
                    5_000L
                )
                if (!registration.optBoolean("accepted", false) ||
                    requestId != plannerRequestSequence.get()
                ) return@launch
                val model = ApiKeyStore.getDefaultModel(this@SynMinecraftBotService)?.trim().orEmpty()
            val apiKey = runCatching { ApiKeyStore.getApiKey(this@SynMinecraftBotService) }
                .getOrNull().orEmpty()
            if (apiKey.isBlank() || model.isBlank()) {
                updateNotification("尚未配置可用的 AI 模型：自主规划暂不可用。")
                return@launch
            }
                if (stopRequested) return@launch
            val status = runCatching { node.request("status", JSONObject().put("query", prompt)) }
                .getOrElse { throw IllegalStateException("无法读取 Minecraft 实时世界状态，本轮决策已取消：" + (it.message ?: "未知错误"), it) }
            val recentLimit = if (sourceMessage.isNullOrBlank()) 1 else 2
            val recent = recentChat(this@SynMinecraftBotService, recentLimit).optJSONArray("messages") ?: JSONArray()
            val compactHistory = JSONArray()
            var previousIndex = recent.length() - 1
            if (!sourceMessage.isNullOrBlank()) {
                val source = sourceMessage.take(240)
                val currentIndex = (recent.length() - 1 downTo 0).firstOrNull { index ->
                    val item = recent.optJSONObject(index) ?: return@firstOrNull false
                    val storedMessage = item.optString("message")
                    item.optString("sender").equals(player, ignoreCase = true) &&
                        (storedMessage == source || storedMessage.startsWith(source) || source.startsWith(storedMessage))
                }
                if (currentIndex != null) {
                    previousIndex = currentIndex - 1
                } else {
                    // If appendChat and ai_request race, never copy a likely duplicate
                    // of the current message into recent_chat.
                    val latest = recent.optJSONObject(recent.length() - 1)
                    if (latest != null &&
                        latest.optString("sender").equals(player, ignoreCase = true) &&
                        latest.optString("message").let { stored ->
                            stored == source || stored.startsWith(source) || source.startsWith(stored)
                        }
                    ) {
                        previousIndex = recent.length() - 2
                    }
                }
            }
            if (previousIndex in 0 until recent.length()) {
                val item = recent.optJSONObject(previousIndex)
                if (item != null) {
                    compactHistory.put(
                        JSONObject()
                            .put("player", item.optString("sender"))
                            .put("text", item.optString("message").take(100))
                    )
                }
            }
            val systemPrompt = runCatching {
                File(filesDir, "syn-minecraft-bot-engine/PLANNER_PROMPT.md")
                    .takeIf { it.isFile }?.readText(StandardCharsets.UTF_8)
            }.getOrNull().orEmpty().ifBlank {
                """
                你是 SYN 2IR 中真实进入 Minecraft Java 26.1 服务器的独立玩家。加入世界后必须根据真实状态自主决定目标，不要等玩家逐项下令，也不要使用固定砍树/挖矿开局。
                你决定目标和行动顺序；SYN 通过原生 function tools 提供采集、制作、熔炼、装备、使用物品、移动、放置、观察、攻击生物、交互、存取物品、拾取、钓鱼、进食和等待等动作。
                需要执行游戏动作时必须调用对应函数工具，不要输出旧版 action=plan JSON、伪造工具调用或声称自己已经执行。每次最多调用一个游戏动作，等待真实结果和刷新后的世界观察后再决定下一步。
                不确定 Minecraft 版本机制、配方或模组资料时，可以调用 minecraft_knowledge_search，每轮最多两次；普通移动或采集不需要联网搜索，实时服务器状态优先。
                动作失败后读取错误和新状态，改变目标、参数、位置或方法；不要在相同状态下原样重复失败动作。只有工具结果和新观察支持时，才报告任务完成。
                可以攻击可见怪物；模型不能通过怪物攻击工具攻击玩家；玩家主动发起明确 PvP 挑战时，由 SYN 自动接受并仅对挑战者启动本次会话 PvP，不需要额外允许开关。禁止任意 JavaScript、Shell、服务器命令、OP、原始数据包、凭据和任意文件操作。
                不要编造实体、物品、方块、配方、坐标、路径或操作结果。没有有用动作时，使用自然语言回复玩家。
                """.trimIndent()
            }
            val compactStatus = compactPlannerObservation(status)
            val context = JSONObject()
                .put("player", player.take(48))
                .put("message", prompt.take(8_000))
                .put("bot_status", compactStatus)
                .put("recent_chat", compactHistory)
                .put("display_name", currentDisplayName())
                .put("game", "Minecraft")
                .put("edition", "Java Edition")
                .put("server_version", "Java 26.1")
                .put("runtime_version", status.optString("version", "unknown"))
                .put("agent_role", "Independent in-world player; autonomous survival and development")
            val nativeToolProtocol = """
                工具按需加载：始终提供 load_tool_group 和 minecraft_knowledge_search；SYN 会在本地恢复上一轮实际使用的最多三个工具组。先检查当前可用工具，不要重复加载已存在的组。
                工具组：world（观察/导航）、gathering（采集/拾取/钓鱼）、crafting（合成/熔炼/装备/使用/放置）、combat（怪物战斗/战术/撤退/换武器）、survival（进食）、storage（容器存取）。
                根据当前观察和自主目标选择一到三个工具组；加载工具组不是游戏动作。每次加载会替换活动工具组，想继续使用的组必须一并列出。不要机械地加载全部工具，也不要把类别当成固定任务顺序。
                每条模型回复最多调用一个 Minecraft 游戏动作。动作执行后读取真实结果和刷新后的世界观察，再决定下一步。低血量撤退期间遵守工具返回的权限状态。
                知识搜索仅用于实时观察无法回答的机制或模组问题，每轮最多两次。不要编造游戏状态或操作结果。禁止任意代码、Shell、服务器命令、OP、原始数据包、凭据和任意文件操作。
                玩家明确发起游戏内 PvP 挑战时由 SYN 本地处理，仅限该挑战者和本次会话；模型没有主动攻击玩家的工具。
            """.trimIndent()
            val tools = JSONArray()
                .put(JSONObject("""{"type":"function","function":{"name":"load_tool_group","description":"按需加载 Minecraft 原生工具组，可一次加载多个组：world=观察与导航，gathering=采集/拾取/钓鱼，crafting=制作/装备/放置，combat=怪物战斗/战术/撤退，survival=进食，storage=容器存取。只加载当前决策需要的能力。","parameters":{"type":"object","properties":{"groups":{"type":"array","minItems":1,"maxItems":3,"uniqueItems":true,"items":{"type":"string","enum":["world","gathering","crafting","combat","survival","storage"]}}},"required":["groups"],"additionalProperties":false}}}"""))
                .put(JSONObject("""{"type":"function","function":{"name":"minecraft_knowledge_search","description":"搜索 Minecraft Java 版或当前模组版本的机制、配方、物品用途和实体行为。只有实时观察与已有知识不足时才调用。","parameters":{"type":"object","properties":{"query":{"type":"string","minLength":3,"maxLength":500}},"required":["query"],"additionalProperties":false}}}"""))
            val validToolGroups = setOf("world", "gathering", "crafting", "combat", "survival", "storage")
            val cachedToolGroups = preferences()
                .getStringSet(KEY_ACTIVE_NATIVE_TOOL_GROUPS, emptySet())
                .orEmpty()
                .filter { it in validToolGroups }
                .distinct()
                .take(3)
            val initialToolGroups = linkedSetOf<String>()
            val initialToolNames = mutableSetOf<String>()
            for (index in 0 until tools.length()) {
                val name = tools.optJSONObject(index)?.optJSONObject("function")?.optString("name", "").orEmpty()
                if (name.isNotBlank()) initialToolNames.add(name)
            }
            for (group in cachedToolGroups) {
                val response = runCatching {
                    node.request("native_tools", JSONObject().put("group", group), 5_000L)
                }.getOrNull()
                val groupTools = response?.optJSONArray("tools") ?: continue
                for (index in 0 until groupTools.length()) {
                    val definition = groupTools.optJSONObject(index) ?: continue
                    val name = definition.optJSONObject("function")?.optString("name", "").orEmpty()
                    if (name.isNotBlank() && initialToolNames.add(name)) tools.put(definition)
                }
                if (groupTools.length() > 0) initialToolGroups.add(group)
            }
            if (initialToolGroups != cachedToolGroups.toSet()) {
                preferences().edit()
                    .putStringSet(KEY_ACTIVE_NATIVE_TOOL_GROUPS, HashSet(initialToolGroups))
                    .apply()
            }

            val messages = JSONArray()
                .put(JSONObject().put("role", "system").put("content", if (systemPrompt.contains("load_tool_group")) systemPrompt else systemPrompt + "\n\n" + nativeToolProtocol))
                .put(JSONObject().put("role", "user").put("content", context.toString()))

                val nativeReply = requestAiNativeToolLoop(
                    apiKey, model, messages, tools, node, requestId, prompt, initialToolGroups
                )
                if (requestId == plannerRequestSequence.get() && nativeReply.isNotBlank()) {
                    nodeRequestChat(nativeReply)
                }
                if (requestId == plannerRequestSequence.get()) {
                    updateNotification("Minecraft AI 工具回合结束。")
                }
                return@launch

            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Throwable) {
                if (requestId == plannerRequestSequence.get() && !stopRequested) {
                    val detail = (error.message ?: "未知错误").take(180)
                    nodeRequestChat("本轮 Minecraft AI 工具调用未完成：" + detail)
                    updateNotification("自主工具回合异常：" + detail)
                }
            } finally {
                val activeNode = nodeClient
                if (activeNode != null) {
                    runCatching {
                        activeNode.request(
                            "native_tool_run_finished",
                            JSONObject().put("requestId", requestId),
                            3_000L
                        )
                    }
                }
                if (periodicReview) periodicPlannerRequestActive.set(false)
            }
        }
    }


    /**
     * Keep the observation machine-readable and decision-relevant. Full inventory is
     * retained; noisy world samples and historical diagnostics are bounded.
     */
    private fun compactPlannerObservation(source: JSONObject): JSONObject {
        val result = JSONObject()
        val scalarKeys = listOf(
            "state", "mission", "reward", "username", "version", "health", "food",
            "lastKnockback", "position", "heldItem", "home", "scaffolding", "wood",
            "exploration", "autonomous", "nativeToolRun"
        )
        for (key in scalarKeys) {
            if (source.has(key)) result.put(key, source.opt(key))
        }

        val physics = source.optJSONObject("physics")
        if (physics != null) result.put("physics", physics)
        val world = source.optJSONObject("world")
        if (world != null) result.put("world", world)

        val combat = source.optJSONObject("combat")
        if (combat != null) {
            val compactCombat = JSONObject()
            for (key in listOf(
                "controller", "targetActive", "shieldEquipped", "shieldActive",
                "targetName", "targetPosition", "targetDistance"
            )) {
                if (combat.has(key)) compactCombat.put(key, combat.opt(key))
            }
            val rejections = combat.optJSONArray("recentRejections")
            if (rejections != null) {
                val recent = JSONArray()
                for (index in maxOf(0, rejections.length() - 4) until rejections.length()) {
                    recent.put(rejections.opt(index))
                }
                compactCombat.put("recentRejections", recent)
            }
            result.put("combat", compactCombat)
        }

        val inventory = source.optJSONObject("inventory")
        if (inventory != null) result.put("inventory", inventory)
        val equipment = source.optJSONArray("equipment")
        if (equipment != null) result.put("equipment", equipment)

        fun boundedArray(key: String, limit: Int) {
            val input = source.optJSONArray(key) ?: return
            val output = JSONArray()
            for (index in 0 until minOf(input.length(), limit)) output.put(input.opt(index))
            result.put(key, output)
        }
        boundedArray("nearbyEntities", 8)
        boundedArray("visibleOres", 8)
        boundedArray("nearbyBlocks", 12)

        fun compactKnowledge(key: String, limit: Int) {
            val value = source.opt(key) ?: return
            if (value is JSONArray) {
                val output = JSONArray()
                for (index in 0 until minOf(value.length(), limit)) output.put(value.opt(index))
                result.put(key, output)
            } else if (value is JSONObject) {
                val output = JSONObject()
                val keys = value.keys()
                var count = 0
                while (keys.hasNext() && count < limit) {
                    val itemKey = keys.next()
                    output.put(itemKey, value.opt(itemKey))
                    count++
                }
                result.put(key, output)
            } else {
                result.put(key, value)
            }
        }
        val learning = source.optJSONObject("learning")
        if (learning != null) {
            val compactLearning = JSONObject()
            for (key in listOf("persistent", "totalAttempts", "successfulActions", "failedActions")) {
                if (learning.has(key)) compactLearning.put(key, learning.opt(key))
            }
            val recent = learning.optJSONArray("recent")
            if (recent != null) {
                val selected = JSONArray()
                // experience-memory ranks matching records from most to least relevant.
                // Keep the best two, not the array tail, and avoid duplicating full world snapshots.
                for (index in 0 until minOf(recent.length(), 2)) {
                    val entry = recent.optJSONObject(index) ?: continue
                    val compactEntry = JSONObject()
                    for (key in listOf("goal", "mode", "outcome", "error", "at")) {
                        if (entry.has(key)) {
                            val value = entry.opt(key)
                            if (value is String) compactEntry.put(key, value.take(if (key == "error") 160 else 140))
                            else compactEntry.put(key, value)
                        }
                    }
                    val step = entry.optJSONObject("step")
                    if (step != null) {
                        val compactStep = JSONObject()
                        for (key in listOf(
                            "tool", "item", "slot", "count", "target", "x", "y", "z",
                            "radius", "allowDigging", "durationMs"
                        )) {
                            if (step.has(key)) compactStep.put(key, step.opt(key))
                        }
                        val blocks = step.optJSONArray("blocks")
                        if (blocks != null) {
                            val selectedBlocks = JSONArray()
                            for (blockIndex in 0 until minOf(blocks.length(), 4)) {
                                selectedBlocks.put(blocks.opt(blockIndex))
                            }
                            compactStep.put("blocks", selectedBlocks)
                        }
                        compactEntry.put("step", compactStep)
                    }
                    val resultValue = entry.opt("result")
                    if (resultValue is JSONObject) {
                        val compactResult = JSONObject()
                        for (key in listOf(
                            "status", "ok", "success", "message", "error", "count",
                            "collected", "collectedCount", "requested", "item", "target",
                            "position", "reason", "tool"
                        )) {
                            if (resultValue.has(key)) {
                                val value = resultValue.opt(key)
                                if (value is String) compactResult.put(key, value.take(180))
                                else compactResult.put(key, value)
                            }
                        }
                        compactEntry.put("result", compactResult)
                    } else if (resultValue is String) {
                        compactEntry.put("result", resultValue.take(280))
                    }
                    selected.put(compactEntry)
                }
                compactLearning.put("recent", selected)
            }
            val voyager = learning.optJSONObject("voyagerSkillLibrary")
            if (voyager != null) {
                val compactVoyager = JSONObject()
                for (key in listOf("available", "totalSkills")) {
                    if (voyager.has(key)) compactVoyager.put(key, voyager.opt(key))
                }
                val matches = voyager.optJSONArray("matches")
                if (matches != null) {
                    val selected = JSONArray()
                    for (index in 0 until minOf(matches.length(), 2)) {
                        val match = matches.optJSONObject(index) ?: continue
                        val compactMatch = JSONObject()
                        for (key in listOf("source", "trial", "name", "description")) {
                            if (match.has(key)) compactMatch.put(key, match.opt(key))
                        }
                        selected.put(compactMatch)
                    }
                    compactVoyager.put("matches", selected)
                }
                compactLearning.put("voyagerSkillLibrary", compactVoyager)
            }
            result.put("learning", compactLearning)
        }

        val combatKnowledge = source.optJSONObject("combatKnowledge")
        if (combatKnowledge != null) {
            val compactCombatKnowledge = JSONObject()
            for (key in listOf("version", "active")) {
                if (combatKnowledge.has(key)) compactCombatKnowledge.put(key, combatKnowledge.opt(key))
            }
            val signals = combatKnowledge.optJSONArray("signals")
            if (signals != null) {
                val selectedSignals = JSONArray()
                for (index in 0 until minOf(signals.length(), 6)) {
                    selectedSignals.put(signals.opt(index))
                }
                compactCombatKnowledge.put("signals", selectedSignals)
            }
            val entries = combatKnowledge.optJSONArray("entries")
            if (entries != null) {
                val selectedEntries = JSONArray()
                for (index in 0 until minOf(entries.length(), 6)) {
                    val entry = entries.optJSONObject(index) ?: continue
                    val compactEntry = JSONObject()
                    for (key in listOf("id", "topic", "title", "source")) {
                        if (entry.has(key)) {
                            val value = entry.opt(key)
                            if (value is String) compactEntry.put(key, value.take(120))
                            else compactEntry.put(key, value)
                        }
                    }
                    if (entry.has("guidance")) {
                        compactEntry.put("guidance", entry.optString("guidance").take(420))
                    }
                    val matchedSignals = entry.optJSONArray("matchedSignals")
                    if (matchedSignals != null) {
                        val selectedMatches = JSONArray()
                        for (matchIndex in 0 until minOf(matchedSignals.length(), 4)) {
                            selectedMatches.put(matchedSignals.opt(matchIndex))
                        }
                        compactEntry.put("matchedSignals", selectedMatches)
                    }
                    selectedEntries.put(compactEntry)
                }
                compactCombatKnowledge.put("entries", selectedEntries)
            }
            result.put("combatKnowledge", compactCombatKnowledge)
        }
        return result
    }

    private fun compactNativeToolValue(value: Any?, depth: Int = 0): Any? {
        return when (value) {
            is String -> value.take(320)
            is JSONObject -> {
                if (depth >= 2) {
                    value.toString().take(700)
                } else {
                    val compact = JSONObject()
                    val keys = value.keys()
                    var count = 0
                    while (keys.hasNext() && count < 20) {
                        val key = keys.next()
                        compact.put(key, compactNativeToolValue(value.opt(key), depth + 1))
                        count++
                    }
                    compact
                }
            }
            is JSONArray -> {
                val compact = JSONArray()
                for (index in 0 until minOf(value.length(), 8)) {
                    compact.put(compactNativeToolValue(value.opt(index), depth + 1))
                }
                compact
            }
            else -> value
        }
    }

    /**
     * Tool responses used to repeat full before/after snapshots plus the latest
     * observation. Keep one compact pre-action snapshot and the authoritative
     * post-action observation; preserve the action-specific result and errors.
     */
    private fun compactNativeToolResult(source: JSONObject): JSONObject {
        val compact = JSONObject()
        for (key in listOf(
            "status", "name", "action", "error", "warning", "permission",
            "combatState", "previousError", "query", "goal"
        )) {
            if (source.has(key)) {
                compact.put(key, compactNativeToolValue(source.opt(key)))
            }
        }

        for (key in listOf("groups", "removedGroups", "toolsAdded", "errors")) {
            val value = source.optJSONArray(key) ?: continue
            compact.put(key, compactNativeToolValue(value))
        }

        if (source.has("result")) {
            val actionResult = source.opt("result")
            compact.put(
                "result",
                if (actionResult is String) actionResult.take(1_800)
                else compactNativeToolValue(actionResult)
            )
        }

        val before = source.optJSONObject("before")
        if (before != null) {
            val compactBefore = JSONObject()
            for (key in listOf(
                "health", "food", "position", "dimension", "timeOfDay", "heldItem"
            )) {
                if (before.has(key)) compactBefore.put(key, compactNativeToolValue(before.opt(key)))
            }
            val inventory = before.optJSONArray("inventory")
            if (inventory != null) {
                val selectedItems = JSONArray()
                for (index in 0 until minOf(inventory.length(), 24)) {
                    val item = inventory.optJSONObject(index) ?: continue
                    val compactItem = JSONObject()
                    for (key in listOf("name", "count")) {
                        if (item.has(key)) compactItem.put(key, item.opt(key))
                    }
                    selectedItems.put(compactItem)
                }
                compactBefore.put("inventory", selectedItems)
            }
            compact.put("before", compactBefore)
        }

        val observation = source.optJSONObject("observation")
        if (observation != null) {
            val compactObservation = compactPlannerObservation(observation)
            // Voyager examples are static and already present in the initial context.
            compactObservation.optJSONObject("learning")?.remove("voyagerSkillLibrary")
            // Keep the dynamic combat hint, but do not repeat the entire catalog after every action.
            val combatKnowledge = compactObservation.optJSONObject("combatKnowledge")
            val entries = combatKnowledge?.optJSONArray("entries")
            if (entries != null) {
                while (entries.length() > 3) entries.remove(entries.length() - 1)
                for (index in 0 until entries.length()) {
                    val entry = entries.optJSONObject(index) ?: continue
                    if (entry.has("guidance")) {
                        entry.put("guidance", entry.optString("guidance").take(280))
                    }
                }
            }
            compact.put("observation", compactObservation)
        }
        return compact
    }

    private fun compactNativeToolContent(source: JSONObject): String {
        val compact = compactNativeToolResult(source)
        var encoded = compact.toString()
        if (encoded.length <= 6_000) return encoded

        compact.optJSONObject("before")?.remove("inventory")
        compact.optJSONObject("observation")?.apply {
            remove("learning")
            remove("combatKnowledge")
            remove("nearbyBlocks")
            remove("visibleOres")
        }
        encoded = compact.toString()
        if (encoded.length <= 6_000) return encoded

        // Last-resort envelope: retain the action outcome and the state needed
        // for the next decision, while keeping the returned JSON valid.
        val fallback = JSONObject()
        for (key in listOf(
            "status", "name", "action", "error", "warning", "permission",
            "combatState", "previousError", "query", "goal"
        )) {
            if (compact.has(key)) fallback.put(key, compactNativeToolValue(compact.opt(key)))
        }
        if (compact.has("result")) {
            fallback.put("result", compactNativeToolValue(compact.opt("result")))
        }
        val observation = compact.optJSONObject("observation")
        if (observation != null) {
            val minimal = JSONObject()
            for (key in listOf(
                "state", "mission", "reward", "health", "food",
                "position", "heldItem", "equipment", "combat", "nearbyEntities"
            )) {
                if (observation.has(key)) minimal.put(key, compactNativeToolValue(observation.opt(key)))
            }
            val inventory = observation.optJSONObject("inventory")
            if (inventory != null) minimal.put("inventorySummary", inventory.toString().take(1_400))
            fallback.put("observation", minimal)
        }
        return fallback.toString()
    }

    /**
     * Keep the initial system/user context and only the latest complete tool round.
     * Assistant tool_calls and their tool results always stay paired.
     */
    private fun compactNativeToolMessages(messages: JSONArray, initialMessageCount: Int) {
        if (messages.length() <= initialMessageCount + 3) return
        val prefix = JSONArray()
        for (index in 0 until minOf(initialMessageCount, messages.length())) {
            prefix.put(messages.opt(index))
        }

        val rounds = mutableListOf<JSONArray>()
        var current: JSONArray? = null
        var latestStandaloneUserMessage: JSONObject? = null
        var expectedToolResults = 0
        var receivedToolResults = 0
        for (index in initialMessageCount until messages.length()) {
            val item = messages.optJSONObject(index) ?: continue
            val role = item.optString("role")
            if (role == "assistant" && item.optJSONArray("tool_calls") != null) {
                if (current != null) rounds.add(current)
                current = JSONArray().put(item)
                expectedToolResults = item.optJSONArray("tool_calls")?.length() ?: 0
                receivedToolResults = 0
            } else if (current != null) {
                current.put(item)
                if (role == "tool") {
                    receivedToolResults++
                    if (receivedToolResults >= expectedToolResults) {
                        rounds.add(current)
                        current = null
                        expectedToolResults = 0
                        receivedToolResults = 0
                    }
                }
            } else if (role == "user") {
                // Keep the newest live observation or correction outside a tool round.
                latestStandaloneUserMessage = item
            }
        }
        if (current != null) rounds.add(current)

        val compacted = JSONArray()
        for (index in 0 until prefix.length()) compacted.put(prefix.opt(index))
        latestStandaloneUserMessage?.let { compacted.put(it) }
        for (round in rounds.takeLast(1)) {
            for (index in 0 until round.length()) compacted.put(round.opt(index))
        }
        if (compacted.length() < messages.length()) {
            while (messages.length() > 0) messages.remove(0)
            for (index in 0 until compacted.length()) messages.put(compacted.opt(index))
        }
    }

    private suspend fun requestAiNativeToolLoop(
        apiKey: String,
        model: String,
        messages: JSONArray,
        tools: JSONArray,
        node: SynMinecraftBotNodeClient,
        requestId: Long,
        goal: String,
        initialToolGroups: Set<String>
    ): String {
        val maxToolCalls = 12
        val maxTurns = 18
        val initialMessageCount = messages.length()
        val loadedToolGroups = initialToolGroups.toMutableSet()
        var toolGroupLoadCalls = 0
        var executedToolCalls = 0
        var knowledgeSearchCalls = 0
        var legacyPlanCorrections = 0
        var combatReviewActive = false
        var lastModelRequestAt = 0L
        var continuationCount = 0
        val continuedAnswer = StringBuilder()

        repeat(maxTurns) {
            if (requestId != plannerRequestSequence.get() || stopRequested) return ""
            if (combatReviewActive && lastModelRequestAt > 0L) {
                val remaining = (2_500L - (System.currentTimeMillis() - lastModelRequestAt)).coerceAtLeast(0L)
                if (remaining > 0L) delay(remaining)
                if (requestId != plannerRequestSequence.get() || stopRequested) return ""
                val liveObservation = runCatching {
                    node.request("status", JSONObject(), 3_000L)
                }.getOrNull()
                if (liveObservation != null) {
                    messages.put(
                        JSONObject()
                            .put("role", "user")
                            .put("content", "最新服务器观察（以此为准）： " + liveObservation.toString().take(3_000))
                    )
                    val state = liveObservation.optJSONObject("combat")
                        ?.optJSONObject("controller")
                        ?.optString("state", "")
                    combatReviewActive = state == "fight" || state == "low_hp_escape"
                }
            }
            lastModelRequestAt = System.currentTimeMillis()
            val connection = URL(ApiKeyStore.BASE_URL.trimEnd('/') + "/chat/completions")
                .openConnection() as HttpURLConnection
            connection.requestMethod = "POST"
            connection.connectTimeout = 12_000
            connection.readTimeout = 60_000
            connection.doOutput = true
            connection.useCaches = false
            connection.setRequestProperty("Authorization", "Bearer $apiKey")
            connection.setRequestProperty("Content-Type", "application/json; charset=utf-8")
            connection.setRequestProperty("Accept", "application/json")
            val body = JSONObject()
                .put("model", model)
                .put("messages", messages)
                .put("tools", tools)
                .put("tool_choice", "auto")
                .put("parallel_tool_calls", false)
                .put("max_tokens", if (combatReviewActive) 512 else 768)
            val responseText: String
            try {
                connection.outputStream.use { output ->
                    output.write(body.toString().toByteArray(StandardCharsets.UTF_8))
                    output.flush()
                }
                val status = connection.responseCode
                val stream = if (status in 200..299) connection.inputStream else connection.errorStream
                responseText = stream?.bufferedReader(StandardCharsets.UTF_8)?.use { it.readText() }.orEmpty()
                if (responseText.length > 64 * 1024) throw IllegalStateException("AI tool response too large")
                if (status !in 200..299) {
                    val detail = responseText.replace(Regex("[\\r\\n]+"), " ").take(300)
                    val lowerDetail = detail.lowercase()
                    val toolCapabilityError = status in setOf(400, 404, 405, 422) &&
                        (lowerDetail.contains("tool") || lowerDetail.contains("function") ||
                            lowerDetail.contains("unsupported"))
                    if (toolCapabilityError) {
                        throw AiHttpException(
                            status,
                            "当前模型或熙数 API 分组可能不支持 Chat Completions 原生函数调用（tools）。请在熙数模型/分组中选择明确支持 Function Calling 的模型。上游信息：$detail"
                        )
                    }
                    throw AiHttpException(status, detail.ifBlank { "provider rejected native tools" })
                }
            } finally {
                connection.disconnect()
            }

            val choice = JSONObject(responseText).optJSONArray("choices")?.optJSONObject(0)
                ?: throw IllegalStateException("AI native tool request returned no choice.")
            val message = choice.optJSONObject("message")
                ?: throw IllegalStateException("AI native tool request returned no message.")
            val contentValue = message.opt("content")
            val assistantText = when (contentValue) {
                is String -> contentValue
                is JSONArray -> {
                    val parts = StringBuilder()
                    for (index in 0 until contentValue.length()) {
                        val part = contentValue.optJSONObject(index) ?: continue
                        if (part.optString("type") == "text" || part.optString("type") == "output_text") {
                            val value = part.optString("text", "")
                            if (value.isNotBlank()) {
                                if (parts.isNotEmpty()) parts.append("\n")
                                parts.append(value)
                            }
                        }
                    }
                    parts.toString()
                }
                else -> ""
            }.trim()
            val calls = message.optJSONArray("tool_calls")
            if (calls == null || calls.length() == 0) {
                if (choice.optString("finish_reason") == "length") {
                    if (assistantText.isBlank()) {
                        throw IllegalStateException("模型达到输出上限，但没有返回可续写的文本。")
                    }
                    if (continuationCount >= 3) {
                        if (continuedAnswer.isNotEmpty()) continuedAnswer.append("\n")
                        continuedAnswer.append(assistantText)
                        return continuedAnswer.toString().trim()
                            .plus("\n（模型连续达到单次输出上限，以上内容可能仍不完整。）")
                    }
                    if (continuedAnswer.isNotEmpty()) continuedAnswer.append("\n")
                    continuedAnswer.append(assistantText)
                    messages.put(JSONObject().put("role", "assistant").put("content", assistantText))
                    messages.put(
                        JSONObject()
                            .put("role", "user")
                            .put(
                                "content",
                                "上一条回复因单次输出长度限制中断。请从中断处直接继续，不要重复已经说过的内容；如果还需要调用 Minecraft 工具，请正常调用当前已加载的工具。"
                            )
                    )
                    continuationCount++
                    return@repeat
                }
                if (assistantText.isBlank()) {
                    val refusal = message.optString("refusal", "")
                    throw IllegalStateException(refusal.ifBlank { "模型返回空内容，也没有调用 Minecraft 工具。" })
                }
                val legacy = if (assistantText.startsWith("{")) {
                    runCatching { JSONObject(assistantText) }.getOrNull()
                } else null
                when (legacy?.optString("action")) {
                    "plan" -> {
                        if (legacyPlanCorrections >= 1) {
                            throw IllegalStateException(
                                "模型连续输出旧版 JSON 计划而没有调用原生 Minecraft function tools。当前模型或 API 分组可能没有正确执行工具调用。请更换支持 Function Calling 的模型。"
                            )
                        }
                        legacyPlanCorrections++
                        messages.put(JSONObject().put("role", "assistant").put("content", assistantText))
                        messages.put(
                            JSONObject()
                                .put("role", "user")
                                .put("content", "你刚才输出的是旧版 JSON 计划，SYN 不会把它当成已执行的动作。本轮必须通过已提供的 Minecraft function tools 选择并调用一个实际动作；如果没有有用动作，再用自然语言回复。")
                        )
                        return@repeat
                    }
                    "reply", "clarify" -> {
                        val reply = legacy?.optString("reply", "").orEmpty().trim()
                        if (reply.isNotBlank()) {
                            if (continuedAnswer.isNotEmpty()) continuedAnswer.append("\n")
                            continuedAnswer.append(reply)
                            return continuedAnswer.toString().replace(Regex("[\\r\\n]+"), " ").trim().take(900)
                        }
                    }
                    "stop" -> return "已停止当前工作。"
                }
                if (continuedAnswer.isNotEmpty()) continuedAnswer.append("\n")
                continuedAnswer.append(assistantText.replace(Regex("[\\r\\n]+"), " ").trim())
                return continuedAnswer.toString().trim().take(900)
            }

            if (requestId != plannerRequestSequence.get() || stopRequested) return ""
            val assistantTurn = JSONObject()
                .put("role", "assistant")
                .put("content", assistantText)
                .put("tool_calls", calls)
            if (message.has("reasoning_content")) {
                assistantTurn.put("reasoning_content", message.opt("reasoning_content"))
            }
            if (message.has("refusal")) assistantTurn.put("refusal", message.opt("refusal"))
            messages.put(assistantTurn)

            for (index in 0 until calls.length()) {
                val call = calls.optJSONObject(index)
                    ?: throw IllegalStateException("模型返回了无效的 tool_call 项。")
                val callId = call.optString("id", "").trim()
                val function = call.optJSONObject("function")
                    ?: throw IllegalStateException("模型工具调用缺少 function 对象。")
                val toolName = function.optString("name", "").trim()
                if (callId.isBlank() || toolName.isBlank()) {
                    throw IllegalStateException("模型工具调用缺少 call_id 或函数名称。")
                }

                val toolResult = when {
                    index > 0 -> JSONObject()
                        .put("status", "blocked")
                        .put("error", "本轮每次模型回复只执行一个工具调用。请先读取第一个工具的结果，再决定下一步。")
                    else -> {
                        var argumentError: String? = null
                        val parsed = try {
                            val rawArguments = function.opt("arguments")
                            when (rawArguments) {
                                is JSONObject -> JSONObject(rawArguments.toString())
                                is String -> JSONObject(rawArguments)
                                else -> throw IllegalArgumentException("工具参数必须是 JSON 对象。")
                            }
                        } catch (error: Throwable) {
                            argumentError = error.message ?: "参数解析失败"
                            JSONObject()
                        }
                        if (argumentError != null) {
                            JSONObject()
                                .put("status", "failed")
                                .put("error", "工具参数 JSON 无效：" + argumentError)
                        } else if ((0 until tools.length()).none { toolIndex ->
                                tools.optJSONObject(toolIndex)
                                    ?.optJSONObject("function")
                                    ?.optString("name") == toolName
                            }) {
                            JSONObject()
                                .put("status", "blocked")
                                .put("name", toolName)
                                .put("error", "该工具当前未加载。请先通过 load_tool_group 加载所需能力，再重新决策。")
                        } else when (toolName) {
                            "load_tool_group" -> {
                                val groups = parsed.optJSONArray("groups")
                                val allowedGroups = setOf("world", "gathering", "crafting", "combat", "survival", "storage")
                                if (groups == null || groups.length() !in 1..3) {
                                    JSONObject().put("status", "failed").put("error", "groups 必须包含 1 到 3 个工具组。")
                                } else {
                                    val desiredGroups = linkedSetOf<String>()
                                    val errors = JSONArray()
                                    for (groupIndex in 0 until groups.length()) {
                                        val group = groups.optString(groupIndex, "").trim()
                                        if (group !in allowedGroups) errors.put("未知工具组：" + group)
                                        else desiredGroups.add(group)
                                    }
                                    if (desiredGroups.isEmpty()) {
                                        JSONObject().put("status", "failed").put("error", "没有有效的工具组。")
                                            .put("errors", errors)
                                    } else if (toolGroupLoadCalls >= 8) {
                                        JSONObject()
                                            .put("status", "blocked")
                                            .put("error", "本轮工具组加载已达到 8 次上限。请使用当前能力行动或总结。")
                                    } else if (desiredGroups == loadedToolGroups) {
                                        toolGroupLoadCalls++
                                        JSONObject()
                                            .put("status", "already_loaded")
                                            .put("groups", JSONArray().apply { desiredGroups.forEach { put(it) } })
                                            .put("toolsAdded", JSONArray())
                                            .put("errors", errors)
                                    } else {
                                        toolGroupLoadCalls++
                                        val nextTools = JSONArray()
                                        val added = JSONArray()
                                        val existingNames = mutableSetOf<String>()
                                        for (toolIndex in 0 until tools.length()) {
                                            val definition = tools.optJSONObject(toolIndex) ?: continue
                                            val functionDefinition = definition.optJSONObject("function")
                                            val name = functionDefinition?.optString("name", "").orEmpty()
                                            if (name == "load_tool_group" || name == "minecraft_knowledge_search") {
                                                nextTools.put(definition)
                                                existingNames.add(name)
                                            }
                                        }
                                        val successfulGroups = linkedSetOf<String>()
                                        for (group in desiredGroups) {
                                            val groupResponse = try {
                                                node.request(
                                                    "native_tools",
                                                    JSONObject().put("group", group),
                                                    5_000L
                                                )
                                            } catch (cancelled: CancellationException) {
                                                throw cancelled
                                            } catch (error: Throwable) {
                                                errors.put(group + "：" + (error.message ?: "读取工具定义失败"))
                                                null
                                            }
                                            val groupTools = groupResponse?.optJSONArray("tools")
                                            if (groupTools == null || groupTools.length() == 0) {
                                                if (groupResponse != null) errors.put(group + "：工具组为空")
                                                continue
                                            }
                                            for (groupToolIndex in 0 until groupTools.length()) {
                                                val definition = groupTools.optJSONObject(groupToolIndex) ?: continue
                                                val functionDefinition = definition.optJSONObject("function")
                                                val name = functionDefinition?.optString("name", "").orEmpty()
                                                if (name.isNotBlank() && existingNames.add(name)) {
                                                    nextTools.put(definition)
                                                    added.put(name)
                                                }
                                            }
                                            successfulGroups.add(group)
                                        }
                                        val previousGroups = loadedToolGroups.toList()
                                        if (successfulGroups.isNotEmpty()) {
                                            while (tools.length() > 0) tools.remove(0)
                                            for (toolIndex in 0 until nextTools.length()) {
                                                tools.put(nextTools.opt(toolIndex))
                                            }
                                            loadedToolGroups.clear()
                                            loadedToolGroups.addAll(successfulGroups)
                                            preferences().edit()
                                                .putStringSet(KEY_ACTIVE_NATIVE_TOOL_GROUPS, HashSet(successfulGroups))
                                                .apply()
                                        }
                                        val removed = JSONArray()
                                        previousGroups.filterNot { it in successfulGroups }.forEach { removed.put(it) }
                                        JSONObject()
                                            .put(
                                                "status",
                                                when {
                                                    errors.length() == 0 -> "loaded"
                                                    successfulGroups.isNotEmpty() -> "partial"
                                                    else -> "failed"
                                                }
                                            )
                                            .put("groups", JSONArray().apply {
                                                successfulGroups.forEach { put(it) }
                                            })
                                            .put("removedGroups", removed)
                                            .put("toolsAdded", added)
                                            .put("errors", errors)
                                    }
                                }
                            }
                            "minecraft_knowledge_search" -> {
                                if (knowledgeSearchCalls >= 2) {
                                    JSONObject().put("status", "blocked")
                                        .put("error", "本轮联网检索已达到 2 次上限。请使用已有信息和实时世界观察继续决策。")
                                } else {
                                    knowledgeSearchCalls++
                                    val query = parsed.optString("query", "").trim().take(500)
                                    if (query.length < 3) {
                                        JSONObject().put("status", "failed").put("error", "搜索内容至少需要 3 个字符。")
                                    } else {
                                        val searchMessages = JSONArray()
                                            .put(JSONObject().put("role", "system").put("content",
                                                "你是 Minecraft Java 版机制资料检索助手。只根据联网搜索结果回答具体机制、配方、物品用途、实体行为和版本差异；优先官方文档、Minecraft Wiki 或模组作者资料。区分不同版本与模组。没有可靠结果就明确说未找到，不要猜测。")
                                            )
                                            .put(JSONObject().put("role", "user").put("content", query))
                                        runCatching {
                                            requestAiWithOptionalWebSearch(
                                                apiKey, model, searchMessages, 768, 64 * 1024, 5_000, null, false
                                            )
                                        }.fold(
                                            onSuccess = { result ->
                                                JSONObject().put("status", "ok").put("query", query).put("result", result)
                                            },
                                            onFailure = { error ->
                                                JSONObject().put("status", "failed").put("query", query)
                                                    .put("error", error.message ?: "联网搜索失败")
                                            }
                                        )
                                    }
                                }
                            }
                            else -> {
                                if (executedToolCalls >= maxToolCalls) {
                                    JSONObject().put("status", "blocked")
                                        .put("error", "本轮已达到 " + maxToolCalls + " 次游戏动作上限。请根据已有观察总结，不要继续调用动作工具。")
                                } else {
                                    executedToolCalls++
                                    runCatching {
                                        node.request(
                                            "execute_native_tool",
                                            JSONObject()
                                                .put("requestId", requestId)
                                                .put("name", toolName)
                                                .put("arguments", parsed)
                                                .put("goal", goal.take(180)),
                                            630_000L
                                        )
                                    }.getOrElse { error ->
                                        JSONObject()
                                            .put("status", "failed")
                                            .put("name", toolName)
                                            .put("error", error.message ?: "本地工具执行失败")
                                    }
                                }
                            }
                        }
                    }
                }
                messages.put(
                    JSONObject()
                        .put("role", "tool")
                        .put("tool_call_id", callId)
                        .put("name", toolName)
                        .put("content", compactNativeToolContent(toolResult))
                )
                compactNativeToolMessages(messages, initialMessageCount)
                val returnedState = toolResult.optJSONObject("observation")
                    ?.optJSONObject("combat")
                    ?.optJSONObject("controller")
                    ?.optString("state", "")
                if (!returnedState.isNullOrBlank()) {
                    combatReviewActive = returnedState == "fight" || returnedState == "low_hp_escape"
                }
                if (requestId != plannerRequestSequence.get() || stopRequested) return ""
            }
        }
        return "本轮已达到模型工具调用次数上限。已执行的动作结果已记录，请继续给出当前进展，不要声称未验证的任务已经完成。"
    }

    private suspend fun nodeRequestChat(message: String) {
        val cleaned = message.replace(Regex("[\\r\\n]+"), " ").trim()
        if (cleaned.isBlank() || cleaned.startsWith("/")) return
        val chunks = splitMinecraftChatMessage(cleaned)
        for ((index, chunk) in chunks.withIndex()) {
            if (index > 0) delay(650L)
            if (stopRequested) return
            runCatching {
                nodeClient?.request("chat", JSONObject().put("message", chunk))
            }.onFailure { return }
        }
    }

    private fun requestAiContent(apiKey: String, model: String, messages: JSONArray): String =
        requestAiWithOptionalWebSearch(apiKey, model, messages, 1024, 64 * 1024, 16 * 1024, 0.1)

    /**
     * Prefer the provider-hosted Responses web_search tool. The model decides whether
     * a lookup is useful; normal gameplay actions do not trigger a search by themselves.
     * Fall back only when the provider/model rejects Responses or the hosted tool.
     */
    private fun requestAiWithOptionalWebSearch(
        apiKey: String,
        model: String,
        messages: JSONArray,
        maxTokens: Int,
        maxResponseBytes: Int,
        maxContentChars: Int,
        temperature: Double? = null,
        allowFallback: Boolean = true
    ): String {
        val responseConnection = URL(ApiKeyStore.BASE_URL.trimEnd('/') + "/responses")
            .openConnection() as HttpURLConnection
        responseConnection.requestMethod = "POST"
        responseConnection.connectTimeout = 12_000
        responseConnection.readTimeout = 60_000
        responseConnection.doOutput = true
        responseConnection.useCaches = false
        responseConnection.setRequestProperty("Authorization", "Bearer $apiKey")
        responseConnection.setRequestProperty("Content-Type", "application/json; charset=utf-8")
        responseConnection.setRequestProperty("Accept", "application/json")
        val responseBody = JSONObject()
            .put("model", model)
            .put("input", messages)
            .put("tools", JSONArray().put(JSONObject().put("type", "web_search")))
            .put("max_output_tokens", maxTokens)
        try {
            responseConnection.outputStream.use { output ->
                output.write(responseBody.toString().toByteArray(StandardCharsets.UTF_8))
                output.flush()
            }
            val status = responseConnection.responseCode
            val stream = if (status in 200..299) responseConnection.inputStream
                else responseConnection.errorStream
            val responseText = stream?.bufferedReader(StandardCharsets.UTF_8)?.use { it.readText() }.orEmpty()
            if (responseText.length > maxResponseBytes) {
                throw IllegalStateException("AI response too large")
            }
            if (status !in 200..299) {
                if (status == 400 || status == 404 || status == 405 || status == 422) {
                    if (!allowFallback) {
                        val detail = responseText.replace(Regex("[\\r\\n]+"), " ").take(240)
                        throw AiHttpException(status, detail.ifBlank { "provider does not support Responses web_search" })
                    }
                    if (!webSearchFallbackNotified) {
                        webSearchFallbackNotified = true
                        updateNotification("当前模型/通道不支持内置联网搜索，已回退普通 API。")
                    }
                    return requestAiChatCompletion(
                        apiKey, model, messages, maxTokens, maxResponseBytes, maxContentChars, temperature
                    )
                }
                val detail = responseText.replace(Regex("[\\r\\n]+"), " ").take(240)
                throw AiHttpException(status, detail.ifBlank { "provider rejected request" })
            }
            val content = extractResponsesText(JSONObject(responseText))
            if (content.isBlank()) throw IllegalStateException("AI Responses API returned empty output")
            return content.take(maxContentChars)
        } finally {
            responseConnection.disconnect()
        }
    }

    private fun extractResponsesText(json: JSONObject): String {
        val direct = json.optString("output_text", "").trim()
        if (direct.isNotBlank()) return direct
        val output = json.optJSONArray("output")
            ?: throw IllegalStateException("AI Responses API 没有 output 字段。")
        val text = StringBuilder()
        val functionCalls = mutableListOf<String>()
        var hostedSearchOnly = false
        var refusal = ""
        for (index in 0 until output.length()) {
            val item = output.optJSONObject(index) ?: continue
            when (item.optString("type")) {
                "function_call" -> functionCalls.add(item.optString("name", "unknown"))
                "web_search_call" -> hostedSearchOnly = true
                "message" -> {
                    val content = item.optJSONArray("content") ?: continue
                    for (contentIndex in 0 until content.length()) {
                        val part = content.optJSONObject(contentIndex) ?: continue
                        when (part.optString("type")) {
                            "output_text", "text" -> {
                                val value = part.optString("text", "")
                                if (value.isNotBlank()) {
                                    if (text.isNotEmpty()) text.append("\n")
                                    text.append(value)
                                }
                            }
                            "refusal" -> refusal = part.optString("refusal", part.optString("text", ""))
                        }
                    }
                }
            }
        }
        val extracted = text.toString().trim()
        if (extracted.isNotBlank()) return extracted
        if (functionCalls.isNotEmpty()) {
            throw IllegalStateException(
                "AI 通道返回了 function_call（${functionCalls.distinct().joinToString()}），而不是计划文本；当前 Minecraft 工具由本地执行器管理，不会执行未授权的远程函数调用。"
            )
        }
        if (refusal.isNotBlank()) throw IllegalStateException("AI 拒绝生成游戏计划：$refusal")
        if (hostedSearchOnly) {
            throw IllegalStateException("AI 通道只返回了联网搜索调用，没有返回最终计划文本。")
        }
        val incompleteReason = json.optJSONObject("incomplete_details")?.optString("reason").orEmpty()
        if (incompleteReason.isNotBlank()) {
            throw IllegalStateException("AI Responses 输出不完整：$incompleteReason")
        }
        throw IllegalStateException("AI Responses API 返回了非文本输出，未找到可校验的游戏计划。")
    }

    private fun requestAiChatCompletion(
        apiKey: String,
        model: String,
        messages: JSONArray,
        maxTokens: Int,
        maxResponseBytes: Int,
        maxContentChars: Int,
        temperature: Double?,
        continuationCount: Int = 0
    ): String {
        val connection = URL(ApiKeyStore.BASE_URL.trimEnd('/') + "/chat/completions")
            .openConnection() as HttpURLConnection
        connection.requestMethod = "POST"
        connection.connectTimeout = 12_000
        connection.readTimeout = 30_000
        connection.doOutput = true
        connection.useCaches = false
        connection.setRequestProperty("Authorization", "Bearer $apiKey")
        connection.setRequestProperty("Content-Type", "application/json; charset=utf-8")
        connection.setRequestProperty("Accept", "application/json")
        try {
            val body = JSONObject()
                .put("model", model)
                .put("messages", messages)
                .put("max_tokens", maxTokens)
            if (temperature != null) body.put("temperature", temperature)
            connection.outputStream.use { output ->
                output.write(body.toString().toByteArray(StandardCharsets.UTF_8))
                output.flush()
            }
            val status = connection.responseCode
            if (status !in 200..299) {
                val errorText = connection.errorStream?.bufferedReader(StandardCharsets.UTF_8)?.use { it.readText() }.orEmpty()
                val detail = errorText.replace(Regex("[\\r\\n]+"), " ").take(240)
                throw AiHttpException(status, detail.ifBlank { "provider rejected request" })
            }
            val response = connection.inputStream.bufferedReader(StandardCharsets.UTF_8).use { it.readText() }
            if (response.length > maxResponseBytes) throw IllegalStateException("AI response too large")
            val choice = JSONObject(response).optJSONArray("choices")
                ?.optJSONObject(0)
                ?: throw IllegalStateException("AI Chat Completions 没有返回 choice。")
            val message = choice.optJSONObject("message")
                ?: throw IllegalStateException("AI Chat Completions 没有返回 message。")
            val contentValue = message.opt("content")
            val content = when (contentValue) {
                is String -> contentValue
                is JSONArray -> {
                    val parts = StringBuilder()
                    for (index in 0 until contentValue.length()) {
                        val part = contentValue.optJSONObject(index) ?: continue
                        val type = part.optString("type")
                        if (type == "text" || type == "output_text") {
                            val value = part.optString("text", "")
                            if (value.isNotBlank()) {
                                if (parts.isNotEmpty()) parts.append("\n")
                                parts.append(value)
                            }
                        }
                    }
                    parts.toString()
                }
                else -> ""
            }.trim()
            if (choice.optString("finish_reason") == "length") {
                if (content.isBlank()) {
                    throw IllegalStateException("模型达到单次输出上限，但没有返回可续写文本。")
                }
                if (continuationCount >= 3 || content.length >= maxContentChars) {
                    return content.take(maxContentChars)
                }
                messages.put(JSONObject().put("role", "assistant").put("content", content))
                messages.put(
                    JSONObject()
                        .put("role", "user")
                        .put(
                            "content",
                            "上一条回复因单次输出长度限制中断。请从中断处直接继续，不要重复已经说过的内容。"
                        )
                )
                val remainingChars = (maxContentChars - content.length).coerceAtLeast(1)
                val continuation = requestAiChatCompletion(
                    apiKey,
                    model,
                    messages,
                    maxTokens,
                    maxResponseBytes,
                    remainingChars,
                    temperature,
                    continuationCount + 1
                )
                return (content + continuation).take(maxContentChars)
            }
            if (content.isNotBlank()) return content.take(maxContentChars)

            val toolCalls = message.optJSONArray("tool_calls")
            if (toolCalls != null && toolCalls.length() > 0) {
                val names = (0 until toolCalls.length()).mapNotNull { index ->
                    toolCalls.optJSONObject(index)?.optJSONObject("function")?.optString("name")
                        ?.takeIf { it.isNotBlank() }
                }.distinct()
                throw IllegalStateException(
                    "AI 通道只返回了原生 tool_calls${if (names.isEmpty()) "" else "（${names.joinToString()}）"}，没有返回 Minecraft 计划文本；SYN 不会直接执行未授权的远程工具调用。"
                )
            }
            val refusal = message.optString("refusal", "")
            if (refusal.isNotBlank()) throw IllegalStateException("AI 拒绝生成游戏计划：$refusal")
            throw IllegalStateException("AI 返回了空的 Chat Completion 内容，未找到可校验的游戏计划。")
        } finally {
            connection.disconnect()
        }
    }

    private suspend fun awaitReadyNode(): SynMinecraftBotNodeClient? {
        if (!autonomousMode || !preferences().getBoolean(KEY_ACTIVE, false) || stopRequested) return null

        if (nodeClient == null) {
            val config = readConfig() ?: return null
            startConnection(config)
        }

        val deadline = System.currentTimeMillis() + 75_000L
        while (System.currentTimeMillis() < deadline) {
            val current = nodeClient
            val nodeState = preferences().getString(KEY_NODE_STATE, "").orEmpty()
            if (current != null && isReadyBotState(nodeState)) return current
            if (!preferences().getBoolean(KEY_ACTIVE, false) || stopRequested) return null
            delay(200L)
        }
        return null
    }

    private fun dispatchNodeAction(action: String, payload: JSONObject = JSONObject()) {
        scope.launch {
            val node = awaitReadyNode()
            if (node == null) {
                updateNotification("机器人尚未连接，后台恢复或重连失败，操作未执行。")
                return@launch
            }
            runCatching { node.request(action, payload) }
                .onFailure { updateNotification("机器人操作失败：${it.message}".take(120)) }
        }
    }

    private fun startConnection(config: SynMinecraftBotPolicy.ConnectionConfig) {
        if (autonomousMode) {
            startNodeConnection(config)
            return
        }
        if (clientSession?.isConnected == true) return
        if (!connecting.compareAndSet(false, true)) return
        updateState("connecting", "正在连接 ${config.host}:${config.port}（Java 26.1）")
        scope.launch {
            try {
                val protocol = MinecraftProtocol(config.username)
                val socketHost = config.host.trim().removePrefix("[").removeSuffix("]")
                val nextSession = ClientNetworkSessionFactory.factory()
                    .setRemoteSocketAddress(InetSocketAddress(socketHost, config.port))
                    .setProtocol(protocol)
                    .create()
                nextSession.setFlag(MinecraftConstants.SESSION_SERVICE_KEY, SessionService())
                clientSession = nextSession
                nextSession.addListener(object : SessionAdapter() {
                    override fun connected(event: ConnectedEvent) {
                        connecting.set(false)
                        updateState("transport_connected", "网络已连接，正在完成 Minecraft 登录…")
                    }

                    override fun packetReceived(session: Session, packet: Packet) {
                        when (packet) {
                            is ClientboundLoginPacket -> {
                                retryCount = 0
                                updateState("connected", "已加入服务器：${config.host}:${config.port}")
                                sendChatInternal(
                                    "我是 SYN 机器人。输入 !syn help 查看命令；输入 !syn name 昵称 可以给我起名。"
                                )
                            }
                            is ClientboundPlayerChatPacket -> {
                                val sender = plainText.serialize(packet.name).ifBlank { packet.sender.toString() }
                                handlePlayerChat(sender, packet.content)
                            }
                            is ClientboundSystemChatPacket -> {
                                val message = plainText.serialize(packet.content)
                                if (message.isNotBlank()) appendChat("服务器", message)
                            }
                        }
                    }

                    override fun disconnected(event: DisconnectedEvent) {
                        connecting.set(false)
                        clientSession = null
                        val reason = event.reason?.toString()?.take(240).orEmpty()
                        if (stopRequested || !preferences().getBoolean(KEY_ACTIVE, false)) {
                            updateState("stopped", "机器人已停止")
                            stopForeground(STOP_FOREGROUND_REMOVE)
                            stopSelf()
                        } else {
                            updateState("reconnecting", reason.ifBlank { "服务器连接中断，准备自动重连…" })
                            scheduleReconnect(config)
                        }
                    }
                })
                nextSession.connect()
            } catch (error: Throwable) {
                connecting.set(false)
                clientSession = null
                if (error is CancellationException) throw error
                val message = error.message ?: error.javaClass.simpleName
                updateState("reconnecting", message.take(240))
                scheduleReconnect(config)
            }
        }
    }

    private fun scheduleReconnect(config: SynMinecraftBotPolicy.ConnectionConfig) {
        if (stopRequested || !preferences().getBoolean(KEY_ACTIVE, false)) return
        retryCount = (retryCount + 1).coerceAtMost(10)
        val delaySeconds = min(60L, 2L shl min(retryCount - 1, 5))
        updateNotification("服务器连接中断 · ${delaySeconds} 秒后自动重连")
        scope.launch {
            delay(delaySeconds * 1000L)
            if (!stopRequested && preferences().getBoolean(KEY_ACTIVE, false)) {
                startConnection(config)
            }
        }
    }

    private fun handlePlayerChat(player: String, message: String) {
        appendChat(player, message)
        val trimmed = message.trim()

        if (trimmed.equals("!syn help", ignoreCase = true)) {
            sendChatInternal("命令：!syn help；!syn status；!syn name 昵称；!syn ask 问题；也可 @机器人昵称 提问。")
            return
        }
        if (trimmed.equals("!syn status", ignoreCase = true)) {
            sendChatInternal("我当前处于服务器会话中，后台由 SYN 2IR 工作模式管理。")
            return
        }
        if (trimmed.startsWith("!syn name ", ignoreCase = true)) {
            val proposed = trimmed.substring("!syn name ".length).trim()
            val current = preferences().getString(KEY_DISPLAY_NAME, "").orEmpty()
            if (current.isNotBlank()) {
                sendChatInternal("我已经有名字了，叫 $current。需要改名请在 SYN 机器人设置里调整。")
            } else if (!SynMinecraftBotPolicy.isValidDisplayName(proposed)) {
                sendChatInternal("这个名字无效，请使用 1–24 个字符，不能包含控制字符。")
            } else {
                preferences().edit().putString(KEY_DISPLAY_NAME, proposed).apply()
                appendChat("SYN", "玩家 $player 为机器人命名为：$proposed")
                sendChatInternal("谢谢你，之后请叫我 $proposed。")
                updateNotification("已命名：$proposed · 正在服务器中")
            }
            return
        }

        val config = readConfig() ?: return
        val prompt = SynMinecraftBotPolicy.extractAddressedPrompt(config.username, currentDisplayName(), trimmed)
            ?: return
        answerPlayer(player, prompt)
    }

    private fun answerPlayer(player: String, prompt: String) {

        val model = ApiKeyStore.getDefaultModel(this)?.trim().orEmpty()
        val apiKey = runCatching { ApiKeyStore.getApiKey(this) }.getOrNull().orEmpty()
        if (apiKey.isBlank() || model.isBlank()) {
            sendChatInternal("$player，SYN 尚未配置可用的 AI API 模型。")
            return
        }

        val messages = synchronized(playerContexts) {
            val context = playerContexts.getOrPut(player) { ArrayList() }
            context.add(JSONObject().put("role", "user").put("content", prompt.take(500)))
            while (context.size > 8) context.removeAt(0)
            JSONArray().put(
                JSONObject().put("role", "system").put(
                    "content",
                    "你正在玩 Minecraft: Java Edition 26.1，是 SYN 2IR 中真实进入服务器世界的玩家。请按 Minecraft Java 版语境理解玩家的游戏术语和问题，并以当前世界状态为准，不要编造游戏内操作结果。你是一个在 Minecraft Java 服务器中活动的 SYN 机器人。根据问题复杂度和交流场景，自主决定回答长度：简单问题直接回答，复杂问题提供足够的解释、依据和必要步骤。回答前主动检查并压缩自己的表达，合并重复内容、删去无关铺垫和冗余复述，但不得为了简短而省略玩家要求、关键事实、操作条件、风险或不确定性；不要刻意扩写，也不要强制限制句数或字数。遇到不确定的 Minecraft 机制、版本差异或模组资料时，可自行使用内置联网搜索核实；只在确有帮助时搜索，不要为每个游戏动作搜索。你不能执行服务器命令、不能声称拥有 OP 权限、不能承诺已经完成游戏内操作。只回答被点名的问题，不要泄露 API 凭据或设备信息。"
                )
            ).also { array -> context.forEach { array.put(JSONObject(it.toString())) } }
        }

        scope.launch {
            val reply = runCatching { requestAiReply(apiKey, model, messages) }
                .getOrElse { "我暂时无法回答，请稍后再问。" }
            synchronized(playerContexts) {
                playerContexts[player]?.add(JSONObject().put("role", "assistant").put("content", reply))
                while ((playerContexts[player]?.size ?: 0) > 8) playerContexts[player]?.removeAt(0)
            }
            sendChatInternal("$player：$reply")
        }
    }

    private fun requestAiReply(apiKey: String, model: String, messages: JSONArray): String {
        val content = requestAiWithOptionalWebSearch(apiKey, model, messages, 512, 512 * 1024, 1_600)
        val cleaned = content.replace(Regex("[\\r\\n\\t]+"), " ")
            .replace(Regex("§."), "")
            .trim()
        if (cleaned.isBlank()) throw IllegalStateException("AI returned an empty response")
        return cleaned.take(1_600)
    }

    private fun splitMinecraftChatMessage(message: String, limit: Int = 220): List<String> {
        val chunks = mutableListOf<String>()
        var remaining = message.trim()
        val boundaries = charArrayOf('。', '！', '？', '!', '?', '；', ';', '，', '、', ' ')
        while (remaining.isNotEmpty()) {
            if (remaining.length <= limit) {
                chunks.add(remaining)
                break
            }
            var end = remaining.lastIndexOfAny(boundaries, limit - 1)
            if (end >= limit * 2 / 3) end += 1 else end = limit
            if (end > 0 && end < remaining.length && Character.isHighSurrogate(remaining[end - 1])) {
                end -= 1
            }
            if (end <= 0) end = minOf(limit, remaining.length)
            val chunk = remaining.substring(0, end).trim()
            if (chunk.isNotEmpty()) chunks.add(chunk)
            remaining = remaining.substring(end).trimStart()
        }
        return chunks
    }

    private fun sendChatInternal(message: String): Boolean {
        val cleaned = message.replace(Regex("[\\r\\n]+"), " ")
            .replace(Regex("§."), "")
            .trim()
        if (cleaned.isBlank() || cleaned.startsWith("/")) return false
        val chunks = splitMinecraftChatMessage(cleaned)
        if (chunks.isEmpty()) return false
        val speaker = currentDisplayName().ifBlank { "SYN" }
        if (autonomousMode) {
            scope.launch {
                chunks.forEachIndexed { index, chunk ->
                    if (index > 0) delay(650L)
                    if (stopRequested) return@launch
                    dispatchNodeAction("chat", JSONObject().put("message", chunk))
                    appendChat(speaker, chunk)
                }
            }
            return true
        }
        val current = clientSession ?: return false
        if (!current.isConnected) return false
        scope.launch {
            chunks.forEachIndexed { index, chunk ->
                if (index > 0) delay(650L)
                if (!current.isConnected) return@launch
                runCatching {
                    current.send(
                        ServerboundChatPacket(
                            chunk,
                            Instant.now().toEpochMilli(),
                            ThreadLocalRandom.current().nextLong(),
                            null,
                            0,
                            BitSet(),
                            0
                        )
                    )
                    appendChat(speaker, chunk)
                }.onFailure {
                    return@launch
                }
            }
        }
        return true
    }

    private fun currentDisplayName(): String =
        preferences().getString(KEY_DISPLAY_NAME, "").orEmpty().ifBlank {
            preferences().getString(KEY_USERNAME, "SYN_Bot").orEmpty()
        }

    private fun appendChat(sender: String, message: String) {
        if (message.isBlank()) return
        val prefs = preferences()
        val old = runCatching { JSONArray(prefs.getString(KEY_CHAT, "[]")) }.getOrDefault(JSONArray())
        val next = JSONArray()
        val start = (old.length() - MAX_CHAT_MESSAGES + 1).coerceAtLeast(0)
        for (index in start until old.length()) old.optJSONObject(index)?.let { next.put(it) }
        next.put(
            JSONObject()
                .put("timestamp", System.currentTimeMillis())
                .put("sender", sender.take(48))
                .put("message", message.take(500))
        )
        prefs.edit().putString(KEY_CHAT, next.toString()).apply()
    }

    private fun updateState(state: String, label: String) {
        preferences().edit()
            .putString(KEY_STATE, state)
            .putString(KEY_LABEL, label.take(180))
            .putLong(KEY_UPDATED, System.currentTimeMillis())
            .apply()
        updateNotification(label)
    }

    private fun updateNotification(label: String) {
        runCatching {
            getSystemService(NotificationManager::class.java)
                .notify(NOTIFICATION_ID, buildNotification(label))
        }
    }

    private fun buildNotification(label: String): Notification {
        val openIntent = Intent(this, ChatGPTActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        }
        val openPending = PendingIntent.getActivity(
            this, 0, openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val stopIntent = Intent(this, SynMinecraftBotService::class.java).apply { action = ACTION_DISCONNECT }
        val stopPending = PendingIntent.getService(
            this, 4, stopIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.stat_notify_sync)
            .setContentTitle("SYN Minecraft 机器人")
            .setContentText(label.take(120))
            .setStyle(NotificationCompat.BigTextStyle().bigText("$label\n离开 SYN AI 页面后会继续尝试保持服务器会话。系统强制停止或厂商省电策略仍可能中断。"))
            .setContentIntent(openPending)
            .addAction(android.R.drawable.ic_media_pause, "停止机器人", stopPending)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .build()
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val manager = getSystemService(NotificationManager::class.java)
        if (manager.getNotificationChannel(CHANNEL_ID) != null) return
        manager.createNotificationChannel(
            NotificationChannel(CHANNEL_ID, "SYN Minecraft 机器人", NotificationManager.IMPORTANCE_LOW).apply {
                description = "显示 SYN AI 工作模式中的 Minecraft 服务器机器人状态"
                setShowBadge(false)
            }
        )
    }

    private fun configFrom(intent: Intent): SynMinecraftBotPolicy.ConnectionConfig? {
        val host = intent.getStringExtra(EXTRA_HOST) ?: return null
        val port = intent.getIntExtra(EXTRA_PORT, 25565)
        val username = intent.getStringExtra(EXTRA_USERNAME) ?: return null
        return SynMinecraftBotPolicy.ConnectionConfig(
            host = host,
            port = port,
            username = username,
            displayName = intent.getStringExtra(EXTRA_DISPLAY_NAME).orEmpty(),
            serverOfflineModeConfirmed = intent.getBooleanExtra(EXTRA_OFFLINE_CONFIRMED, false)
        )
    }

    private fun saveConfig(
        config: SynMinecraftBotPolicy.ConnectionConfig,
        autonomous: Boolean
    ) {
        preferences().edit()
            .putString(KEY_HOST, config.host.trim())
            .putInt(KEY_PORT, config.port)
            .putString(KEY_USERNAME, config.username.trim())
            .putString(KEY_DISPLAY_NAME, config.displayName.trim())
            .putBoolean(KEY_OFFLINE_CONFIRMED, config.serverOfflineModeConfirmed)
            .putBoolean(KEY_AUTONOMOUS, autonomous)
            // Clear preferences from the removed global PvP checkbox/allowlist.
            .remove("pvp_enabled")
            .remove("pvp_targets")
            .putBoolean(KEY_NODE_READY, false)
            .putBoolean(KEY_ACTIVE, true)
            .putString(KEY_NODE_STATE, "starting_node")
            .putString(KEY_STATE, "connecting")
            .apply()
    }

    private fun readConfig(): SynMinecraftBotPolicy.ConnectionConfig? {
        val prefs = preferences()
        val host = prefs.getString(KEY_HOST, null) ?: return null
        val username = prefs.getString(KEY_USERNAME, null) ?: return null
        return SynMinecraftBotPolicy.ConnectionConfig(
            host,
            prefs.getInt(KEY_PORT, 25565),
            username,
            prefs.getString(KEY_DISPLAY_NAME, "").orEmpty(),
            prefs.getBoolean(KEY_OFFLINE_CONFIRMED, false)
        )
    }

    private fun preferences() = getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    override fun onDestroy() {
        stopRequested = true
        connecting.set(false)
        runCatching { clientSession?.disconnect("SYN 机器人服务已停止") }
        clientSession = null
        val nodeToClose = nodeClient
        nodeClient = null
        if (nodeToClose != null) {
            Thread({
                runCatching { runBlocking { nodeToClose.close() } }
            }, "SYN-Node-Cleanup").start()
        }
        scope.coroutineContext.cancel()
        super.onDestroy()
    }

    companion object {
        private const val PREFS_NAME = "syn_minecraft_bot"
        private const val KEY_ACTIVE = "active"
        private const val KEY_HOST = "host"
        private const val KEY_PORT = "port"
        private const val KEY_USERNAME = "username"
        private const val KEY_DISPLAY_NAME = "display_name"
        private const val KEY_OFFLINE_CONFIRMED = "offline_mode_confirmed"
        private const val KEY_AUTONOMOUS = "autonomous_mode"
        private const val KEY_NODE_READY = "node_runtime_ready"
        private const val KEY_NODE_STATE = "node_state"
        private const val KEY_MISSION = "mission"
        private const val KEY_STATE = "state"
        private const val KEY_LABEL = "label"
        private const val KEY_UPDATED = "updated_at"
        private const val KEY_CHAT = "chat"
        private const val KEY_ACTIVE_NATIVE_TOOL_GROUPS = "active_native_tool_groups"
        private const val MAX_CHAT_MESSAGES = 80

        private const val CHANNEL_ID = "syn_minecraft_bot"
        private const val NOTIFICATION_ID = 1326
        private const val ACTION_CONNECT = "com.tungsten.fcl.action.SYN_MINECRAFT_BOT_CONNECT"
        private const val ACTION_SEND_CHAT = "com.tungsten.fcl.action.SYN_MINECRAFT_BOT_CHAT"
        private const val ACTION_DISCONNECT = "com.tungsten.fcl.action.SYN_MINECRAFT_BOT_DISCONNECT"
        private const val ACTION_SET_MISSION = "com.tungsten.fcl.action.SYN_MINECRAFT_BOT_SET_MISSION"
        private const val ACTION_SET_HOME = "com.tungsten.fcl.action.SYN_MINECRAFT_BOT_SET_HOME"
        private const val EXTRA_HOST = "host"
        private const val EXTRA_PORT = "port"
        private const val EXTRA_USERNAME = "username"
        private const val EXTRA_DISPLAY_NAME = "display_name"
        private const val EXTRA_OFFLINE_CONFIRMED = "offline_confirmed"
        private const val EXTRA_MESSAGE = "message"
        private const val EXTRA_AUTONOMOUS = "autonomous"
        private const val EXTRA_MISSION = "mission"

        fun connect(
            context: Context,
            config: SynMinecraftBotPolicy.ConnectionConfig,
            autonomous: Boolean = false
        ): String? {
            val error = SynMinecraftBotPolicy.validate(config)
            if (error != null) return error
            val intent = Intent(context, SynMinecraftBotService::class.java).apply {
                action = ACTION_CONNECT
                putExtra(EXTRA_HOST, config.host)
                putExtra(EXTRA_PORT, config.port)
                putExtra(EXTRA_USERNAME, config.username)
                putExtra(EXTRA_DISPLAY_NAME, config.displayName)
                putExtra(EXTRA_OFFLINE_CONFIRMED, config.serverOfflineModeConfirmed)
                putExtra(EXTRA_AUTONOMOUS, autonomous)
            }
            ContextCompat.startForegroundService(context, intent)
            return null
        }

        private fun isReadyBotState(state: String): Boolean =
            SynMinecraftBotPolicy.isReadyBotState(state)

        fun setMission(context: Context, mission: JSONObject): Boolean {
            val current = status(context)
            val type = mission.optString("type")
            if (!current.optBoolean("autonomous", false) || !current.optBoolean("active", false)) return false
            if (!isReadyBotState(current.optString("state"))) return false
            if (type !in setOf("idle", "gather_wood", "mine", "hunt", "follow", "return_home", "survive")) return false
            if (type == "follow" && !mission.optString("player").matches(Regex("[A-Za-z0-9_]{3,16}"))) return false
            if (type == "hunt") {
                if (mission.optString("resource") !in setOf("ender_pearl", "blaze_rod", "bone", "string", "rotten_flesh")) return false
                val rawCount = mission.opt("count")
                val count = when (rawCount) {
                    null, JSONObject.NULL -> 1.0
                    is Number -> rawCount.toDouble()
                    else -> return false
                }
                if (!count.isFinite() || count % 1.0 != 0.0 || count !in 1.0..64.0) return false
            }
            if (type == "gather_wood") {
                val rawCount = mission.opt("count")
                val count = when (rawCount) {
                    null, JSONObject.NULL -> 8.0
                    is Number -> rawCount.toDouble()
                    else -> return false
                }
                if (!count.isFinite() || count % 1.0 != 0.0 || count !in 1.0..64.0) return false
            }
            if (type == "mine") {
                val ores = mission.optJSONArray("ores")
                if (ores != null && ores.length() !in 1..24) return false
            }
            ContextCompat.startForegroundService(
                context,
                Intent(context, SynMinecraftBotService::class.java)
                    .setAction(ACTION_SET_MISSION)
                    .putExtra(EXTRA_MISSION, mission.toString())
            )
            // The persisted connection and live-state gates were checked before dispatch.
            return true
        }

        fun setHome(context: Context): Boolean {
            val current = status(context)
            if (!current.optBoolean("autonomous", false) || !current.optBoolean("active", false)) return false
            if (!isReadyBotState(current.optString("state"))) return false
            ContextCompat.startForegroundService(
                context,
                Intent(context, SynMinecraftBotService::class.java).setAction(ACTION_SET_HOME)
            )
            return true
        }

        fun disconnect(context: Context) {
            ContextCompat.startForegroundService(
                context,
                Intent(context, SynMinecraftBotService::class.java).setAction(ACTION_DISCONNECT)
            )
        }

        fun sendChat(context: Context, message: String): Boolean {
            val current = status(context)
            val state = current.optString("state")
            if (!current.optBoolean("active", false) || !isReadyBotState(state)) return false
            ContextCompat.startForegroundService(
                context,
                Intent(context, SynMinecraftBotService::class.java)
                    .setAction(ACTION_SEND_CHAT)
                    .putExtra(EXTRA_MESSAGE, message)
            )
            return true
        }

        fun status(context: Context): JSONObject {
            val prefs = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            return JSONObject()
                .put("state", prefs.getString(KEY_STATE, "stopped"))
                .put("label", prefs.getString(KEY_LABEL, "机器人尚未启动"))
                .put("server", prefs.getString(KEY_HOST, ""))
                .put("port", prefs.getInt(KEY_PORT, 25565))
                .put("account_name", prefs.getString(KEY_USERNAME, ""))
                .put("display_name", prefs.getString(KEY_DISPLAY_NAME, ""))
                .put("offline_mode_confirmed", prefs.getBoolean(KEY_OFFLINE_CONFIRMED, false))
                .put("active", prefs.getBoolean(KEY_ACTIVE, false))
                .put("autonomous", prefs.getBoolean(KEY_AUTONOMOUS, false))
                .put("mission", prefs.getString(KEY_MISSION, "idle"))
                .put("updated_at", prefs.getLong(KEY_UPDATED, 0L))
        }

        fun recentChat(context: Context, limit: Int = 30): JSONObject {
            val prefs = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            val all = runCatching { JSONArray(prefs.getString(KEY_CHAT, "[]")) }.getOrDefault(JSONArray())
            val bounded = limit.coerceIn(1, 80)
            val start = (all.length() - bounded).coerceAtLeast(0)
            val entries = JSONArray()
            for (index in start until all.length()) all.optJSONObject(index)?.let { entries.put(it) }
            return JSONObject().put("ok", true).put("total_stored", all.length()).put("messages", entries)
        }
    }
}
