//! V2 Native Level A activity timeline & gap detection (PTT-64..PTT-69).
//! Privacy Gate (PTT-65): disabled by default; records ONLY session/input/power state transitions
//! (active | idle | locked | sleep) in local SQLite — zero window titles, zero URLs, zero keystrokes,
//! zero clipboard, and zero cloud AI.

use chrono::{DateTime, NaiveDate, TimeZone, Utc};
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::{fs, path::Path};
use tauri::{AppHandle, Manager, State};

use crate::{locked, ui_preferences::save_preference, Cmd, Shared};

const PRIVACY_SETTINGS_FILE: &str = "v2-activity-privacy.json";

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ActivityPrivacySettings {
    /// Fail-closed Privacy Gate: must be explicitly enabled by the user.
    pub enabled: bool,
    pub retention_days: u32,
    pub min_gap_minutes: u32,
}

impl Default for ActivityPrivacySettings {
    fn default() -> Self {
        Self {
            enabled: false,
            retention_days: 30,
            min_gap_minutes: 5,
        }
    }
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ActivityState {
    Active,
    Idle,
    Locked,
    Sleep,
}

impl ActivityState {
    fn as_str(self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::Idle => "idle",
            Self::Locked => "locked",
            Self::Sleep => "sleep",
        }
    }

    fn from_str(raw: &str) -> Option<Self> {
        match raw {
            "active" => Some(Self::Active),
            "idle" => Some(Self::Idle),
            "locked" => Some(Self::Locked),
            "sleep" => Some(Self::Sleep),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ActivityBlock {
    pub id: i64,
    pub state: ActivityState,
    pub source: String,
    pub started_ms: i64,
    pub ended_ms: i64,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ActivityGapDraft {
    pub started_ms: i64,
    pub ended_ms: i64,
    pub duration_seconds: i64,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ActivityTimelineDay {
    pub date: String,
    pub enabled: bool,
    pub blocks: Vec<ActivityBlock>,
    pub gaps: Vec<ActivityGapDraft>,
    pub active_seconds: i64,
    pub gap_seconds: i64,
}

pub(crate) fn ensure_tables(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS activity_events_v2 (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            state TEXT NOT NULL CHECK (state IN ('active', 'idle', 'locked', 'sleep')),
            source TEXT NOT NULL,
            started_ms INTEGER NOT NULL,
            ended_ms INTEGER NOT NULL,
            CHECK (ended_ms >= started_ms)
        );",
    )
}

#[cfg(windows)]
pub fn windows_idle_ms() -> Option<u64> {
    use windows_sys::Win32::System::SystemInformation::GetTickCount64;
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};
    let mut info = LASTINPUTINFO {
        cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32,
        dwTime: 0,
    };
    let ok = unsafe { GetLastInputInfo(&mut info) };
    if ok == 0 {
        return None;
    }
    let now_ticks = unsafe { GetTickCount64() } as u32;
    Some(now_ticks.wrapping_sub(info.dwTime) as u64)
}

#[cfg(not(windows))]
pub fn windows_idle_ms() -> Option<u64> {
    None
}

pub fn detect_time_gaps(
    active_intervals: &[(i64, i64)],
    recorded_intervals: &[(i64, i64)],
    min_gap_ms: i64,
) -> Vec<ActivityGapDraft> {
    let mut sorted_recorded: Vec<(i64, i64)> = recorded_intervals
        .iter()
        .copied()
        .filter(|(s, e)| *e > *s)
        .collect();
    sorted_recorded.sort_unstable_by_key(|(s, e)| (*s, *e));

    let mut drafts = Vec::new();
    for &(act_start, act_end) in active_intervals {
        if act_end <= act_start {
            continue;
        }
        let mut cursor = act_start;
        for &(rec_start, rec_end) in &sorted_recorded {
            if rec_end <= cursor {
                continue;
            }
            if rec_start >= act_end {
                break;
            }
            if rec_start > cursor {
                let gap_end = rec_start.min(act_end);
                if gap_end - cursor >= min_gap_ms {
                    drafts.push(ActivityGapDraft {
                        started_ms: cursor,
                        ended_ms: gap_end,
                        duration_seconds: (gap_end - cursor) / 1000,
                    });
                }
            }
            cursor = cursor.max(rec_end);
            if cursor >= act_end {
                break;
            }
        }
        if cursor < act_end && act_end - cursor >= min_gap_ms {
            drafts.push(ActivityGapDraft {
                started_ms: cursor,
                ended_ms: act_end,
                duration_seconds: (act_end - cursor) / 1000,
            });
        }
    }
    drafts
}

pub fn purge_expired_activity(db: &Connection, cutoff_ms: i64) -> rusqlite::Result<usize> {
    ensure_tables(db)?;
    db.execute(
        "DELETE FROM activity_events_v2 WHERE ended_ms < ?1",
        params![cutoff_ms],
    )
}

fn read_privacy(dir: &Path) -> ActivityPrivacySettings {
    match fs::read_to_string(dir.join(PRIVACY_SETTINGS_FILE)) {
        Ok(raw) => serde_json::from_str(&raw).unwrap_or_default(),
        Err(_) => ActivityPrivacySettings::default(),
    }
}

fn day_bounds_utc_ms(date: &str) -> Cmd<(i64, i64)> {
    let parsed = NaiveDate::parse_from_str(date, "%Y-%m-%d")
        .map_err(|_| "Podaj poprawną datę w formacie RRRR-MM-DD.".to_string())?;
    let start = parsed
        .and_hms_opt(0, 0, 0)
        .ok_or_else(|| "Nieprawidłowa data.".to_string())?;
    let start_ms = Utc.from_utc_datetime(&start).timestamp_millis();
    Ok((start_ms, start_ms + 86_400_000))
}

#[tauri::command]
pub(super) fn get_activity_privacy_settings(app: AppHandle) -> Cmd<ActivityPrivacySettings> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|_| "Nie można ustalić katalogu ustawień.")?;
    Ok(read_privacy(&dir))
}

#[tauri::command]
pub(super) fn save_activity_privacy_settings(
    app: AppHandle,
    enabled: bool,
    retention_days: u32,
    min_gap_minutes: u32,
) -> Cmd<ActivityPrivacySettings> {
    if !(1..=365).contains(&retention_days) {
        return Err("Retencja musi mieścić się między 1 a 365 dniami.".into());
    }
    if !(1..=120).contains(&min_gap_minutes) {
        return Err("Minimalna luka musi mieścić się między 1 a 120 minutami.".into());
    }
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|_| "Nie można ustalić katalogu ustawień.")?;
    let settings = ActivityPrivacySettings {
        enabled,
        retention_days,
        min_gap_minutes,
    };
    let json = serde_json::to_string_pretty(&settings).map_err(|_| "Błąd serializacji ustawień.")?;
    save_preference(&dir, PRIVACY_SETTINGS_FILE, &json)
        .map_err(|_| "Nie udało się zapisać ustawień prywatności V2.")?;
    Ok(settings)
}

