package pl.tracker.companion

import android.app.Activity
import android.content.Intent
import android.webkit.WebView
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Plugin

@TauriPlugin
class CompanionPlugin(private val activity: Activity) : Plugin(activity) {
    override fun load(webView: WebView) {
        dispatchIntent(activity.intent)
    }

    override fun onNewIntent(intent: Intent) {
        activity.intent = intent
        dispatchIntent(intent)
    }

    private fun dispatchIntent(intent: Intent?) {
        val mode = intent?.getStringExtra(CompanionHost.EXTRA_OPEN_SHEET) ?: return
        intent.removeExtra(CompanionHost.EXTRA_OPEN_SHEET)
        if (mode == CompanionHost.SHEET_NEW ||
            mode == CompanionHost.SHEET_PICK ||
            mode == CompanionHost.SHEET_ACTIVE
        ) {
            CompanionHost.emitOpenSheetToNative(mode)
        }
    }
}
