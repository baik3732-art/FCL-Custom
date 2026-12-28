package com.tungsten.fcl.game

/**
 * Stable outcome names for a real Minecraft JVM exit during a SYN diagnostic launch test.
 * Kept pure so success/failure mapping can be regression-tested without Android runtime state.
 */
object SynDiagnosticLaunchTestPolicy {
    private const val EXIT_STAGE_PREFIX = "diagnostic_game_vm_exit_code_"

    @JvmStatic
    fun exitStage(exitCode: Int): String = EXIT_STAGE_PREFIX + exitCode

    @JvmStatic
    fun isGameJvmExit(stage: String?): Boolean {
        if (stage == null || !stage.startsWith(EXIT_STAGE_PREFIX)) return false
        return stage.removePrefix(EXIT_STAGE_PREFIX).toIntOrNull() != null
    }

    @JvmStatic
    fun isSuccessfulExit(stage: String?): Boolean =
        stage == exitStage(0)
}
