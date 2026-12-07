//! Android home-screen widgets (Compact 4x1 & Quick-Start 4x2) and Foreground Service live
//! stopwatch companion state, backed by the same SQLite rules and boot-monotonic clock anchor.

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

pub const WIDGET_DEBOUNCE_MS: u64 = 600;
pub const WIDGET_QUICKSTART_LIMIT: usize = 5;
static PENDING_OPEN_SHEET: Mutex<Option<String>> = Mutex::new(None);

pub(crate) fn take_pending_sheet() -> Option<String> {
    PENDING_OPEN_SHEET.lock().ok().and_then(|mut guard| guard.take())
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CompanionRecentItem {
    pub project_id: i64,
    pub task_id: Option<i64>,
    pub task_name: String,
    pub project_path: String,
    pub project_colour: u8,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub is_favorite: bool,
    #[serde(default)]
    pub billable: Option<bool>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CompanionState {
    pub status: String,
    pub active_entry_id: Option<i64>,
    pub task_name: String,
    pub project_path: String,
    pub project_colour: u8,
    pub description: String,
    pub elapsed_seconds: u64,
    pub is_idle: bool,
    #[serde(default)]
    pub billable: bool,
    pub recent: Vec<CompanionRecentItem>,
    pub fallback_project_id: Option<i64>,
    pub fallback_task_id: Option<i64>,
    #[serde(default)]
    pub fallback_description: String,
    #[serde(default)]
    pub fallback_billable: Option<bool>,
    #[serde(default)]
    pub action_applied: bool,
}

/// Deterministic project slot 1..=8 matching `projectColour()` in `src/miniTimerModel.ts`.
pub fn project_colour_slot(project_id: i64) -> u8 {
    (project_id.rem_euclid(8) + 1) as u8
}

/// Atomic rapid double-tap debounce matching the desktop UI action-settle guard.
pub fn allow_widget_action(last_action_ms: &AtomicU64, now_ms: u64, window_ms: u64) -> bool {
    last_action_ms
        .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |prev| {
            if prev != 0 && now_ms.saturating_sub(prev) < window_ms {
                None
            } else {
                Some(now_ms.max(1))
            }
        })
        .is_ok()
}

fn client_display_labels(clients: &[crate::Client]) -> HashMap<i64, String> {
    let mut counts: HashMap<String, usize> = HashMap::new();
    for client in clients {
        let key = client.name.trim().to_lowercase();
        *counts.entry(key).or_insert(0) += 1;
    }
    let mut out = HashMap::with_capacity(clients.len());
    for client in clients {
        let key = client.name.trim().to_lowercase();
        if counts.get(&key).copied().unwrap_or(0) > 1 {
            out.insert(client.id, format!("{} (#{})", client.name, client.id));
        } else {
            out.insert(client.id, client.name.clone());
        }
    }
    out
}

/// Build the compact companion state for notification & home-screen widgets from a `Snapshot`.
pub(crate) fn build_companion_state(snap: &crate::Snapshot) -> CompanionState {
    let labels = client_display_labels(&snap.clients);
    let client_map: HashMap<i64, &crate::Client> =
        snap.clients.iter().map(|c| (c.id, c)).collect();
    let project_map: HashMap<i64, &crate::Project> =
        snap.projects.iter().map(|p| (p.id, p)).collect();
    let task_map: HashMap<i64, &crate::Task> = snap.tasks.iter().map(|t| (t.id, t)).collect();

    let mut recent = Vec::with_capacity(WIDGET_QUICKSTART_LIMIT);
    let mut seen_exact: HashSet<(i64, Option<i64>, String)> = HashSet::new();
    let mut seen_pairs: HashSet<(i64, Option<i64>)> = HashSet::new();

    let push_candidate = |recent: &mut Vec<CompanionRecentItem>,
                          seen_exact: &mut HashSet<(i64, Option<i64>, String)>,
                          seen_pairs: &mut HashSet<(i64, Option<i64>)>,
                          project_id: i64,
                          task_id: Option<i64>,
                          description: String,
                          is_favorite: bool,
                          billable: Option<bool>| {
        if recent.len() >= WIDGET_QUICKSTART_LIMIT {
            return;
        }
        let Some(project) = project_map.get(&project_id) else {
            return;
        };
        let Some(client) = client_map.get(&project.client_id) else {
            return;
        };
        if project.archived || client.archived {
            return;
        }
        let task_name = if let Some(tid) = task_id {
            let Some(task) = task_map.get(&tid) else {
                return;
            };
            if task.archived || task.project_id != project.id {
                return;
            }
            task.name.clone()
        } else {
            "Bez zadania".to_string()
        };
        if !is_favorite && seen_pairs.contains(&(project.id, task_id)) {
            return;
        }
        if !seen_exact.insert((project.id, task_id, description.clone())) {
            return;
        }
        seen_pairs.insert((project.id, task_id));
        let client_label = labels
            .get(&client.id)
            .map(String::as_str)
            .unwrap_or(&client.name);
        recent.push(CompanionRecentItem {
            project_id: project.id,
            task_id,
            task_name,
            project_path: format!("{client_label} / {}", project.name),
            project_colour: project_colour_slot(project.id),
            description,
            is_favorite,
            billable,
        });
    };

    // Pinned favorites lead Quick-Start slots with their saved description & billing preference.
    for fav in &snap.favorites {
        if recent.len() >= WIDGET_QUICKSTART_LIMIT {
            break;
        }
        push_candidate(
            &mut recent,
            &mut seen_exact,
            &mut seen_pairs,
            fav.project_id,
            fav.task_id,
            fav.description.clone(),
            true,
            Some(fav.billable),
        );
    }

    for entry in &snap.entries {
        if recent.len() >= WIDGET_QUICKSTART_LIMIT {
            break;
        }
        push_candidate(
            &mut recent,
            &mut seen_exact,
            &mut seen_pairs,
            entry.project_id,
            entry.task_id,
            String::new(),
            false,
            None,
        );
    }

    // Backfill remaining quick-start slots from active choices so new setups can 1-tap start immediately.
    if recent.len() < WIDGET_QUICKSTART_LIMIT {
        for task in &snap.tasks {
            if recent.len() >= WIDGET_QUICKSTART_LIMIT {
                break;
            }
            if task.archived {
                continue;
            }
            push_candidate(
                &mut recent,
                &mut seen_exact,
                &mut seen_pairs,
                task.project_id,
                Some(task.id),
                String::new(),
                false,
                None,
            );
        }
    }
    if recent.len() < WIDGET_QUICKSTART_LIMIT {
        for project in &snap.projects {
            if recent.len() >= WIDGET_QUICKSTART_LIMIT {
                break;
            }
            push_candidate(
                &mut recent,
                &mut seen_exact,
                &mut seen_pairs,
                project.id,
                None,
                String::new(),
                false,
                None,
            );
        }
    }

    let fallback_project_id = recent.first().map(|item| item.project_id);
    let fallback_task_id = recent.first().and_then(|item| item.task_id);
    let fallback_description = recent.first().map(|item| item.description.clone()).unwrap_or_default();
    let fallback_billable = recent.first().and_then(|item| item.billable);

    if let Some(active) = &snap.active {
        let project = project_map.get(&active.project_id);
        let client = project.and_then(|p| client_map.get(&p.client_id));
        let task = active.task_id.and_then(|tid| task_map.get(&tid));
        let client_label = client
            .and_then(|c| labels.get(&c.id).map(String::as_str))
            .unwrap_or("—");
        let project_name = project.map(|p| p.name.as_str()).unwrap_or("—");
        let task_name = if let Some(t) = task {
            t.name.clone()
        } else if active.task_id.is_some() {
            "Nieznane zadanie".to_string()
        } else {
            "Bez zadania".to_string()
        };
        let needs_review = active.recovered || active.uncertain;
        let is_idle = !needs_review && active.open_idle_started_ms.is_some();
        let status = if needs_review {
            "needs_review"
        } else if is_idle {
            "idle_paused"
        } else {
            "running"
        };
        let elapsed_seconds = if needs_review {
            0
        } else {
            active.elapsed_seconds.unwrap_or(0).max(0) as u64
        };
        return CompanionState {
            status: status.to_string(),
            active_entry_id: Some(active.id),
            task_name,
            project_path: format!("{client_label} / {project_name}"),
            project_colour: project_colour_slot(active.project_id),
            description: active.description.clone(),
            elapsed_seconds,
            is_idle,
            billable: active.billable,
            recent,
            fallback_project_id,
            fallback_task_id,
            fallback_description,
            fallback_billable,
            action_applied: false,
        };
    }

    if let Some(first) = recent.first() {
        let default_billable = first
            .billable
            .or_else(|| project_map.get(&first.project_id).map(|p| p.billable))
            .unwrap_or(false);
        CompanionState {
            status: "idle".to_string(),
            active_entry_id: None,
            task_name: first.task_name.clone(),
            project_path: first.project_path.clone(),
            project_colour: first.project_colour,
            description: first.description.clone(),
            elapsed_seconds: 0,
            is_idle: false,
            billable: default_billable,
            recent,
            fallback_project_id,
            fallback_task_id,
            fallback_description,
            fallback_billable,
            action_applied: false,
        }
    } else {
        CompanionState {
            status: "empty".to_string(),
            active_entry_id: None,
            task_name: "TrackerMaster".to_string(),
            project_path: "Dodaj projekt w aplikacji".to_string(),
            project_colour: 1,
            description: String::new(),
            elapsed_seconds: 0,
            is_idle: false,
            billable: false,
            recent,
            fallback_project_id: None,
            fallback_task_id: None,
            fallback_description: String::new(),
            fallback_billable: None,
            action_applied: false,
        }
    }
}

pub fn empty_companion_state() -> CompanionState {
    CompanionState {
        status: "empty".to_string(),
        active_entry_id: None,
        task_name: "TrackerMaster".to_string(),
        project_path: "Otwórz TrackerMaster".to_string(),
        project_colour: 1,
        description: String::new(),
        elapsed_seconds: 0,
        is_idle: false,
        billable: false,
        recent: Vec::new(),
        fallback_project_id: None,
        fallback_task_id: None,
        fallback_description: String::new(),
        fallback_billable: None,
        action_applied: false,
    }
}

#[cfg(any(target_os = "android", test))]
pub(crate) fn open_verified_tracker(
    dir: &std::path::Path,
    explicit_boot_count: Option<u64>,
) -> Result<crate::Tracker, String> {
    let db_path = dir.join("tracker.sqlite3");
    if !db_path.exists() {
        return Err("Brak lokalnej bazy danych.".into());
    }
    crate::storage_safety::preflight_existing(&db_path)
        .map_err(|_| "Nie można zweryfikować bazy danych.".to_string())?;
    let db = rusqlite::Connection::open(&db_path).map_err(crate::db_err)?;
    db.busy_timeout(std::time::Duration::from_secs(5))
        .map_err(crate::db_err)?;
    db.pragma_update(None, "foreign_keys", true)
        .map_err(crate::db_err)?;
    let version: i64 = db
        .pragma_query_value(None, "user_version", |r| r.get(0))
        .map_err(crate::db_err)?;
    if version != crate::LATEST_SCHEMA_VERSION {
        return Err("Baza wymaga otwarcia głównej aplikacji.".into());
    }
    crate::validate_schema(&db).map_err(crate::db_err)?;
    let boot = explicit_boot_count.or_else(|| {
        #[cfg(target_os = "android")]
        {
            crate::android_platform::read_boot_count()
        }
        #[cfg(not(target_os = "android"))]
        {
            None
        }
    });
    let running_since = crate::restore_android_running_clock_with_boot(&db, dir, boot);
    Ok(crate::Tracker {
        db,
        running_since,
        restored: false,
    })
}

#[cfg(target_os = "android")]
mod android_bridge {
    use super::*;
    use jni::objects::{JClass, JObject, JString, JValue};
    use jni::sys::{jboolean, jint, jlong, jstring, JNI_TRUE};
    use jni::JNIEnv;
    use std::path::{Path, PathBuf};
    use std::sync::OnceLock;
    use std::time::{SystemTime, UNIX_EPOCH};
    use tauri::Emitter;

    struct AppBridge {
        app: tauri::AppHandle,
        shared: crate::Shared,
        dir: PathBuf,
    }

    static APP_BRIDGE: OnceLock<AppBridge> = OnceLock::new();
    static WIDGET_LAST_ACTION_MS: AtomicU64 = AtomicU64::new(0);

    pub(crate) fn register_app_bridge(app: tauri::AppHandle, shared: crate::Shared, dir: PathBuf) {
        let _ = APP_BRIDGE.set(AppBridge { app, shared, dir });
    }

    fn wall_millis() -> u64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(1)
    }

    fn save_clock_anchor_with_boot(
        dir: &Path,
        tracker: &crate::Tracker,
        boot_count: Option<u64>,
    ) {
        use rusqlite::OptionalExtension;
        if let Some(clock) = tracker.running_since.as_ref() {
            let active_id: Option<i64> = tracker
                .db
                .query_row("SELECT id FROM time_entries WHERE ended_at IS NULL", [], |r| r.get(0))
                .optional()
                .ok()
                .flatten();
            let resolved_boot = boot_count.or_else(crate::android_platform::read_boot_count);
            if let (Some(entry_id), Some(bc)) = (active_id, resolved_boot) {
                let _ = crate::android_platform::save_clock_anchor(
                    dir,
                    &crate::android_platform::ClockAnchor {
                        entry_id,
                        boot_count: bc,
                        boot_ms: clock.power.total_ms,
                    },
                );
                return;
            }
        }
        crate::android_platform::clear_clock_anchor(dir);
    }

    fn call_kotlin_sync_with_context(
        env: &mut JNIEnv<'_>,
        context: &JObject<'_>,
        json: &str,
    ) -> jni::errors::Result<()> {
        let app_ctx = env
            .call_method(context, "getApplicationContext", "()Landroid/content/Context;", &[])?
            .l()?;
        let target_ctx = if app_ctx.is_null() { context } else { &app_ctx };
        let loader = env
            .call_method(target_ctx, "getClassLoader", "()Ljava/lang/ClassLoader;", &[])?
            .l()?;
        if loader.is_null() {
            return Ok(());
        }
        let class_name = env.new_string("pl.tracker.companion.CompanionHost")?;
        let cls_obj = env
            .call_method(
                &loader,
                "loadClass",
                "(Ljava/lang/String;)Ljava/lang/Class;",
                &[JValue::Object(&class_name)],
            )?
            .l()?;
        if cls_obj.is_null() {
            return Ok(());
        }
        let cls = JClass::from(cls_obj);
        let j_json = env.new_string(json)?;
        env.call_static_method(
            cls,
            "syncFromNative",
            "(Landroid/content/Context;Ljava/lang/String;)V",
            &[JValue::Object(target_ctx), JValue::Object(&j_json)],
        )?;
        Ok(())
    }

    pub(crate) fn sync_from_tracker_state(state: &CompanionState) {
        let Ok(json) = serde_json::to_string(state) else {
            return;
        };
        let ctx = ndk_context::android_context();
        if ctx.vm().is_null() || ctx.context().is_null() {
            return;
        }
        let Ok(vm) = (unsafe { jni::JavaVM::from_raw(ctx.vm().cast()) }) else {
            return;
        };
        let Ok(mut env) = vm.attach_current_thread() else {
            return;
        };
        let context = std::mem::ManuallyDrop::new(unsafe { JObject::from_raw(ctx.context().cast()) });
        if call_kotlin_sync_with_context(&mut env, &context, &json).is_err()
            && env.exception_check().unwrap_or(false)
        {
            let _ = env.exception_clear();
        }
    }

    pub(crate) fn sync_from_tracker(tracker: &crate::Tracker) {
        if let Ok(snap) = crate::snapshot(tracker) {
            let state = build_companion_state(&snap);
            sync_from_tracker_state(&state);
        }
    }

    fn boot_arg(raw: jlong) -> Option<u64> {
        (raw > 0).then_some(raw as u64)
    }

    fn read_state_for_dir(dir: &Path, boot: Option<u64>) -> CompanionState {
        if let Some(bridge) = APP_BRIDGE.get() {
            if let Ok(tracker) = bridge.shared.lock() {
                if let Ok(snap) = crate::snapshot(&tracker) {
                    return build_companion_state(&snap);
                }
            }
            return empty_companion_state();
        }
        let Ok(tracker) = open_verified_tracker(dir, boot) else {
            return empty_companion_state();
        };
        crate::snapshot(&tracker)
            .map(|snap| build_companion_state(&snap))
            .unwrap_or_else(|_| empty_companion_state())
    }

    fn mutate_with_tracker<F>(
        dir: &Path,
        boot: Option<u64>,
        action: F,
    ) -> CompanionState
    where
        F: FnOnce(&mut crate::Tracker) -> Result<(), String>,
    {
        if !allow_widget_action(&WIDGET_LAST_ACTION_MS, wall_millis(), WIDGET_DEBOUNCE_MS) {
            return read_state_for_dir(dir, boot);
        }

        if let Some(bridge) = APP_BRIDGE.get() {
            let (mutated, mut state) = {
                let Ok(mut tracker) = bridge.shared.lock() else {
                    return empty_companion_state();
                };
                let ok = action(&mut tracker).is_ok();
                if ok {
                    save_clock_anchor_with_boot(&bridge.dir, &tracker, boot);
                }
                let state = crate::snapshot(&tracker)
                    .map(|snap| build_companion_state(&snap))
                    .unwrap_or_else(|_| empty_companion_state());
                (ok, state)
            };
            if mutated {
                state.action_applied = true;
                let _ = bridge.app.emit("tracker-state-changed", ());
            }
            return state;
        }

        let Ok(mut tracker) = open_verified_tracker(dir, boot) else {
            return empty_companion_state();
        };
        let ok = action(&mut tracker).is_ok();
        if ok {
            save_clock_anchor_with_boot(dir, &tracker, boot);
        }
        let mut state = crate::snapshot(&tracker)
            .map(|snap| build_companion_state(&snap))
            .unwrap_or_else(|_| empty_companion_state());
        state.action_applied = ok;
        state
    }

    fn to_jstring(env: &mut JNIEnv<'_>, state: &CompanionState) -> jstring {
        let json = serde_json::to_string(state).unwrap_or_else(|_| "{}".to_string());
        env.new_string(json)
            .map(|s| s.into_raw())
            .unwrap_or(std::ptr::null_mut())
    }

    #[no_mangle]
    pub extern "system" fn Java_pl_tracker_companion_CompanionNative_getWidgetState(
        mut env: JNIEnv<'_>,
        _class: JClass<'_>,
        _context: JObject<'_>,
        data_dir: JString<'_>,
        boot_count: jlong,
    ) -> jstring {
        let dir_str: String = env
            .get_string(&data_dir)
            .map(Into::into)
            .unwrap_or_default();
        let state = read_state_for_dir(Path::new(&dir_str), boot_arg(boot_count));
        to_jstring(&mut env, &state)
    }

    #[no_mangle]
    pub extern "system" fn Java_pl_tracker_companion_CompanionNative_startOrSwitch(
        mut env: JNIEnv<'_>,
        _class: JClass<'_>,
        _context: JObject<'_>,
        data_dir: JString<'_>,
        boot_count: jlong,
        project_id: jlong,
        task_id: jlong,
        has_task: jboolean,
        expected_active_id: jlong,
        has_expected_active: jboolean,
        description: JString<'_>,
        billable_override: jint,
    ) -> jstring {
        let dir_str: String = env
            .get_string(&data_dir)
            .map(Into::into)
            .unwrap_or_default();
        let desc_str: String = if description.is_null() {
            String::new()
        } else {
            env.get_string(&description)
                .map(Into::into)
                .unwrap_or_default()
        };
        let billable = if billable_override < 0 {
            None
        } else {
            Some(billable_override > 0)
        };
        let task = (has_task == JNI_TRUE).then_some(task_id as i64);
        let expected = (has_expected_active == JNI_TRUE).then_some(expected_active_id as i64);
        let boot = boot_arg(boot_count);
        let state = mutate_with_tracker(Path::new(&dir_str), boot, |tracker| {
            // Never silently override an unverified or recovered running entry from a home widget.
            if let Ok(snap) = crate::snapshot(tracker) {
                if let Some(active) = snap.active {
                    if active.recovered || active.uncertain {
                        return Err("Aktywny pomiar wymaga weryfikacji w aplikacji.".into());
                    }
                }
            }
            crate::optional_task_migration::transition(
                tracker,
                expected,
                &crate::now(),
                crate::optional_task_migration::TimerAction::StartPreset {
                    project_id: project_id as i64,
                    task_id: task,
                    description: &desc_str,
                    billable,
                },
            )
        });
        to_jstring(&mut env, &state)
    }

    #[no_mangle]
    pub extern "system" fn Java_pl_tracker_companion_CompanionNative_stopActive(
        mut env: JNIEnv<'_>,
        _class: JClass<'_>,
        _context: JObject<'_>,
        data_dir: JString<'_>,
        boot_count: jlong,
        expected_active_id: jlong,
    ) -> jstring {
        let dir_str: String = env
            .get_string(&data_dir)
            .map(Into::into)
            .unwrap_or_default();
        let boot = boot_arg(boot_count);
        let state = mutate_with_tracker(Path::new(&dir_str), boot, |tracker| {
            if let Ok(snap) = crate::snapshot(tracker) {
                if let Some(active) = snap.active {
                    if active.recovered || active.uncertain {
                        return Err("Pomiar wymaga ręcznej weryfikacji w aplikacji.".into());
                    }
                }
            }
            crate::optional_task_migration::transition(
                tracker,
                Some(expected_active_id as i64),
                &crate::now(),
                crate::optional_task_migration::TimerAction::Stop,
            )
        });
        to_jstring(&mut env, &state)
    }

    #[no_mangle]
    pub extern "system" fn Java_pl_tracker_companion_CompanionNative_notifyOpenSheet(
        mut env: JNIEnv<'_>,
        _class: JClass<'_>,
        mode: JString<'_>,
    ) {
        let mode_str: String = env.get_string(&mode).map(Into::into).unwrap_or_default();
        if !matches!(mode_str.as_str(), "new" | "pick" | "active") {
            return;
        }
        if let Ok(mut pending) = PENDING_OPEN_SHEET.lock() {
            *pending = Some(mode_str.clone());
        }
        if let Some(bridge) = APP_BRIDGE.get() {
            let _ = bridge.app.emit("tracker-open-sheet", mode_str);
        }
    }
}

