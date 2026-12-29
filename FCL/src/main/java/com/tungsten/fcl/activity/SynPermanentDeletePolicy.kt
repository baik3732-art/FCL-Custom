package com.tungsten.fcl.activity

/**
 * Pure policy checks for irreversible mod deletion.
 *
 * This class never performs filesystem operations. The caller must additionally
 * validate the scanned file identity, current permissions, path and file hash.
 */
internal object SynPermanentDeletePolicy {
    // Retained for the separate per-batch confirmation used by ordinary mode.
    fun acceptsConfirmation(input: String): Boolean =
        input.trim() == "永久删除"

    fun rejection(
        permissionEnabled: Boolean,
        gameRunning: Boolean,
        fileWasScanned: Boolean,
        regularFile: Boolean,
        recognizedModJar: Boolean,
        inModsDirectory: Boolean,
        readable: Boolean,
        writable: Boolean
    ): String? = when {
        !permissionEnabled -> "永久删除权限未开启。"
        gameRunning -> "Minecraft 游戏会话仍在运行，拒绝永久删除。"
        !fileWasScanned -> "目标不是本机已扫描的模组文件。"
        !regularFile -> "目标不是普通文件。"
        !recognizedModJar -> "仅允许永久删除 JAR 模组文件。"
        !inModsDirectory -> "目标不在已扫描的 mods 目录中。"
        !readable || !writable -> "当前没有该文件的读写权限。"
        else -> null
    }
}
