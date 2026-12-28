/*
 * Hello Minecraft! Launcher
 * Copyright (C) 2020  huangyuhui <huanghongxun2008@126.com> and contributors
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */

package com.tungsten.fcl.game

import android.content.Context
import android.os.Process
import com.tungsten.fclauncher.utils.FCLPath
import org.json.JSONObject
import java.io.File
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.CompletableDeferred

/**
 * Small, local-only launch timeline used by SYN's diagnostic agent.
 *
 * It records launcher stages and game-session boundaries, not Java thread stacks or
 * the internal state of a second JVM. Only fixed stage names and the selected version
 * are written; credentials, command lines and file contents are never recorded.
 */
object SynLaunchTrace {
    private const val PREFS_NAME = "syn_launch_trace"
    private const val KEY_PENDING_DIAGNOSTIC = "pending_diagnostic_launch"
    private const val KEY_PENDING_TIMESTAMP = "pending_diagnostic_timestamp"
    private const val KEY_PENDING_DIAGNOSTIC_ID = "pending_diagnostic_id"
    private const val MAX_TRACE_BYTES = 256L * 1024L
    private const val MAX_RETAINED_LINES = 160

    @Volatile
    private var activeSessionId: String? = null
    @Volatile
    private var activeVersion: String? = null
    @Volatile
    private var activeDiagnosticTest = false
    @Volatile
    private var activeDiagnosticTestId: String? = null

    private data class DiagnosticWaiter(
        val started: CompletableDeferred<Boolean> = CompletableDeferred(),
        val finished: CompletableDeferred<String> = CompletableDeferred()
    )

    private val diagnosticWaiters = ConcurrentHashMap<String, DiagnosticWaiter>()

    /**
     * Mark exactly the next FCL launch as an AI test and return its correlation ID.
     * The ID lets the foreground Agent wait for the matching game-session lifecycle.
     */
    @Synchronized
    fun markNextLaunchAsDiagnosticTest(context: Context): String {
        val id = UUID.randomUUID().toString().replace("-", "").take(16)
        diagnosticWaiters[id] = DiagnosticWaiter()
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).edit()
            .putBoolean(KEY_PENDING_DIAGNOSTIC, true)
            .putLong(KEY_PENDING_TIMESTAMP, System.currentTimeMillis())
            .putString(KEY_PENDING_DIAGNOSTIC_ID, id)
            .apply()
        return id
    }

    suspend fun awaitDiagnosticGameStarted(testId: String): Boolean =
        diagnosticWaiters[testId]?.started?.await() ?: false

    suspend fun awaitDiagnosticTestFinished(testId: String): String? =
        diagnosticWaiters[testId]?.finished?.await()

    fun releaseDiagnosticTest(testId: String) {
        diagnosticWaiters.remove(testId)
    }

    @Synchronized
    fun cancelPendingDiagnosticTest(context: Context, testId: String) {
        val preferences = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        if (preferences.getString(KEY_PENDING_DIAGNOSTIC_ID, null) == testId) {
            preferences.edit()
                .remove(KEY_PENDING_DIAGNOSTIC)
                .remove(KEY_PENDING_TIMESTAMP)
                .remove(KEY_PENDING_DIAGNOSTIC_ID)
                .apply()
        }
        diagnosticWaiters[testId]?.let { waiter ->
            if (!waiter.started.isCompleted) {
                waiter.started.complete(false)
                waiter.finished.complete("diagnostic_launch_not_started")
            }
        }
    }

    @JvmStatic
    fun isActiveDiagnosticTest(): Boolean =
        activeDiagnosticTest && !activeDiagnosticTestId.isNullOrBlank()

    @Synchronized
    fun begin(context: Context, version: String) {
        if (activeSessionId != null) {
            record(context, "previous_session_replaced")
        }
        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val pendingAt = prefs.getLong(KEY_PENDING_TIMESTAMP, 0L)
        val pendingId = prefs.getString(KEY_PENDING_DIAGNOSTIC_ID, null)
        activeDiagnosticTest = prefs.getBoolean(KEY_PENDING_DIAGNOSTIC, false) &&
            System.currentTimeMillis() - pendingAt in 0..(10 * 60 * 1000L) &&
            !pendingId.isNullOrBlank()
        activeDiagnosticTestId = if (activeDiagnosticTest) pendingId else null
        prefs.edit()
            .remove(KEY_PENDING_DIAGNOSTIC)
            .remove(KEY_PENDING_TIMESTAMP)
            .remove(KEY_PENDING_DIAGNOSTIC_ID)
            .apply()
        activeSessionId = UUID.randomUUID().toString().replace("-", "").take(12)
        activeVersion = version.take(80)
        append(context, "launch_start")
    }

    @Synchronized
    fun record(context: Context, stage: String) {
        if (activeSessionId == null) return
        append(context, stage.take(80))
        if (stage == "game_service_started") {
            activeDiagnosticTestId?.let { id ->
                diagnosticWaiters[id]?.started?.complete(true)
            }
        }
    }

    @Synchronized
    fun finish(context: Context, result: String) {
        if (activeSessionId == null) return
        append(context, "launch_$result".take(80))
        val diagnosticId = activeDiagnosticTestId
        activeSessionId = null
        activeVersion = null
        activeDiagnosticTest = false
        activeDiagnosticTestId = null
        if (!diagnosticId.isNullOrBlank()) {
            diagnosticWaiters[diagnosticId]?.let { waiter ->
                waiter.started.complete(false)
                waiter.finished.complete(result)
            }
        }
    }

    private fun append(context: Context, stage: String) {
        runCatching {
            val directory = FCLPath.LOG_DIR?.let { File(it) } ?: return
            if (!directory.exists() && !directory.mkdirs()) return
            val file = File(directory, "syn_launch_trace.jsonl")
            if (file.length() > MAX_TRACE_BYTES) {
                val retained = file.readLines().takeLast(MAX_RETAINED_LINES)
                file.writeText(retained.joinToString("\n", postfix = if (retained.isEmpty()) "" else "\n"))
            }
            val event = JSONObject()
                .put("timestamp", System.currentTimeMillis())
                .put("session_id", activeSessionId ?: "")
                .put("version", activeVersion ?: "")
                .put("diagnostic_test", activeDiagnosticTest)
                .put("stage", stage)
                .put("pid", Process.myPid())
            file.appendText(event.toString() + "\n")
        }
    }
}
