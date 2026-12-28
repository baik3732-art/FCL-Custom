package com.tungsten.fcl.game

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SynDiagnosticLaunchTestPolicyTest {
    @Test
    fun normalJvmExitIsReportedAsSuccess() {
        val result = SynDiagnosticLaunchTestPolicy.exitStage(0)
        assertEquals("diagnostic_game_vm_exit_code_0", result)
        assertTrue(SynDiagnosticLaunchTestPolicy.isGameJvmExit(result))
        assertTrue(SynDiagnosticLaunchTestPolicy.isSuccessfulExit(result))
    }

    @Test
    fun nonzeroJvmExitIsReportedAsFailure() {
        val result = SynDiagnosticLaunchTestPolicy.exitStage(1)
        assertTrue(SynDiagnosticLaunchTestPolicy.isGameJvmExit(result))
        assertFalse(SynDiagnosticLaunchTestPolicy.isSuccessfulExit(result))
    }

    @Test
    fun unrelatedLifecycleEventsAreNotGameExitResults() {
        assertFalse(SynDiagnosticLaunchTestPolicy.isGameJvmExit("game_session_ended"))
        assertFalse(SynDiagnosticLaunchTestPolicy.isGameJvmExit("diagnostic_game_vm_exit_code_unknown"))
        assertFalse(SynDiagnosticLaunchTestPolicy.isSuccessfulExit(null))
    }
}