#[tauri::command]
pub(super) fn record_activity_sample_v2(
    app: AppHandle,
    state: State<'_, Shared>,
    activity_state: ActivityState,
    source: String,
    started_ms: i64,
    ended_ms: i64,
) -> Cmd<bool> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|_| "Nie można ustalić katalogu ustawień.")?;
    let privacy = read_privacy(&dir);
    if !privacy.enabled || ended_ms < started_ms {
        return Ok(false);
    }
    let tracker = locked(&state)?;
    ensure_tables(&tracker.db).map_err(|_| "Nie można przygotować tabeli aktywności V2.")?;
    tracker.db.execute(
        "INSERT INTO activity_events_v2 (state, source, started_ms, ended_ms) VALUES (?1, ?2, ?3, ?4)",
        params![activity_state.as_str(), source, started_ms, ended_ms],
    )
    .map_err(|_| "Nie udało się zapisać próbki aktywności V2.")?;
    Ok(true)
}

#[tauri::command]
pub(super) fn get_activity_timeline_day(
    app: AppHandle,
    state: State<'_, Shared>,
    date: String,
) -> Cmd<ActivityTimelineDay> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|_| "Nie można ustalić katalogu ustawień.")?;
    let privacy = read_privacy(&dir);
    let (day_start, day_end) = day_bounds_utc_ms(&date)?;
    let tracker = locked(&state)?;
    ensure_tables(&tracker.db).map_err(|_| "Nie można odczytać tabeli aktywności V2.")?;

    let mut stmt = tracker.db
        .prepare(
            "SELECT id, state, source, started_ms, ended_ms
             FROM activity_events_v2
             WHERE ended_ms > ?1 AND started_ms < ?2
             ORDER BY started_ms ASC",
        )
        .map_err(|_| "Błąd zapytania osi aktywności.")?;
    let blocks: Vec<ActivityBlock> = stmt
        .query_map(params![day_start, day_end], |row| {
            let raw_state: String = row.get(1)?;
            Ok(ActivityBlock {
                id: row.get(0)?,
                state: ActivityState::from_str(&raw_state).unwrap_or(ActivityState::Idle),
                source: row.get(2)?,
                started_ms: row.get::<_, i64>(3)?.max(day_start),
                ended_ms: row.get::<_, i64>(4)?.min(day_end),
            })
        })
        .map_err(|_| "Błąd mapowania osi aktywności.")?
        .filter_map(Result::ok)
        .collect();

    let active_intervals: Vec<(i64, i64)> = blocks
        .iter()
        .filter(|b| b.state == ActivityState::Active)
        .map(|b| (b.started_ms, b.ended_ms))
        .collect();
    let active_seconds: i64 = active_intervals.iter().map(|(s, e)| (e - s) / 1000).sum();

    let mut recorded_stmt = tracker.db
        .prepare(
            "SELECT started_at, ended_at FROM time_entries
             WHERE ended_at IS NOT NULL AND deleted_at IS NULL",
        )
        .map_err(|_| "Nie udało się odczytać wpisów czasu.")?;
    let recorded_intervals: Vec<(i64, i64)> = recorded_stmt
        .query_map([], |row| {
            let s: String = row.get(0)?;
            let e: String = row.get(1)?;
            Ok((s, e))
        })
        .map_err(|_| "Błąd odczytu wpisów.")?
        .filter_map(Result::ok)
        .filter_map(|(s, e): (String, String)| {
            let sm = DateTime::parse_from_rfc3339(&s).ok()?.timestamp_millis();
            let em = DateTime::parse_from_rfc3339(&e).ok()?.timestamp_millis();
            if em > day_start && sm < day_end {
                Some((sm.max(day_start), em.min(day_end)))
            } else {
                None
            }
        })
        .collect();

    let min_gap_ms = i64::from(privacy.min_gap_minutes) * 60_000;
    let gaps = detect_time_gaps(&active_intervals, &recorded_intervals, min_gap_ms);
    let gap_seconds: i64 = gaps.iter().map(|g| g.duration_seconds).sum();

    Ok(ActivityTimelineDay {
        date,
        enabled: privacy.enabled,
        blocks,
        gaps,
        active_seconds,
        gap_seconds,
    })
}

