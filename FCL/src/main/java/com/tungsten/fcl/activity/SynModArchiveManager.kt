package com.tungsten.fcl.activity

import java.io.File
import java.security.MessageDigest
import java.util.UUID
import org.json.JSONArray
import org.json.JSONObject

/**
 * Owns verified, reversible edits to text resources inside scanned mod JAR files.
 * Backups and their index stay in the app-private files directory.
 */
internal class SynModArchiveManager(private val appFilesDir: File) {
    private val backupDirectory = File(appFilesDir, "syn_ai_mod_edit_backups")
    private val indexFile = File(backupDirectory, "index.json")
    private val auditFile = File(backupDirectory, "audit.jsonl")

    fun applyEdit(
        source: File,
        expectedCanonicalPath: String,
        expectedSha256: String,
        entryPath: String,
        replacementText: String,
        reason: String,
        isGameRunning: () -> Boolean
    ): JSONObject = applyEdits(
        source = source,
        expectedCanonicalPath = expectedCanonicalPath,
        expectedSha256 = expectedSha256,
        replacements = mapOf(entryPath to replacementText),
        reason = reason,
        isGameRunning = isGameRunning
    )

    fun applyEdits(
        source: File,
        expectedCanonicalPath: String,
        expectedSha256: String,
        replacements: Map<String, String>,
        reason: String,
        isGameRunning: () -> Boolean
    ): JSONObject {
        if (isGameRunning()) return failure("Minecraft 仍在运行，拒绝修改模组。")
        val canonical = runCatching { source.canonicalFile }.getOrNull()
            ?: return failure("无法解析模组文件路径。")
        val modsDirectory = canonical.parentFile
        if (canonical.canonicalPath != expectedCanonicalPath ||
            !canonical.isFile ||
            modsDirectory == null || modsDirectory.name != "mods" ||
            modsDirectory.canonicalFile != modsDirectory ||
            !canonical.name.endsWith(".jar", true) &&
                !canonical.name.endsWith(".jar.disabled", true)
        ) return failure("目标不再是扫描时记录的 mods 目录 JAR，或文件路径已经变化。")
        if (!canonical.canRead() || !canonical.canWrite() || modsDirectory.canWrite().not()) {
            return failure("当前没有该模组文件的读写权限。")
        }
        if (canonical.length() !in 1..SynModArchiveEditor.MAX_ARCHIVE_BYTES) {
            return failure("模组 JAR 为空或超过 256 MiB 安全上限。")
        }
        if (replacements.isEmpty() || replacements.size > SynModArchiveEditor.MAX_EDIT_ENTRIES) {
            return failure("每个 JAR 一次最多修改 ${SynModArchiveEditor.MAX_EDIT_ENTRIES} 个文本资源。")
        }
        try {
            replacements.forEach { (path, text) -> SynModArchiveEditor.validateReplacementText(path, text) }
        } catch (error: Exception) {
            return failure(error.message ?: "修改内容未通过安全校验。")
        }
        val originalHash = runCatching { sha256(canonical) }.getOrElse {
            return failure("无法计算原模组 SHA-256。")
        }
        if (originalHash != expectedSha256) return failure("模组文件在 AI 提出修改后已发生变化，请重新扫描后再试。")

        val oldTexts = LinkedHashMap<String, String>()
        try {
            replacements.keys.forEach { path ->
                oldTexts[path] = SynModArchiveEditor.readTextEntry(canonical, path)
            }
        } catch (error: Exception) {
            return failure(error.message ?: "无法读取目标资源。")
        }
        if (oldTexts.all { (path, oldText) -> replacements[path] == oldText }) {
            return JSONObject().put("ok", true).put("unchanged", true)
                .put("filename", canonical.name).put("entry_paths", JSONArray(replacements.keys))
                .put("note", "目标资源内容没有变化，没有重写 JAR。")
        }

        if (!backupDirectory.exists() && !backupDirectory.mkdirs()) return failure("无法创建应用私有模组备份目录。")
        if (!backupDirectory.isDirectory || !backupDirectory.canWrite()) return failure("应用私有备份目录不可写。")
        if (backupDirectory.usableSpace < canonical.length()) {
            return failure("应用私有空间不足，无法保存完整原始 JAR 备份。")
        }
        val estimatedExpandedBytes = runCatching {
            SynModArchiveEditor.estimateExpandedBytes(canonical)
        }.getOrElse {
            return failure(it.message ?: "无法安全估算修改后 JAR 的临时空间。")
        }
        val requiredModDirectorySpace = canonical.length() + estimatedExpandedBytes
        if (modsDirectory.usableSpace < requiredModDirectorySpace) {
            return failure("模组目录所在存储空间不足；为保留原始 JAR、备份和修改后的临时归档，需要更多可用空间。")
        }

        val currentIndex = readIndex()
        if (currentIndex.length() >= MAX_BACKUPS) return failure("模组编辑备份达到 $MAX_BACKUPS 项上限；请先恢复或清理旧备份。")

        val backupId = UUID.randomUUID().toString()
        val backup = File(backupDirectory, "$backupId.original.jar")
        val temporary = File(modsDirectory, ".syn-ai-edit-$backupId.tmp")
        val swap = File(modsDirectory, ".syn-ai-original-$backupId.tmp")
        val pendingAudit = JSONObject()
            .put("action", "mod_archive_edit")
            .put("status", "pending")
            .put("filename", canonical.name)
            .put("entry_paths", JSONArray(replacements.keys))
            .put("sha256_before", originalHash)
            .put("reason", reason.take(500))
            .put("backup_id", backupId)
            .put("timestamp", System.currentTimeMillis())

        try {
            canonical.copyTo(backup, overwrite = false)
            require(sha256(backup) == originalHash) { "原始模组备份 SHA-256 校验失败。" }
            require(appendAudit(pendingAudit)) { "无法写入编辑审计记录；没有修改模组。" }

            SynModArchiveEditor.rewriteTextEntries(canonical, temporary, replacements)
            val temporaryHash = sha256(temporary)
            require(temporaryHash.isNotBlank()) { "无法校验修改后的 JAR。" }
            require(sha256(canonical) == originalHash) {
                "模组在生成临时 JAR 时发生变化，拒绝覆盖外部修改。"
            }
            require(!isGameRunning()) {
                "Minecraft 在 JAR 替换前启动，已取消本次模组修改。"
            }

            require(canonical.renameTo(swap)) { "无法安全暂存原始 JAR，未覆盖原文件。" }
            if (!temporary.renameTo(canonical)) {
                swap.renameTo(canonical)
                throw IllegalStateException("无法将修改后的 JAR 放回原位置；已尝试恢复原文件。")
            }
            val updatedHash = sha256(canonical)
            require(updatedHash == temporaryHash && replacements.all { (path, text) ->
                SynModArchiveEditor.readTextEntry(canonical, path) == text
            }) { "替换后 JAR 校验失败。" }

            val record = JSONObject()
                .put("backup_id", backupId)
                .put("backup_path", backup.canonicalPath)
                .put("original_path", canonical.canonicalPath)
                .put("filename", canonical.name)
                .put("entry_paths", JSONArray(replacements.keys))
                .put("original_sha256", originalHash)
                .put("updated_sha256", updatedHash)
                .put("created_at", System.currentTimeMillis())
                .put("reason", reason.take(500))
            currentIndex.put(record)
            if (!writeIndex(currentIndex)) {
                canonical.delete()
                if (!swap.renameTo(canonical)) {
                    return failure("备份索引保存失败，自动回滚未完成；原始 JAR 临时文件仍保留在 mods 目录。")
                        .put("backup_id", backupId)
                }
                backup.delete()
                throw IllegalStateException("备份索引保存失败，已回滚原始模组。")
            }

            val auditFinalized = appendAudit(JSONObject(pendingAudit.toString())
                .put("status", "completed")
                .put("sha256_after", updatedHash))
            swap.delete()
            return JSONObject()
                .put("ok", true)
                .put("backup_id", backupId)
                .put("filename", canonical.name)
                .put("entry_paths", JSONArray(replacements.keys))
                .put("sha256_before", originalHash)
                .put("sha256_after", updatedHash)
                .put("backup_verified", true)
                .put("audit_finalized", auditFinalized)
                .put("note", "已修改 ${replacements.size} 个模组文本资源；原始 JAR 已备份到 SYN 应用私有备份区，可用 restore_mod_archive_edit_backup 回滚。")
        } catch (error: Exception) {
            temporary.delete()
            val rollbackSucceeded = if (swap.exists()) {
                if (canonical.exists()) canonical.delete()
                swap.renameTo(canonical)
            } else {
                true
            }
            if (backup.exists() && rollbackSucceeded && canonical.exists()) backup.delete()
            appendAudit(JSONObject(pendingAudit.toString())
                .put("status", if (rollbackSucceeded) "failed_rolled_back" else "rollback_failed_backup_retained")
                .put("error", error.message?.take(180) ?: error.javaClass.simpleName))
            val message = error.message ?: error.javaClass.simpleName
            return failure(if (rollbackSucceeded) message else "$message；自动回滚失败，原始 JAR/备份文件仍保留，请不要手动删除临时文件。")
        }
    }

