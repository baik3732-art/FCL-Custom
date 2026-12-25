package com.tungsten.fcl.ui.setting

import android.content.Context
import android.media.AudioAttributes
import android.media.MediaPlayer
import android.widget.Toast
import androidx.appcompat.app.AlertDialog
import com.tungsten.fcl.R
import com.tungsten.fclauncher.utils.FCLPath
import java.io.File
import java.util.Locale

/**
 * Lightweight foreground-only player for the user-managed SYN 2IR music folder.
 * It deliberately does not create a foreground service or keep audio playing in-game.
 */
object LauncherMusicPlayer {
    /**
     * Show the local music library. This is opened from the single home-screen music-note
     * shortcut; the settings page only controls whether that shortcut is visible.
     */
    @JvmStatic
    fun showLibrary(context: Context) {
        val musicPath = FCLPath.MUSIC_DIR
        if (musicPath == null) {
            Toast.makeText(context, "请先授予启动器文件访问权限", Toast.LENGTH_LONG).show()
            return
        }
        val musicDir = File(musicPath)
        if (!musicDir.exists() && !musicDir.mkdirs()) {
            Toast.makeText(context, "无法创建音乐文件夹", Toast.LENGTH_LONG).show()
            return
        }
        val tracks = musicDir.listFiles { file ->
            if (!file.isFile) {
                false
            } else {
                when (file.extension.lowercase(Locale.ROOT)) {
                    "mp3", "m4a", "aac", "ogg", "wav", "flac" -> true
                    else -> false
                }
            }
        }?.sortedWith(compareBy(String.CASE_INSENSITIVE_ORDER) { it.name }).orEmpty()

        if (tracks.isEmpty()) {
            Toast.makeText(context, "音乐文件夹暂时为空：Music/SYN 2IR", Toast.LENGTH_LONG).show()
            return
        }

        AlertDialog.Builder(context)
            .setTitle(R.string.settings_launcher_music_library)
            .setItems(tracks.map { it.name }.toTypedArray()) { _, which ->
                try {
                    play(context, tracks[which])
                    Toast.makeText(context, "正在播放：${tracks[which].name}", Toast.LENGTH_SHORT).show()
                } catch (e: Exception) {
                    Toast.makeText(context, "无法播放该音频：${e.message}", Toast.LENGTH_LONG).show()
                }
            }
            .setPositiveButton("停止播放") { _, _ -> stop(context) }
            .setNegativeButton(R.string.dialog_negative, null)
            .show()
    }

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