#[cfg(target_os = "android")]
pub(crate) use android_bridge::{register_app_bridge, sync_from_tracker};

#[cfg(not(target_os = "android"))]
pub(crate) fn sync_from_tracker(_tracker: &crate::Tracker) {}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_snapshot() -> crate::Snapshot {
        crate::Snapshot {
            clients: vec![
                crate::Client { id: 1, name: "Klient Alfa".into(), archived: false },
                crate::Client { id: 2, name: "Klient Alfa".into(), archived: false },
                crate::Client { id: 3, name: "Stary Klient".into(), archived: true },
            ],
            projects: vec![
                crate::Project { id: 10, client_id: 1, name: "Portal".into(), archived: false, billable: true },
                crate::Project { id: 11, client_id: 2, name: "App".into(), archived: false, billable: false },
                crate::Project { id: 12, client_id: 3, name: "Archiwum".into(), archived: true, billable: false },
            ],
            tasks: vec![
                crate::Task { id: 101, project_id: 10, name: "UI".into(), archived: false },
                crate::Task { id: 102, project_id: 10, name: "API".into(), archived: false },
                crate::Task { id: 103, project_id: 11, name: "Tests".into(), archived: false },
                crate::Task { id: 104, project_id: 10, name: "Stare".into(), archived: true },
            ],
            active: None,
            entries: vec![
                crate::Entry { id: 1, task_id: Some(104), project_id: 10, started_at: "2026-12-06T07:00:00Z".into(), ended_at: "2026-12-06T07:15:00Z".into(), duration_seconds: 900, manually_resolved: false, billable: true, description: "".into(), sleep_periods: None },
                crate::Entry { id: 2, task_id: Some(101), project_id: 10, started_at: "2026-12-06T08:00:00Z".into(), ended_at: "2026-12-06T09:00:00Z".into(), duration_seconds: 3600, manually_resolved: false, billable: true, description: "".into(), sleep_periods: None },
                crate::Entry { id: 3, task_id: Some(101), project_id: 10, started_at: "2026-12-06T09:00:00Z".into(), ended_at: "2026-12-06T09:30:00Z".into(), duration_seconds: 1800, manually_resolved: false, billable: true, description: "".into(), sleep_periods: None },
                crate::Entry { id: 4, task_id: Some(103), project_id: 11, started_at: "2026-12-06T10:00:00Z".into(), ended_at: "2026-12-06T10:45:00Z".into(), duration_seconds: 2700, manually_resolved: false, billable: false, description: "".into(), sleep_periods: None },
            ],
            favorites: Vec::new(),
        }
    }

    #[test]
    fn companion_state_filters_archived_deduplicates_recent_and_disambiguates_clients() {
        let mut snap = sample_snapshot();
        snap.active = Some(crate::Active {
            id: 99,
            task_id: Some(102),
            project_id: 10,
            started_at: "2026-12-06T11:00:00Z".into(),
            recovered: false,
            uncertain: false,
            has_sleep: false,
            excluded_sleep_ms: 0,
            open_idle_started_ms: None,
            elapsed_seconds: Some(125),
            period_states: Vec::new(),
            billable: true,
            description: "Widget".into(),
        });

        let state = build_companion_state(&snap);
        assert_eq!(state.status, "running");
        assert_eq!(state.active_entry_id, Some(99));
        assert_eq!(state.task_name, "API");
        assert_eq!(state.project_path, "Klient Alfa (#1) / Portal");
        assert_eq!(state.elapsed_seconds, 125);
        assert_eq!(state.project_colour, project_colour_slot(10));
        assert_eq!(state.recent.len(), 5);
        assert_eq!(state.recent[0].task_name, "UI");
        assert_eq!(state.recent[1].task_name, "Tests");
        assert_eq!(state.recent[2].task_name, "API");
        assert!(state.billable);
    }

    #[test]
    fn companion_state_prioritizes_favorites_with_description_and_billable() {
        let mut snap = sample_snapshot();
        snap.favorites.push(crate::favorites::FavoriteEntry {
            id: 7,
            project_id: 11,
            task_id: Some(103),
            description: "Regresja P3".into(),
            billable: true,
        });

        let state = build_companion_state(&snap);
        assert_eq!(state.status, "idle");
        assert!(state.recent[0].is_favorite);
        assert_eq!(state.recent[0].task_name, "Tests");
        assert_eq!(state.recent[0].description, "Regresja P3");
        assert_eq!(state.recent[0].billable, Some(true));
        assert_eq!(state.fallback_project_id, Some(11));
        assert_eq!(state.fallback_task_id, Some(103));
        assert_eq!(state.fallback_description, "Regresja P3");
        assert_eq!(state.fallback_billable, Some(true));
        assert!(state.billable);
    }

    #[test]
    fn companion_state_marks_unverified_or_paused_idle_safely() {
        let mut snap = sample_snapshot();
        snap.active = Some(crate::Active {
            id: 50,
            task_id: None,
            project_id: 10,
            started_at: "2026-12-06T11:00:00Z".into(),
            recovered: true,
            uncertain: false,
            has_sleep: false,
            excluded_sleep_ms: 0,
            open_idle_started_ms: None,
            elapsed_seconds: None,
            period_states: Vec::new(),
            billable: true,
            description: String::new(),
        });
        let review = build_companion_state(&snap);
        assert_eq!(review.status, "needs_review");
        assert_eq!(review.elapsed_seconds, 0);

        let active = snap.active.as_mut().unwrap();
        active.recovered = false;
        active.open_idle_started_ms = Some(1_765_019_000_000);
        active.elapsed_seconds = Some(610);
        let paused = build_companion_state(&snap);
        assert_eq!(paused.status, "idle_paused");
        assert!(paused.is_idle);
        assert_eq!(paused.elapsed_seconds, 610);
    }

    #[test]
    fn companion_debounce_guards_rapid_double_tap() {
        let last = AtomicU64::new(0);
        assert!(allow_widget_action(&last, 10_000, WIDGET_DEBOUNCE_MS));
        assert!(!allow_widget_action(&last, 10_200, WIDGET_DEBOUNCE_MS));
        assert!(!allow_widget_action(&last, 10_599, WIDGET_DEBOUNCE_MS));
        assert!(allow_widget_action(&last, 10_600, WIDGET_DEBOUNCE_MS));
    }
}
