package com.tungsten.fcl.activity

import com.google.gson.JsonParser
import java.io.BufferedOutputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.nio.ByteBuffer
import java.nio.charset.CodingErrorAction
import java.nio.charset.StandardCharsets
import java.util.Locale
import java.util.zip.ZipEntry
import java.util.zip.ZipFile
import java.util.zip.ZipOutputStream

/**
 * Bounded editor for non-executable text resources inside a scanned mod JAR.
 *
 * This deliberately does not edit class files, scripts, loader descriptors, signatures,
 * nested archives or arbitrary filesystem paths.
 */
internal object SynModArchiveEditor {
    const val MAX_ARCHIVE_BYTES = 256L * 1024L * 1024L
    const val MAX_TEXT_BYTES = 256 * 1024
    const val MAX_ENTRIES = 20_000
    const val MAX_TOTAL_EXPANDED_BYTES = 512L * 1024L * 1024L
    const val MAX_LIST_RESULTS = 500
    const val MAX_EDIT_ENTRIES = 32

    data class EntryInfo(val path: String, val sizeBytes: Long)

    fun isEditableEntry(path: String): Boolean {
        if (path.isBlank() || path.length > 512 || path.startsWith("/") ||
            path.contains('\\') || path.contains(':') || path.any { it == '\u0000' }) return false
        val parts = path.split('/')
        if (parts.any { it.isBlank() || it == "." || it == ".." }) return false
        val normalized = path.lowercase(Locale.ROOT)
        if (normalized.startsWith("meta-inf/") ||
            normalized == "fabric.mod.json" ||
            normalized == "quilt.mod.json" ||
            normalized == "mcmod.info") return false

        val supportedRoot = normalized.startsWith("assets/") ||
            normalized.startsWith("data/") ||
            normalized.startsWith("defaultconfigs/") ||
            normalized.startsWith("config/")
        if (!supportedRoot) return false

        val extension = normalized.substringAfterLast('.', "")
        return extension in setOf("json", "mcmeta", "properties", "lang", "txt", "toml", "cfg", "ini", "yaml", "yml")
    }

    fun listEditableEntries(archive: File): List<EntryInfo> {
        validateArchiveFile(archive)
        ZipFile(archive).use { zip ->
            val entries = readEntries(zip)
            require(!hasSignatureFiles(entries.map { it.name })) {
                "该 JAR 包含数字签名；修改内容会使签名失效，已拒绝编辑。"
            }
            return entries.asSequence()
                .filter { !it.isDirectory && isEditableEntry(it.name) }
                .filter { it.size in 0..MAX_TEXT_BYTES.toLong() }
                .take(MAX_LIST_RESULTS)
                .map { EntryInfo(it.name, it.size) }
                .toList()
        }
    }

    fun estimateExpandedBytes(archive: File): Long {
        validateArchiveFile(archive)
        ZipFile(archive).use { zip ->
            val entries = readEntries(zip)
            require(!hasSignatureFiles(entries.map { it.name })) {
                "该 JAR 包含数字签名；修改内容会使签名失效，已拒绝编辑。"
            }
            var total = 0L
            entries.filterNot { it.isDirectory }.forEach { entry ->
                require(entry.size >= 0L) { "JAR 条目缺少可靠的解压大小，拒绝估算写入空间。" }
                total += entry.size
                require(total <= MAX_TOTAL_EXPANDED_BYTES) {
                    "JAR 解压后数据总量超过安全上限。"
                }
            }
            return total
        }
    }

    fun readTextEntry(archive: File, entryPath: String): String {
        validateArchiveFile(archive)
        require(isEditableEntry(entryPath)) { "目标不是允许读取的模组文本资源。" }
        ZipFile(archive).use { zip ->
            val matches = readEntries(zip).filter { it.name == entryPath && !it.isDirectory }
            require(matches.size == 1) { "目标资源不存在或在 JAR 中出现重复条目。" }
            val entry = matches.single()
            require(entry.size in 0..MAX_TEXT_BYTES.toLong()) { "目标文本资源超过 256 KiB。" }
            val bytes = zip.getInputStream(entry).use { readBounded(it, MAX_TEXT_BYTES) }
            return decodeUtf8(bytes)
        }
    }

    fun validateReplacementText(entryPath: String, replacementText: String) {
        require(isEditableEntry(entryPath)) { "目标不是允许修改的模组文本资源。" }
        val replacement = replacementText.toByteArray(StandardCharsets.UTF_8)
        require(replacement.size <= MAX_TEXT_BYTES) { "修改内容超过 256 KiB。" }
        validateText(entryPath, replacement)
    }

    /** Writes one or more text replacements to a new archive; it never mutates [archive]. */
    fun rewriteTextEntry(
        archive: File,
        temporaryArchive: File,
        entryPath: String,
        replacementText: String
    ) = rewriteTextEntries(archive, temporaryArchive, mapOf(entryPath to replacementText))

