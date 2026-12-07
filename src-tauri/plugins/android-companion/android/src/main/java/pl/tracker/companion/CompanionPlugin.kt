package pl.tracker.companion

import android.app.Activity
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Plugin

@TauriPlugin
class CompanionPlugin(private val activity: Activity) : Plugin(activity)