#[tauri::command]
pub(super) fn purge_activity_history(app: AppHandle, state: State<'_, Shared>) -> Cmd<usize> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|_| "Nie można ustalić katalogu ustawień.")?;
    let privacy = read_privacy(&dir);
    let cutoff = Utc::now().timestamp_millis() - i64::from(privacy.retention_days) * 86_400_000;
    let tracker = locked(&state)?;
    purge_expired_activity(&tracker.db, cutoff).map_err(|_| "Nie udało się wyczyścić historii aktywności V2.".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn privacy_gate_defaults_to_disabled_and_purges_expired_rows() {
        let defaults = ActivityPrivacySettings::default();
        assert!(!defaults.enabled, "Privacy Gate must fail closed by default");
        assert_eq!(defaults.retention_days, 30);

        let db = Connection::open_in_memory().unwrap();
        ensure_tables(&db).unwrap();
        db.execute(
            "INSERT INTO activity_events_v2 (state, source, started_ms, ended_ms) VALUES ('active', 'session', 1000, 2000), ('active', 'session', 9000, 10000)",
            [],
        )
        .unwrap();
        let removed = purge_expired_activity(&db, 5000).unwrap();
        assert_eq!(removed, 1);
    }

    #[test]
    fn gap_detector_subtracts_recorded_entries_and_filters_short_gaps() {
        let active = vec![(0, 3_600_000)]; // 60 minutes active
        let recorded = vec![
            (600_000, 1_800_000),   // 10..30m recorded
            (1_920_000, 2_400_000), // 32..40m recorded -> 2m gap ignored (<5m)
        ];
        let drafts = detect_time_gaps(&active, &recorded, 300_000);
        assert_eq!(drafts.len(), 2);
        assert_eq!(drafts[0], ActivityGapDraft { started_ms: 0, ended_ms: 600_000, duration_seconds: 600 });
        assert_eq!(drafts[1], ActivityGapDraft { started_ms: 2_400_000, ended_ms: 3_600_000, duration_seconds: 1200 });
    }
}
