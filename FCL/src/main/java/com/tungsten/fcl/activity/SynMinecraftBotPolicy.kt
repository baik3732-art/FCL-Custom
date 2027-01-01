package com.tungsten.fcl.activity

import java.net.IDN
import java.util.ArrayDeque

/**
 * Local validation and quota policy for the SYN Work Mode Minecraft server bot.
 *
 * This policy deliberately supports offline authentication only when the user explicitly
 * confirms that the target server is configured with online-mode=false. It never treats
 * an offline username as a way to bypass online authentication.
 */
object SynMinecraftBotPolicy {
    data class ConnectionConfig(
        val host: String,
        val port: Int,
        val username: String,
        val displayName: String = "",
        val serverOfflineModeConfirmed: Boolean
    )

    private val liveBotStates = setOf(
        "connected", "idle", "mining", "collecting_ore", "searching_ore", "prospecting",
        "defending", "retreating", "following", "returning_home", "returning_home_inventory",
        "returning_home_low_health", "at_home", "needs_food", "inventory_full",
        "inventory_full_no_home", "low_health_no_home", "waiting_for_storage",
        "pvp_engaged", "survival", "waiting_for_targets",
        "hunting_resource", "waiting_for_hunt_target"
    )

    /** Live states are still connected and must accept new missions/home commands. */
    fun isReadyBotState(state: String): Boolean = state in liveBotStates

    fun validate(config: ConnectionConfig): String? {
        val host = config.host.trim()
        if (!isValidHost(host)) return "服务器地址无效：请填写域名、IPv4 或 IPv6 地址，不要填写协议头或路径。"
        if (config.port !in 1..65535) return "端口必须在 1 到 65535 之间。"
        if (!config.username.matches(Regex("[A-Za-z0-9_]{3,16}"))) {
            return "离线账户名必须为 3–16 位英文字母、数字或下划线。"
        }
        if (!config.serverOfflineModeConfirmed) {
            return "尚未确认服务器使用 offline-mode。离线账户只适用于服务器管理员明确配置 online-mode=false 的服务器。"
        }
        if (config.displayName.isNotBlank() && !isValidDisplayName(config.displayName)) {
            return "显示昵称需为 1–24 个字符，且不能包含换行或控制字符。"
        }
        return null
    }

    fun isValidHost(host: String): Boolean {
        if (host.isBlank() || host.length > 253) return false
        if (host.any { it.isWhitespace() || it in "/\\@?#" } || host.contains("://")) return false

        val candidate = if (host.startsWith("[") && host.endsWith("]")) {
            host.substring(1, host.length - 1)
        } else host

        if (candidate.contains(':')) {
            return candidate.count { it == ':' } >= 2 &&
                candidate.matches(Regex("[0-9A-Fa-f:.]+"))
        }

        return runCatching {
            val ascii = IDN.toASCII(candidate, IDN.USE_STD3_ASCII_RULES)
            ascii.length <= 253 && ascii.split('.').all { label ->
                label.isNotEmpty() && label.length <= 63 &&
                    label.first() != '-' && label.last() != '-' &&
                    label.matches(Regex("[A-Za-z0-9-]+"))
            }
        }.getOrDefault(false)
    }

    fun isValidDisplayName(value: String): Boolean {
        val trimmed = value.trim()
        if (trimmed.isEmpty() || trimmed.codePointCount(0, trimmed.length) > 24) return false
        return trimmed.codePoints().noneMatch { Character.isISOControl(it) || it == 0xA7 }
    }

