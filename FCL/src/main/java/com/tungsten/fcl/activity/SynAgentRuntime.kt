package com.tungsten.fcl.activity

import android.content.Context
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlin.coroutines.coroutineContext

/** Process-lifetime owner for user-started SYN AI tasks. */
internal object SynAgentRuntime {
    internal val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

    @Volatile private var activeJob: Job? = null
    @Volatile private var cancellationHandler: (() -> Unit)? = null

    private const val PREFS = "syn_agent_runtime"
    private const val KEY_ACTIVE = "active"
    private const val KEY_LABEL = "label"
    private const val KEY_STATE = "state"
    private const val KEY_UPDATED = "updated_at"

    @Synchronized
    fun launch(context: Context, label: String, block: suspend () -> Unit): Job {
        check(activeJob?.isActive != true) { "另一个 SYN AI 后台任务仍在运行。" }
        val app = context.applicationContext
        app.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
            .putBoolean(KEY_ACTIVE, true)
            .putString(KEY_LABEL, label)
            .putString(KEY_STATE, "running")
            .putLong(KEY_UPDATED, System.currentTimeMillis())
            .commit()
        SynAgentService.start(app, label)

        val task = scope.launch(start = CoroutineStart.LAZY) {
            try {
                block()
            } finally {
                val current = coroutineContext[Job]
                synchronized(this@SynAgentRuntime) {
                    if (activeJob === current) activeJob = null
                }
                app.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
                    .putBoolean(KEY_ACTIVE, false)
                    .putString(KEY_STATE, if (current?.isCancelled == true) "stopped" else "finished")
                    .putLong(KEY_UPDATED, System.currentTimeMillis())
                    .commit()
                SynAgentService.finish(app)
            }
        }
        activeJob = task
        task.start()
        return task
    }

    fun updateProgress(context: Context, label: String) {
        context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
            .putString(KEY_LABEL, label.take(140))
            .putLong(KEY_UPDATED, System.currentTimeMillis())
            .apply()
        SynAgentService.update(context.applicationContext, label.take(140))
    }

    fun setCancellationHandler(handler: (() -> Unit)?) {
        cancellationHandler = handler
    }

    fun clearCancellationHandler() {
        cancellationHandler = null
    }

    fun cancelActiveTask() {
        runCatching { cancellationHandler?.invoke() }
        activeJob?.cancel(CancellationException("用户从后台任务通知中停止了 SYN AI 任务。"))
    }

    fun hasTask(): Boolean = activeJob != null

    fun isActive(): Boolean = activeJob?.isActive == true

    fun recoverPreviousTask(context: Context): String? {
        if (isActive()) return null
        val preferences = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        if (!preferences.getBoolean(KEY_ACTIVE, false)) return null
        val label = preferences.getString(KEY_LABEL, "上一次 AI 任务").orEmpty()
        preferences.edit()
            .putBoolean(KEY_ACTIVE, false)
            .putString(KEY_STATE, "interrupted")
            .putLong(KEY_UPDATED, System.currentTimeMillis())
            .commit()
        return "$label 可能因系统回收或进程退出而中断。聊天记录仍保留；请检查最后一条回复后继续，SYN 不会自动重复执行文件操作。"
    }
}
