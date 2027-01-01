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
import kotlin.math.min

/**
 * Long-lived Minecraft Java server session owned by SYN Work Mode.
 *
 * The bot is an independent player session; it never takes control of the user's game account.
 * This first runtime supports the Java 26.1 protocol and offline-mode private servers only.
 * A Microsoft-authenticated server requires a separate account flow and is intentionally rejected.
 */
class SynMinecraftBotService : Service() {
    private enum class AiRequestLane(
        val preferenceKey: String,
        val maximumPerHour: Int,
        val cooldownMillis: Long
    ) {
        PLANNER("ai_planner_request_timestamps", 120, 2_000L),
        CHAT("ai_chat_request_timestamps", 24, 5_000L)
    }

    private class AiHttpException(
        val statusCode: Int,
        val retryAfterMillis: Long?,
        detail: String
    ) : IllegalStateException("AI HTTP $statusCode: $detail")

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val plainText = PlainTextComponentSerializer.plainText()
    private val connecting = AtomicBoolean(false)
    private val plannerRequestActive = AtomicBoolean(false)
    private val plannerRequestPending = AtomicBoolean(false)
    private val requestBudgetLock = Any()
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
                val pvpEnabled = intent.getBooleanExtra(EXTRA_PVP_ENABLED, false)
                val pvpTargets = runCatching { JSONArray(intent.getStringExtra(EXTRA_PVP_TARGETS).orEmpty()) }
                    .getOrDefault(JSONArray())
                saveConfig(config!!, autonomousMode, pvpEnabled, pvpTargets)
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
            ACTION_SET_PVP -> {
                startAsForeground("正在更新机器人 PvP 规则…")
                val targets = runCatching { JSONArray(intent.getStringExtra(EXTRA_PVP_TARGETS).orEmpty()) }
                    .getOrDefault(JSONArray())
                dispatchNodeAction(
                    "pvp_policy",
                    JSONObject().put("enabled", intent.getBooleanExtra(EXTRA_PVP_ENABLED, false))
                        .put("allowedTargets", targets)
                )
            }
            ACTION_ATTACK_PLAYER -> {
                startAsForeground("正在准备已授权 PvP 目标…")
                val target = intent.getStringExtra(EXTRA_PLAYER_TARGET).orEmpty()
                dispatchNodeAction("attack_player", JSONObject().put("username", target))
            }
            ACTION_DISCONNECT -> {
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
                current.request(
                    "pvp_policy",
                    JSONObject()
                        .put("enabled", preferences().getBoolean(KEY_PVP_ENABLED, false))
                        .put("allowedTargets", JSONArray(preferences().getString(KEY_PVP_TARGETS, "[]")))
                )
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
            "ai_request" -> {
                val player = event.optString("player", "玩家")
                val prompt = event.optString("prompt").trim()
                if (prompt.isNotBlank()) requestAiPlanner(player, prompt, config)
            }
            "ai_decision_request" -> {
                val reason = event.optString("reason", "world_update")
                val failedGoal = event.optString("failedGoal", "")
                val failure = event.optString("failure", "")
                val completedGoal = event.optString("completedGoal", "")
                val observation = event.optJSONObject("observation") ?: JSONObject()
                val knockback = event.optJSONObject("knockback")
                val attacker = event.optString("attacker", knockback?.optString("attacker", "未知生物") ?: "未知生物")
                val feedback = buildString {
                    if (failedGoal.isNotBlank()) append("上一个目标：$failedGoal。")
                    if (failure.isNotBlank()) append("上一个动作失败信息：$failure。请根据这个具体错误更换策略，不要盲目重复同一动作。")
                    if (completedGoal.isNotBlank()) append("刚刚完成的目标：$completedGoal。请评估新状态并选择新的发展目标。")
                    if (reason == "knockback_decision") {
                        append("你刚刚被 ${attacker} 击中。系统已短暂停止主动寻路，让服务器驱动的自然击退和物理模拟先完成；没有伪造位移。")
                        if (knockback != null) {
                            append("击退观察：是否检测到击退=${knockback.optBoolean("knockbackObserved", false)}，水平位移=${knockback.optDouble("horizontalDisplacement", 0.0)} 格，垂直位移=${knockback.optDouble("verticalDisplacement", 0.0)} 格，峰值水平速度=${knockback.optDouble("peakHorizontalSpeed", 0.0)}，物理采样 tick=${knockback.optInt("physicsTicks", 0)}，攻击者当前可见=${knockback.optBoolean("attackerVisible", false)}，攻击者距离=${knockback.optDouble("attackerDistance", -1.0)}。")
                        }
                        append("现在必须根据血量、饥饿、武器与护甲、敌人数目、地形和击退后的真实位置，主动判断反击还是撤退/重新站位。不要因为刚被打就无条件冲回去，也不要无条件逃跑；给出可执行的 action=plan。")
                    }
                }
                requestAiPlanner(
                    "SYN自主决策",
                    "你现在需要作为独立 Minecraft 玩家继续自主发展。触发原因：$reason。$feedback 请基于真实状态决定当前最值得做的目标，返回 action=plan 和一组连贯动作；不要套用固定开局，不要默认一定砍树或挖矿。完成当前目标后还要根据新状态继续规划。最新观察：${observation.toString().take(9000)}。",
                    config,
                    urgentCombatDecision = reason == "knockback_decision"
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
            "threat_detected" -> appendChat("SYN", "受到 " + event.optString("target") + " 攻击，正在自卫。")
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
        urgentCombatDecision: Boolean = false
    ) {
        if (!plannerRequestActive.compareAndSet(false, true)) {
            // Coalesce user/urgent events, but do not turn periodic idle reviews
            // into an endless retry chain while a provider is throttling us.
            if (urgentCombatDecision || player != "SYN自主决策") {
                plannerRequestPending.set(true)
            }
            return
        }
        scope.launch {
            try {
            val node = nodeClient ?: return@launch
            val model = ApiKeyStore.getDefaultModel(this@SynMinecraftBotService)?.trim().orEmpty()
            val apiKey = runCatching { ApiKeyStore.getApiKey(this@SynMinecraftBotService) }
                .getOrNull().orEmpty()
            if (apiKey.isBlank() || model.isBlank()) {
                updateNotification("尚未配置可用的 AI 模型：自主规划暂不可用。")
                return@launch
            }
            var budgetAcquired = false
            var waitingForBudgetNotified = false
            while (!stopRequested && !budgetAcquired) {
                val budget = acquirePersistentRequestBudget(
                    System.currentTimeMillis(),
                    AiRequestLane.PLANNER
                )
                if (budget.allowed) {
                    budgetAcquired = true
                } else {
                    if (!waitingForBudgetNotified) {
                        val message = when {
                            urgentCombatDecision -> "战术决策正在等待 AI 请求窗口恢复；机器人暂时保持防御距离。"
                            player == "SYN自主决策" -> "自主决策已排队等待 AI 请求窗口恢复；不会因限流直接丢弃计划。"
                            else -> "$player 的请求已排队，等待 AI 请求窗口恢复。"
                        }
                        updateNotification(message)
                        waitingForBudgetNotified = true
                    }
                    // Do not discard autonomous decisions at a transient cooldown or
                    // rolling-window boundary. Wake periodically so Stop is responsive.
                    delay(budget.retryAfterMillis.coerceIn(250L, 10_000L))
                }
            }
            if (!budgetAcquired || stopRequested) return@launch

            val status = runCatching { node.request("status") }.getOrDefault(JSONObject())
            val recent = recentChat(this@SynMinecraftBotService, 6).optJSONArray("messages") ?: JSONArray()
            val compactHistory = JSONArray()
            for (index in 0 until recent.length()) {
                val item = recent.optJSONObject(index) ?: continue
                compactHistory.put(
                    JSONObject()
                        .put("player", item.optString("sender"))
                        .put("text", item.optString("message").take(140))
                )
            }
            val systemPrompt = runCatching {
                File(filesDir, "syn-minecraft-bot-engine/PLANNER_PROMPT.md")
                    .takeIf { it.isFile }?.readText(StandardCharsets.UTF_8)
            }.getOrNull().orEmpty().ifBlank {
                "你正在玩 Minecraft: Java Edition 26.1，是 SYN 2IR 中真实进入服务器世界的独立玩家，不是只回答 Minecraft 问题的聊天助手。请按 Java 版游戏语义理解方块、物品、生物、合成、探索、生存和战斗；普通玩家说“砍树”等游戏术语时，应按 Minecraft 游戏行为理解。实际存在的内容以当前服务器注册表和世界观察为准，模组可能增加内容或改变机制。自主生存与发展是你的核心工作：加入世界后立即根据真实状态制定目标，不要等玩家逐项下令，不要遵循固定砍树/挖矿开局。你负责决定做什么、为什么做以及动作先后；遇到不确定的 Minecraft 机制、版本差异或模组资料时，可自行使用内置联网搜索核实，但不要为每个动作搜索，且实时世界观察优先于网页资料；本地执行器提供采集、制作、指定燃料熔炼、装备、使用任意背包物品、移动、放置、交互、生物战斗、箱子存取、拾取掉落物、钓鱼和指定食物进食等通用能力。对 move/collect 动作，你可以根据目标决定 allowDigging 是否为 true；需要穿过地形接近矿物时可开启，经过建筑或不应破坏的区域时关闭。根据世界、背包、装备、血量、饥饿、附近方块和实体调整计划；动作失败要改变策略。只输出 JSON，优先使用 action=plan、goal、steps、reply 格式；也可 reply 或 clarify。只有玩家明确要求停止时才使用 stop。不要编造方块、物品、配方、实体、位置或结果，不要输出服务器命令、原始数据包、JavaScript、Shell 或凭据。attack 只能攻击生物，玩家 PvP 仍由 SYN 单独授权。"
            }
            val context = JSONObject()
                .put("player", player.take(48))
                .put("message", prompt.take(500))
                .put("bot_status", status)
                .put("recent_chat", compactHistory)
                .put("display_name", currentDisplayName())
                .put("game", "Minecraft")
                .put("edition", "Java Edition")
                .put("server_version", "Java 26.1")
                .put("runtime_version", status.optString("version", "unknown"))
                .put("agent_role", "Independent in-world player; autonomous survival and development")
            val messages = JSONArray()
                .put(JSONObject().put("role", "system").put("content", systemPrompt))
                .put(JSONObject().put("role", "user").put("content", context.toString()))

            var raw = runCatching { requestAiContentWithRetry(apiKey, model, messages, "自主规划") }
                .getOrElse {
                    val detail = it.message ?: "请求失败"
                    nodeRequestChat("AI 通道暂时无法提供可执行的计划：${detail.take(100)}")
                    updateNotification("AI 通道响应异常：$detail".take(140))
                    return@launch
                }

            // Validate without applying first. If a gateway/model returns prose,
            // fenced JSON or a malformed plan, give it one explicit correction pass.
            var validationError = runCatching {
                node.request("validate_planner_response", JSONObject().put("raw", raw), 10_000L)
            }.exceptionOrNull()
            if (validationError != null) {
                updateNotification("AI 已回复，正在修正计划格式…")
                val repairMessages = JSONArray(messages.toString())
                    .put(JSONObject().put("role", "assistant").put("content", raw.take(8_000)))
                    .put(
                        JSONObject()
                            .put("role", "user")
                            .put(
                                "content",
                                "你上一条回复未通过本地计划校验。具体错误：${validationError.message ?: "格式无效"}。" +
                                    "请根据这个错误修正一次。只返回完整 JSON 对象，不要 Markdown 围栏、解释文字或工具调用。" +
                                    "只能使用 Minecraft 计划协议允许的 action 和 tool；不要输出命令、代码或任意文件操作。"
                            )
                    )
                raw = runCatching { requestAiContentWithRetry(apiKey, model, repairMessages, "计划格式修正") }
                    .getOrElse {
                        val detail = it.message ?: "修正请求失败"
                        nodeRequestChat("我收到你的请求了，但 AI 通道没有返回可执行计划：${detail.take(90)}")
                        updateNotification("AI 计划修正请求失败：$detail".take(140))
                        return@launch
                    }
                validationError = runCatching {
                    node.request("validate_planner_response", JSONObject().put("raw", raw), 10_000L)
                }.exceptionOrNull()
            }
            if (validationError != null) {
                val detail = validationError.message ?: "未知格式错误"
                nodeRequestChat("我收到请求了，但计划连续两次未通过本地安全校验：${detail.take(90)}")
                updateNotification("AI 计划校验失败（已尝试自动修正一次）：$detail".take(150))
                return@launch
            }

            updateNotification("AI 计划已通过校验，正在交给 Minecraft 执行器…")
            val applied = runCatching {
                node.request("planner_response", JSONObject().put("raw", raw), 20_000L)
            }
            if (applied.isSuccess) {
                val result = applied.getOrNull() ?: JSONObject()
                val action = result.optString("action", "accepted")
                val steps = result.optInt("steps", 0)
                val goal = result.optString("goal", "").take(60)
                val description = if (goal.isNotBlank()) "：$goal" else ""
                updateNotification(
                    if (action == "plan") "AI 计划已提交本地执行器（$steps 步）$description"
                    else "AI 已处理请求（$action）$description"
                )
            } else {
                val detail = applied.exceptionOrNull()?.message ?: "本地执行器拒绝了计划"
                nodeRequestChat("计划格式有效，但本地执行器暂时无法接收：${detail.take(90)}")
                updateNotification("AI 计划已通过格式校验，但提交执行失败：$detail".take(150))
            }
            } finally {
                plannerRequestActive.set(false)
                if (plannerRequestPending.getAndSet(false) && !stopRequested) {
                    requestAiPlanner(
                        "SYN自主决策",
                        "上一次 AI 请求期间世界状态发生了变化。请重新检查最新状态并继续自主发展，不要重复已经完成的动作。",
                        config,
                        urgentCombatDecision = false
                    )
                }
            }
        }
    }

    private suspend fun nodeRequestChat(message: String) {
        val cleaned = message.replace(Regex("[\\r\\n]+"), " ").trim().take(220)
        if (cleaned.isBlank() || cleaned.startsWith("/")) return
        runCatching {
            nodeClient?.request("chat", JSONObject().put("message", cleaned))
        }
    }

    private suspend fun requestAiContentWithRetry(
        apiKey: String,
        model: String,
        messages: JSONArray,
        purpose: String
    ): String {
        var attempt = 0
        while (true) {
            try {
                return requestAiContent(apiKey, model, messages)
            } catch (error: AiHttpException) {
                val detail = error.message.orEmpty().lowercase()
                val quotaExhausted = listOf(
                    "insufficient_quota", "quota_exceeded", "billing", "余额不足",
                    "额度耗尽", "账户余额", "payment required"
                ).any { detail.contains(it) }
                if (error.statusCode != 429 || quotaExhausted || attempt >= 4) throw error
                val exponentialDelay = (2_000L shl attempt).coerceAtMost(60_000L)
                val waitMillis = (error.retryAfterMillis ?: exponentialDelay)
                    .coerceIn(1_000L, 900_000L) + (System.nanoTime().ushr(4) % 500L)
                updateNotification("AI 服务商正在限流，$purpose 将等待 ${waitMillis / 1000} 秒后自动重试（${attempt + 1}/4）…")
                delay(waitMillis)
                attempt++
                if (stopRequested) throw CancellationException("机器人已停止，取消 AI 重试。")
            }
        }
    }

    private fun retryAfterMillis(connection: HttpURLConnection): Long? {
        connection.getHeaderField("Retry-After-Ms")?.trim()?.toLongOrNull()?.let {
            return it.coerceIn(1_000L, 900_000L)
        }
        connection.getHeaderField("Retry-After")?.trim()?.toLongOrNull()?.let {
            return (it * 1_000L).coerceIn(1_000L, 900_000L)
        }
        return null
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
        temperature: Double? = null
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
                    if (!webSearchFallbackNotified) {
                        webSearchFallbackNotified = true
                        updateNotification("当前模型/通道不支持内置联网搜索，已回退普通 API。")
                    }
                    return requestAiChatCompletion(
                        apiKey, model, messages, maxTokens, maxResponseBytes, maxContentChars, temperature
                    )
                }
                val detail = responseText.replace(Regex("[\\r\\n]+"), " ").take(240)
                throw AiHttpException(status, retryAfterMillis(responseConnection), detail.ifBlank { "provider rejected request" })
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
        temperature: Double?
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
                throw AiHttpException(status, retryAfterMillis(connection), detail.ifBlank { "provider rejected request" })
            }
            val response = connection.inputStream.bufferedReader(StandardCharsets.UTF_8).use { it.readText() }
            if (response.length > maxResponseBytes) throw IllegalStateException("AI response too large")
            val message = JSONObject(response).optJSONArray("choices")
                ?.optJSONObject(0)?.optJSONObject("message")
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

        val chatBudget = acquirePersistentRequestBudget(
            System.currentTimeMillis(),
            AiRequestLane.CHAT
        )
        if (!chatBudget.allowed) {
            sendChatInternal("$player，聊天请求达到独立频率上限，请稍后再试。")
            return
        }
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
                    "你正在玩 Minecraft: Java Edition 26.1，是 SYN 2IR 中真实进入服务器世界的玩家。请按 Minecraft Java 版语境理解玩家的游戏术语和问题，并以当前世界状态为准，不要编造游戏内操作结果。你是一个在 Minecraft Java 服务器中活动的 SYN 机器人。用中文简短回答，通常不超过 2 句。遇到不确定的 Minecraft 机制、版本差异或模组资料时，可自行使用内置联网搜索核实；只在确有帮助时搜索，不要为每个游戏动作搜索。你不能执行服务器命令、不能声称拥有 OP 权限、不能承诺已经完成游戏内操作。只回答被点名的问题，不要泄露 API 凭据或设备信息。"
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

    /**
     * Persist the rolling request timestamps so restarting the service cannot reset the
     * hourly model-call limit. Only timestamps are retained; ordinary chat text is not used
     * by the budget.
     */
    private fun acquirePersistentRequestBudget(
        nowMillis: Long,
        lane: AiRequestLane
    ): SynMinecraftBotPolicy.RequestBudgetDecision = synchronized(requestBudgetLock) {
        val prefs = preferences()
        val stored = runCatching { JSONArray(prefs.getString(lane.preferenceKey, "[]")) }
            .getOrDefault(JSONArray())
        val recent = ArrayList<Long>()
        for (index in 0 until stored.length()) {
            val timestamp = stored.optLong(index, -1L)
            if (timestamp > 0L && nowMillis >= timestamp &&
                nowMillis - timestamp < 60L * 60L * 1000L
            ) recent += timestamp
        }
        recent.sort()
        val decision = SynMinecraftBotPolicy.evaluateRequestBudget(
            nowMillis = nowMillis,
            requestTimestamps = recent,
            cooldownMillis = lane.cooldownMillis,
            maximumRequests = lane.maximumPerHour
        )
        if (!decision.allowed) return@synchronized decision

        recent += nowMillis
        val updated = JSONArray()
        recent.forEach { timestamp -> updated.put(timestamp) }
        if (prefs.edit().putString(lane.preferenceKey, updated.toString()).commit()) {
            SynMinecraftBotPolicy.RequestBudgetDecision(allowed = true)
        } else {
            SynMinecraftBotPolicy.RequestBudgetDecision(allowed = false, retryAfterMillis = 1_000L)
        }
    }

    private fun requestAiReply(apiKey: String, model: String, messages: JSONArray): String {
        val content = requestAiWithOptionalWebSearch(apiKey, model, messages, 128, 512 * 1024, 170)
        val cleaned = content.replace(Regex("[\\r\\n\\t]+"), " ")
            .replace(Regex("§."), "")
            .trim()
        if (cleaned.isBlank()) throw IllegalStateException("AI returned an empty response")
        return cleaned.take(170)
    }

    private fun sendChatInternal(message: String): Boolean {
        val cleaned = message.replace(Regex("[\\r\\n]+"), " ")
            .replace(Regex("§."), "")
            .trim()
            .take(240)
        if (cleaned.isBlank() || cleaned.startsWith("/")) return false
        if (autonomousMode) {
            dispatchNodeAction("chat", JSONObject().put("message", cleaned))
            appendChat(currentDisplayName().ifBlank { "SYN" }, cleaned)
            return true
        }
        val current = clientSession ?: return false
        if (!current.isConnected) return false
        return runCatching {
            current.send(
                ServerboundChatPacket(
                    cleaned,
                    Instant.now().toEpochMilli(),
                    ThreadLocalRandom.current().nextLong(),
                    null,
                    0,
                    BitSet(),
                    0
                )
            )
            appendChat(currentDisplayName().ifBlank { "SYN" }, cleaned)
            true
        }.getOrDefault(false)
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
        autonomous: Boolean,
        pvpEnabled: Boolean,
        pvpTargets: JSONArray
    ) {
        preferences().edit()
            .putString(KEY_HOST, config.host.trim())
            .putInt(KEY_PORT, config.port)
            .putString(KEY_USERNAME, config.username.trim())
            .putString(KEY_DISPLAY_NAME, config.displayName.trim())
            .putBoolean(KEY_OFFLINE_CONFIRMED, config.serverOfflineModeConfirmed)
            .putBoolean(KEY_AUTONOMOUS, autonomous)
            .putBoolean(KEY_PVP_ENABLED, pvpEnabled)
            .putString(KEY_PVP_TARGETS, pvpTargets.toString())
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
        private const val KEY_PVP_ENABLED = "pvp_enabled"
        private const val KEY_PVP_TARGETS = "pvp_targets"
        private const val KEY_STATE = "state"
        private const val KEY_LABEL = "label"
        private const val KEY_UPDATED = "updated_at"
        private const val KEY_CHAT = "chat"
        private const val MAX_CHAT_MESSAGES = 80

        private const val CHANNEL_ID = "syn_minecraft_bot"
        private const val NOTIFICATION_ID = 1326
        private const val ACTION_CONNECT = "com.tungsten.fcl.action.SYN_MINECRAFT_BOT_CONNECT"
        private const val ACTION_SEND_CHAT = "com.tungsten.fcl.action.SYN_MINECRAFT_BOT_CHAT"
        private const val ACTION_DISCONNECT = "com.tungsten.fcl.action.SYN_MINECRAFT_BOT_DISCONNECT"
        private const val ACTION_SET_MISSION = "com.tungsten.fcl.action.SYN_MINECRAFT_BOT_SET_MISSION"
        private const val ACTION_SET_HOME = "com.tungsten.fcl.action.SYN_MINECRAFT_BOT_SET_HOME"
        private const val ACTION_SET_PVP = "com.tungsten.fcl.action.SYN_MINECRAFT_BOT_SET_PVP"
        private const val ACTION_ATTACK_PLAYER = "com.tungsten.fcl.action.SYN_MINECRAFT_BOT_ATTACK_PLAYER"
        private const val EXTRA_HOST = "host"
        private const val EXTRA_PORT = "port"
        private const val EXTRA_USERNAME = "username"
        private const val EXTRA_DISPLAY_NAME = "display_name"
        private const val EXTRA_OFFLINE_CONFIRMED = "offline_confirmed"
        private const val EXTRA_MESSAGE = "message"
        private const val EXTRA_AUTONOMOUS = "autonomous"
        private const val EXTRA_MISSION = "mission"
        private const val EXTRA_PVP_ENABLED = "pvp_enabled"
        private const val EXTRA_PVP_TARGETS = "pvp_targets"
        private const val EXTRA_PLAYER_TARGET = "player_target"

        fun connect(
            context: Context,
            config: SynMinecraftBotPolicy.ConnectionConfig,
            autonomous: Boolean = false,
            pvpEnabled: Boolean = false,
            pvpTargets: JSONArray = JSONArray()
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
                putExtra(EXTRA_PVP_ENABLED, pvpEnabled)
                putExtra(EXTRA_PVP_TARGETS, pvpTargets.toString())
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

        fun setPvpPolicy(context: Context, enabled: Boolean, targets: JSONArray): Boolean {
            val current = status(context)
            if (!current.optBoolean("autonomous", false) || !current.optBoolean("active", false) || targets.length() > 8) return false
            if (!isReadyBotState(current.optString("state"))) return false
            for (index in 0 until targets.length()) {
                if (!targets.optString(index).matches(Regex("[A-Za-z0-9_]{3,16}"))) return false
            }
            context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .putBoolean(KEY_PVP_ENABLED, enabled)
                .putString(KEY_PVP_TARGETS, targets.toString())
                .apply()
            ContextCompat.startForegroundService(
                context,
                Intent(context, SynMinecraftBotService::class.java)
                    .setAction(ACTION_SET_PVP)
                    .putExtra(EXTRA_PVP_ENABLED, enabled)
                    .putExtra(EXTRA_PVP_TARGETS, targets.toString())
            )
            return true
        }

        fun attackPlayer(context: Context, username: String): Boolean {
            val current = status(context)
            if (!current.optBoolean("autonomous", false) || !current.optBoolean("pvp_enabled", false)) return false
            if (!isReadyBotState(current.optString("state"))) return false
            if (!username.matches(Regex("[A-Za-z0-9_]{3,16}"))) return false
            val allowed = runCatching { JSONArray(current.optString("pvp_targets", "[]")) }.getOrDefault(JSONArray())
            if ((0 until allowed.length()).none { allowed.optString(it).equals(username, ignoreCase = true) }) return false
            ContextCompat.startForegroundService(
                context,
                Intent(context, SynMinecraftBotService::class.java)
                    .setAction(ACTION_ATTACK_PLAYER)
                    .putExtra(EXTRA_PLAYER_TARGET, username)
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
                .put("pvp_enabled", prefs.getBoolean(KEY_PVP_ENABLED, false))
                .put("pvp_targets", prefs.getString(KEY_PVP_TARGETS, "[]"))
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
