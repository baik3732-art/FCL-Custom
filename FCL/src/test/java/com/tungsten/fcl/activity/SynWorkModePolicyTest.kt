package com.tungsten.fcl.activity

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SynWorkModePolicyTest {
    @Test
    fun allAutomaticActionsAreDeniedByDefault() {
        val grant = SynWorkModePolicy.Grant()
        SynWorkModePolicy.Action.values().forEach { action ->
            assertFalse("$action must be denied by default", SynWorkModePolicy.allows(grant, action))
        }
    }

    @Test
    fun eachActionRequiresItsOwnExplicitGrant() {
        val grant = SynWorkModePolicy.Grant(
            autoDownloads = true,
            modManagement = true,
            modArchiveEditing = true,
            recoverableDelete = false,
            permanentDelete = false,
            launchSettings = false,
            launchTest = true
        )
        assertTrue(SynWorkModePolicy.allows(grant, SynWorkModePolicy.Action.DOWNLOAD))
        assertTrue(SynWorkModePolicy.allows(grant, SynWorkModePolicy.Action.MOD_MANAGEMENT))
        assertTrue(SynWorkModePolicy.allows(grant, SynWorkModePolicy.Action.MOD_ARCHIVE_EDIT))
        assertFalse(SynWorkModePolicy.allows(grant, SynWorkModePolicy.Action.RECOVERABLE_DELETE))
        assertFalse(SynWorkModePolicy.allows(grant, SynWorkModePolicy.Action.PERMANENT_DELETE))
        assertFalse(SynWorkModePolicy.allows(grant, SynWorkModePolicy.Action.LAUNCH_SETTINGS))
        assertTrue(SynWorkModePolicy.allows(grant, SynWorkModePolicy.Action.LAUNCH_TEST))
    }

    @Test
    fun grantingPermanentDeleteDoesNotGrantOtherCapabilities() {
        val grant = SynWorkModePolicy.Grant(permanentDelete = true)
        assertTrue(SynWorkModePolicy.allows(grant, SynWorkModePolicy.Action.PERMANENT_DELETE))
        assertFalse(SynWorkModePolicy.allows(grant, SynWorkModePolicy.Action.RECOVERABLE_DELETE))
        assertFalse(SynWorkModePolicy.allows(grant, SynWorkModePolicy.Action.MOD_MANAGEMENT))
        assertFalse(SynWorkModePolicy.allows(grant, SynWorkModePolicy.Action.MOD_ARCHIVE_EDIT))
    }

    @Test
    fun workModeCanGrantModArchiveEditingWithoutGrantingOtherModOperations() {
        val grant = SynWorkModePolicy.Grant(modArchiveEditing = true)
        assertTrue(SynWorkModePolicy.allows(grant, SynWorkModePolicy.Action.MOD_ARCHIVE_EDIT))
        assertFalse(SynWorkModePolicy.allows(grant, SynWorkModePolicy.Action.MOD_MANAGEMENT))
        assertFalse(SynWorkModePolicy.allows(grant, SynWorkModePolicy.Action.RECOVERABLE_DELETE))
        assertFalse(SynWorkModePolicy.allows(grant, SynWorkModePolicy.Action.PERMANENT_DELETE))
    }

    @Test
    fun continuousExecutionPresetAllowsRoutineActionsButNotHighRiskActions() {
        val grant = SynWorkModePolicy.continuousExecutionGrant(allowRecoverableDelete = false)
        assertTrue(SynWorkModePolicy.allows(grant, SynWorkModePolicy.Action.DOWNLOAD))
        assertTrue(SynWorkModePolicy.allows(grant, SynWorkModePolicy.Action.MOD_MANAGEMENT))
        assertTrue(SynWorkModePolicy.allows(grant, SynWorkModePolicy.Action.MOD_ARCHIVE_EDIT))
        assertFalse(SynWorkModePolicy.allows(grant, SynWorkModePolicy.Action.RECOVERABLE_DELETE))
        assertFalse(SynWorkModePolicy.allows(grant, SynWorkModePolicy.Action.PERMANENT_DELETE))
        assertFalse(SynWorkModePolicy.allows(grant, SynWorkModePolicy.Action.LAUNCH_SETTINGS))
        assertFalse(SynWorkModePolicy.allows(grant, SynWorkModePolicy.Action.LAUNCH_TEST))
    }

    @Test
    fun continuousExecutionCanIncludeRecoverableDeleteOnlyWhenBasePermissionIsGranted() {
        val grant = SynWorkModePolicy.continuousExecutionGrant(allowRecoverableDelete = true)
        assertTrue(SynWorkModePolicy.allows(grant, SynWorkModePolicy.Action.RECOVERABLE_DELETE))
        assertFalse(SynWorkModePolicy.allows(grant, SynWorkModePolicy.Action.PERMANENT_DELETE))
    }
}
