package com.tungsten.fcl.ui.setting

import android.content.Context
import android.media.AudioAttributes
import android.media.MediaPlayer
import java.io.File

/**
 * Lightweight foreground-only player for the user-managed SYN 2IR music folder.
 * It deliberately does not create a foreground service or keep audio playing in-game.
 */
object LauncherMusicPlayer {
    private var player: MediaPlayer? = null
    private var currentPath: String? = null
    private var prepared = false
    private var wantsPlayback = false
    private var activityForeground = true
    private var resumeAfterForeground = false

    @JvmStatic
    @Synchronized
    fun play(context: Context, file: File) {
        releasePlayer()
        currentPath = file.absolutePath
        context.getSharedPreferences("launcher", Context.MODE_PRIVATE)
            .edit().putString("musicSelectedPath", currentPath).apply()
        wantsPlayback = true

        val next = MediaPlayer()
        player = next
        prepared = false
        try {
            next.setAudioAttributes(
                AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_MEDIA)
                    .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                    .build()
            )
            next.isLooping = true
            next.setOnPreparedListener { ready ->
                synchronized(this) {
                    if (player === ready && wantsPlayback) {
                        prepared = true
                        if (activityForeground) {
                            ready.start()
                            resumeAfterForeground = false
                        } else {
                            resumeAfterForeground = true
                        }
                    } else {
                        ready.release()
                    }
                }
            }
            next.setOnErrorListener { failed, _, _ ->
                synchronized(this) {
                    if (player === failed) {
                        player = null
                        prepared = false
                        wantsPlayback = false
                        resumeAfterForeground = false
                    }
                    failed.release()
                }
                true
            }
            next.setDataSource(file.absolutePath)
            next.prepareAsync()
        } catch (e: Exception) {
            player = null
            prepared = false
            wantsPlayback = false
            resumeAfterForeground = false
            next.release()
            throw e
        }
    }

    @Synchronized
    fun pauseForBackground() {
        activityForeground = false
        val active = player
        if (wantsPlayback && active != null) {
            resumeAfterForeground = true
            if (prepared && active.isPlaying) active.pause()
        }
    }

    /** Re-create the last selected track after the launcher process has been destroyed. */
    @JvmStatic
    @Synchronized
    fun restoreLastSelection(context: Context) {
        if (player != null || wantsPlayback) return
        val path = selectedPath(context) ?: return
        val file = File(path)
        if (!file.isFile || !file.canRead()) return
        runCatching { play(context.applicationContext, file) }
    }

    @Synchronized
    fun resumeInForeground() {
        activityForeground = true
        val active = player
        if (resumeAfterForeground && wantsPlayback && prepared && active != null) {
            runCatching { if (!active.isPlaying) active.start() }
            resumeAfterForeground = false
        }
    }

    /** Explicit user stop: release playback and forget the selected track. */
    @JvmStatic
    @Synchronized
    fun stop(context: Context) {
        releasePlayer()
        context.getSharedPreferences("launcher", Context.MODE_PRIVATE)
            .edit().remove("musicSelectedPath").apply()
    }

    /** Activity teardown: stop playback but retain the selected path for next launch. */
    @JvmStatic
    @Synchronized
    fun stopForExit() {
        releasePlayer()
    }

    private fun releasePlayer() {
        wantsPlayback = false
        resumeAfterForeground = false
        prepared = false
        player?.let {
            runCatching { it.stop() }
            it.release()
        }
        player = null
        activityForeground = true
    }

    @Synchronized
    fun isPlaying(): Boolean = player?.let { prepared && it.isPlaying } ?: false

    fun selectedPath(context: Context): String? =
        context.getSharedPreferences("launcher", Context.MODE_PRIVATE)
            .getString("musicSelectedPath", null)
}
