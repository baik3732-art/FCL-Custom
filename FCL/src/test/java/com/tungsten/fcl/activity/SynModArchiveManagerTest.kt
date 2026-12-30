package com.tungsten.fcl.activity

import java.io.File
import java.security.MessageDigest
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SynModArchiveManagerTest {
    @Test
    fun editCreatesVerifiedBackupAndRestoreReturnsTheOriginalJar() {
        val root = createTempDirectory()
        val mods = File(root, "instance/mods")
        assertTrue(mods.mkdirs())
        val jar = File(mods, "example.jar")
        createArchive(jar, "{\"old\":\"value\"}")

        val manager = SynModArchiveManager(File(root, "app-private"))
        val before = sha256(jar)
        val edited = manager.applyEdit(
            source = jar,
            expectedCanonicalPath = jar.canonicalPath,
            expectedSha256 = before,
            entryPath = "assets/example/lang/en_us.json",
            replacementText = "{\"new\":\"value\"}",
            reason = "Regression test",
            isGameRunning = { false }
        )

        assertTrue(edited.toString(), edited.optBoolean("ok"))
        assertTrue(edited.optBoolean("backup_verified"))
        assertEquals("{\"new\":\"value\"}", SynModArchiveEditor.readTextEntry(jar, "assets/example/lang/en_us.json"))
        val backupId = edited.getString("backup_id")
        assertEquals(1, manager.listBackups().getJSONArray("backups").length())

        val restored = manager.restoreBackup(backupId, isGameRunning = { false })
        assertTrue(restored.toString(), restored.optBoolean("ok"))
        assertEquals(before, sha256(jar))
        assertEquals("{\"old\":\"value\"}", SynModArchiveEditor.readTextEntry(jar, "assets/example/lang/en_us.json"))
        assertEquals(0, manager.listBackups().getJSONArray("backups").length())
        root.deleteRecursively()
    }

    @Test
    fun backsUpAndRestoresSeveralEntriesAsOneJarOperation() {
        val root = createTempDirectory()
        val mods = File(root, "instance/mods")
        assertTrue(mods.mkdirs())
        val jar = File(mods, "example.jar")
        ZipOutputStream(jar.outputStream().buffered()).use { zip ->
            zip.putNextEntry(ZipEntry("assets/example/lang/en_us.json"))
            zip.write("{\"old\":\"value\"}".toByteArray(Charsets.UTF_8))
            zip.closeEntry()
            zip.putNextEntry(ZipEntry("data/example/recipes/test.json"))
            zip.write("{\"type\":\"old\"}".toByteArray(Charsets.UTF_8))
            zip.closeEntry()
        }

        val manager = SynModArchiveManager(File(root, "app-private"))
        val originalHash = sha256(jar)
        val edited = manager.applyEdits(
            source = jar,
            expectedCanonicalPath = jar.canonicalPath,
            expectedSha256 = originalHash,
            replacements = linkedMapOf(
                "assets/example/lang/en_us.json" to "{\"new\":\"value\"}",
                "data/example/recipes/test.json" to "{\"type\":\"new\"}"
            ),
            reason = "Batch resource edit",
            isGameRunning = { false }
        )
        assertTrue(edited.toString(), edited.optBoolean("ok"))
        assertEquals(2, edited.getJSONArray("entry_paths").length())
        val backupId = edited.getString("backup_id")
        assertEquals("{\"new\":\"value\"}", SynModArchiveEditor.readTextEntry(jar, "assets/example/lang/en_us.json"))
        assertEquals("{\"type\":\"new\"}", SynModArchiveEditor.readTextEntry(jar, "data/example/recipes/test.json"))

        val restored = manager.restoreBackup(backupId, isGameRunning = { false })
        assertTrue(restored.toString(), restored.optBoolean("ok"))
        assertEquals(originalHash, sha256(jar))
        root.deleteRecursively()
    }

    @Test
    fun refusesAStaleArchiveAndLeavesItUntouched() {
        val root = createTempDirectory()
        val mods = File(root, "instance/mods")
        assertTrue(mods.mkdirs())
        val jar = File(mods, "example.jar")
        createArchive(jar, "{\"old\":\"value\"}")
        val manager = SynModArchiveManager(File(root, "app-private"))
        val stale = sha256(jar)
        jar.appendBytes(byteArrayOf(1, 2, 3))
        val current = sha256(jar)

        val result = manager.applyEdit(
            source = jar,
            expectedCanonicalPath = jar.canonicalPath,
            expectedSha256 = stale,
            entryPath = "assets/example/lang/en_us.json",
            replacementText = "{\"new\":\"value\"}",
            reason = "Stale snapshot",
            isGameRunning = { false }
        )

        assertFalse(result.optBoolean("ok"))
        assertEquals(current, sha256(jar))
        root.deleteRecursively()
    }

    @Test
    fun rejectsEditsWhileTheGameIsRunning() {
        val root = createTempDirectory()
        val mods = File(root, "instance/mods")
        assertTrue(mods.mkdirs())
        val jar = File(mods, "example.jar")
        createArchive(jar, "{}")
        val result = SynModArchiveManager(File(root, "app-private")).applyEdit(
            jar, jar.canonicalPath, sha256(jar),
            "assets/example/lang/en_us.json", "{}", "test", { true }
        )
        assertFalse(result.optBoolean("ok"))
        root.deleteRecursively()
    }

    private fun createTempDirectory(): File {
        val directory = File.createTempFile("syn-mod-manager", "test")
        assertTrue(directory.delete())
        assertTrue(directory.mkdir())
        return directory
    }

    private fun createArchive(file: File, content: String) {
        ZipOutputStream(file.outputStream().buffered()).use { zip ->
            zip.putNextEntry(ZipEntry("assets/example/lang/en_us.json"))
            zip.write(content.toByteArray(Charsets.UTF_8))
            zip.closeEntry()
        }
    }

    private fun sha256(file: File): String {
        val digest = MessageDigest.getInstance("SHA-256")
        file.inputStream().buffered().use { input ->
            val buffer = ByteArray(8192)
            while (true) {
                val count = input.read(buffer)
                if (count < 0) break
                digest.update(buffer, 0, count)
            }
        }
        return digest.digest().joinToString("") { "%02x".format(it) }
    }
}
