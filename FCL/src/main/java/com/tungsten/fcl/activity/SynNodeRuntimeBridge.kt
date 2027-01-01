package com.tungsten.fcl.activity

import android.content.Context
import android.os.Build
import java.io.File

/**
 * Optional embedded Node.js bridge for the autonomous Mineflayer experiment.
 * If the native runtime is absent, the existing MCProtocolLib bot remains available.
 */
internal object SynNodeRuntimeBridge {
    @Volatile private var loadError: String? = null
    @Volatile private var loaded = false

    @Synchronized
    fun isAvailable(context: Context): Boolean {
        if (Build.SUPPORTED_ABIS.none { it == "arm64-v8a" }) {
            loadError = "当前设备不是 arm64-v8a，暂不支持嵌入式 Node 引擎。"
            return false
        }
        if (!loaded) {
            try {
                System.loadLibrary("syn_node_bridge")
                loaded = true
                loadError = null
            } catch (error: UnsatisfiedLinkError) {
                loadError = error.message ?: "缺少 SYN Node 原生运行库。"
                return false
            } catch (error: SecurityException) {
                loadError = error.message ?: "系统拒绝加载 SYN Node 原生运行库。"
                return false
            }
        }
        if (!File(context.applicationInfo.nativeLibraryDir, "libnode.so").isFile) {
            loadError = "APK 未包含 arm64 Node.js 运行库。"
            return false
        }
        return true
    }

    fun unavailableReason(): String = loadError ?: "SYN Node 运行库尚未初始化。"

    /** Blocks until Node's event loop drains. Invoke only from a dedicated worker thread. */
    fun start(
        scriptPath: File,
        socketPath: File,
        token: String,
        homeDirectory: File,
        temporaryDirectory: File,
        compileCacheDirectory: File,
        maxHeapMegabytes: Int = 384
    ): Int {
        check(loaded) { unavailableReason() }
        return nativeStartNode(
            scriptPath.absolutePath,
            socketPath.absolutePath,
            token,
            homeDirectory.absolutePath,
            temporaryDirectory.absolutePath,
            compileCacheDirectory.absolutePath,
            maxHeapMegabytes
        )
    }

    private external fun nativeStartNode(
        scriptPath: String,
        socketPath: String,
        token: String,
        homeDirectory: String,
        temporaryDirectory: String,
        compileCacheDirectory: String,
        maxHeapMegabytes: Int
    ): Int
}
