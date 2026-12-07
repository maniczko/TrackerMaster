package pl.tracker.companion

import android.content.Context
import android.content.Intent
import android.net.Uri

internal object CompanionHost {
    const val EXTRA_OPEN_SHEET = "tm_open_sheet"
    const val SHEET_NEW = "new"
    const val SHEET_PICK = "pick"
    const val SHEET_ACTIVE = "active"

    @JvmStatic
    fun syncFromNative(context: Context, stateJson: String) {
        val appContext = context.applicationContext ?: context
        val state = try {
            CompanionUiState.fromJson(stateJson)
        } catch (_: Throwable) {
            return
        }

        TrackerWidgetRenderer.updateAll(appContext, state)
        TrackerTileService.requestSync(appContext)

        when (state.status) {
            "running", "idle_paused" -> TimerForegroundService.sync(appContext, stateJson)
            "needs_review" -> {
                TimerForegroundService.stop(appContext)
                TimerForegroundService.showNeedsReviewAlert(appContext, state)
            }
            else -> TimerForegroundService.stop(appContext)
        }
    }

    fun emitOpenSheetToNative(mode: String) {
        try {
            CompanionNative.notifyOpenSheet(mode)
        } catch (_: Throwable) {
        }
    }

    fun launchAppIntent(context: Context, openSheet: String? = null): Intent {
        val pm = context.packageManager
        val intent = pm.getLaunchIntentForPackage(context.packageName) ?: Intent(Intent.ACTION_MAIN)
        intent.data = Uri.parse("trackermaster://companion/open/${openSheet ?: "home"}")
        if (openSheet != null) {
            intent.putExtra(EXTRA_OPEN_SHEET, openSheet)
        } else {
            intent.removeExtra(EXTRA_OPEN_SHEET)
        }
        intent.addFlags(
            Intent.FLAG_ACTIVITY_NEW_TASK or
                Intent.FLAG_ACTIVITY_SINGLE_TOP or
                Intent.FLAG_ACTIVITY_CLEAR_TOP,
        )
        return intent
    }
}
