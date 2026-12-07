package pl.tracker.companion

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.net.Uri
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

internal object CompanionExecutors {
    val io: ExecutorService = Executors.newSingleThreadExecutor()
}

class TimerActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val appContext = context.applicationContext ?: context
        val action = intent.action ?: return
        val pending = goAsync()
        CompanionExecutors.io.execute {
            try {
                val dataDir = CompanionNative.appDataDir(appContext)
                val bootCount = CompanionNative.readBootCount(appContext)
                val stateJson = when (action) {
                    ACTION_STOP -> {
                        val expectedId = intent.getLongExtra(EXTRA_EXPECTED_ACTIVE_ID, -1L)
                        if (expectedId > 0L) {
                            CompanionNative.stopActive(appContext, dataDir, bootCount, expectedId)
                        } else {
                            CompanionNative.getWidgetState(appContext, dataDir, bootCount)
                        }
                    }
                    ACTION_START_OR_SWITCH -> {
                        val projectId = intent.getLongExtra(EXTRA_PROJECT_ID, -1L)
                        val taskId = intent.getLongExtra(EXTRA_TASK_ID, -1L)
                        val hasTask = intent.getBooleanExtra(EXTRA_HAS_TASK, false)
                        val expectedActiveId = intent.getLongExtra(EXTRA_EXPECTED_ACTIVE_ID, -1L)
                        val hasExpectedActive = intent.getBooleanExtra(EXTRA_HAS_EXPECTED_ACTIVE, false)
                        val description = intent.getStringExtra(EXTRA_DESCRIPTION) ?: ""
                        val billableOverride = intent.getIntExtra(EXTRA_BILLABLE_OVERRIDE, -1)
                        if (projectId > 0L) {
                            CompanionNative.startOrSwitch(
                                appContext,
                                dataDir,
                                bootCount,
                                projectId,
                                taskId,
                                hasTask,
                                expectedActiveId,
                                hasExpectedActive,
                                description,
                                billableOverride,
                            )
                        } else {
                            CompanionNative.getWidgetState(appContext, dataDir, bootCount)
                        }
                    }
                    else -> CompanionNative.getWidgetState(appContext, dataDir, bootCount)
                }
                val parsed = try {
                    CompanionUiState.fromJson(stateJson)
                } catch (_: Throwable) {
                    null
                }
                if (parsed?.actionApplied == true) {
                    CompanionHaptics.tick(appContext)
                }
                CompanionHost.syncFromNative(appContext, stateJson)
            } catch (_: Throwable) {
            } finally {
                pending.finish()
            }
        }
    }

    companion object {
        const val ACTION_STOP = "pl.tracker.companion.ACTION_STOP"
        const val ACTION_START_OR_SWITCH = "pl.tracker.companion.ACTION_START_OR_SWITCH"
        const val EXTRA_PROJECT_ID = "project_id"
        const val EXTRA_TASK_ID = "task_id"
        const val EXTRA_HAS_TASK = "has_task"
        const val EXTRA_EXPECTED_ACTIVE_ID = "expected_active_id"
        const val EXTRA_HAS_EXPECTED_ACTIVE = "has_expected_active"
        const val EXTRA_DESCRIPTION = "description"
        const val EXTRA_BILLABLE_OVERRIDE = "billable_override"

        fun stopIntent(context: Context, expectedActiveId: Long): Intent =
            Intent(context, TimerActionReceiver::class.java).apply {
                action = ACTION_STOP
                data = Uri.parse("trackermaster://companion/stop/$expectedActiveId")
                putExtra(EXTRA_EXPECTED_ACTIVE_ID, expectedActiveId)
            }

        fun startOrSwitchIntent(
            context: Context,
            projectId: Long,
            taskId: Long?,
            expectedActiveId: Long?,
            slot: String,
            description: String = "",
            billable: Boolean? = null,
        ): Intent = Intent(context, TimerActionReceiver::class.java).apply {
            action = ACTION_START_OR_SWITCH
            data = Uri.parse("trackermaster://companion/start/$slot/$projectId/${taskId ?: 0L}")
            putExtra(EXTRA_PROJECT_ID, projectId)
            putExtra(EXTRA_TASK_ID, taskId ?: 0L)
            putExtra(EXTRA_HAS_TASK, taskId != null)
            putExtra(EXTRA_EXPECTED_ACTIVE_ID, expectedActiveId ?: 0L)
            putExtra(EXTRA_HAS_EXPECTED_ACTIVE, expectedActiveId != null)
            putExtra(EXTRA_DESCRIPTION, description)
            putExtra(
                EXTRA_BILLABLE_OVERRIDE,
                when (billable) {
                    true -> 1
                    false -> 0
                    null -> -1
                },
            )
        }
    }
}
