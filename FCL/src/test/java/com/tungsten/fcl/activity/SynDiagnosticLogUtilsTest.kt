package com.tungsten.fcl.activity

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SynDiagnosticLogUtilsTest {
    @Test
    fun selectsMinecraftLatestAndRotatedLogs() {
        assertTrue(SynDiagnosticLogUtils.isCandidate("logs/latest.log"))
        assertTrue(SynDiagnosticLogUtils.isCandidate("log/latest_game.log"))
        assertTrue(SynDiagnosticLogUtils.isCandidate("latest.log.gz"))
        assertTrue(SynDiagnosticLogUtils.isCandidate(".minecraft/logs/2026-12-27-1.log.gz"))
        assertTrue(SynDiagnosticLogUtils.isCandidate("instances/Test/logs/debug.log"))
    }

    @Test
    fun selectsCrashReportsAndJvmFatalLogs() {
        assertTrue(SynDiagnosticLogUtils.isCandidate("crash-reports/crash-2026-12-27-client.txt"))
        assertTrue(SynDiagnosticLogUtils.isCandidate("versions/1.21/hs_err_pid1234.log"))
        assertTrue(SynDiagnosticLogUtils.isCandidate("launcher/fcl_launcher_log.txt"))
    }

    @Test
    fun ignoresUnrelatedFilesAndModArchives() {
        assertFalse(SynDiagnosticLogUtils.isCandidate("mods/example-mod.jar"))
        assertFalse(SynDiagnosticLogUtils.isCandidate("saves/world/level.dat"))
        assertFalse(SynDiagnosticLogUtils.isCandidate("config/mod-config.json"))
        assertFalse(SynDiagnosticLogUtils.isCandidate("screenshots/latest.png"))
    }

    @Test
    fun prioritizesLatestLogAndCrashReports() {
        assertTrue(
            SynDiagnosticLogUtils.priority("crash-reports/crash-client.txt") >
                SynDiagnosticLogUtils.priority("logs/debug.log")
        )
        assertTrue(
            SynDiagnosticLogUtils.priority("logs/latest.log") >
                SynDiagnosticLogUtils.priority("logs/debug.log")
        )
    }

    @Test
    fun redactsCredentialsAndAbsoluteDevicePaths() {
        val input = """Authorization: Bearer abc.def.ghi
api_key="sk-secret-value"
refresh_token: refresh-secret
clientToken=client-secret-value
password=super-secret
Path=/storage/emulated/0/FCL/.minecraft/logs/latest.log
Account=user@example.com"""
        val redacted = SynDiagnosticLogUtils.redact(input)
        assertFalse(redacted.contains("abc.def.ghi"))
        assertFalse(redacted.contains("sk-secret-value"))
        assertFalse(redacted.contains("refresh-secret"))
        assertFalse(redacted.contains("client-secret-value"))
        assertFalse(redacted.contains("super-secret"))
        assertFalse(redacted.contains("/storage/emulated/0"))
        assertFalse(redacted.contains("user@example.com"))
        assertTrue(redacted.contains("[REDACTED]"))
        assertTrue(redacted.contains("[LOCAL_PATH]"))
    }

    @Test
    fun keepsOnlyTailWhenEvidenceIsLarge() {
        assertEquals("[已省略前文，仅保留末尾内容]\n4567890", SynDiagnosticLogUtils.keepTail("123456789012345678901234567890", 23))
    }
}
