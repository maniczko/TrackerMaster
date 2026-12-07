package pl.tracker.companion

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
import androidx.core.app.NotificationCompat

class TimerForegroundService : Service() {
    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP_SERVICE) {
            stopForegroundCompat()
            stopSelf()
            return START_NOT_STICKY
        }

        ensureChannel(this)
        val rawJson = intent?.getStringExtra(EXTRA_STATE_JSON)
        if (rawJson != null) {
            val state = try {
                CompanionUiState.fromJson(rawJson)
            } catch (_: Throwable) {
                stopForegroundCompat()
                stopSelf()
                return START_NOT_STICKY
            }
            if (state.status != "running" && state.status != "idle_paused") {
                stopForegroundCompat()
                stopSelf()
                return START_NOT_STICKY
            }
            startWithNotification(buildLiveNotification(this, state))
            return START_STICKY
        }

        // Process recreated sticky service: enter foreground immediately, then sync real DB state.
        startWithNotification(buildPlaceholderNotification(this))
        CompanionExecutors.io.execute {
            val json = try {
                CompanionNative.getWidgetState(
                    applicationContext,
                    CompanionNative.appDataDir(applicationContext),
                    CompanionNative.readBootCount(applicationContext),
                )
            } catch (_: Throwable) {
                null
            }
            val state = json?.let {
                try {
                    CompanionUiState.fromJson(it)
                } catch (_: Throwable) {
                    null
                }
            }
            if (state != null && (state.status == "running" || state.status == "idle_paused")) {
                TrackerWidgetRenderer.updateAll(applicationContext, state)
                val nm = applicationContext.getSystemService(NotificationManager::class.java)
                try {
                    nm?.notify(LIVE_NOTIFICATION_ID, buildLiveNotification(applicationContext, state))
                } catch (_: SecurityException) {
                }
            } else {
                if (state != null) {
                    TrackerWidgetRenderer.updateAll(applicationContext, state)
                }
                stopForegroundCompat()
                stopSelf()
            }
        }
        return START_STICKY
    }

    override fun onTimeout(startId: Int) {
        stopForegroundCompat()
        stopSelf()
    }

    private fun startWithNotification(notification: Notification) {
        if (Build.VERSION.SDK_INT >= 34) {
            startForeground(
                LIVE_NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE,
            )
        } else {
            startForeground(LIVE_NOTIFICATION_ID, notification)
        }
    }

    private fun stopForegroundCompat() {
        stopForeground(STOP_FOREGROUND_REMOVE)
    }

    companion object {
        const val CHANNEL_ID = "trackermaster_live_timer"
        const val REVIEW_CHANNEL_ID = "trackermaster_timer_review"
        const val LIVE_NOTIFICATION_ID = 41001
        const val REVIEW_NOTIFICATION_ID = 41002
        const val EXTRA_STATE_JSON = "state_json"
        const val ACTION_STOP_SERVICE = "pl.tracker.companion.STOP_FGS"

        internal fun sync(context: Context, stateJson: String) {
            ensureChannel(context)
            context.getSystemService(NotificationManager::class.java)?.cancel(REVIEW_NOTIFICATION_ID)
            val intent = Intent(context, TimerForegroundService::class.java).apply {
                putExtra(EXTRA_STATE_JSON, stateJson)
            }
            try {
                context.startForegroundService(intent)
            } catch (_: Throwable) {
                // Background FGS restriction fallback: update notification without foreground promotion if permitted.
                val state = try {
                    CompanionUiState.fromJson(stateJson)
                } catch (_: Throwable) {
                    null
                } ?: return
                val nm = context.getSystemService(NotificationManager::class.java) ?: return
                try {
                    nm.notify(LIVE_NOTIFICATION_ID, buildLiveNotification(context, state))
                } catch (_: SecurityException) {
                }
            }
        }

        internal fun stop(context: Context) {
            val nm = context.getSystemService(NotificationManager::class.java)
            nm?.cancel(LIVE_NOTIFICATION_ID)
            nm?.cancel(REVIEW_NOTIFICATION_ID)
            val intent = Intent(context, TimerForegroundService::class.java).apply {
                action = ACTION_STOP_SERVICE
            }
            try {
                context.stopService(intent)
            } catch (_: Throwable) {
            }
        }

        internal fun showNeedsReviewAlert(context: Context, state: CompanionUiState) {
            ensureChannel(context)
            val nm = context.getSystemService(NotificationManager::class.java) ?: return
            val openPending = PendingIntent.getActivity(
                context,
                9101,
                CompanionHost.launchAppIntent(context),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            val notif = NotificationCompat.Builder(context, REVIEW_CHANNEL_ID)
                .setSmallIcon(R.drawable.tm_stat_timer)
                .setColor(0xFFB85636.toInt())
                .setContentTitle("Pomiar wymaga weryfikacji")
                .setContentText("${state.taskName} · ${state.projectPath}")
                .setContentIntent(openPending)
                .setAutoCancel(true)
                .build()
            try {
                nm.notify(REVIEW_NOTIFICATION_ID, notif)
            } catch (_: SecurityException) {
            }
        }

        private fun ensureChannel(context: Context) {
            val nm = context.getSystemService(NotificationManager::class.java) ?: return
            if (nm.getNotificationChannel(CHANNEL_ID) == null) {
                val live = NotificationChannel(
                    CHANNEL_ID,
                    context.getString(R.string.tm_notif_channel_name),
                    NotificationManager.IMPORTANCE_LOW,
                ).apply {
                    description = context.getString(R.string.tm_notif_channel_desc)
                    setShowBadge(false)
                    enableVibration(false)
                    setSound(null, null)
                }
                nm.createNotificationChannel(live)
            }
            if (nm.getNotificationChannel(REVIEW_CHANNEL_ID) == null) {
                val review = NotificationChannel(
                    REVIEW_CHANNEL_ID,
                    "Weryfikacja pomiaru",
                    NotificationManager.IMPORTANCE_DEFAULT,
                ).apply {
                    description = "Powiadomienia, gdy przerwany pomiar wymaga ręcznej weryfikacji"
                }
                nm.createNotificationChannel(review)
            }
        }

        private fun buildPlaceholderNotification(context: Context): Notification {
            val openPending = PendingIntent.getActivity(
                context,
                9001,
                CompanionHost.launchAppIntent(context),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            return NotificationCompat.Builder(context, CHANNEL_ID)
                .setSmallIcon(R.drawable.tm_stat_timer)
                .setColor(0xFF326E71.toInt())
                .setContentTitle("TrackerMaster")
                .setContentText("Synchronizacja pomiaru...")
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setContentIntent(openPending)
                .build()
        }

        private fun buildLiveNotification(context: Context, state: CompanionUiState): Notification {
            val openPending = PendingIntent.getActivity(
                context,
                9002,
                CompanionHost.launchAppIntent(context, CompanionHost.SHEET_ACTIVE),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            val builder = NotificationCompat.Builder(context, CHANNEL_ID)
                .setSmallIcon(R.drawable.tm_stat_timer)
                .setColor(0xFF326E71.toInt())
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
                .setContentIntent(openPending)

            if (state.status == "idle_paused") {
                val formatted = CompanionUiState.formatDuration(state.elapsedSeconds)
                builder.setContentTitle("Wstrzymano (bezczynność) · $formatted")
                builder.setContentText("${state.taskName} · ${state.projectPath}")
                builder.setUsesChronometer(false)
            } else {
                val anchorWallMs = System.currentTimeMillis() - state.elapsedSeconds * 1000L
                val body = if (state.description.isNotBlank()) {
                    "${state.projectPath} · ${state.description}"
                } else {
                    state.projectPath
                }
                builder.setContentTitle(state.taskName)
                builder.setContentText(body)
                builder.setWhen(anchorWallMs)
                builder.setShowWhen(true)
                builder.setUsesChronometer(true)
            }

            state.activeEntryId?.let { activeId ->
                val stopIntent = TimerActionReceiver.stopIntent(context, activeId)
                val stopPending = PendingIntent.getBroadcast(
                    context,
                    9003,
                    stopIntent,
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
                )
                builder.addAction(0, "Zatrzymaj", stopPending)
            }
            val pickPending = PendingIntent.getActivity(
                context,
                9004,
                CompanionHost.launchAppIntent(context, CompanionHost.SHEET_PICK),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            val newPending = PendingIntent.getActivity(
                context,
                9005,
                CompanionHost.launchAppIntent(context, CompanionHost.SHEET_NEW),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            builder.addAction(0, "Przełącz", pickPending)
            builder.addAction(0, "+ Wpis", newPending)
            return builder.build()
        }
    }
}
