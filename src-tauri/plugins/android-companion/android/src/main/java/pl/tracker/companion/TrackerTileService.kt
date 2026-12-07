package pl.tracker.companion

import android.app.PendingIntent
import android.content.ComponentName
import android.content.Context
import android.graphics.drawable.Icon
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.service.quicksettings.Tile
import android.service.quicksettings.TileService

class TrackerTileService : TileService() {
    private val mainHandler by lazy { Handler(Looper.getMainLooper()) }

    override fun onStartListening() {
        val appContext = applicationContext ?: this
        CompanionExecutors.io.execute {
            val state = readState(appContext) ?: return@execute
            mainHandler.post { applyState(state) }
        }
    }

    override fun onClick() {
        if (isLocked) {
            unlockAndRun { performToggle() }
        } else {
            performToggle()
        }
    }

    private fun performToggle() {
        val appContext = applicationContext ?: this
        CompanionExecutors.io.execute {
            val dataDir = CompanionNative.appDataDir(appContext)
            val bootCount = CompanionNative.readBootCount(appContext)
            val current = readState(appContext)
            if (current == null || current.status == "needs_review" || current.status == "empty") {
                mainHandler.post { openAppSafely(appContext) }
                return@execute
            }

            val updatedJson = when {
                (current.status == "running" || current.status == "idle_paused") && current.activeEntryId != null ->
                    CompanionNative.stopActive(appContext, dataDir, bootCount, current.activeEntryId)
                current.fallbackProjectId != null ->
                    CompanionNative.startOrSwitch(
                        appContext,
                        dataDir,
                        bootCount,
                        current.fallbackProjectId,
                        current.fallbackTaskId ?: 0L,
                        current.fallbackTaskId != null,
                        current.activeEntryId ?: 0L,
                        current.activeEntryId != null,
                        current.fallbackDescription,
                        when (current.fallbackBillable) {
                            true -> 1
                            false -> 0
                            null -> -1
                        },
                    )
                else -> {
                    mainHandler.post { openAppSafely(appContext) }
                    return@execute
                }
            }

            val updated = try {
                CompanionUiState.fromJson(updatedJson)
            } catch (_: Throwable) {
                null
            }
            if (updated?.actionApplied == true) {
                CompanionHaptics.tick(appContext)
            }
            CompanionHost.syncFromNative(appContext, updatedJson)
            if (updated != null) {
                mainHandler.post { applyState(updated) }
            }
        }
    }

    private fun openAppSafely(appContext: Context) {
        val launchIntent = CompanionHost.launchAppIntent(appContext)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            val pending = PendingIntent.getActivity(
                this,
                9201,
                launchIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            startActivityAndCollapse(pending)
        } else {
            @Suppress("DEPRECATION")
            startActivityAndCollapse(launchIntent)
        }
    }

    private fun applyState(state: CompanionUiState) {
        val tile = qsTile ?: return
        tile.icon = Icon.createWithResource(this, R.drawable.tm_stat_timer)
        when (state.status) {
            "running" -> {
                tile.state = Tile.STATE_ACTIVE
                tile.label = state.taskName
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    tile.subtitle = "${CompanionUiState.formatDuration(state.elapsedSeconds)} · ${state.projectPath}"
                }
            }
            "idle_paused" -> {
                tile.state = Tile.STATE_ACTIVE
                tile.label = "Wstrzymano"
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    tile.subtitle = "${state.taskName} · ${CompanionUiState.formatDuration(state.elapsedSeconds)}"
                }
            }
            "needs_review" -> {
                tile.state = Tile.STATE_INACTIVE
                tile.label = "Wymaga uwagi"
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    tile.subtitle = "Otwórz TrackerMaster"
                }
            }
            "idle" -> {
                tile.state = Tile.STATE_INACTIVE
                tile.label = state.taskName
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    tile.subtitle = "Start: ${state.projectPath}"
                }
            }
            else -> {
                tile.state = Tile.STATE_INACTIVE
                tile.label = getString(R.string.tm_qs_tile_label)
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    tile.subtitle = "Dodaj projekt"
                }
            }
        }
        tile.updateTile()
    }

    private fun readState(appContext: Context): CompanionUiState? = try {
        val json = CompanionNative.getWidgetState(
            appContext,
            CompanionNative.appDataDir(appContext),
            CompanionNative.readBootCount(appContext),
        )
        CompanionUiState.fromJson(json)
    } catch (_: Throwable) {
        null
    }

    companion object {
        internal fun requestSync(context: Context) {
            try {
                requestListeningState(context, ComponentName(context, TrackerTileService::class.java))
            } catch (_: Throwable) {
            }
        }
    }
}
