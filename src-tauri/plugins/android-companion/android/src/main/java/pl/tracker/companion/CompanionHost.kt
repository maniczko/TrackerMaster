package pl.tracker.companion

import android.content.Context
import android.content.Intent

internal object CompanionHost {
    @JvmStatic
    fun syncFromNative(context: Context, stateJson: String) {
        val appContext = context.applicationContext ?: context
        val state = try {
            CompanionUiState.fromJson(stateJson)
        } catch (_: Throwable) {
            return
        }

        TrackerWidgetRenderer.updateAll(appContext, state)

        when (state.status) {
            "running", "idle_paused" -> TimerForegroundService.sync(appContext, stateJson)
            "needs_review" -> {
                TimerForegroundService.stop(appContext)
                TimerForegroundService.showNeedsReviewAlert(appContext, state)
            }
            else -> TimerForegroundService.stop(appContext)
        }
    }

    fun launchAppIntent(context: Context): Intent {
        val pm = context.packageManager
        val intent = pm.getLaunchIntentForPackage(context.packageName) ?: Intent(Intent.ACTION_MAIN)
        intent.addFlags(
            Intent.FLAG_ACTIVITY_NEW_TASK or
                Intent.FLAG_ACTIVITY_SINGLE_TOP or
                Intent.FLAG_ACTIVITY_CLEAR_TOP,
        )
        return intent
    }
}