    /**
     * A direct call is recognized when the bot's name appears at the start of a
     * line or after chat punctuation/spacing. @ remains optional for compatibility.
     * Incidental mentions inside ordinary words or sentences are ignored.
     */
    fun extractAddressedPrompt(username: String, displayName: String, message: String): String? {
        val text = message.trim()
        val askPrefix = Regex("^!syn\\s+ask\\s+", RegexOption.IGNORE_CASE)
        if (askPrefix.containsMatchIn(text)) {
            return askPrefix.replaceFirst(text, "").trim().takeIf { it.isNotBlank() }
        }
        val names = listOf(displayName, username)
            .map { it.trim() }
            .filter { it.isNotEmpty() }
            .distinct()
            .sortedByDescending { it.length }
        val separators = charArrayOf(' ', '\t', '，', ',', ':', '：', '、', '。', '！', '？', '!', '?', ';', '；', '@')
        val naturalContinuation = "你我他在干吗嘛呢会能可怎为帮请去来回看听跟挖打做找吃拿给问说有没想要别快这那"
        for (name in names) {
            var searchFrom = 0
            while (searchFrom < text.length) {
                val index = text.indexOf(name, searchFrom, ignoreCase = true)
                if (index < 0) break
                val before = text.getOrNull(index - 1)
                val boundary = text.getOrNull(index + name.length)
                val startsCall = index == 0 || before != null && (before.isWhitespace() || before in separators)
                val endsCall = boundary == null || boundary.isWhitespace() || boundary in separators || boundary in naturalContinuation
                if (startsCall && endsCall) {
                    val removeStart = if (before == '@') index - 1 else index
                    val combined = text.substring(0, removeStart) + text.substring(index + name.length)
                    val remainder = combined.trimStart(*separators).trim()
                    return remainder.takeIf { it.isNotBlank() } ?: "有人呼唤了我的名字，请自然回应。"
                }
                searchFrom = index + name.length.coerceAtLeast(1)
            }
        }
        return null
    }
    fun isLocalCommand(message: String): Boolean {
        val normalized = message.trim().lowercase()
        return normalized == "!syn help" ||
            normalized == "!syn status" ||
            normalized.startsWith("!syn name ")
    }

    data class RequestBudgetDecision(val allowed: Boolean, val retryAfterMillis: Long = 0L)

    /**
     * Evaluate a persisted rolling-window request budget and return the exact delay
     * until both the cooldown and hourly window permit another request.
     */
    fun evaluateRequestBudget(
        nowMillis: Long,
        requestTimestamps: List<Long>,
        cooldownMillis: Long,
        maximumRequests: Int,
        windowMillis: Long = 60L * 60L * 1000L
    ): RequestBudgetDecision {
        require(cooldownMillis >= 0L && maximumRequests > 0 && windowMillis > 0L)
        val recent = requestTimestamps.asSequence()
            .filter { it > 0L && it <= nowMillis && nowMillis - it < windowMillis }
            .sorted()
            .toList()
        val cooldownWait = recent.lastOrNull()?.let {
            (cooldownMillis - (nowMillis - it)).coerceAtLeast(0L)
        } ?: 0L
        val windowWait = if (recent.size >= maximumRequests) {
            (recent.first() + windowMillis - nowMillis).coerceAtLeast(1L)
        } else 0L
        val retryAfter = maxOf(cooldownWait, windowWait)
        return if (retryAfter > 0L) {
            RequestBudgetDecision(allowed = false, retryAfterMillis = retryAfter)
        } else {
            RequestBudgetDecision(allowed = true)
        }
    }

    /** In-memory rolling budget. It does not persist timestamps or disclose chat history. */
    class RequestBudget(
        private val cooldownMillis: Long = 5_000L,
        private val maximumPerHour: Int = 24
    ) {
        private val requestTimes = ArrayDeque<Long>()

        @Synchronized
        fun tryAcquire(nowMillis: Long): Boolean {
            while (requestTimes.isNotEmpty() && nowMillis - requestTimes.first() >= 60L * 60L * 1000L) {
                requestTimes.removeFirst()
            }
            if (requestTimes.isNotEmpty() && nowMillis - requestTimes.last() < cooldownMillis) return false
            if (requestTimes.size >= maximumPerHour) return false
            requestTimes.addLast(nowMillis)
            return true
        }
    }
}
