package com.tungsten.fcl.activity

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SynPermanentDeletePolicyTest {
    private fun allowed(
        permissionEnabled: Boolean = true,
        gameRunning: Boolean = false,
        fileWasScanned: Boolean = true,
        regularFile: Boolean = true,
        recognizedModJar: Boolean = true,
        inModsDirectory: Boolean = true,
        readable: Boolean = true,
        writable: Boolean = true
    ) = SynPermanentDeletePolicy.rejection(
        permissionEnabled,
        gameRunning,
        fileWasScanned,
        regularFile,
        recognizedModJar,
        inModsDirectory,
        readable,
        writable
    )

    @Test
    fun permanentDeleteRequiresItsOwnPermission() {
        assertEquals("永久删除权限未开启。", allowed(permissionEnabled = false))
    }

    @Test
    fun refusesMutationWhileMinecraftIsRunning() {
        assertEquals("Minecraft 游戏会话仍在运行，拒绝永久删除。", allowed(gameRunning = true))
    }

    @Test
    fun targetMustBeARealScannedRegularModJarInModsDirectory() {
        assertEquals("目标不是本机已扫描的模组文件。", allowed(fileWasScanned = false))
        assertEquals("目标不是普通文件。", allowed(regularFile = false))
        assertEquals("仅允许永久删除 JAR 模组文件。", allowed(recognizedModJar = false))
        assertEquals("目标不在已扫描的 mods 目录中。", allowed(inModsDirectory = false))
    }

    @Test
    fun targetMustBeReadableAndWritable() {
        assertEquals("当前没有该文件的读写权限。", allowed(readable = false))
        assertEquals("当前没有该文件的读写权限。", allowed(writable = false))
    }

    @Test
    fun acceptsOnlyTheExplicitConfirmationPhrase() {
        assertTrue(SynPermanentDeletePolicy.acceptsConfirmation("永久删除"))
        assertTrue(SynPermanentDeletePolicy.acceptsConfirmation("  永久删除  "))
        assertFalse(SynPermanentDeletePolicy.acceptsConfirmation("删除"))
        assertFalse(SynPermanentDeletePolicy.acceptsConfirmation("永久 删除"))
        assertFalse(SynPermanentDeletePolicy.acceptsConfirmation("PERMANENT DELETE"))
    }

    @Test
    fun allowsOnlyWhenEveryGuardIsSatisfied() {
        assertNull(allowed())
    }
}
