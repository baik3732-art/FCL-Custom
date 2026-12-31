package com.tungsten.fcl.activity

import android.content.Context
import android.net.LocalSocket
import android.net.LocalSocketAddress
import android.os.StatFs
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONObject
import java.io.BufferedReader
import java.io.BufferedWriter
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.InputStreamReader
import java.io.OutputStreamWriter
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicLong
import java.util.zip.ZipFile
import java.util.zip.ZipInputStream

/**
 * Owns the private filesystem-socket connection to the in-process Node runtime.
 * The runtime bundle and all writable Node paths stay under the app sandbox.
 */
internal class SynMinecraftBotNodeClient(
    context: Context,
    private val onEvent: (JSONObject) -> Unit
) {
    private val appContext = context.applicationContext
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val requestIds = AtomicLong(1L)
    private val pending = ConcurrentHashMap<Long, CompletableDeferred<JSONObject>>()
    private val ready = CompletableDeferred<JSONObject>()
    private val runtimeExit = CompletableDeferred<Int>()
    private val writerLock = Any()

    @Volatile private var socket: LocalSocket? = null
    @Volatile private var readerJob: Job? = null
    @Volatile private var nodeThread: Thread? = null
    @Volatile private var closed = false
    private var writer: BufferedWriter? = null

    suspend fun start() = withContext(Dispatchers.IO) {
        check(!closed) { "机器人运行时已关闭。" }
        check(SynNodeRuntimeBridge.isAvailable(appContext)) {
            SynNodeRuntimeBridge.unavailableReason()
        }

        val engineDir = installRuntimeBundle()
        val token = randomToken()
        val socketFile = File(appContext.cacheDir, "syn_" + token.take(20) + ".sock")
        val home = File(appContext.filesDir, "syn-node-home")
        val temporary = File(appContext.cacheDir, "syn-node-tmp")
        val compileCache = File(appContext.cacheDir, "syn-node-code-cache")
        listOf(home, temporary, compileCache).forEach { it.mkdirs() }

        val script = File(engineDir, "android-entry.js")
        check(script.isFile) { "自主引擎入口文件缺失。" }

        nodeThread = Thread({
            val result = runCatching {
                SynNodeRuntimeBridge.start(
                    scriptPath = script,
                    socketPath = socketFile,
                    token = token,
                    homeDirectory = home,
                    temporaryDirectory = temporary,
                    compileCacheDirectory = compileCache,
                    maxHeapMegabytes = 384
                )
            }.getOrElse {
                runtimeExit.completeExceptionally(it)
                return@Thread
            }
            runtimeExit.complete(result)
        }, "SYN-Node-Minecraft-Bot").apply {
            isDaemon = true
            start()
        }

        var connected: LocalSocket? = null
        var lastError: Throwable? = null
        for (attempt in 0 until 160) {
            if (runtimeExit.isCompleted) {
                throw IllegalStateException(
                    "Node 运行时提前退出：" + (runCatching { runtimeExit.await() }.getOrNull() ?: "启动失败"),
                    lastError
                )
            }
            val candidate = LocalSocket()
            try {
                candidate.connect(
                    LocalSocketAddress(socketFile.absolutePath, LocalSocketAddress.Namespace.FILESYSTEM)
                )
                connected = candidate
                break
            } catch (error: Throwable) {
                lastError = error
                runCatching { candidate.close() }
                delay(125)
            }
        }
        val established = connected ?: throw IllegalStateException(
            "Node 本地 Socket 在 20 秒内没有就绪。",
            lastError
        )
        socket = established
        established.soTimeout = 0
        writer = BufferedWriter(
            OutputStreamWriter(established.outputStream, StandardCharsets.UTF_8)
        )
        readerJob = scope.launch { readLoop(established) }
        sendRaw(JSONObject().put("type", "auth").put("token", token))
        withTimeout(20_000L) { ready.await() }
    }

    suspend fun request(
        type: String,
        payload: JSONObject = JSONObject(),
        timeoutMillis: Long = 20_000L
    ): JSONObject {
        check(!closed) { "机器人本地引擎已关闭。" }
        require(type.matches(Regex("[a-z_]{1,40}"))) { "无效的机器人请求类型。" }
        val id = requestIds.getAndIncrement()
        val deferred = CompletableDeferred<JSONObject>()
        pending[id] = deferred
        try {
            sendRaw(JSONObject().put("id", id).put("type", type).put("payload", payload))
            val response = withTimeout(timeoutMillis) { deferred.await() }
            if (!response.optBoolean("ok", false)) {
                throw IllegalStateException(response.optString("error", "机器人执行请求失败。"))
            }
            return response.optJSONObject("result") ?: JSONObject()
        } finally {
            pending.remove(id)
        }
    }

    suspend fun close() {
        if (closed) return
        runCatching { request("disconnect", timeoutMillis = 8_000L) }
        closed = true
        runCatching { socket?.close() }
        socket = null
        readerJob?.cancel()
        scope.cancel()
        withTimeoutOrNull(5_000L) { runtimeExit.await() }
        nodeThread = null
    }

    private suspend fun readLoop(localSocket: LocalSocket) {
        try {
            BufferedReader(
                InputStreamReader(localSocket.inputStream, StandardCharsets.UTF_8)
            ).use { input ->
                while (!closed) {
                    val line = input.readLine() ?: break
                    if (line.length > MAX_IPC_LINE_CHARS) {
                        throw IllegalStateException("机器人本地消息超过大小限制。")
                    }
                    val message = runCatching { JSONObject(line) }.getOrNull() ?: continue
                    when (message.optString("type")) {
                        "ready" -> ready.complete(message)
                        "event" -> {
                            val event = message.optJSONObject("event") ?: continue
                            runCatching { onEvent(event) }
                        }
                        else -> {
                            val id = message.optLong("id", -1L)
                            if (id > 0L) pending[id]?.complete(message)
                        }
                    }
                }
            }
            if (!closed) {
                val error = IllegalStateException("机器人本地引擎连接已断开。")
                ready.completeExceptionally(error)
                pending.values.forEach { it.completeExceptionally(error) }
            }
        } catch (error: Throwable) {
            if (!closed) {
                ready.completeExceptionally(error)
                pending.values.forEach { it.completeExceptionally(error) }
                runCatching {
                    onEvent(JSONObject().put("type", "ipc_error").put("message", error.message.orEmpty()))
                }
            }
        }
    }

    private fun sendRaw(message: JSONObject) {
        val line = message.toString()
        require(line.length <= MAX_IPC_LINE_CHARS) { "机器人请求超过大小限制。" }
        synchronized(writerLock) {
            val output = writer ?: throw IllegalStateException("机器人本地 Socket 尚未连接。")
            output.write(line)
            output.newLine()
            output.flush()
        }
    }

    private fun installRuntimeBundle(): File {
        val checksumText = appContext.assets.open(RUNTIME_CHECKSUM_ASSET)
            .bufferedReader().use { it.readText() }
        val expectedHash = checksumText.trim().substringBefore(' ').lowercase()
        require(expectedHash.matches(Regex("[a-f0-9]{64}"))) {
            "自主引擎校验文件格式无效。"
        }

        val root = File(appContext.filesDir, "syn-minecraft-bot-engine")
        val marker = File(root, ".runtime-sha256")
        if (marker.isFile && marker.readText().trim() == expectedHash &&
            File(root, "android-entry.js").isFile &&
            File(root, "node_modules/mineflayer/package.json").isFile
        ) return root

        val archive = File(appContext.cacheDir, "syn-minecraft-bot-runtime.zip")
        appContext.assets.open(RUNTIME_ARCHIVE_ASSET).use { input ->
            FileOutputStream(archive).use { output -> input.copyTo(output) }
        }
        check(sha256(archive) == expectedHash) { "自主引擎资源 SHA-256 校验失败。" }

        // Inspect the ZIP central directory before extraction so the size and free-space
        // checks use the real uncompressed payload rather than the compressed APK asset size.
        val expectedExpandedBytes = ZipFile(archive).use { zip ->
            val entries = zip.entries()
            var total = 0L
            while (entries.hasMoreElements()) {
                val entry = entries.nextElement()
                if (!entry.isDirectory) {
                    check(entry.size >= 0L) { "自主引擎压缩包缺少有效的文件大小信息。" }
                    total += entry.size
                    check(total <= MAX_EXPANDED_RUNTIME_BYTES) {
                        "自主引擎预计解压体积超过安全上限（${MAX_EXPANDED_RUNTIME_BYTES / MIB} MiB）。"
                    }
                }
            }
            total
        }
        check(expectedExpandedBytes > 0L) { "自主引擎压缩包为空。" }
        val availableBytes = StatFs(appContext.filesDir.absolutePath).availableBytes
        val requiredBytes = expectedExpandedBytes + MIN_FREE_SPACE_AFTER_INSTALL_BYTES
        check(availableBytes >= requiredBytes) {
            "自主引擎需要约 ${requiredBytes / MIB} MiB 可用空间，当前仅有 ${availableBytes / MIB} MiB。"
        }

        val staging = File(appContext.filesDir, "syn-minecraft-bot-engine.tmp")
        staging.deleteRecursively()
        check(staging.mkdirs()) { "无法创建自主引擎安装目录。" }
        var expandedBytes = 0L
        try {
            ZipInputStream(FileInputStream(archive).buffered()).use { zip ->
                while (true) {
                    val entry = zip.nextEntry ?: break
                    val destination = File(staging, entry.name)
                    val rootPath = staging.canonicalPath + File.separator
                    val destinationPath = destination.canonicalPath
                    check(destinationPath == staging.canonicalPath || destinationPath.startsWith(rootPath)) {
                        "自主引擎压缩包包含越界路径。"
                    }
                    if (entry.isDirectory) {
                        destination.mkdirs()
                    } else {
                        destination.parentFile?.mkdirs()
                        FileOutputStream(destination).use { output ->
                            val buffer = ByteArray(32 * 1024)
                            while (true) {
                                val count = zip.read(buffer)
                                if (count < 0) break
                                if (count == 0) continue
                                expandedBytes += count
                                check(expandedBytes <= MAX_EXPANDED_RUNTIME_BYTES) {
                                    "自主引擎解压体积超过限制。"
                                }
                                output.write(buffer, 0, count)
                            }
                        }
                    }
                    zip.closeEntry()
                }
            }
            check(File(staging, "android-entry.js").isFile) { "自主引擎入口文件缺失。" }
            check(File(staging, "node_modules/mineflayer/package.json").isFile) {
                "Mineflayer 依赖包不完整。"
            }
            check(File(staging, "src/planner.js").isFile) { "AI 任务规划器文件缺失。" }
            File(staging, ".runtime-sha256").writeText(expectedHash)
            root.deleteRecursively()
            check(staging.renameTo(root)) { "无法安装自主引擎文件。" }
            return root
        } catch (error: Throwable) {
            staging.deleteRecursively()
            throw error
        } finally {
            archive.delete()
        }
    }

    private fun sha256(file: File): String {
        val digest = MessageDigest.getInstance("SHA-256")
        FileInputStream(file).use { input ->
            val buffer = ByteArray(64 * 1024)
            while (true) {
                val count = input.read(buffer)
                if (count < 0) break
                digest.update(buffer, 0, count)
            }
        }
        return digest.digest().joinToString("") { "%02x".format(it) }
    }

    private fun randomToken(): String {
        val bytes = ByteArray(32)
        SecureRandom().nextBytes(bytes)
        return bytes.joinToString("") { "%02x".format(it) }
    }

    companion object {
        private const val RUNTIME_ARCHIVE_ASSET = "syn_bot_engine_runtime.zip"
        private const val RUNTIME_CHECKSUM_ASSET = "syn_bot_engine_runtime.sha256"
        private const val MAX_IPC_LINE_CHARS = 64 * 1024
        private const val MIB = 1024L * 1024L
        // The pinned Mineflayer bundle expands to about 648 MiB; keep measured headroom.
        private const val MAX_EXPANDED_RUNTIME_BYTES = 768L * MIB
        private const val MIN_FREE_SPACE_AFTER_INSTALL_BYTES = 64L * MIB
    }
}
