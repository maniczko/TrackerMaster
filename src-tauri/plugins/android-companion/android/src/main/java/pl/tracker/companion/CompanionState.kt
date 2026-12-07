package pl.tracker.companion

import org.json.JSONArray
import org.json.JSONObject

internal data class RecentWidgetItem(
    val projectId: Long,
    val taskId: Long?,
    val taskName: String,
    val projectPath: String,
    val projectColour: Int,
)

internal data class CompanionUiState(
    val status: String,
    val activeEntryId: Long?,
    val taskName: String,
    val projectPath: String,
    val projectColour: Int,
    val description: String,
    val elapsedSeconds: Long,
    val isIdle: Boolean,
    val recent: List<RecentWidgetItem>,
    val fallbackProjectId: Long?,
    val fallbackTaskId: Long?,
) {
    companion object {
        fun fromJson(raw: String): CompanionUiState {
            val obj = JSONObject(raw)
            val recentArr = obj.optJSONArray("recent") ?: JSONArray()
            val items = ArrayList<RecentWidgetItem>(recentArr.length())
            for (i in 0 until recentArr.length()) {
                val item = recentArr.optJSONObject(i) ?: continue
                val projectId = item.optLong("projectId", -1L)
                if (projectId <= 0L) continue
                val taskId = if (item.isNull("taskId")) null else item.optLong("taskId", -1L).takeIf { it > 0L }
                items.add(
                    RecentWidgetItem(
                        projectId = projectId,
                        taskId = taskId,
                        taskName = item.optString("taskName", "Bez zadania"),
                        projectPath = item.optString("projectPath", ""),
                        projectColour = item.optInt("projectColour", 1),
                    ),
                )
            }
            val activeId = if (obj.isNull("activeEntryId")) null else obj.optLong("activeEntryId", -1L).takeIf { it > 0L }
            val fbProject = if (obj.isNull("fallbackProjectId")) null else obj.optLong("fallbackProjectId", -1L).takeIf { it > 0L }
            val fbTask = if (obj.isNull("fallbackTaskId")) null else obj.optLong("fallbackTaskId", -1L).takeIf { it > 0L }
            return CompanionUiState(
                status = obj.optString("status", "empty"),
                activeEntryId = activeId,
                taskName = obj.optString("taskName", "TrackerMaster"),
                projectPath = obj.optString("projectPath", ""),
                projectColour = obj.optInt("projectColour", 1),
                description = obj.optString("description", ""),
                elapsedSeconds = obj.optLong("elapsedSeconds", 0L).coerceAtLeast(0L),
                isIdle = obj.optBoolean("isIdle", false),
                recent = items,
                fallbackProjectId = fbProject,
                fallbackTaskId = fbTask,
            )
        }

        fun formatDuration(seconds: Long): String {
            val safe = seconds.coerceAtLeast(0L)
            val h = safe / 3600L
            val m = (safe % 3600L) / 60L
            val s = safe % 60L
            return String.format("%02d:%02d:%02d", h, m, s)
        }
    }
}