    fun listBackups(): JSONObject {
        val entries = JSONArray()
        val index = readIndex()
        for (i in 0 until index.length()) {
            val record = index.optJSONObject(i) ?: continue
            val backup = File(record.optString("backup_path"))
            if (!isInsideBackupDirectory(backup) || !backup.isFile) continue
            entries.put(
                JSONObject()
                    .put("backup_id", record.optString("backup_id"))
                    .put("filename", record.optString("filename"))
                    .put("entry_paths", record.optJSONArray("entry_paths") ?: JSONArray())
                    .put("created_at", record.optLong("created_at"))
                    .put("reason", record.optString("reason"))
                    .put("backup_verified", sha256Safe(backup) == record.optString("original_sha256"))
            )
        }
        return JSONObject().put("ok", true).put("backups", entries)
    }

    fun restoreBackup(backupId: String, isGameRunning: () -> Boolean): JSONObject {
        if (isGameRunning()) return failure("Minecraft 仍在运行，拒绝回滚模组。")
        val index = readIndex()
        val recordIndex = (0 until index.length()).firstOrNull {
            index.optJSONObject(it)?.optString("backup_id") == backupId
        } ?: return failure("找不到该模组编辑备份。")
        val record = index.getJSONObject(recordIndex)
        val backup = File(record.optString("backup_path"))
        val original = File(record.optString("original_path"))
        val canonical = runCatching { original.canonicalFile }.getOrNull()
            ?: return failure("原始模组路径无法解析。")
        val modsDirectory = canonical.parentFile
        if (!isInsideBackupDirectory(backup) || !backup.isFile ||
            modsDirectory == null || modsDirectory.name != "mods" || !canonical.name.endsWith(".jar", true) &&
                !canonical.name.endsWith(".jar.disabled", true)
        ) return failure("备份或原始模组路径校验失败。")
        val expectedOriginal = record.optString("original_sha256")
        val expectedUpdated = record.optString("updated_sha256")
        val backupHash = sha256Safe(backup)
        if (backupHash != expectedOriginal) return failure("原始备份 SHA-256 校验失败，拒绝回滚。")
        val currentHash = sha256Safe(canonical)
        if (currentHash == expectedOriginal) {
            index.remove(recordIndex)
            val saved = writeIndex(index)
            if (saved) backup.delete()
            return JSONObject().put("ok", true).put("already_restored", true)
                .put("index_updated", saved).put("filename", canonical.name)
        }
        if (currentHash != expectedUpdated) return failure("当前 JAR 已被其他操作修改；为避免覆盖新内容，拒绝回滚。")
        if (!canonical.canWrite() || modsDirectory.canWrite().not()) return failure("当前没有原始模组目录写入权限。")

        val token = UUID.randomUUID().toString()
        val temporary = File(modsDirectory, ".syn-ai-restore-$token.tmp")
        val swap = File(modsDirectory, ".syn-ai-current-$token.tmp")
        try {
            backup.copyTo(temporary, overwrite = false)
            require(sha256(temporary) == expectedOriginal) { "恢复临时文件校验失败。" }
            require(sha256(canonical) == expectedUpdated) {
                "模组在恢复过程中发生变化，拒绝覆盖外部修改。"
            }
            require(!isGameRunning()) {
                "Minecraft 在备份恢复前启动，已取消本次模组恢复。"
            }
            require(canonical.renameTo(swap)) { "无法安全暂存当前 JAR。" }
            if (!temporary.renameTo(canonical)) {
                swap.renameTo(canonical)
                throw IllegalStateException("无法将备份放回原位置，已尝试恢复当前 JAR。")
            }
            require(sha256(canonical) == expectedOriginal) { "回滚后 SHA-256 校验失败。" }
            index.remove(recordIndex)
            val saved = writeIndex(index)
            appendAudit(JSONObject()
                .put("action", "restore_mod_archive_edit")
                .put("status", if (saved) "completed" else "restored_index_pending")
                .put("backup_id", backupId)
                .put("filename", canonical.name)
                .put("sha256", expectedOriginal)
                .put("timestamp", System.currentTimeMillis()))
            swap.delete()
            if (saved) backup.delete()
            return JSONObject().put("ok", true)
                .put("filename", canonical.name)
                .put("sha256", expectedOriginal)
                .put("index_updated", saved)
                .put("note", if (saved) "已将模组 JAR 恢复到该备份对应的原始状态。" else "文件已恢复，但备份索引未能更新；备份仍保留，重复回滚请求可安全识别已恢复状态。")
        } catch (error: Exception) {
            temporary.delete()
            if (swap.exists()) {
                if (canonical.exists()) canonical.delete()
                swap.renameTo(canonical)
            }
            return failure(error.message ?: error.javaClass.simpleName)
        }
    }