    fun rewriteTextEntries(
        archive: File,
        temporaryArchive: File,
        replacements: Map<String, String>
    ) {
        validateArchiveFile(archive)
        require(replacements.isNotEmpty() && replacements.size <= MAX_EDIT_ENTRIES) {
            "每个 JAR 一次最多修改 $MAX_EDIT_ENTRIES 个文本资源。"
        }
        replacements.forEach { (path, text) -> validateReplacementText(path, text) }
        val replacementBytes = replacements.mapValues { it.value.toByteArray(StandardCharsets.UTF_8) }
        require(temporaryArchive.canonicalFile.parentFile == archive.canonicalFile.parentFile) {
            "临时文件必须与原 JAR 位于同一目录，以便安全替换。"
        }

        ZipFile(archive).use { zip ->
            val entries = readEntries(zip)
            require(!hasSignatureFiles(entries.map { it.name })) {
                "该 JAR 包含数字签名；修改内容会使签名失效，已拒绝编辑。"
            }
            replacements.keys.forEach { entryPath ->
                val matching = entries.count { it.name == entryPath && !it.isDirectory }
                require(matching == 1) { "目标资源不存在或在 JAR 中出现重复条目：$entryPath" }
            }

            temporaryArchive.delete()
            var expandedBytes = 0L
            val replaced = HashSet<String>()
            ZipOutputStream(BufferedOutputStream(FileOutputStream(temporaryArchive))).use { output ->
                val buffer = ByteArray(32 * 1024)
                for (entry in entries) {
                    val outputEntry = ZipEntry(entry.name).apply {
                        if (entry.time >= 0L) time = entry.time
                    }
                    output.putNextEntry(outputEntry)
                    if (entry.isDirectory) {
                        output.closeEntry()
                        continue
                    }
                    val replacementBytesForEntry = replacementBytes[entry.name]
                    if (replacementBytesForEntry != null) {
                        output.write(replacementBytesForEntry)
                        expandedBytes += replacementBytesForEntry.size
                        replaced += entry.name
                    } else {
                        zip.getInputStream(entry).use { input ->
                            while (true) {
                                val count = input.read(buffer)
                                if (count < 0) break
                                expandedBytes += count
                                require(expandedBytes <= MAX_TOTAL_EXPANDED_BYTES) {
                                    "JAR 解压后数据总量超过安全上限。"
                                }
                                output.write(buffer, 0, count)
                            }
                        }
                    }
                    require(expandedBytes <= MAX_TOTAL_EXPANDED_BYTES) {
                        "JAR 解压后数据总量超过安全上限。"
                    }
                    output.closeEntry()
                }
            }
            require(replaced == replacements.keys && temporaryArchive.isFile && temporaryArchive.length() > 0L) {
                "未能生成完整的修改后 JAR。"
            }
        }

        // Re-open every changed entry before the caller is allowed to replace the original file.
        replacements.forEach { (entryPath, expectedText) ->
            val verified = readTextEntry(temporaryArchive, entryPath)
            require(verified == expectedText) { "修改后 JAR 的目标资源校验失败：$entryPath" }
        }
    }

    private fun readEntries(zip: ZipFile): List<ZipEntry> {
        val result = ArrayList<ZipEntry>()
        val entries = zip.entries()
        while (entries.hasMoreElements()) {
            require(result.size < MAX_ENTRIES) { "JAR 条目数量超过安全上限。" }
            result += entries.nextElement()
        }
        return result
    }

    private fun validateArchiveFile(archive: File) {
        require(archive.isFile && archive.length() in 1..MAX_ARCHIVE_BYTES) {
            "目标不是可读的普通 JAR，或文件超过 256 MiB。"
        }
        require(archive.canRead()) { "当前没有读取该 JAR 的权限。" }
    }

    private fun hasSignatureFiles(names: List<String>): Boolean = names.any { name ->
        val upper = name.uppercase(Locale.ROOT)
        upper.startsWith("META-INF/") &&
            (upper.endsWith(".SF") || upper.endsWith(".RSA") ||
                upper.endsWith(".DSA") || upper.endsWith(".EC") ||
                upper.substringAfter("META-INF/").startsWith("SIG-"))
    }

    private fun validateText(path: String, bytes: ByteArray) {
        val text = decodeUtf8(bytes)
        require(!text.contains('\u0000')) { "不允许写入二进制内容。" }
        if (path.endsWith(".json", true) || path.endsWith(".mcmeta", true)) {
            try {
                JsonParser.parseString(text)
            } catch (error: Exception) {
                throw IllegalArgumentException("JSON 格式无效：${error.message?.take(120) ?: "解析失败"}")
            }
        }
    }

    private fun readBounded(input: java.io.InputStream, maximum: Int): ByteArray {
        val output = ByteArrayOutputStream()
        val buffer = ByteArray(8192)
        var total = 0
        while (true) {
            val count = input.read(buffer)
            if (count < 0) break
            total += count
            require(total <= maximum) { "文本资源超过 256 KiB。" }
            output.write(buffer, 0, count)
        }
        return output.toByteArray()
    }

    private fun decodeUtf8(bytes: ByteArray): String {
        val decoder = StandardCharsets.UTF_8.newDecoder()
            .onMalformedInput(CodingErrorAction.REPORT)
            .onUnmappableCharacter(CodingErrorAction.REPORT)
        return decoder.decode(ByteBuffer.wrap(bytes)).toString()
    }
}
