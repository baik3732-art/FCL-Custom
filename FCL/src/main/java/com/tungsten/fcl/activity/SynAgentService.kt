package com.tungsten.fcl.activity

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat

/** Visible foreground owner for long-running user-requested SYN AI work. */
class SynAgentService : Service() {
    private var agentWakeLock: PowerManager.WakeLock? = null

    override fun onCreate() {
        super.onCreate()
        createNotificationChannel()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> {
                updateNotification("正在停止当前任务……")
                SynAgentRuntime.cancelActiveTask()
                if (!SynAgentRuntime.isActive()) stopSelf(startId)
            }
            ACTION_UPDATE -> updateNotification(intent.getStringExtra(EXTRA_LABEL) ?: "SYN AI 正在后台运行")
            else -> {
                val label = intent?.getStringExtra(EXTRA_LABEL) ?: "SYN AI 正在后台运行"
                val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
                } else 0
                ServiceCompat.startForeground(this, NOTIFICATION_ID, buildNotification(label), type)
                acquireAgentWakeLock()
            }
        }
        return START_NOT_STICKY
    }

    private fun acquireAgentWakeLock() {
        if (agentWakeLock?.isHeld == true) return
        val manager = getSystemService(PowerManager::class.java)
        agentWakeLock = manager.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "SYN:AgentBackground").apply {
            setReferenceCounted(false)
            // Bound the CPU hold to six hours. The service releases it earlier when the task ends.
            acquire(6L * 60L * 60L * 1000L)
        }
    }

    private fun releaseAgentWakeLock() {
        runCatching { if (agentWakeLock?.isHeld == true) agentWakeLock?.release() }
        agentWakeLock = null
    }

    override fun onDestroy() {
        releaseAgentWakeLock()
        super.onDestroy()
    }

    private fun updateNotification(label: String) {
        getSystemService(NotificationManager::class.java).notify(NOTIFICATION_ID, buildNotification(label))
    }

    private fun buildNotification(label: String): Notification {
        val openIntent = Intent(this, ChatGPTActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        }
        val openPending = PendingIntent.getActivity(
            this, 0, openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val stopIntent = Intent(this, SynAgentService::class.java).apply { action = ACTION_STOP }
        val stopPending = PendingIntent.getService(
            this, 1, stopIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.stat_notify_sync)
            .setContentTitle("SYN AI 正在后台运行")
            .setContentText(label.take(140))
            .setStyle(NotificationCompat.BigTextStyle().bigText("$label\n离开聊天界面不会主动取消此任务。点击通知可返回，点击“停止任务”可取消。"))
            .setContentIntent(openPending)
            .addAction(android.R.drawable.ic_media_pause, "停止任务", stopPending)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .build()
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val manager = getSystemService(NotificationManager::class.java)
        if (manager.getNotificationChannel(CHANNEL_ID) != null) return
        manager.createNotificationChannel(
            NotificationChannel(CHANNEL_ID, "SYN AI 后台任务", NotificationManager.IMPORTANCE_LOW).apply {
                description = "显示正在执行的 AI 诊断、分析和本机修复任务"
                setShowBadge(false)
            }
        )
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        SynAgentRuntime.cancelActiveTask()
        releaseAgentWakeLock()
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf(startId)
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        super.onTaskRemoved(rootIntent)
    }

    companion object {
        private const val NOTIFICATION_ID = 1303
        private const val CHANNEL_ID = "syn_agent_background"
        private const val ACTION_STOP = "com.tungsten.fcl.action.STOP_SYN_AGENT"
        private const val ACTION_UPDATE = "com.tungsten.fcl.action.UPDATE_SYN_AGENT"
        private const val EXTRA_LABEL = "label"

        fun start(context: Context, label: String) {
            ContextCompat.startForegroundService(
                context,
                Intent(context, SynAgentService::class.java).putExtra(EXTRA_LABEL, label)
            )
        }

        fun update(context: Context, label: String) {
            runCatching {
                context.startService(
                    Intent(context, SynAgentService::class.java)
                        .setAction(ACTION_UPDATE)
                        .putExtra(EXTRA_LABEL, label)
                )
            }
        }

        fun finish(context: Context) {
            context.stopService(Intent(context, SynAgentService::class.java))
        }
    }
}
