package com.tungsten.fcl.activity

/**
 * Explicit pre-authorized capabilities for SYN Work Mode.
 *
 * Grants are captured when a task starts. A task can only auto-execute actions covered by
 * that snapshot; missing grants result in a skipped action, never an in-task permission prompt.
 */
internal object SynWorkModePolicy {
    data class Grant(
        val autoDownloads: Boolean = false,
        val modManagement: Boolean = false,
        val modArchiveEditing: Boolean = false,
        val recoverableDelete: Boolean = false,
        val permanentDelete: Boolean = false,
        val launchSettings: Boolean = false,
        val launchTest: Boolean = false
    )

    enum class Action {
        DOWNLOAD,
        MOD_MANAGEMENT,
        MOD_ARCHIVE_EDIT,
        RECOVERABLE_DELETE,
        PERMANENT_DELETE,
        LAUNCH_SETTINGS,
        LAUNCH_TEST
    }

    fun allows(grant: Grant, action: Action): Boolean = when (action) {
        Action.DOWNLOAD -> grant.autoDownloads
        Action.MOD_MANAGEMENT -> grant.modManagement
        Action.MOD_ARCHIVE_EDIT -> grant.modArchiveEditing
        Action.RECOVERABLE_DELETE -> grant.recoverableDelete
        Action.PERMANENT_DELETE -> grant.permanentDelete
        Action.LAUNCH_SETTINGS -> grant.launchSettings
        Action.LAUNCH_TEST -> grant.launchTest
    }

    /**
     * One-switch preset for ordinary continuous execution. It covers routine, bounded actions
     * only; irreversible deletion and actions that launch or reconfigure the game stay excluded.
     */
    fun continuousExecutionGrant(
        allowRecoverableDelete: Boolean,
        allowModArchiveEditing: Boolean = true
    ): Grant = Grant(
        autoDownloads = true,
        modManagement = true,
        modArchiveEditing = allowModArchiveEditing,
        recoverableDelete = allowRecoverableDelete,
        permanentDelete = false,
        launchSettings = false,
        launchTest = false
    )
}
