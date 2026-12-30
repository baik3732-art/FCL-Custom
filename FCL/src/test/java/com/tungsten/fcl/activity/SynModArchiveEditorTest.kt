package com.tungsten.fcl.activity

import java.io.File
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class SynModArchiveEditorTest {
    @Test
    fun allowsOnlyBoundedTextResourceLocations() {
        assertTrue(SynModArchiveEditor.isEditableEntry("assets/example/lang/en_us.json"))
        assertTrue(SynModArchiveEditor.isEditableEntry("data/example/recipes/test.json"))
        assertTrue(SynModArchiveEditor.isEditableEntry("config/example.properties"))
        assertTrue(SynModArchiveEditor.isEditableEntry("config/example.toml"))
        assertTrue(SynModArchiveEditor.isEditableEntry("config/example.cfg"))
        assertTrue(SynModArchiveEditor.isEditableEntry("config/example.yaml"))
        assertFalse(SynModArchiveEditor.isEditableEntry("../outside.json"))
        assertFalse(SynModArchiveEditor.isEditableEntry("/absolute.json"))
        assertFalse(SynModArchiveEditor.isEditableEntry("META-INF/mods.toml"))
        assertFalse(SynModArchiveEditor.isEditableEntry("fabric.mod.json"))
        assertFalse(SynModArchiveEditor.isEditableEntry("assets/example/Example.class"))
        assertFalse(SynModArchiveEditor.isEditableEntry("assets/example/scripts/fix.js"))
    }

    @Test
    fun readsAndRewritesJsonTextWithoutTouchingOriginalArchive() {
        val directory = createTempDirectory()
        val source = File(directory, "example.jar")
        val output = File(directory, "example.tmp")
        createArchive(source, mapOf(
            "assets/example/lang/en_us.json" to "{\"old\":\"value\"}",
            "data/example/recipes/test.json" to "{\"type\":\"minecraft:crafting_shaped\"}"
        ))

        assertEquals("{\"old\":\"value\"}", SynModArchiveEditor.readTextEntry(source, "assets/example/lang/en_us.json"))
        assertEquals(2, SynModArchiveEditor.listEditableEntries(source).size)

        SynModArchiveEditor.rewriteTextEntry(
            source,
            output,
            "assets/example/lang/en_us.json",
            "{\"new\":\"value\"}"
        )

        assertEquals("{\"old\":\"value\"}", SynModArchiveEditor.readTextEntry(source, "assets/example/lang/en_us.json"))
        assertEquals("{\"new\":\"value\"}", SynModArchiveEditor.readTextEntry(output, "assets/example/lang/en_us.json"))
        assertTrue(output.isFile && output.length() > 0L)
        directory.deleteRecursively()
    }

    @Test
    fun rewritesMultipleResourcesInOneAtomicArchive() {
        val directory = createTempDirectory()
        val source = File(directory, "multi.jar")
        val output = File(directory, "multi.tmp")
        createArchive(source, mapOf(
            "assets/example/lang/en_us.json" to "{\"old\":\"value\"}",
            "data/example/recipes/test.json" to "{\"type\":\"old\"}"
        ))

        SynModArchiveEditor.rewriteTextEntries(
            source,
            output,
            linkedMapOf(
                "assets/example/lang/en_us.json" to "{\"new\":\"value\"}",
                "data/example/recipes/test.json" to "{\"type\":\"new\"}"
            )
        )

        assertEquals("{\"old\":\"value\"}", SynModArchiveEditor.readTextEntry(source, "assets/example/lang/en_us.json"))
        assertEquals("{\"type\":\"old\"}", SynModArchiveEditor.readTextEntry(source, "data/example/recipes/test.json"))
        assertEquals("{\"new\":\"value\"}", SynModArchiveEditor.readTextEntry(output, "assets/example/lang/en_us.json"))
        assertEquals("{\"type\":\"new\"}", SynModArchiveEditor.readTextEntry(output, "data/example/recipes/test.json"))
        directory.deleteRecursively()
    }

    @Test
    fun rejectsInvalidJsonAndSignedJars() {
        val directory = createTempDirectory()
        val source = File(directory, "signed.jar")
        val output = File(directory, "signed.tmp")
        createArchive(source, mapOf(
            "assets/example/lang/en_us.json" to "{\"old\":\"value\"}",
            "META-INF/EXAMPLE.SF" to "signature"
        ))

        assertThrows(IllegalArgumentException::class.java) {
            SynModArchiveEditor.rewriteTextEntry(source, output, "assets/example/lang/en_us.json", "{invalid")
        }
        assertThrows(IllegalArgumentException::class.java) {
            SynModArchiveEditor.listEditableEntries(source)
        }
        directory.deleteRecursively()
    }

    @Test
    fun rejectsUnsupportedOrOversizedTargets() {
        val directory = createTempDirectory()
        val source = File(directory, "example.jar")
        val output = File(directory, "example.tmp")
        createArchive(source, mapOf("assets/example/lang/en_us.json" to "{}"))

        assertThrows(IllegalArgumentException::class.java) {
            SynModArchiveEditor.readTextEntry(source, "assets/example/Example.class")
        }
        assertThrows(IllegalArgumentException::class.java) {
            SynModArchiveEditor.rewriteTextEntry(
                source,
                output,
                "assets/example/lang/en_us.json",
                "x".repeat(SynModArchiveEditor.MAX_TEXT_BYTES + 1)
            )
        }
        directory.deleteRecursively()
    }

    private fun createTempDirectory(): File {
        val directory = File.createTempFile("syn-mod-editor", "test")
        assertTrue(directory.delete())
        assertTrue(directory.mkdir())
        return directory
    }

    private fun createArchive(file: File, entries: Map<String, String>) {
        ZipOutputStream(file.outputStream().buffered()).use { zip ->
            entries.forEach { (name, content) ->
                zip.putNextEntry(ZipEntry(name))
                zip.write(content.toByteArray(Charsets.UTF_8))
                zip.closeEntry()
            }
        }
    }
}
