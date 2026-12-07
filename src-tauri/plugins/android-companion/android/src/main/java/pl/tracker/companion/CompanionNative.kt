package pl.tracker.companion

import android.content.Context
import android.os.Build
import android.provider.Settings
import java.io.File

internal object CompanionNative {
    init {
        System.loadLibrary("tracker_master_lib")
    }

    external fun getWidgetState(context: Context, dataDir: String, bootCount: Long): String

    external fun startOrSwitch(
        context: Context,
        dataDir: String,
        bootCount: Long,
        projectId: Long,
        taskId: Long,
        hasTask: Boolean,
        expectedActiveId: Long,
        hasExpectedActive: Boolean,
        description: String,
        billableOverride: Int,
    ): String

    external fun stopActive(context: Context, dataDir: String, bootCount: Long, expectedActiveId: Long): String

    external fun notifyOpenSheet(mode: String)

    fun appDataDir(context: Context): String {
        val dir = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            context.dataDir
        } else {
            File(context.applicationInfo.dataDir)
        }
        return dir.absolutePath
    }

    fun readBootCount(context: Context): Long = try {
        val count = Settings.Global.getInt(context.contentResolver, Settings.Global.BOOT_COUNT, -1)
        if (count > 0) count.toLong() else -1L
    } catch (_: Throwable) {
        -1L
    }
}
