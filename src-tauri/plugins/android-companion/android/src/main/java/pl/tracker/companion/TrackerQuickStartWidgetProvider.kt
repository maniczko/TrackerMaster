package pl.tracker.companion

import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.Context

class TrackerQuickStartWidgetProvider : AppWidgetProvider() {
    override fun onUpdate(context: Context, appWidgetManager: AppWidgetManager, appWidgetIds: IntArray) {
        val appContext = context.applicationContext ?: context
        val pending = goAsync()
        CompanionExecutors.io.execute {
            try {
                val json = CompanionNative.getWidgetState(
                    appContext,
                    CompanionNative.appDataDir(appContext),
                    CompanionNative.readBootCount(appContext),
                )
                val state = CompanionUiState.fromJson(json)
                TrackerWidgetRenderer.updateQuickStartIds(appContext, appWidgetManager, appWidgetIds, state)
            } catch (_: Throwable) {
            } finally {
                pending.finish()
            }
        }
    }
}
