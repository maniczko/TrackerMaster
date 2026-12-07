package pl.tracker.companion

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Context
import android.content.res.Configuration
import android.os.Bundle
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
        val idx = (slot - 1).coerceIn(0, 7)
        return if (isDark) DARK_DOTS[idx] else LIGHT_DOTS[idx]
    }

    fun updateAll(context: Context, state: CompanionUiState) {
        val manager = AppWidgetManager.getInstance(context)
        val miniIds = manager.getAppWidgetIds(ComponentName(context, TrackerMiniWidgetProvider::class.java))
        updateMiniIds(context, manager, miniIds, state)

        val compactIds = manager.getAppWidgetIds(ComponentName(context, TrackerCompactWidgetProvider::class.java))
        updateCompactIds(context, manager, compactIds, state)

        val quickIds = manager.getAppWidgetIds(ComponentName(context, TrackerQuickStartWidgetProvider::class.java))
        updateQuickStartIds(context, manager, quickIds, state)
    }

    fun updateMiniIds(context: Context, manager: AppWidgetManager, ids: IntArray, state: CompanionUiState) {
        for (id in ids) {
            val options = manager.getAppWidgetOptions(id)
            manager.updateAppWidget(id, buildMiniViews(context, state, options))
        }
    }

    fun updateCompactIds(context: Context, manager: AppWidgetManager, ids: IntArray, state: CompanionUiState) {
        if (ids.isEmpty()) return
        val views = buildViews(context, state, R.layout.tm_widget_compact, quickStart = false, options = null)
        manager.updateAppWidget(ids, views)
    }

    fun updateQuickStartIds(context: Context, manager: AppWidgetManager, ids: IntArray, state: CompanionUiState) {
        for (id in ids) {
            val options = manager.getAppWidgetOptions(id)
            manager.updateAppWidget(id, buildViews(context, state, R.layout.tm_widget_quickstart, quickStart = true, options = options))
        }
    }

    private fun headerSheetIntent(context: Context, state: CompanionUiState): PendingIntent {
        val reqCode: Int
        val sheetMode: String?
        when (state.status) {
            "running", "idle_paused" -> {
                reqCode = 103
                sheetMode = CompanionHost.SHEET_ACTIVE
            }
            "idle" -> {
                reqCode = 105
                sheetMode = CompanionHost.SHEET_PICK
            }
            else -> {
                reqCode = 101
                sheetMode = null
            }
        }
        return PendingIntent.getActivity(
            context,
            reqCode,
            CompanionHost.launchAppIntent(context, sheetMode),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    private fun buildMiniViews(context: Context, state: CompanionUiState, options: Bundle?): RemoteViews {
        val views = RemoteViews(context.packageName, R.layout.tm_widget_mini)
        val isRunning = state.status == "running"
        val isPausedIdle = state.status == "idle_paused"
        val isNeedsReview = state.status == "needs_review"

        val rootBg = when {
            isRunning -> R.drawable.tm_widget_bg_running
            isNeedsReview -> R.drawable.tm_widget_bg_pending
            else -> R.drawable.tm_widget_bg
        }
        views.setInt(R.id.widget_mini_root, "setBackgroundResource", rootBg)

        val dotSlot = when {
            isRunning || isPausedIdle -> state.projectColour
            state.recent.isNotEmpty() -> state.recent.first().projectColour
            else -> state.projectColour
        }
        val dotTint = if (isNeedsReview) {
            ContextCompat.getColor(context, R.color.tm_widget_pending_text)
        } else {
            dotColour(context, dotSlot)
        }
        views.setInt(R.id.widget_mini_dot, "setColorFilter", dotTint)

        val minHeightDp = options?.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_HEIGHT, 72) ?: 72
        val shortLabel = when {
            isNeedsReview -> "Uwaga"
            isRunning || isPausedIdle -> state.taskName
            state.recent.isNotEmpty() -> state.recent.first().taskName
            state.fallbackProjectId != null -> state.taskName
            else -> "Tracker"
        }
        views.setTextViewText(R.id.widget_mini_label, shortLabel)
        views.setViewVisibility(R.id.widget_mini_label, if (minHeightDp >= 64) View.VISIBLE else View.GONE)

        if (isRunning) {
            val base = SystemClock.elapsedRealtime() - state.elapsedSeconds * 1000L
            views.setViewVisibility(R.id.widget_mini_chronometer, View.VISIBLE)
            views.setViewVisibility(R.id.widget_mini_status, View.GONE)
            views.setChronometer(R.id.widget_mini_chronometer, base, null, true)
        } else {
            views.setChronometer(R.id.widget_mini_chronometer, SystemClock.elapsedRealtime(), null, false)
            views.setViewVisibility(R.id.widget_mini_chronometer, View.GONE)
            views.setViewVisibility(R.id.widget_mini_status, View.VISIBLE)
            val statusText = when {
                isNeedsReview -> "UWAGA"
                isPausedIdle -> CompanionUiState.formatDuration(state.elapsedSeconds)
                state.fallbackProjectId != null -> "START"
                else -> "DODAJ"
            }
            views.setTextViewText(R.id.widget_mini_status, statusText)
            views.setTextColor(
                R.id.widget_mini_status,
                ContextCompat.getColor(
                    context,
                    if (isNeedsReview) R.color.tm_widget_pending_text else R.color.tm_widget_muted,
                ),
            )
        }

        val openPending = PendingIntent.getActivity(
            context,
            107,
            CompanionHost.launchAppIntent(context),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val actionPending: PendingIntent = when {
            isNeedsReview -> {
                views.setInt(R.id.widget_mini_action, "setBackgroundResource", R.drawable.tm_widget_pending_bg)
                views.setImageViewResource(R.id.widget_mini_action, R.drawable.tm_ic_warning)
                views.setInt(R.id.widget_mini_action, "setColorFilter", ContextCompat.getColor(context, R.color.tm_widget_pending_text))
                views.setContentDescription(R.id.widget_mini_action, "Zweryfikuj przerwany pomiar w aplikacji")
                openPending
            }
            (isRunning || isPausedIdle) && state.activeEntryId != null -> {
                views.setInt(R.id.widget_mini_action, "setBackgroundResource", R.drawable.tm_widget_stop_bg)
                views.setImageViewResource(R.id.widget_mini_action, R.drawable.tm_ic_stop)
                views.setInt(R.id.widget_mini_action, "setColorFilter", ContextCompat.getColor(context, R.color.tm_widget_on_stop))
                views.setContentDescription(R.id.widget_mini_action, "Zatrzymaj pomiar: ${state.taskName}")
                PendingIntent.getBroadcast(
                    context,
                    205,
                    TimerActionReceiver.stopIntent(context, state.activeEntryId),
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
                )
            }
            state.fallbackProjectId != null -> {
                views.setInt(R.id.widget_mini_action, "setBackgroundResource", R.drawable.tm_widget_play_bg)
                views.setImageViewResource(R.id.widget_mini_action, R.drawable.tm_ic_play)
                views.setInt(R.id.widget_mini_action, "setColorFilter", ContextCompat.getColor(context, R.color.tm_widget_on_accent))
                views.setContentDescription(R.id.widget_mini_action, "Rozpocznij pomiar: $shortLabel")
                PendingIntent.getBroadcast(
                    context,
                    206,
                    TimerActionReceiver.startOrSwitchIntent(
                        context = context,
                        projectId = state.fallbackProjectId,
                        taskId = state.fallbackTaskId,
                        expectedActiveId = state.activeEntryId,
                        slot = "m1",
                        description = state.fallbackDescription,
                        billable = state.fallbackBillable,
                    ),
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
                )
            }
            else -> {
                views.setInt(R.id.widget_mini_action, "setBackgroundResource", R.drawable.tm_widget_play_bg)
                views.setImageViewResource(R.id.widget_mini_action, R.drawable.tm_ic_play)
                views.setInt(R.id.widget_mini_action, "setColorFilter", ContextCompat.getColor(context, R.color.tm_widget_on_accent))
                views.setContentDescription(R.id.widget_mini_action, "Otwórz TrackerMaster")
                openPending
            }
        }
        views.setOnClickPendingIntent(R.id.widget_mini_action, actionPending)
        views.setOnClickPendingIntent(R.id.widget_mini_root, actionPending)
        return views
    }

    private fun buildViews(
        context: Context,
        state: CompanionUiState,
        layoutId: Int,
        quickStart: Boolean,
        options: Bundle?,
    ): RemoteViews {
        val views = RemoteViews(context.packageName, layoutId)
        val openPending = PendingIntent.getActivity(
            context,
            if (quickStart) 101 else 102,
            CompanionHost.launchAppIntent(context),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        views.setOnClickPendingIntent(R.id.widget_header_tap, headerSheetIntent(context, state))

        val isRunning = state.status == "running"
        val isPausedIdle = state.status == "idle_paused"
        val isNeedsReview = state.status == "needs_review"

        val rootBg = when {
            isRunning -> R.drawable.tm_widget_bg_running
            isNeedsReview -> R.drawable.tm_widget_bg_pending
            else -> R.drawable.tm_widget_bg
        }
        views.setInt(R.id.widget_root, "setBackgroundResource", rootBg)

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
            state.recent.isNotEmpty() -> {
                val first = state.recent.first()
                if (first.description.isNotBlank()) "${first.projectPath} · ${first.description}" else first.projectPath
            }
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
        views.setInt(
            R.id.widget_project_dot,
            "setColorFilter",
            if (isNeedsReview) ContextCompat.getColor(context, R.color.tm_widget_pending_text) else dotColour(context, dotSlot),
        )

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
            views.setTextColor(
                R.id.widget_clock_static,
                ContextCompat.getColor(
                    context,
                    if (isNeedsReview) R.color.tm_widget_pending_text else R.color.tm_widget_muted,
                ),
            )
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
            val minHeightDp = options?.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_HEIGHT, 110) ?: 110
            val maxRows = when {
                minHeightDp >= 220 -> 5
                minHeightDp >= 175 -> 4
                else -> 3
            }
            configureQuickStartRows(context, views, state, maxRows)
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
                    description = state.fallbackDescription,
                    billable = state.fallbackBillable,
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
        maxRows: Int,
    ) {
        val rowIds = intArrayOf(R.id.widget_row_1, R.id.widget_row_2, R.id.widget_row_3, R.id.widget_row_4, R.id.widget_row_5)
        val dotIds = intArrayOf(R.id.widget_row_dot_1, R.id.widget_row_dot_2, R.id.widget_row_dot_3, R.id.widget_row_dot_4, R.id.widget_row_dot_5)
        val starIds = intArrayOf(R.id.widget_row_star_1, R.id.widget_row_star_2, R.id.widget_row_star_3, R.id.widget_row_star_4, R.id.widget_row_star_5)
        val titleIds = intArrayOf(R.id.widget_row_title_1, R.id.widget_row_title_2, R.id.widget_row_title_3, R.id.widget_row_title_4, R.id.widget_row_title_5)
        val subIds = intArrayOf(R.id.widget_row_sub_1, R.id.widget_row_sub_2, R.id.widget_row_sub_3, R.id.widget_row_sub_4, R.id.widget_row_sub_5)
        val playIds = intArrayOf(R.id.widget_row_play_1, R.id.widget_row_play_2, R.id.widget_row_play_3, R.id.widget_row_play_4, R.id.widget_row_play_5)

        val accent = ContextCompat.getColor(context, R.color.tm_widget_accent)
        val stopColor = ContextCompat.getColor(context, R.color.tm_widget_stop)
        val isActive = state.status == "running" || state.status == "idle_paused"
        val isNeedsReview = state.status == "needs_review"

        views.setViewVisibility(R.id.widget_empty_hint, if (state.recent.isEmpty()) View.VISIBLE else View.GONE)
        for (i in 0 until rowIds.size) {
            if (i >= maxRows || i >= state.recent.size) {
                views.setViewVisibility(rowIds[i], View.GONE)
                continue
            }
            val item = state.recent[i]
            val rowIsActive = isActive && state.activeEntryId != null &&
                item.taskName == state.taskName &&
                item.projectPath == state.projectPath &&
                (item.description == state.description || (item.description.isBlank() && state.description.isBlank()))

            views.setViewVisibility(rowIds[i], View.VISIBLE)
            views.setInt(
                rowIds[i],
                "setBackgroundResource",
                if (rowIsActive) R.drawable.tm_widget_row_bg_running else R.drawable.tm_widget_row_bg,
            )
            views.setTextViewText(titleIds[i], item.taskName)
            val subText = if (item.description.isNotBlank()) "${item.projectPath} · ${item.description}" else item.projectPath
            views.setTextViewText(subIds[i], subText)
            views.setInt(dotIds[i], "setColorFilter", dotColour(context, item.projectColour))
            views.setViewVisibility(starIds[i], if (item.isFavorite) View.VISIBLE else View.GONE)

            if (isNeedsReview) {
                views.setImageViewResource(playIds[i], R.drawable.tm_ic_play)
                views.setInt(playIds[i], "setColorFilter", accent)
                views.setContentDescription(playIds[i], "Zweryfikuj w aplikacji")
                val openPending = PendingIntent.getActivity(
                    context,
                    300 + i,
                    CompanionHost.launchAppIntent(context),
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
                )
                views.setOnClickPendingIntent(playIds[i], openPending)
                views.setOnClickPendingIntent(rowIds[i], openPending)
            } else if (rowIsActive && state.activeEntryId != null) {
                views.setImageViewResource(playIds[i], R.drawable.tm_ic_stop)
                views.setInt(playIds[i], "setColorFilter", stopColor)
                views.setContentDescription(playIds[i], "Zatrzymaj: ${item.taskName}")
                val stopPending = PendingIntent.getBroadcast(
                    context,
                    300 + i,
                    TimerActionReceiver.stopIntent(context, state.activeEntryId),
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
                )
                views.setOnClickPendingIntent(playIds[i], stopPending)
                views.setOnClickPendingIntent(rowIds[i], stopPending)
            } else {
                views.setImageViewResource(playIds[i], R.drawable.tm_ic_play)
                views.setInt(playIds[i], "setColorFilter", accent)
                views.setContentDescription(playIds[i], "Uruchom: ${item.taskName}")
                val startIntent = TimerActionReceiver.startOrSwitchIntent(
                    context = context,
                    projectId = item.projectId,
                    taskId = item.taskId,
                    expectedActiveId = state.activeEntryId,
                    slot = "r$i",
                    description = item.description,
                    billable = item.billable,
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
