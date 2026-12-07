package pl.tracker.companion

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Context
import android.content.res.Configuration
import android.os.SystemClock
import android.view.View
import android.widget.RemoteViews
import androidx.core.content.ContextCompat

internal object TrackerWidgetRenderer {
    private val LIGHT_DOTS = intArrayOf(
        0xFF326E71.toInt(),
        0xFF2F7D57.toInt(),
        0xFF6D7D36.toInt(),
        0xFF9C6F21.toInt(),
        0xFF874E8E.toInt(),
        0xFF55609E.toInt(),
        0xFF2F6F9F.toInt(),
        0xFF5E6B78.toInt(),
    )

    private val DARK_DOTS = intArrayOf(
        0xFF629D9B.toInt(),
        0xFF659D7F.toInt(),
        0xFF899961.toInt(),
        0xFFB28E4D.toInt(),
        0xFFA583AC.toInt(),
        0xFF8189B7.toInt(),
        0xFF6594B8.toInt(),
        0xFF88919B.toInt(),
    )

    private fun dotColour(context: Context, slot: Int): Int {
        val isDark = (context.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
            Configuration.UI_MODE_NIGHT_YES
        val idx = ((slot - 1).coerceIn(0, 7))
        return if (isDark) DARK_DOTS[idx] else LIGHT_DOTS[idx]
    }

    fun updateAll(context: Context, state: CompanionUiState) {
        val manager = AppWidgetManager.getInstance(context)
        val compactIds = manager.getAppWidgetIds(
            ComponentName(context, TrackerCompactWidgetProvider::class.java),
        )
        if (compactIds.isNotEmpty()) {
            val views = buildViews(context, state, R.layout.tm_widget_compact, quickStart = false)
            manager.updateAppWidget(compactIds, views)
        }

        val quickIds = manager.getAppWidgetIds(
            ComponentName(context, TrackerQuickStartWidgetProvider::class.java),
        )
        if (quickIds.isNotEmpty()) {
            val views = buildViews(context, state, R.layout.tm_widget_quickstart, quickStart = true)
            manager.updateAppWidget(quickIds, views)
        }
    }

    fun updateCompactIds(context: Context, manager: AppWidgetManager, ids: IntArray, state: CompanionUiState) {
        if (ids.isEmpty()) return
        val views = buildViews(context, state, R.layout.tm_widget_compact, quickStart = false)
        manager.updateAppWidget(ids, views)
    }

    fun updateQuickStartIds(context: Context, manager: AppWidgetManager, ids: IntArray, state: CompanionUiState) {
        if (ids.isEmpty()) return
        val views = buildViews(context, state, R.layout.tm_widget_quickstart, quickStart = true)
        manager.updateAppWidget(ids, views)
    }

    private fun buildViews(
        context: Context,
        state: CompanionUiState,
        layoutId: Int,
        quickStart: Boolean,
    ): RemoteViews {
        val views = RemoteViews(context.packageName, layoutId)
        val openPending = PendingIntent.getActivity(
            context,
            if (quickStart) 101 else 102,
            CompanionHost.launchAppIntent(context),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        views.setOnClickPendingIntent(R.id.widget_header_tap, openPending)

        val isRunning = state.status == "running"
        val isPausedIdle = state.status == "idle_paused"
        val isNeedsReview = state.status == "needs_review"

        views.setInt(
            R.id.widget_root,
            "setBackgroundResource",
            if (isRunning) R.drawable.tm_widget_bg_running else R.drawable.tm_widget_bg,
        )

        val title = when {
            isNeedsReview -> "Pomiar wymaga weryfikacji"
            isRunning || isPausedIdle -> state.taskName
            state.recent.isNotEmpty() -> state.recent.first().taskName
            state.fallbackProjectId != null -> state.taskName
            else -> "TrackerMaster"
        }
        val subtitle = when {
            isNeedsReview -> "Dotknij, aby zweryfikować w aplikacji"
            isPausedIdle -> "${state.projectPath} · bezczynność"
            isRunning -> if (state.description.isNotBlank()) "${state.projectPath} · ${state.description}" else state.projectPath
            state.recent.isNotEmpty() -> state.recent.first().projectPath
            state.fallbackProjectId != null -> state.projectPath
            else -> "Dodaj projekt w aplikacji"
        }
        val dotSlot = when {
            isRunning || isPausedIdle -> state.projectColour
            state.recent.isNotEmpty() -> state.recent.first().projectColour
            else -> state.projectColour
        }
        views.setTextViewText(R.id.widget_title, title)
        views.setTextViewText(R.id.widget_subtitle, subtitle)
        views.setInt(R.id.widget_project_dot, "setColorFilter", dotColour(context, dotSlot))

        if (isRunning) {
            val base = SystemClock.elapsedRealtime() - state.elapsedSeconds * 1000L
            views.setViewVisibility(R.id.widget_chronometer, View.VISIBLE)
            views.setViewVisibility(R.id.widget_clock_static, View.GONE)
            views.setChronometer(R.id.widget_chronometer, base, null, true)
        } else {
            views.setChronometer(R.id.widget_chronometer, SystemClock.elapsedRealtime(), null, false)
            views.setViewVisibility(R.id.widget_chronometer, View.GONE)
            views.setViewVisibility(R.id.widget_clock_static, View.VISIBLE)
            val clockText = when {
                isNeedsReview -> "—:—:—"
                isPausedIdle -> CompanionUiState.formatDuration(state.elapsedSeconds)
                else -> "00:00:00"
            }
            views.setTextViewText(R.id.widget_clock_static, clockText)
            val clockColor = if (isNeedsReview) {
                ContextCompat.getColor(context, R.color.tm_widget_pending_text)
            } else {
                ContextCompat.getColor(context, R.color.tm_widget_muted)
            }
            views.setTextColor(R.id.widget_clock_static, clockColor)
        }

        configureMainButton(context, views, state, quickStart, openPending)
        val addTarget = if (isNeedsReview || state.status == "empty") {
            openPending
        } else {
            PendingIntent.getActivity(
                context,
                if (quickStart) 111 else 112,
                CompanionHost.launchAppIntent(context, CompanionHost.SHEET_NEW),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
        }
        views.setInt(
            R.id.widget_add_entry,
            "setColorFilter",
            ContextCompat.getColor(context, R.color.tm_widget_accent),
        )
        views.setOnClickPendingIntent(R.id.widget_add_entry, addTarget)
        if (quickStart) {
            configureQuickStartRows(context, views, state)
        }
        return views
    }

    private fun configureMainButton(
        context: Context,
        views: RemoteViews,
        state: CompanionUiState,
        quickStart: Boolean,
        openPending: PendingIntent,
    ) {
        val isRunning = state.status == "running"
        val isPausedIdle = state.status == "idle_paused"
        val isNeedsReview = state.status == "needs_review"

        when {
            isNeedsReview -> {
                views.setInt(R.id.widget_main_action, "setBackgroundResource", R.drawable.tm_widget_pending_bg)
                views.setImageViewResource(R.id.widget_main_action, R.drawable.tm_ic_warning)
                views.setInt(
                    R.id.widget_main_action,
                    "setColorFilter",
                    ContextCompat.getColor(context, R.color.tm_widget_pending_text),
                )
                views.setContentDescription(R.id.widget_main_action, "Zweryfikuj przerwany pomiar w aplikacji")
                views.setOnClickPendingIntent(R.id.widget_main_action, openPending)
            }
            (isRunning || isPausedIdle) && state.activeEntryId != null -> {
                views.setInt(R.id.widget_main_action, "setBackgroundResource", R.drawable.tm_widget_stop_bg)
                views.setImageViewResource(R.id.widget_main_action, R.drawable.tm_ic_stop)
                views.setInt(
                    R.id.widget_main_action,
                    "setColorFilter",
                    ContextCompat.getColor(context, R.color.tm_widget_on_stop),
                )
                views.setContentDescription(R.id.widget_main_action, "Zatrzymaj aktywny pomiar")
                val stopIntent = TimerActionReceiver.stopIntent(context, state.activeEntryId)
                val stopPending = PendingIntent.getBroadcast(
                    context,
                    if (quickStart) 201 else 202,
                    stopIntent,
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
                )
                views.setOnClickPendingIntent(R.id.widget_main_action, stopPending)
            }
            state.fallbackProjectId != null -> {
                views.setInt(R.id.widget_main_action, "setBackgroundResource", R.drawable.tm_widget_play_bg)
                views.setImageViewResource(R.id.widget_main_action, R.drawable.tm_ic_play)
                views.setInt(
                    R.id.widget_main_action,
                    "setColorFilter",
                    ContextCompat.getColor(context, R.color.tm_widget_on_accent),
                )
                views.setContentDescription(R.id.widget_main_action, "Rozpocznij pomiar")
                val startIntent = TimerActionReceiver.startOrSwitchIntent(
                    context = context,
                    projectId = state.fallbackProjectId,
                    taskId = state.fallbackTaskId,
                    expectedActiveId = state.activeEntryId,
                    slot = if (quickStart) "qm" else "cm",
                )
                val startPending = PendingIntent.getBroadcast(
                    context,
                    if (quickStart) 203 else 204,
                    startIntent,
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
                )
                views.setOnClickPendingIntent(R.id.widget_main_action, startPending)
            }
            else -> {
                views.setInt(R.id.widget_main_action, "setBackgroundResource", R.drawable.tm_widget_play_bg)
                views.setImageViewResource(R.id.widget_main_action, R.drawable.tm_ic_play)
                views.setInt(
                    R.id.widget_main_action,
                    "setColorFilter",
                    ContextCompat.getColor(context, R.color.tm_widget_on_accent),
                )
                views.setContentDescription(R.id.widget_main_action, "Otwórz TrackerMaster")
                views.setOnClickPendingIntent(R.id.widget_main_action, openPending)
            }
        }
    }

    private fun configureQuickStartRows(
        context: Context,
        views: RemoteViews,
        state: CompanionUiState,
    ) {
        val rowIds = intArrayOf(R.id.widget_row_1, R.id.widget_row_2, R.id.widget_row_3)
        val dotIds = intArrayOf(R.id.widget_row_dot_1, R.id.widget_row_dot_2, R.id.widget_row_dot_3)
        val titleIds = intArrayOf(R.id.widget_row_title_1, R.id.widget_row_title_2, R.id.widget_row_title_3)
        val subIds = intArrayOf(R.id.widget_row_sub_1, R.id.widget_row_sub_2, R.id.widget_row_sub_3)
        val playIds = intArrayOf(R.id.widget_row_play_1, R.id.widget_row_play_2, R.id.widget_row_play_3)

        val accent = ContextCompat.getColor(context, R.color.tm_widget_accent)
        val isNeedsReview = state.status == "needs_review"

        views.setViewVisibility(R.id.widget_empty_hint, if (state.recent.isEmpty()) View.VISIBLE else View.GONE)
        for (i in 0 until 3) {
            if (i >= state.recent.size) {
                views.setViewVisibility(rowIds[i], View.GONE)
                continue
            }
            val item = state.recent[i]
            views.setViewVisibility(rowIds[i], View.VISIBLE)
            views.setTextViewText(titleIds[i], item.taskName)
            views.setTextViewText(subIds[i], item.projectPath)
            views.setInt(dotIds[i], "setColorFilter", dotColour(context, item.projectColour))
            views.setImageViewResource(playIds[i], R.drawable.tm_ic_play)
            views.setInt(playIds[i], "setColorFilter", accent)
            views.setContentDescription(playIds[i], "Uruchom: ${item.taskName}")

            if (isNeedsReview) {
                val openPending = PendingIntent.getActivity(
                    context,
                    300 + i,
                    CompanionHost.launchAppIntent(context),
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
                )
                views.setOnClickPendingIntent(playIds[i], openPending)
                views.setOnClickPendingIntent(rowIds[i], openPending)
            } else {
                val startIntent = TimerActionReceiver.startOrSwitchIntent(
                    context = context,
                    projectId = item.projectId,
                    taskId = item.taskId,
                    expectedActiveId = state.activeEntryId,
                    slot = "r$i",
                )
                val rowPending = PendingIntent.getBroadcast(
                    context,
                    300 + i,
                    startIntent,
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
                )
                views.setOnClickPendingIntent(playIds[i], rowPending)
                views.setOnClickPendingIntent(rowIds[i], rowPending)
            }
        }
    }
}