    private fun readIndex(): JSONArray {
        if (!indexFile.isFile) return JSONArray()
        return runCatching { JSONArray(indexFile.readText(Charsets.UTF_8)) }.getOrElse { JSONArray() }
    }

    private fun writeIndex(index: JSONArray): Boolean {
        return runCatching {
            if (!backupDirectory.exists() && !backupDirectory.mkdirs()) return false
            val temporary = File(backupDirectory, "index-${UUID.randomUUID()}.tmp")
            val previous = File(backupDirectory, "index.previous.tmp")
            temporary.writeText(index.toString(), Charsets.UTF_8)
            previous.delete()
            if (indexFile.exists() && !indexFile.renameTo(previous)) {
                temporary.delete()
                return false
            }
            if (!temporary.renameTo(indexFile)) {
                if (previous.exists()) previous.renameTo(indexFile)
                temporary.delete()
                return false
            }
            previous.delete()
            true
        }.getOrDefault(false)
    }

    private fun appendAudit(record: JSONObject): Boolean {
        return runCatching {
            if (!backupDirectory.exists() && !backupDirectory.mkdirs()) {
                false
            } else {
                auditFile.appendText(record.toString() + "\n", Charsets.UTF_8)
                true
            }
        }.getOrDefault(false)
    }

    private fun isInsideBackupDirectory(file: File): Boolean = runCatching {
        file.canonicalFile.parentFile == backupDirectory.canonicalFile
    }.getOrDefault(false)

    private fun sha256Safe(file: File): String = runCatching { sha256(file) }.getOrDefault("")

    private fun sha256(file: File): String {
        val digest = MessageDigest.getInstance("SHA-256")
        file.inputStream().buffered().use { input ->
            val buffer = ByteArray(64 * 1024)
            while (true) {
                val count = input.read(buffer)
                if (count < 0) break
                digest.update(buffer, 0, count)
            }
        }
        return digest.digest().joinToString("") { "%02x".format(it) }
    }

    private fun failure(message: String): JSONObject = JSONObject().put("ok", false).put("error", message)

    companion object {
        const val MAX_BACKUPS = 128
    }
}
