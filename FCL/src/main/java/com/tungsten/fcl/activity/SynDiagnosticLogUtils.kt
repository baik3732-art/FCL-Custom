package com.tungsten.fcl.activity

import java.util.Locale

/**
 * Pure helpers for locating useful crash/launcher logs and removing common credentials
 * before diagnostic text is sent to the configured model.
 */
internal object SynDiagnosticLogUtils {
    private val secretAssignment = Regex(
        """(?i)((?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?(?:secret|token)|xbox[_-]?token|microsoft[_-]?token|oauth[_-]?token|password|passwd|cookie|session[_-]?id|authorization)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)"""
    )
    private val authorizationBearer = Regex(
        """(?i)(authorization\s*[:=]\s*bearer\s+)[^\s"'<>]+"""
    )
    private val bearerToken = Regex(
        """(?i)\bBearer\s+[A-Za-z0-9._~+/-]+=*"""
    )
    private val emailAddress = Regex(
        """(?i)\\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\\.[A-Z]{2,}\\b"""
    )
    private val localAbsolutePath = Regex(
        """(?i)(?:/storage/emulated/\d+/|/sdcard/|/data/user/\d+/|/data/data/)[^\s"'<>]+"""
    )

    fun isCandidate(relativePath: String): Boolean {
        val normalized = relativePath.replace('\\', '/').lowercase(Locale.ROOT)
        val parts = normalized.split('/')
        val name = parts.lastOrNull().orEmpty()
        val inLogsDirectory = parts.dropLast(1).any { it == "logs" || it == "log" }
        val inCrashDirectory = parts.dropLast(1).any {
            it == "crash-reports" || it == "crashreports" || it == "crashes"
        }
        val isLogFile = name.endsWith(".log") || name.endsWith(".log.gz")
        val isCrashFile = name.startsWith("crash-") &&
            (name.endsWith(".txt") || name.endsWith(".log") || name.endsWith(".log.gz"))
        return (name == "latest.log" || name == "latest.log.gz") ||
            (inLogsDirectory && isLogFile) ||
            (inCrashDirectory && (isCrashFile || name.endsWith(".txt") || isLogFile)) ||
            (name.startsWith("hs_err_pid") && isLogFile) ||
            ((name.startsWith("fcl") || name.startsWith("launcher")) &&
                (isLogFile || name.endsWith(".txt")))
    }

    fun priority(relativePath: String): Int {
        val name = relativePath.substringAfterLast('/').lowercase(Locale.ROOT)
        val normalized = relativePath.lowercase(Locale.ROOT)
        return when {
            name == "latest.log" || name == "latest.log.gz" -> 120
            name.startsWith("crash-") || normalized.contains("crash-reports") ||
                normalized.contains("crashreports") -> 110
            name.startsWith("hs_err_pid") -> 105
            name.startsWith("fcl") || name.startsWith("launcher") -> 90
            else -> 70
        }
    }

    fun redact(input: String): String {
        var value = input
        value = authorizationBearer.replace(value) { it.groupValues[1] + "[REDACTED]" }
        value = bearerToken.replace(value, "Bearer [REDACTED]")
        value = secretAssignment.replace(value) { it.groupValues[1] + "[REDACTED]" }
        value = emailAddress.replace(value, "[EMAIL]")
        value = localAbsolutePath.replace(value, "[LOCAL_PATH]")
        return value
    }

    fun keepTail(input: String, maximumCharacters: Int): String {
        if (maximumCharacters <= 0) return ""
        if (input.length <= maximumCharacters) return input
        val marker = "[已省略前文，仅保留末尾内容]\n"
        if (maximumCharacters <= marker.length) return input.takeLast(maximumCharacters)
        return marker + input.takeLast(maximumCharacters - marker.length)
    }
}
