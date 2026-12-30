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
internal object SynMinecraftBotPolicy {
    data class ConnectionConfig(
        val host: String,
        val port: Int,
        val username: String,
        val displayName: String = "",
        val serverOfflineModeConfirmed: Boolean
    )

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
     * Only explicitly addressed messages may trigger a model request. Ordinary public chat
     * stays local and is never forwarded to the API.
     */
    fun extractAddressedPrompt(username: String, displayName: String, message: String): String? {
        val text = message.trim()
        if (text.startsWith("!syn ask ", ignoreCase = true)) {
            return text.substring("!syn ask ".length).trim().takeIf { it.isNotBlank() }
        }
        val names = listOf(username, displayName)
            .map { it.trim() }
            .filter { it.isNotEmpty() }
            .distinct()
        for (name in names) {
            val prefix = "@$name"
            if (text.startsWith(prefix, ignoreCase = true)) {
                val boundary = text.getOrNull(prefix.length)
                if (boundary != null && boundary !in charArrayOf(' ', '，', ',', ':', '：', '、')) continue
                val remainder = text.substring(prefix.length).trimStart(' ', '，', ',', ':', '：', '、')
                return remainder.takeIf { it.isNotBlank() }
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
