//! Idle detection (GetLastInputInfo / GetTickCount) & reminders (TECH-12 / DEV-39).
//! Stores zero activity logs or foreground/window titles; only idle periods >= threshold
//! enter `sleep_periods` as `source='idle'`. Lock order: Shared (`Tracker`) BEFORE AttentionState.

use chrono::{DateTime, Datelike, NaiveDate, NaiveDateTime, NaiveTime, SecondsFormat, TimeZone, Timelike, Utc};
use rusqlite::{params, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_notification::NotificationExt;

use crate::{
    attention_settings::{
        parse_hhmm_minutes, read_settings, write_settings, AttentionSettings, AttentionSettingsRead,
    },
    db_err, ensure_available, locked, sleep_periods, Cmd, Shared, Tracker,
};

#[cfg(windows)]
pub type SharedAttention = Arc<Mutex<AttentionRuntime>>;
#[cfg(not(windows))]
#[allow(dead_code)]
pub type SharedAttention = Arc<Mutex<AttentionRuntime>>;

static GLOBAL_ATTENTION: OnceLock<Arc<Mutex<AttentionRuntime>>> = OnceLock::new();

pub const POLL_INTERVAL_SECS: u64 = 15;
const PRESENCE_WINDOW_MS: i64 = 60_000;
const WRAP_CUTOFF_MS: u32 = 49 * 86_400_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct InputSample {
    pub now_utc_ms: i64,
    pub now_tick_ms: u32,
    pub last_input_tick_ms: u32,
}

/// Elapsed idle ms from Windows 32-bit tick counters with rollover protection (`I13`).
/// Values looking "from the future" (> 49 days wrap difference) clamp cleanly to 0 ms.
pub fn elapsed_idle_ms(now_tick_ms: u32, last_input_tick_ms: u32) -> i64 {
    let diff = now_tick_ms.wrapping_sub(last_input_tick_ms);
    if diff > WRAP_CUTOFF_MS {
        0
    } else {
        i64::from(diff)
    }
}

#[cfg(windows)]
pub fn read_input_sample() -> Result<InputSample, &'static str> {
    use windows_sys::Win32::System::SystemInformation::GetTickCount;
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};
    let mut info = LASTINPUTINFO {
        cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32,
        dwTime: 0,
    };
    let ok = unsafe { GetLastInputInfo(&mut info) };
    if ok == 0 {
        return Err("Nie można odczytać czasu ostatniej aktywności.");
    }
    let tick = unsafe { GetTickCount() };
    Ok(InputSample {
        now_utc_ms: Utc::now().timestamp_millis(),
        now_tick_ms: tick,
        last_input_tick_ms: info.dwTime,
    })
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OpenIdleState {
    pub period_id: i64,
    pub entry_id: i64,
    pub started_ms: i64,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CompletedIdlePrompt {
    pub period_id: i64,
    pub entry_id: i64,
    pub started_ms: i64,
    pub ended_ms: i64,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NoTimerReminder {
    pub reminded_at_ms: i64,
    pub local_date: String,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LongTimerReminder {
    pub entry_id: i64,
    pub started_ms: i64,
    pub level: u8,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkWindowOverride {
    pub time_zone: String,
    pub local_date: String,
    pub in_work_hours: bool,
}

#[derive(Clone, Debug, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AttentionSnapshot {
    pub open_idle: Option<OpenIdleState>,
    pub completed_idle: Option<CompletedIdlePrompt>,
    pub no_timer_reminder: Option<NoTimerReminder>,
    pub long_timer_reminder: Option<LongTimerReminder>,
    pub muted_today: Option<String>,
    pub settings_warning: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OutgoingNotification {
    ReturnedFromIdle,
    NoTimerWorking,
    TimerRunningLong,
}

impl OutgoingNotification {
    pub fn title(self) -> &'static str {
        match self {
            Self::ReturnedFromIdle => "Wykryto przerwę w pracy",
            Self::NoTimerWorking => "Nic nie mierzysz",
            Self::TimerRunningLong => "Timer działa długo",
        }
    }

    /// Strict O9 rule: never reveal client, project, task or description in system notifications.
    pub fn body(self) -> &'static str {
        match self {
            Self::ReturnedFromIdle => "Otwórz TrackerMaster, aby zdecydować, jak rozliczyć przerwę.",
            Self::NoTimerWorking => "Nic nie mierzysz. Uruchom timer w TrackerMaster, jeśli pracujesz.",
            Self::TimerRunningLong => "Aktywny pomiar trwa już długo. Sprawdź go w TrackerMaster.",
        }
    }
}

pub struct AttentionRuntime {
    pub dir: PathBuf,
    pub settings: AttentionSettings,
    pub settings_warning: Option<String>,
    pub last_poll_utc_ms: Option<i64>,
    pub open_idle: Option<(i64, i64, i64, u32)>, // (period_id, entry_id, started_ms, dw_time_at_open)
    pub completed_idle: Option<CompletedIdlePrompt>,
    pub suspended_dw_time: Option<u32>,
    pub pre_suspend_input_utc_ms: Option<i64>,
    pub min_idle_start_after_resume_ms: Option<i64>,
    pub present_without_timer_since_ms: Option<i64>,
    pub last_no_timer_reminded_ms: Option<i64>,
    pub no_timer_reminder: Option<NoTimerReminder>,
    pub muted_today: Option<String>,
    pub long_timer_sent_level: Option<(i64, u8)>, // (entry_id, 1 | 2)
    pub long_timer_muted_entry_id: Option<i64>,
    pub long_timer_reminder: Option<LongTimerReminder>,
    pub work_override: Option<WorkWindowOverride>,
}

impl AttentionRuntime {
    pub fn new(dir: PathBuf) -> Self {
        let loaded = read_settings(&dir);
        Self {
            dir,
            settings: loaded.settings,
            settings_warning: loaded.warning,
            last_poll_utc_ms: None,
            open_idle: None,
            completed_idle: None,
            suspended_dw_time: None,
            pre_suspend_input_utc_ms: None,
            min_idle_start_after_resume_ms: None,
            present_without_timer_since_ms: None,
            last_no_timer_reminded_ms: None,
            no_timer_reminder: None,
            muted_today: None,
            long_timer_sent_level: None,
            long_timer_muted_entry_id: None,
            long_timer_reminder: None,
            work_override: None,
        }
    }

    pub fn reload_settings(&mut self) {
        let loaded = read_settings(&self.dir);
        self.settings = loaded.settings;
        self.settings_warning = loaded.warning;
    }

    pub fn snapshot(&self) -> AttentionSnapshot {
        AttentionSnapshot {
            open_idle: self.open_idle.map(|(period_id, entry_id, started_ms, _)| OpenIdleState {
                period_id,
                entry_id,
                started_ms,
            }),
            completed_idle: self.completed_idle.clone(),
            no_timer_reminder: self.no_timer_reminder.clone(),
            long_timer_reminder: self.long_timer_reminder.clone(),
            muted_today: self.muted_today.clone(),
            settings_warning: self.settings_warning.clone(),
        }
    }

    pub fn on_suspend(&mut self, suspend_utc_ms: i64, sample: Option<InputSample>) {
        if let Some(sample) = sample {
            let idle_ms = elapsed_idle_ms(sample.now_tick_ms, sample.last_input_tick_ms);
            self.suspended_dw_time = Some(sample.last_input_tick_ms);
            self.pre_suspend_input_utc_ms = Some(suspend_utc_ms.saturating_sub(idle_ms));
        }
        self.min_idle_start_after_resume_ms = None;
        // Close in-memory open_idle ref because record_suspend closes it in SQLite (`close_open_idle`).
        self.open_idle = None;
    }

    pub fn on_resume(&mut self, resume_utc_ms: i64) {
        self.min_idle_start_after_resume_ms = Some(resume_utc_ms);
    }

    /// „Później”: hide the prompt for this period only. The period stays pending in SQLite and on
    /// the list of periods to decide and in the start banner (D12-A); nothing is counted. Repeating it
    /// changes nothing.
    pub fn postpone_prompt(&mut self, period_id: i64) {
        if self.completed_idle.as_ref().is_some_and(|p| p.period_id == period_id) {
            self.completed_idle = None;
        }
    }
}

pub fn register_global(shared: Arc<Mutex<AttentionRuntime>>) {
    let _ = GLOBAL_ATTENTION.set(shared);
}

/// The power callback tells the idle engine after the suspend or resume boundary is durable
/// (power_events::on_suspend). It never waits long for the attention state: a poll step or a
/// command holding it makes the callback give up after `NOTIFY_WAIT` (PR #78 B1). Without the
/// notice the engine still never writes bounds inside the sleep: the suspend has closed the
/// idle period in SQLite and a new period is clamped to the end of the last one.
const NOTIFY_WAIT: std::time::Duration = std::time::Duration::from_millis(50);

fn lock_briefly(lock: &Mutex<AttentionRuntime>) -> Option<std::sync::MutexGuard<'_, AttentionRuntime>> {
    let deadline = std::time::Instant::now() + NOTIFY_WAIT;
    loop {
        match lock.try_lock() {
            Ok(guard) => return Some(guard),
            Err(std::sync::TryLockError::Poisoned(_)) => return None,
            Err(std::sync::TryLockError::WouldBlock) if std::time::Instant::now() >= deadline => return None,
            Err(std::sync::TryLockError::WouldBlock) => std::thread::sleep(std::time::Duration::from_millis(2)),
        }
    }
}

pub fn notify_suspend(suspend_utc_ms: i64) {
    if let Some(lock) = GLOBAL_ATTENTION.get() {
        #[cfg(windows)]
        let sample = read_input_sample().ok();
        #[cfg(not(windows))]
        let sample: Option<InputSample> = None;
        if let Some(mut rt) = lock_briefly(lock) {
            rt.on_suspend(suspend_utc_ms, sample);
        }
    }
}

pub fn notify_resume(resume_utc_ms: i64) {
    if let Some(lock) = GLOBAL_ATTENTION.get() {
        if let Some(mut rt) = lock_briefly(lock) {
            rt.on_resume(resume_utc_ms);
        }
    }
}

fn last_sunday_of_month(year: i32, month: u32) -> NaiveDate {
    let last_day = if month == 12 {
        NaiveDate::from_ymd_opt(year, 12, 31).unwrap()
    } else {
        NaiveDate::from_ymd_opt(year, month + 1, 1).unwrap().pred_opt().unwrap()
    };
    let offset = last_day.weekday().num_days_from_sunday() as i64;
    last_day - chrono::Duration::days(offset)
}

fn warsaw_offset_seconds(utc_ms: i64) -> i64 {
    let dt = DateTime::from_timestamp_millis(utc_ms).unwrap_or_else(Utc::now);
    let year = dt.year();
    let march_sunday = last_sunday_of_month(year, 3);
    let oct_sunday = last_sunday_of_month(year, 10);
    let dst_start = Utc
        .from_utc_datetime(&NaiveDateTime::new(march_sunday, NaiveTime::from_hms_opt(1, 0, 0).unwrap()))
        .timestamp_millis();
    let dst_end = Utc
        .from_utc_datetime(&NaiveDateTime::new(oct_sunday, NaiveTime::from_hms_opt(1, 0, 0).unwrap()))
        .timestamp_millis();
    if utc_ms >= dst_start && utc_ms < dst_end {
        7200
    } else {
        3600
    }
}

/// Evaluate local date & whether `utc_ms` is inside `[work_start, work_end)` on an enabled
/// workday, handling `Europe/Warsaw` 23h/25h DST transitions (`I20`) or using synced Temporal override.
pub fn work_window_at(
    settings: &AttentionSettings,
    zone: &str,
    utc_ms: i64,
    work_override: Option<&WorkWindowOverride>,
) -> (String, bool) {
    if let Some(ov) = work_override {
        if ov.time_zone == zone {
            return (ov.local_date.clone(), ov.in_work_hours);
        }
    }
    let offset_sec = if zone == "UTC" || zone == "Etc/UTC" {
        0
    } else {
        // Default / Europe/Warsaw CET+CEST DST fallback.
        warsaw_offset_seconds(utc_ms)
    };
    let local_dt = DateTime::from_timestamp_millis(utc_ms + offset_sec * 1000).unwrap_or_else(Utc::now);
    let local_date = local_dt.date_naive().format("%Y-%m-%d").to_string();
    let iso_day = local_dt.weekday().number_from_monday() as u8;
    if !settings.workdays.contains(&iso_day) {
        return (local_date, false);
    }
    let Some(start_min) = parse_hhmm_minutes(&settings.work_start) else {
        return (local_date, false);
    };
    let Some(end_min) = parse_hhmm_minutes(&settings.work_end) else {
        return (local_date, false);
    };
    // Map local wall start/end carefully across 23h DST gap (advance skipped HH:MM to 03:00 CEST).
    let local_min = (local_dt.hour() * 60 + local_dt.minute()) as i64;
    let in_hours = if zone != "UTC" && zone != "Etc/UTC" {
        let d = local_dt.date_naive();
        if d == last_sunday_of_month(d.year(), 3) && (120..180).contains(&start_min) {
            local_min >= 180 && local_min < i64::from(end_min)
        } else {
            local_min >= i64::from(start_min) && local_min < i64::from(end_min)
        }
    } else {
        local_min >= i64::from(start_min) && local_min < i64::from(end_min)
    };
    (local_date, in_hours)
}

/// Core state transition driven by deterministic `InputSample`. Holds `Tracker` then `AttentionRuntime`.
pub fn step_with_sample(
    tracker: &mut Tracker,
    rt: &mut AttentionRuntime,
    sample: InputSample,
) -> Cmd<Vec<OutgoingNotification>> {
    step_with_journal(tracker, rt, sample, crate::power_events::suspend_journal_pending())
}

/// `step_with_sample` with the suspend journal state given (PR #78 B1): while a suspend is
/// only in the journal, no idle bounds are written, so the replay can always end an open idle
/// period at the journaled suspend time and record the sleep (never an overlap).
pub(crate) fn step_with_journal(
    tracker: &mut Tracker,
    rt: &mut AttentionRuntime,
    sample: InputSample,
    suspend_journal_pending: bool,
) -> Cmd<Vec<OutgoingNotification>> {
    let mut events = Vec::new();
    let now_ms = sample.now_utc_ms;

    // Wall-clock backwards jump protection (I14): reset transient counters safely, never emit bad bounds.
    // The reference to an open idle period is kept: its row stays open in SQLite and is completed
    // by a later verified step, or ended by Stop, switch or manual recovery (never orphaned).
    if let Some(prev) = rt.last_poll_utc_ms {
        if now_ms < prev {
            rt.last_poll_utc_ms = Some(now_ms);
            rt.suspended_dw_time = None;
            rt.pre_suspend_input_utc_ms = None;
            rt.present_without_timer_since_ms = None;
            return Ok(events);
        }
    }
    rt.last_poll_utc_ms = Some(now_ms);

    let report_zone: String = tracker
        .db
        .query_row("SELECT report_timezone FROM app_settings WHERE id=1", [], |r| r.get(0))
        .unwrap_or_else(|_| "Europe/Warsaw".into());

    // Read active timer (if any).
    let active_row: Option<(i64, String)> = tracker
        .db
        .query_row("SELECT id, started_at FROM time_entries WHERE ended_at IS NULL", [], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .optional()
        .map_err(db_err)?;

    let active_info = match active_row {
        Some((id, started_at)) => {
            let start_ms = DateTime::parse_from_rfc3339(&started_at)
                .map_err(|_| "Niepoprawny czas wpisu.".to_string())?
                .timestamp_millis();
            Some((id, start_ms))
        }
        None => None,
    };

    // Reconcile any stale open_idle reference against DB (e.g., if closed on stop/suspend/switch).
    if let Some((period_id, entry_id, _, _)) = rt.open_idle {
        let still_open: Option<i64> = tracker
            .db
            .query_row(
                "SELECT id FROM sleep_periods WHERE id=?1 AND entry_id=?2 AND source='idle' AND ended_ms IS NULL AND decision='pending'",
                params![period_id, entry_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(db_err)?;
        if still_open.is_none() || active_info.map(|a| a.0) != Some(entry_id) {
            rt.open_idle = None;
        }
    }

    // I14 / W1: idle bounds are written only while the wall clock agrees with the tick counter
    // since the entry started. A jump forward or backward (or a missing running clock) writes no
    // bounds in this step; the entry's own checks at Stop then hand it to manual recovery.
    // A suspend still in the journal (not yet in SQLite) blocks idle bounds the same way.
    let clock_ok = !suspend_journal_pending
        && active_info
            .is_some_and(|(_, entry_start_ms)| wall_clock_agrees(tracker.running_since.as_ref(), entry_start_ms, sample));

    // The open idle row in SQLite is the source of truth: a reference lost in memory (for example
    // after a failed suspend record) is restored, so the period is still completed on return.
    let mut returned_before_restore = false;
    if clock_ok && rt.open_idle.is_none() {
        if let Some((entry_id, _)) = active_info {
            let open_row: Option<(i64, i64)> = tracker
                .db
                .query_row(
                    "SELECT id, started_ms FROM sleep_periods WHERE entry_id=?1 AND source='idle' AND ended_ms IS NULL AND decision='pending'",
                    [entry_id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()
                .map_err(db_err)?;
            if let Some((period_id, started_ms)) = open_row {
                let input_at = now_ms - elapsed_idle_ms(sample.now_tick_ms, sample.last_input_tick_ms);
                returned_before_restore = input_at > started_ms;
                rt.open_idle = Some((period_id, entry_id, started_ms, sample.last_input_tick_ms));
            }
        }
    }

    // Reconcile completed_idle prompt if period was already decided or its entry ended at/before started_ms.
    if let Some(prompt) = rt.completed_idle.clone() {
        let entry_end: Option<(String, Option<String>)> = tracker
            .db
            .query_row(
                "SELECT s.decision, e.ended_at FROM sleep_periods s JOIN time_entries e ON e.id=s.entry_id \
                 WHERE s.id=?1 AND s.entry_id=?2 AND s.decision='pending' AND s.ended_ms IS NOT NULL",
                params![prompt.period_id, prompt.entry_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .unwrap_or(None);
        let keep = match entry_end {
            Some((_, None)) => true,
            Some((_, Some(ended_at))) => DateTime::parse_from_rfc3339(&ended_at)
                .map(|dt| dt.timestamp_millis() > prompt.started_ms)
                .unwrap_or(false),
            None => false,
        };
        if !keep {
            rt.completed_idle = None;
        }
    }

    // Determine effective idle duration (taking post-suspend `dw_time` unchanged check `I10` into account).
    let raw_tick_idle_ms = elapsed_idle_ms(sample.now_tick_ms, sample.last_input_tick_ms);
    let effective_absence_start_ms = match (rt.suspended_dw_time, rt.pre_suspend_input_utc_ms) {
        (Some(prev_dw), Some(pre_input_ms)) if prev_dw == sample.last_input_tick_ms => {
            // Still no input since before suspend (I10).
            pre_input_ms
        }
        _ => {
            if rt.suspended_dw_time.is_some() {
                // Input happened after suspend!
                rt.suspended_dw_time = None;
                rt.pre_suspend_input_utc_ms = None;
            }
            now_ms - raw_tick_idle_ms
        }
    };

    // Clear after-resume floor once real new user input moves `dw_time`.
    let has_new_input_since = |dw: u32| sample.last_input_tick_ms != dw;

    // 1. If open idle period exists, check if user returned (new dwTime).
    if !clock_ok {
        // I14 / W1: unverified clock, no idle bounds in this step.
    } else if let Some((period_id, entry_id, started_ms, open_dw)) = rt.open_idle {
        if has_new_input_since(open_dw) || returned_before_restore {
            let input_at = (now_ms - raw_tick_idle_ms)
                .max(started_ms + 1)
                .min(now_ms);
            sleep_periods::complete_idle(&mut tracker.db, entry_id, period_id, input_at)
                .map_err(db_err)?;
            rt.open_idle = None;
            rt.min_idle_start_after_resume_ms = None;
            rt.completed_idle = Some(CompletedIdlePrompt {
                period_id,
                entry_id,
                started_ms,
                ended_ms: input_at,
            });
            events.push(OutgoingNotification::ReturnedFromIdle);
        }
    } else if rt.settings.idle_enabled {
        // 2. Otherwise check if running non-recovered entry crossed idle threshold.
        if let Some((entry_id, entry_start_ms)) = active_info {
            let is_running = tracker.running_since.is_some();
            if is_running {
                let periods = sleep_periods::list_for_entry(&tracker.db, entry_id).map_err(db_err)?;
                let has_open_sleep = periods.iter().any(|p| p.ended_ms.is_none());
                if !has_open_sleep {
                    let latest_end_ms = periods
                        .iter()
                        .filter_map(|p| p.ended_ms)
                        .max()
                        .unwrap_or(entry_start_ms);
                    let resume_floor = rt.min_idle_start_after_resume_ms.unwrap_or(entry_start_ms);
                    // Clamp start per I12b: never before entry start, previous period, or resume.
                    let clamped_start = effective_absence_start_ms
                        .max(entry_start_ms)
                        .max(latest_end_ms)
                        .max(resume_floor);
                    let threshold_ms = i64::from(rt.settings.idle_threshold_minutes) * 60_000;
                    // Also verify remaining awake time since clamped_start is >= threshold (I12b & §1.3)
                    // UNLESS pre-suspend absence already accumulated across a short sleep? Wait: TECH-12 §1.5 row 3:
                    // "Próg porównujemy z nieobecnością liczoną od ostatniego wejścia (łącznie ze snem),
                    // ale okresy bezczynności zapisujemy tylko dla części obudzonych (start >= t_resume)."
                    let threshold_anchor = if rt.min_idle_start_after_resume_ms.is_some()
                        && rt.suspended_dw_time.is_some()
                    {
                        effective_absence_start_ms.max(entry_start_ms)
                    } else {
                        clamped_start
                    };
                    if clamped_start < now_ms
                        && now_ms.saturating_sub(threshold_anchor) >= threshold_ms
                        && (clamped_start == effective_absence_start_ms
                            || now_ms.saturating_sub(clamped_start) >= threshold_ms
                            || (rt.min_idle_start_after_resume_ms.is_some() && rt.suspended_dw_time.is_some()))
                    {
                        let period_id = sleep_periods::record_idle(&mut tracker.db, entry_id, clamped_start)
                            .map_err(db_err)?;
                        rt.open_idle = Some((period_id, entry_id, clamped_start, sample.last_input_tick_ms));
                    }
                }
            }
        }
    }

    // 3. Long timer reminder (`I21`, hidden while idle is open per TECH-12 §2.2).
    if let Some((entry_id, entry_start_ms)) = active_info {
        rt.present_without_timer_since_ms = None;
        rt.no_timer_reminder = None;
        // A switch goes straight from one running entry to another (no step without a timer): a reminder
        // of the previous entry would show its elapsed time and "Zatrzymaj teraz" would send its id
        // (PR #81 review). It belongs only to the entry that is running now.
        if rt.long_timer_reminder.as_ref().is_some_and(|r| r.entry_id != entry_id) {
            rt.long_timer_reminder = None;
        }
        if rt.settings.long_timer_enabled
            && rt.open_idle.is_none()
            && rt.long_timer_muted_entry_id != Some(entry_id)
        {
            let elapsed_ms = now_ms.saturating_sub(entry_start_ms);
            let limit_ms = i64::from(rt.settings.long_timer_hours) * 3_600_000;
            let sent = rt
                .long_timer_sent_level
                .and_then(|(id, lvl)| if id == entry_id { Some(lvl) } else { None })
                .unwrap_or(0);
            let next_level = if sent == 0 && elapsed_ms >= limit_ms {
                Some(1u8)
            } else if sent == 1 && elapsed_ms >= limit_ms.saturating_mul(2) {
                Some(2u8)
            } else {
                None
            };
            if let Some(level) = next_level {
                rt.long_timer_sent_level = Some((entry_id, level));
                rt.long_timer_reminder = Some(LongTimerReminder {
                    entry_id,
                    started_ms: entry_start_ms,
                    level,
                });
                events.push(OutgoingNotification::TimerRunningLong);
            }
        } else if rt.open_idle.is_some() {
            rt.long_timer_reminder = None;
        }
    } else {
        // Timer stopped: reset long-timer reminder state.
        rt.long_timer_sent_level = None;
        rt.long_timer_muted_entry_id = None;
        rt.long_timer_reminder = None;

        // 4. "Nic nie mierzysz" reminder (`I18`, `I19`, `I20`, AC3).
        let (local_date, in_hours) = work_window_at(
            &rt.settings,
            &report_zone,
            now_ms,
            rt.work_override.as_ref(),
        );
        if rt.muted_today.as_deref() != Some(local_date.as_str()) {
            // Drop expired yesterday's mute cleanly when day rolls over.
            if rt.muted_today.is_some() {
                rt.muted_today = None;
            }
        }
        let user_present = raw_tick_idle_ms < PRESENCE_WINDOW_MS;
        let eligible = rt.settings.start_reminder_enabled
            && in_hours
            && user_present
            && rt.muted_today.as_deref() != Some(local_date.as_str());
        if eligible {
            let since = *rt.present_without_timer_since_ms.get_or_insert(now_ms);
            let first_ms = i64::from(rt.settings.first_reminder_minutes) * 60_000;
            let repeat_ms = i64::from(rt.settings.repeat_reminder_minutes) * 60_000;
            let due = match rt.last_no_timer_reminded_ms {
                None => now_ms.saturating_sub(since) >= first_ms,
                Some(last) => now_ms.saturating_sub(last) >= repeat_ms,
            };
            if due {
                rt.last_no_timer_reminded_ms = Some(now_ms);
                rt.no_timer_reminder = Some(NoTimerReminder {
                    reminded_at_ms: now_ms,
                    local_date,
                });
                events.push(OutgoingNotification::NoTimerWorking);
            }
        } else {
            rt.present_without_timer_since_ms = None;
            if !in_hours || !rt.settings.start_reminder_enabled {
                rt.no_timer_reminder = None;
            }
        }
    }

    Ok(events)
}

/// Allowed difference between the wall clock and the tick counter, as in `active_projection`.
const CLOCK_TOLERANCE_MS: i64 = 2_000;

/// I14 / W1: the wall clock since the entry start agrees with the Windows tick counter since the
/// same moment (`RunningClock.power.total_ms` is GetTickCount64 at the start; GetTickCount is its
/// low 32 bits, and both include sleep). A jump of the wall clock in either direction, an entry
/// older than the 32-bit wrap or a missing running clock (recovered entry) fails the check.
fn wall_clock_agrees(clock: Option<&crate::RunningClock>, entry_start_ms: i64, sample: InputSample) -> bool {
    let Some(clock) = clock else { return false };
    let Some(wall_ms) = sample.now_utc_ms.checked_sub(entry_start_ms) else { return false };
    if wall_ms < 0 {
        return false;
    }
    let ticks_ms = i64::from(sample.now_tick_ms.wrapping_sub(clock.power.total_ms as u32));
    (wall_ms - ticks_ms).abs() <= CLOCK_TOLERANCE_MS
}

/// Core transactional logic for "Zatrzymaj o HH:MM" (`O6` / `I15c`).
pub fn stop_entry_at_idle_start(
    tracker: &mut Tracker,
    expected_active_id: i64,
    period_id: i64,
    current_utc: DateTime<Utc>,
) -> Cmd<i64> {
    stop_entry_at_idle_start_with_power(tracker, expected_active_id, period_id, current_utc, crate::power_sample())
}

/// "Zatrzymaj o HH:MM" is a Stop with an earlier end, so it passes the same checks as Stop
/// (TECH-12 §1.4, fail closed): a recovered entry (no running clock) is ended only through
/// manual recovery; the click is input, so an open idle period ends at the click in this
/// transaction and stays pending outside the entry; and the entry's time up to the click
/// must be verified by the clocks. An unverifiable entry is refused with the same message
/// and recovery hand-over as Stop, and everything written here is rolled back.
fn stop_entry_at_idle_start_with_power(
    tracker: &mut Tracker,
    expected_active_id: i64,
    period_id: i64,
    current_utc: DateTime<Utc>,
    power: Cmd<crate::PowerSample>,
) -> Cmd<i64> {
    ensure_available(tracker)?;
    if tracker.running_since.is_none() {
        return Err(crate::unverifiable_timer_message(false).into());
    }
    let tx = tracker
        .db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(db_err)?;
    let active: Option<(i64, String)> = tx
        .query_row("SELECT id, started_at FROM time_entries WHERE ended_at IS NULL", [], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .optional()
        .map_err(db_err)?;
    let (id, start_text) = active.ok_or("Nie ma aktywnego pomiaru.")?;
    if id != expected_active_id {
        return Err("Pomiar zmienił się w innym oknie. Odśwież dane i spróbuj ponownie.".into());
    }
    let period_started_ms: Option<i64> = tx
        .query_row(
            "SELECT started_ms FROM sleep_periods WHERE id=?1 AND entry_id=?2 AND source='idle' AND decision='pending'",
            params![period_id, id],
            |r| r.get(0),
        )
        .optional()
        .map_err(db_err)?;
    let end_ms = period_started_ms.ok_or("Nie znaleziono otwartego ani oczekującego okresu bezczynności.")?;
    let start = DateTime::parse_from_rfc3339(&start_text)
        .map_err(|_| "Niepoprawny zapis czasu w bazie.".to_string())?
        .with_timezone(&Utc);
    let end = DateTime::from_timestamp_millis(end_ms).ok_or("Niepoprawny czas końca bezczynności.")?;
    if end < start || end > current_utc {
        return Err("Czas zakończenia na początku bezczynności jest poza zakresem wpisu.".into());
    }
    sleep_periods::close_open_idle(&tx, id, current_utc.timestamp_millis()).map_err(db_err)?;
    if crate::active_projection(&tx, tracker.running_since.as_ref(), id, &start_text, current_utc, &power).is_none() {
        let keep = crate::keeps_clock_for_open_sleep(&tx, id)?;
        drop(tx);
        if !keep {
            tracker.running_since = None;
        }
        return Err(crate::unverifiable_timer_message(keep).into());
    }
    if end > start {
        crate::ensure_no_overlap(&tx, start, end, Some(id))?;
    }
    let end_text = end.to_rfc3339_opts(SecondsFormat::Millis, true);
    let version: i64 = tx.pragma_query_value(None, "user_version", |r| r.get(0)).map_err(db_err)?;
    let seconds = if version >= 12 {
        sleep_periods::close_open_at_entry_end(&tx, id, end_ms).map_err(db_err)?;
        match sleep_periods::periods_within_entry(&tx, id, &start_text, &end_text).map_err(db_err)? {
            Some((work, _)) => work,
            None => (end - start).num_seconds(),
        }
    } else {
        (end - start).num_seconds()
    };
    let changed = tx
        .execute(
            "UPDATE time_entries SET ended_at=?1, duration_seconds=?2 WHERE id=?3 AND ended_at IS NULL",
            params![end_text, seconds, id],
        )
        .map_err(db_err)?;
    if changed != 1 {
        return Err("Nie udało się zatrzymać pomiaru.".into());
    }
    tx.commit().map_err(db_err)?;
    tracker.running_since = None;
    Ok(id)
}

/// After a poll step: emit the in-app state first, then send the Windows notifications (I24). The
/// banner never depends on the notification channel: a failed or disabled toast changes nothing in
/// the state and blocks nothing. Returns the number of notifications that failed.
fn dispatch_step<N, E>(
    prev: &AttentionSnapshot,
    next: &AttentionSnapshot,
    events: &[OutgoingNotification],
    notify_enabled: bool,
    mut notify: N,
    mut emit: E,
) -> usize
where
    N: FnMut(OutgoingNotification) -> Result<(), ()>,
    E: FnMut(&AttentionSnapshot),
{
    if next != prev || !events.is_empty() {
        emit(next);
    }
    if !notify_enabled {
        return 0;
    }
    events.iter().filter(|note| notify(**note).is_err()).count()
}

pub fn emit_state(app: &AppHandle, snapshot: &AttentionSnapshot) {
    let _ = app.emit("attention-updated", snapshot);
}

pub fn start_polling(app: AppHandle) {
    std::thread::Builder::new()
        .name("tm-attention".into())
        .spawn(move || loop {
            std::thread::sleep(std::time::Duration::from_secs(POLL_INTERVAL_SECS));
            #[cfg(windows)]
            let sample = match read_input_sample() {
                Ok(sample) => sample,
                Err(_) => continue,
            };
            #[cfg(not(windows))]
            let sample = InputSample {
                now_utc_ms: Utc::now().timestamp_millis(),
                now_tick_ms: 0,
                last_input_tick_ms: 0,
            };
            let shared = app.state::<Shared>();
            let attention = app.state::<SharedAttention>();
            let Ok(mut tracker) = shared.lock() else { continue };
            let Ok(mut rt) = attention.lock() else { continue };
            let prev = rt.snapshot();
            let result = step_with_sample(&mut tracker, &mut rt, sample);
            let next = rt.snapshot();
            let notify_enabled = rt.settings.notifications_enabled;
            drop(rt);
            drop(tracker);
            if let Ok(events) = result {
                dispatch_to_app(&app, &prev, &next, &events, notify_enabled);
            }
        })
        .expect("tm-attention thread");
}

/// `dispatch_step` with the app's notification and event channels; call it after both locks are released.
fn dispatch_to_app(app: &AppHandle, prev: &AttentionSnapshot, next: &AttentionSnapshot, events: &[OutgoingNotification], notify_enabled: bool) {
    dispatch_step(
        prev,
        next,
        events,
        notify_enabled,
        |note| app.notification().builder().title(note.title()).body(note.body()).show().map_err(|_| ()),
        |snapshot| emit_state(app, snapshot),
    );
}

#[tauri::command]
pub fn get_attention_settings(state: State<'_, SharedAttention>) -> Cmd<AttentionSettingsRead> {
    let mut rt = state.lock().map_err(|_| "Nie można odczytać ustawień.")?;
    rt.reload_settings();
    Ok(AttentionSettingsRead {
        settings: rt.settings.clone(),
        warning: rt.settings_warning.clone(),
    })
}

#[tauri::command]
pub fn save_attention_settings(
    app: AppHandle,
    state: State<'_, SharedAttention>,
    settings: AttentionSettings,
) -> Cmd<AttentionSettingsRead> {
    let snapshot;
    let read;
    {
        let mut rt = state.lock().map_err(|_| "Nie można zapisać ustawień.")?;
        write_settings(&rt.dir, &settings)?;
        rt.settings = settings;
        rt.settings_warning = None;
        rt.present_without_timer_since_ms = None;
        rt.last_no_timer_reminded_ms = None;
        snapshot = rt.snapshot();
        read = AttentionSettingsRead {
            settings: rt.settings.clone(),
            warning: None,
        };
    }
    emit_state(&app, &snapshot);
    emit_settings_changed(&app);
    Ok(read)
}

/// Sent after attention settings or the report zone change: every window reads both again, so no window
/// keeps syncing an old work schedule or zone into the shared `work_override` (PR #81 review).
pub const SETTINGS_CHANGED_EVENT: &str = "attention-settings-updated";

pub fn emit_settings_changed(app: &AppHandle) {
    let _ = app.emit(SETTINGS_CHANGED_EVENT, ());
}

/// The report zone the work window is computed in (the same value `step_with_journal` reads).
#[tauri::command]
pub fn get_attention_zone(shared: State<'_, Shared>) -> Cmd<String> {
    let tracker = locked(&shared)?;
    tracker
        .db
        .query_row("SELECT report_timezone FROM app_settings WHERE id=1", [], |r| r.get(0))
        .map_err(db_err)
}

#[tauri::command]
pub fn get_attention_state(
    app: AppHandle,
    shared: State<'_, Shared>,
    state: State<'_, SharedAttention>,
) -> Cmd<AttentionSnapshot> {
    let mut tracker = locked(&shared)?;
    let mut rt = state.lock().map_err(|_| "Nie można odczytać stanu przypomnień.")?;
    let prev = rt.snapshot();
    #[cfg(windows)]
    let events = match read_input_sample() {
        Ok(sample) => step_with_sample(&mut tracker, &mut rt, sample).unwrap_or_default(),
        Err(_) => Vec::new(),
    };
    #[cfg(not(windows))]
    let events: Vec<OutgoingNotification> = {
        let _ = &mut tracker;
        Vec::new()
    };
    let next = rt.snapshot();
    let notify_enabled = rt.settings.notifications_enabled;
    drop(rt);
    drop(tracker);
    // This step advances the same state as the background poll, which will not produce these
    // notifications again, so they are sent here through the same path (PR #81 review).
    dispatch_to_app(&app, &prev, &next, &events, notify_enabled);
    Ok(next)
}

#[tauri::command]
pub fn dismiss_idle_prompt(app: AppHandle, state: State<'_, SharedAttention>, period_id: i64) -> Cmd<()> {
    let snapshot;
    {
        let mut rt = state.lock().map_err(|_| "Nie można zamknąć komunikatu.")?;
        rt.postpone_prompt(period_id);
        snapshot = rt.snapshot();
    }
    emit_state(&app, &snapshot);
    Ok(())
}

#[tauri::command]
pub fn mute_start_reminder_today(
    app: AppHandle,
    shared: State<'_, Shared>,
    state: State<'_, SharedAttention>,
    local_date: Option<String>,
) -> Cmd<AttentionSnapshot> {
    let tracker = locked(&shared)?;
    let zone: String = tracker
        .db
        .query_row("SELECT report_timezone FROM app_settings WHERE id=1", [], |r| r.get(0))
        .unwrap_or_else(|_| "Europe/Warsaw".into());
    drop(tracker);
    let snapshot;
    {
        let mut rt = state.lock().map_err(|_| "Nie można wyciszyć przypomnienia.")?;
        let today = local_date
            .filter(|d| d.len() == 10)
            .unwrap_or_else(|| work_window_at(&rt.settings, &zone, Utc::now().timestamp_millis(), rt.work_override.as_ref()).0);
        rt.muted_today = Some(today);
        rt.no_timer_reminder = None;
        rt.present_without_timer_since_ms = None;
        snapshot = rt.snapshot();
    }
    emit_state(&app, &snapshot);
    Ok(snapshot)
}

#[tauri::command]
pub fn mute_long_timer(
    app: AppHandle,
    state: State<'_, SharedAttention>,
    entry_id: i64,
) -> Cmd<AttentionSnapshot> {
    let snapshot;
    {
        let mut rt = state.lock().map_err(|_| "Nie można wyciszyć przypomnienia.")?;
        rt.long_timer_muted_entry_id = Some(entry_id);
        rt.long_timer_reminder = None;
        snapshot = rt.snapshot();
    }
    emit_state(&app, &snapshot);
    Ok(snapshot)
}

#[tauri::command]
pub fn sync_attention_work_window(
    state: State<'_, SharedAttention>,
    window: WorkWindowOverride,
) -> Cmd<()> {
    let mut rt = state.lock().map_err(|_| "Nie można zaktualizować harmonogramu.")?;
    rt.work_override = Some(window);
    Ok(())
}

#[tauri::command]
pub fn stop_timer_at_idle_start(
    app: AppHandle,
    shared: State<'_, Shared>,
    state: State<'_, SharedAttention>,
    expected_active_id: i64,
    period_id: i64,
) -> Cmd<AttentionSnapshot> {
    let mut tracker = locked(&shared)?;
    stop_entry_at_idle_start(&mut tracker, expected_active_id, period_id, Utc::now())?;
    drop(tracker);
    let snapshot;
    {
        let mut rt = state.lock().map_err(|_| "Nie można odświeżyć stanu.")?;
        if rt.open_idle.is_some_and(|(_, e, _, _)| e == expected_active_id) {
            rt.open_idle = None;
        }
        if rt.completed_idle.as_ref().is_some_and(|p| p.entry_id == expected_active_id) {
            rt.completed_idle = None;
        }
        rt.long_timer_sent_level = None;
        rt.long_timer_reminder = None;
        snapshot = rt.snapshot();
    }
    emit_state(&app, &snapshot);
    Ok(snapshot)
}

/// Exported for UI/tests when resolve/sleep decides a period.
pub fn clear_prompt_for_period(state: &SharedAttention, period_id: i64) -> Option<AttentionSnapshot> {
    let Ok(mut rt) = state.lock() else { return None };
    if rt.completed_idle.as_ref().is_some_and(|p| p.period_id == period_id) {
        rt.completed_idle = None;
        Some(rt.snapshot())
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{initialise, optional_task_migration, RunningClock};
    use rusqlite::Connection;
    use std::time::{Instant, SystemTime, UNIX_EPOCH};

    /// One directory per call. The clock alone is not unique: on Windows `SystemTime` advances in
    /// 100 ns steps, so tests running in parallel got the same "run" directory, shared their
    /// settings file and one deleted it under the other (NotFound in remove_dir_all, CI 46246168909
    /// attempt 3). The counter makes every name distinct within the test process.
    fn temp_dir(name: &str) -> PathBuf {
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let dir = std::env::temp_dir().join(format!("tm-attention-{name}-{}-{n}-{nanos}", std::process::id()));
        assert!(!dir.exists(), "test directory {dir:?} already in use");
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn setup_tracker(start_iso: &str, with_running: bool) -> (Tracker, i64, PathBuf) {
        let mut db = Connection::open_in_memory().unwrap();
        initialise(&mut db).unwrap();
        db.execute_batch("INSERT INTO clients(id,name) VALUES(1,'Klient'); INSERT INTO projects(id,client_id,name) VALUES(1,1,'Projekt');").unwrap();
        let start_ms = DateTime::parse_from_rfc3339(start_iso).unwrap().timestamp_millis();
        if with_running {
            db.execute("INSERT INTO time_entries(id,project_id,started_at) VALUES(1,1,?1)", [start_iso]).unwrap();
        }
        let clock = if with_running {
            Some(RunningClock { since: Instant::now(), power: crate::PowerSample { total_ms: 1_000_000, awake_ms: 1_000_000 } })
        } else {
            None
        };
        (Tracker { db, running_since: clock, restored: false }, start_ms, temp_dir(if with_running { "run" } else { "idle" }))
    }

    // I01 & I02: threshold - 1 ms writes nothing; exact threshold (inclusive) opens pending idle row.
    #[test]
    fn i01_and_i02_threshold_boundary() {
        let (mut tracker, start, dir) = setup_tracker("2026-11-25T09:00:00Z", true);
        let mut rt = AttentionRuntime::new(dir.clone());
        let thr = 10 * 60_000;
        let t1 = start + thr - 1;
        step_with_sample(&mut tracker, &mut rt, InputSample { now_utc_ms: t1, now_tick_ms: 1_000_000 + (thr - 1) as u32, last_input_tick_ms: 1_000_000 }).unwrap();
        assert!(sleep_periods::list_for_entry(&tracker.db, 1).unwrap().is_empty());
        assert!(rt.open_idle.is_none());

        let t2 = start + thr;
        step_with_sample(&mut tracker, &mut rt, InputSample { now_utc_ms: t2, now_tick_ms: 1_000_000 + thr as u32, last_input_tick_ms: 1_000_000 }).unwrap();
        let periods = sleep_periods::list_for_entry(&tracker.db, 1).unwrap();
        assert_eq!(periods.len(), 1);
        assert_eq!((periods[0].source.as_str(), periods[0].started_ms, periods[0].ended_ms, periods[0].decision.as_str()), ("idle", start, None, "pending"));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    // I03, I04, I15c: 15 min idle after 30 min work -> closes on return, prompt opens, stop_at_idle_start cuts entry cleanly.
    #[test]
    fn i03_i04_and_i15c_return_prompt_and_stop_at_idle_start() {
        let (mut tracker, start, dir) = setup_tracker("2026-11-25T09:00:00Z", true);
        let mut rt = AttentionRuntime::new(dir.clone());
        let idle_begin = start + 30 * 60_000;
        let sample_over = idle_begin + 15 * 60_000;
        // Ticks agree with the wall clock since the entry start (RunningClock tick 1_000_000).
        let dw_before = 1_000_000u32 + 30 * 60_000;
        step_with_sample(&mut tracker, &mut rt, InputSample { now_utc_ms: sample_over, now_tick_ms: dw_before + (15 * 60_000) as u32, last_input_tick_ms: dw_before }).unwrap();
        let open = rt.open_idle.expect("idle open");
        let events = step_with_sample(&mut tracker, &mut rt, InputSample { now_utc_ms: sample_over + 5_000, now_tick_ms: dw_before + (15 * 60_000 + 5_000) as u32, last_input_tick_ms: dw_before + (15 * 60_000 + 3_000) as u32 }).unwrap();
        assert_eq!(events, vec![OutgoingNotification::ReturnedFromIdle]);
        let prompt = rt.completed_idle.clone().expect("prompt ready");
        assert_eq!((prompt.started_ms, prompt.ended_ms), (idle_begin, sample_over + 3_000));

        // Stale active ID must refuse (I15c).
        assert!(stop_entry_at_idle_start(&mut tracker, 999, open.0, Utc::now()).is_err());
        let click = sample_over + 10_000;
        stop_entry_at_idle_start_with_power(&mut tracker, 1, open.0, DateTime::from_timestamp_millis(click).unwrap(), Ok(awake_power(start, click))).unwrap();
        let dur: i64 = tracker.db.query_row("SELECT duration_seconds FROM time_entries WHERE id=1", [], |r| r.get(0)).unwrap();
        assert_eq!(dur, 1_800, "entry cut cleanly to 30 min at idle start");
        assert!(crate::pending_sleep(&tracker.db).unwrap().is_empty(), "idle period after entry end hidden from pending list");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    // Power counters `t_ms` after the entry start with no sleep: both grow with the wall clock
    // from the RunningClock sample in `setup_tracker`.
    fn awake_power(start_ms: i64, t_ms: i64) -> crate::PowerSample {
        let elapsed = u64::try_from(t_ms - start_ms).unwrap();
        crate::PowerSample { total_ms: 1_000_000 + elapsed, awake_ms: 1_000_000 + elapsed }
    }

    fn open_entry_count(tracker: &Tracker) -> i64 {
        tracker.db.query_row("SELECT COUNT(*) FROM time_entries WHERE id=1 AND ended_at IS NULL", [], |r| r.get(0)).unwrap()
    }

    // B2 (TECH-12 §1.4): "Zatrzymaj o" while the idle period is still open. The click is input,
    // so the period ends at the click as its own pending item outside the entry, and no open
    // idle row is left behind. The entry ends at the idle start with the verified work only.
    #[test]
    fn b2_stop_at_idle_start_ends_an_open_idle_period_at_the_click() {
        let (mut tracker, start, dir) = setup_tracker("2026-11-25T09:00:00Z", true);
        let idle_begin = start + 30 * 60_000;
        let period_id = sleep_periods::record_idle(&mut tracker.db, 1, idle_begin).unwrap();
        let click = start + 45 * 60_000;
        let stopped = stop_entry_at_idle_start_with_power(&mut tracker, 1, period_id, DateTime::from_timestamp_millis(click).unwrap(), Ok(awake_power(start, click))).unwrap();
        assert_eq!(stopped, 1);
        let (ended, seconds): (String, i64) = tracker.db.query_row("SELECT ended_at,duration_seconds FROM time_entries WHERE id=1", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
        assert_eq!((ended.as_str(), seconds), ("2026-11-25T09:30:00.000Z", 1_800));
        let periods = sleep_periods::list_for_entry(&tracker.db, 1).unwrap();
        assert_eq!(periods.len(), 1);
        assert_eq!((periods[0].started_ms, periods[0].ended_ms, periods[0].decision.as_str(), periods[0].source.as_str()), (idle_begin, Some(click), "pending", "idle"));
        let open: i64 = tracker.db.query_row("SELECT COUNT(*) FROM sleep_periods WHERE ended_ms IS NULL", [], |r| r.get(0)).unwrap();
        assert_eq!(open, 0, "no hanging open idle row after the entry ended");
        assert!(crate::pending_sleep(&tracker.db).unwrap().is_empty(), "the period lies after the entry end and is hidden");
        assert!(tracker.running_since.is_none());
        sleep_periods::validate(&tracker.db).unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
    }

    // B2: a recovered entry (no running clock after a restart or a failed check) has no verified
    // time. "Zatrzymaj o" refuses it like Stop and leaves the entry and its period untouched;
    // the entry is ended through manual recovery.
    #[test]
    fn b2_stop_at_idle_start_refuses_a_recovered_entry() {
        let (mut tracker, start, dir) = setup_tracker("2026-11-25T09:00:00Z", true);
        let period_id = sleep_periods::record_idle(&mut tracker.db, 1, start + 30 * 60_000).unwrap();
        tracker.running_since = None;
        let click = start + 45 * 60_000;
        let error = stop_entry_at_idle_start_with_power(&mut tracker, 1, period_id, DateTime::from_timestamp_millis(click).unwrap(), Ok(awake_power(start, click))).unwrap_err();
        assert_eq!(error, crate::unverifiable_timer_message(false));
        assert_eq!(open_entry_count(&tracker), 1);
        let period = sleep_periods::list_for_entry(&tracker.db, 1).unwrap().remove(0);
        assert_eq!((period.ended_ms, period.decision.as_str()), (None, "pending"));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    // B2: clocks that disagree (1 h of sleep that no period explains) make the time before the
    // idle start unverifiable too. The stop is refused with the recovery message, the idle end
    // written in the transaction is rolled back and the entry goes to manual recovery.
    #[test]
    fn b2_stop_at_idle_start_refuses_unexplained_sleep_and_rolls_back() {
        let (mut tracker, start, dir) = setup_tracker("2026-11-25T09:00:00Z", true);
        let period_id = sleep_periods::record_idle(&mut tracker.db, 1, start + 30 * 60_000).unwrap();
        let click = start + 2 * 3_600_000;
        let mut power = awake_power(start, click);
        power.awake_ms -= 3_600_000;
        let error = stop_entry_at_idle_start_with_power(&mut tracker, 1, period_id, DateTime::from_timestamp_millis(click).unwrap(), Ok(power)).unwrap_err();
        assert_eq!(error, crate::unverifiable_timer_message(false));
        assert_eq!(open_entry_count(&tracker), 1);
        let period = sleep_periods::list_for_entry(&tracker.db, 1).unwrap().remove(0);
        assert_eq!((period.ended_ms, period.decision.as_str()), (None, "pending"), "the idle end is rolled back");
        assert!(tracker.running_since.is_none(), "handed over to manual recovery");
        // A failed counter read is refused the same way.
        let (mut tracker, start, dir2) = setup_tracker("2026-11-25T09:00:00Z", true);
        let period_id = sleep_periods::record_idle(&mut tracker.db, 1, start + 30 * 60_000).unwrap();
        let error = stop_entry_at_idle_start_with_power(&mut tracker, 1, period_id, DateTime::from_timestamp_millis(click).unwrap(), Err("brak zegara".into())).unwrap_err();
        assert_eq!(error, crate::unverifiable_timer_message(false));
        assert_eq!(open_entry_count(&tracker), 1);
        std::fs::remove_dir_all(&dir).unwrap();
        std::fs::remove_dir_all(&dir2).unwrap();
    }

    // B2: an open sleep period (suspend recorded, resume missing) after a decided idle period.
    // The stop is refused with the wake-time message and the clock is kept, so SleepPending can
    // still supply the wake time (§1.7 B1).
    #[test]
    fn b2_stop_at_idle_start_with_an_open_sleep_keeps_the_clock_for_the_wake_time() {
        let (mut tracker, start, dir) = setup_tracker("2026-11-25T09:00:00Z", true);
        let idle_begin = start + 30 * 60_000;
        let period_id = sleep_periods::record_idle(&mut tracker.db, 1, idle_begin).unwrap();
        sleep_periods::complete_idle(&mut tracker.db, 1, period_id, idle_begin + 15 * 60_000).unwrap();
        sleep_periods::record_suspend(&mut tracker.db, 1, start + 60 * 60_000).unwrap();
        let click = start + 90 * 60_000;
        let error = stop_entry_at_idle_start_with_power(&mut tracker, 1, period_id, DateTime::from_timestamp_millis(click).unwrap(), Ok(awake_power(start, click))).unwrap_err();
        assert_eq!(error, crate::unverifiable_timer_message(true));
        assert_eq!(open_entry_count(&tracker), 1);
        assert!(tracker.running_since.is_some());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    // I08, I09, I10: suspend interaction, O5a short sleep after open idle stays pending; dwTime unchanged across sleep.
    #[test]
    fn i08_i09_i10_suspend_and_short_sleep_o5a() {
        let (mut tracker, start, dir) = setup_tracker("2026-11-25T09:00:00Z", true);
        let mut rt = AttentionRuntime::new(dir.clone());
        let dw_before = 1_000_000u32 + 10 * 60_000;
        let idle_start = start + 10 * 60_000;
        let over_thr = idle_start + 10 * 60_000;
        step_with_sample(&mut tracker, &mut rt, InputSample { now_utc_ms: over_thr, now_tick_ms: dw_before + 600_000, last_input_tick_ms: dw_before }).unwrap();
        // Computer suspends at over_thr for 2 min (< 5 min short sleep threshold!).
        rt.on_suspend(over_thr, Some(InputSample { now_utc_ms: over_thr, now_tick_ms: dw_before + 600_000, last_input_tick_ms: dw_before }));
        let sleep_id = sleep_periods::record_suspend(&mut tracker.db, 1, over_thr).unwrap();
        let resume_ms = over_thr + 120_000;
        sleep_periods::record_resume(&mut tracker.db, 1, sleep_id, resume_ms).unwrap();
        rt.on_resume(resume_ms);
        let periods = sleep_periods::list_for_entry(&tracker.db, 1).unwrap();
        assert_eq!(periods.len(), 2);
        assert_eq!((periods[0].source.as_str(), periods[0].decision.as_str()), ("idle", "pending"));
        assert_eq!((periods[1].source.as_str(), periods[1].decision.as_str()), ("sleep", "pending"), "O5a must keep short sleep pending");

        // I10: wake without user input (dw_before unchanged): new idle period starts >= resume_ms, never inside sleep.
        // GetTickCount includes the 2 min of sleep, like the wall clock.
        step_with_sample(&mut tracker, &mut rt, InputSample { now_utc_ms: resume_ms + 30_000, now_tick_ms: dw_before + 750_000, last_input_tick_ms: dw_before }).unwrap();
        let periods_after = sleep_periods::list_for_entry(&tracker.db, 1).unwrap();
        assert_eq!(periods_after.len(), 3);
        assert!(periods_after[2].started_ms >= resume_ms);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    // I12b, I13, I14: clamping start, u32 tick rollover, backward wall clock jump.
    #[test]
    fn i12b_i13_i14_clamp_wrap_and_clock_jump() {
        assert_eq!(elapsed_idle_ms(100, u32::MAX - 900), 1_001);
        assert_eq!(elapsed_idle_ms(1_000, 1_500), 0, "future dwTime gives 0 instead of 49-day wrap");

        let (mut tracker, start, dir) = setup_tracker("2026-11-25T09:00:00Z", true);
        let mut rt = AttentionRuntime::new(dir.clone());
        // I12b: dwTime predates entry start by 1 hour -> clamped to entry_start, remaining elapsed is 5 min < 10 min threshold -> no row.
        let five_min_in = start + 5 * 60_000;
        // Ticks agree with the wall clock, so the clamp itself is what writes nothing.
        let tick = 1_000_000u32 + 5 * 60_000;
        step_with_sample(&mut tracker, &mut rt, InputSample { now_utc_ms: five_min_in, now_tick_ms: tick, last_input_tick_ms: tick.wrapping_sub(65 * 60_000) }).unwrap();
        assert!(sleep_periods::list_for_entry(&tracker.db, 1).unwrap().is_empty());

        // I14: clock moves backward -> no idle period created on jump.
        step_with_sample(&mut tracker, &mut rt, InputSample { now_utc_ms: five_min_in - 60_000, now_tick_ms: 10_600_000, last_input_tick_ms: 9_000_000 }).unwrap();
        assert!(sleep_periods::list_for_entry(&tracker.db, 1).unwrap().is_empty());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    // Tick counter `t_ms` after the entry start (RunningClock tick 1_000_000 in `setup_tracker`).
    fn tick_at(start_ms: i64, t_ms: i64) -> u32 {
        1_000_000u32 + u32::try_from(t_ms - start_ms).unwrap()
    }

    // W1 / I14: the wall clock jumps 1 h forward while the user is away 15 min. Without the tick
    // check the idle period would start 1 h too late. No bounds are written in that step.
    #[test]
    fn w1_forward_clock_jump_writes_no_idle_period() {
        let (mut tracker, start, dir) = setup_tracker("2026-11-25T09:00:00Z", true);
        let mut rt = AttentionRuntime::new(dir.clone());
        let real = start + 20 * 60_000;
        let tick = tick_at(start, real);
        let events = step_with_sample(&mut tracker, &mut rt, InputSample { now_utc_ms: real + 3_600_000, now_tick_ms: tick, last_input_tick_ms: tick - 15 * 60_000 }).unwrap();
        assert!(events.is_empty());
        assert!(rt.open_idle.is_none());
        assert!(sleep_periods::list_for_entry(&tracker.db, 1).unwrap().is_empty(), "no period with wrong bounds");
        // A tick counter behind the wall clock by more than the tolerance is refused the same way.
        step_with_sample(&mut tracker, &mut rt, InputSample { now_utc_ms: real + 3_600_000 + 15_000, now_tick_ms: tick_at(start, real + 3_600_000 + 15_000) - 2_001, last_input_tick_ms: tick - 15 * 60_000 }).unwrap();
        assert!(sleep_periods::list_for_entry(&tracker.db, 1).unwrap().is_empty());
        // Once the clocks agree again (here exactly at the tolerance), the absence is recorded from the last input.
        let ok_now = real + 3_600_000 + 30_000;
        let ok_tick = tick_at(start, ok_now) - 2_000;
        step_with_sample(&mut tracker, &mut rt, InputSample { now_utc_ms: ok_now, now_tick_ms: ok_tick, last_input_tick_ms: ok_tick - 15 * 60_000 }).unwrap();
        let periods = sleep_periods::list_for_entry(&tracker.db, 1).unwrap();
        assert_eq!((periods.len(), periods[0].started_ms, periods[0].ended_ms), (1, ok_now - 15 * 60_000, None));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    // W1 / I14: an idle period is open; the wall clock jumps forward and the user returns during
    // the jump, then the clock is set back. The period is neither completed with the jumped time
    // nor orphaned: after the backward jump the next verified step ends it at the real input time.
    #[test]
    fn w1_clock_jump_while_idle_is_open_completes_the_period_only_with_verified_bounds() {
        let (mut tracker, start, dir) = setup_tracker("2026-11-25T09:00:00Z", true);
        let mut rt = AttentionRuntime::new(dir.clone());
        let idle_begin = start + 30 * 60_000;
        let dw = tick_at(start, idle_begin);
        let t1 = start + 40 * 60_000;
        step_with_sample(&mut tracker, &mut rt, InputSample { now_utc_ms: t1, now_tick_ms: tick_at(start, t1), last_input_tick_ms: dw }).unwrap();
        let (period_id, _, started_ms, _) = rt.open_idle.expect("idle open");
        assert_eq!(started_ms, idle_begin);

        // Forward jump of 1 h; the user is back at real 09:41.
        let back = start + 41 * 60_000;
        let input_tick = tick_at(start, back);
        let t2 = start + 41 * 60_000 + 5_000;
        let events = step_with_sample(&mut tracker, &mut rt, InputSample { now_utc_ms: t2 + 3_600_000, now_tick_ms: tick_at(start, t2), last_input_tick_ms: input_tick }).unwrap();
        assert!(events.is_empty());
        assert!(rt.completed_idle.is_none());
        let period = sleep_periods::list_for_entry(&tracker.db, 1).unwrap().remove(0);
        assert_eq!((period.id, period.ended_ms), (period_id, None), "not completed with the jumped time");

        // The clock is set back: that step only resets the poll baseline; the reference is kept.
        let t3 = start + 42 * 60_000;
        step_with_sample(&mut tracker, &mut rt, InputSample { now_utc_ms: t3, now_tick_ms: tick_at(start, t3), last_input_tick_ms: input_tick }).unwrap();
        assert_eq!(rt.open_idle.map(|o| o.0), Some(period_id));
        assert_eq!(sleep_periods::list_for_entry(&tracker.db, 1).unwrap()[0].ended_ms, None);

        // Next verified step: completed at the real input time.
        let t4 = start + 43 * 60_000;
        let events = step_with_sample(&mut tracker, &mut rt, InputSample { now_utc_ms: t4, now_tick_ms: tick_at(start, t4), last_input_tick_ms: input_tick }).unwrap();
        assert_eq!(events, vec![OutgoingNotification::ReturnedFromIdle]);
        let period = sleep_periods::list_for_entry(&tracker.db, 1).unwrap().remove(0);
        assert_eq!((period.started_ms, period.ended_ms, period.decision.as_str()), (idle_begin, Some(back), "pending"));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    // W1: the open idle row in SQLite is the source of truth. A runtime without the reference
    // (fresh runtime, or one lost after a failed suspend record) restores it: still away keeps it
    // open; input after the period start completes it at the input time.
    #[test]
    fn w1_open_idle_reference_is_restored_from_the_database() {
        let (mut tracker, start, dir) = setup_tracker("2026-11-25T09:00:00Z", true);
        let idle_begin = start + 30 * 60_000;
        let period_id = sleep_periods::record_idle(&mut tracker.db, 1, idle_begin).unwrap();
        let mut rt = AttentionRuntime::new(dir.clone());
        let t1 = start + 45 * 60_000;
        let away = tick_at(start, idle_begin);
        assert!(step_with_sample(&mut tracker, &mut rt, InputSample { now_utc_ms: t1, now_tick_ms: tick_at(start, t1), last_input_tick_ms: away }).unwrap().is_empty());
        assert_eq!(rt.open_idle, Some((period_id, 1, idle_begin, away)));

        let mut fresh = AttentionRuntime::new(dir.clone());
        let back = start + 46 * 60_000;
        let t2 = start + 47 * 60_000;
        let events = step_with_sample(&mut tracker, &mut fresh, InputSample { now_utc_ms: t2, now_tick_ms: tick_at(start, t2), last_input_tick_ms: tick_at(start, back) }).unwrap();
        assert_eq!(events, vec![OutgoingNotification::ReturnedFromIdle]);
        assert_eq!(fresh.completed_idle.as_ref().map(|p| (p.period_id, p.started_ms, p.ended_ms)), Some((period_id, idle_begin, back)));
        let open: i64 = tracker.db.query_row("SELECT COUNT(*) FROM sleep_periods WHERE ended_ms IS NULL", [], |r| r.get(0)).unwrap();
        assert_eq!(open, 0);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    // I15 & I15b: D3 Stop/Switch closes open idle period cleanly in one transaction.
    #[test]
    fn i15_and_i15b_switch_closes_open_idle_on_entry_a() {
        let dir = temp_dir("switch");
        let mut db = Connection::open_in_memory().unwrap();
        initialise(&mut db).unwrap();
        db.execute_batch("INSERT INTO clients(id,name) VALUES(1,'Klient'); INSERT INTO projects(id,client_id,name) VALUES(1,1,'Projekt A'),(2,1,'Projekt B');").unwrap();
        let mut tracker = Tracker { db, running_since: None, restored: false };
        let start_dt = Utc::now();
        let start_iso = start_dt.to_rfc3339_opts(SecondsFormat::Millis, true);
        optional_task_migration::transition(&mut tracker, None, &start_iso, optional_task_migration::TimerAction::Start { project_id: 1, task_id: None, description: "A" }).unwrap();
        let entry_a: i64 = tracker.db.query_row("SELECT id FROM time_entries WHERE ended_at IS NULL", [], |r| r.get(0)).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(25));
        let idle_at = Utc::now().timestamp_millis();
        let idle_id = sleep_periods::record_idle(&mut tracker.db, entry_a, idle_at).unwrap();
        assert!(idle_id > 0);
        std::thread::sleep(std::time::Duration::from_millis(25));
        let stop_dt = Utc::now();
        let stop_at = stop_dt.timestamp_millis();
        let stop_iso = stop_dt.to_rfc3339_opts(SecondsFormat::Millis, true);
        optional_task_migration::transition(&mut tracker, Some(entry_a), &stop_iso, optional_task_migration::TimerAction::Start { project_id: 2, task_id: None, description: "B" }).unwrap();
        let p_a = sleep_periods::list_for_entry(&tracker.db, entry_a).unwrap();
        let active_b: i64 = tracker.db.query_row("SELECT id FROM time_entries WHERE ended_at IS NULL", [], |r| r.get(0)).unwrap();
        assert_eq!((p_a.len(), p_a[0].ended_ms, p_a[0].decision.as_str(), p_a[0].source.as_str()), (1, Some(stop_at), "pending", "idle"));
        assert!(sleep_periods::list_for_entry(&tracker.db, active_b).unwrap().is_empty());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    // I18, I19, I20, I21: reminders (present vs absent, work hours + Warsaw DST, long timer 1x and 2x).
    #[test]
    fn i18_to_i21_reminders_schedule_dst_and_long_timer() {
        let (mut tracker, _, dir) = setup_tracker("2026-11-25T09:00:00Z", false);
        let mut rt = AttentionRuntime::new(dir.clone());
        // Monday 2026-11-30 10:00 CET = 09:00Z
        let t0 = DateTime::parse_from_rfc3339("2026-11-30T09:00:00Z").unwrap().timestamp_millis();
        // Absent (idle 2 min >= 1 min) -> no reminder even after 20 min.
        for min in [0, 20] {
            let ev = step_with_sample(&mut tracker, &mut rt, InputSample { now_utc_ms: t0 + min * 60_000, now_tick_ms: 5_000_000 + (min * 60_000) as u32, last_input_tick_ms: 5_000_000 - 120_000 }).unwrap();
            assert!(ev.is_empty());
        }
        // Present for 15 min in work hours (after t0 + 25m so monotonic UTC moves forward past t0 + 20m) -> fires once, repeats after 30 min.
        let t1 = t0 + 25 * 60_000;
        let tick = 6_000_000u32;
        assert!(step_with_sample(&mut tracker, &mut rt, InputSample { now_utc_ms: t1, now_tick_ms: tick, last_input_tick_ms: tick - 5_000 }).unwrap().is_empty());
        let ev1 = step_with_sample(&mut tracker, &mut rt, InputSample { now_utc_ms: t1 + 15 * 60_000, now_tick_ms: tick + 900_000, last_input_tick_ms: tick + 890_000 }).unwrap();
        assert_eq!(ev1, vec![OutgoingNotification::NoTimerWorking]);
        // Repeat before 30 min -> silent.
        let ev_early = step_with_sample(&mut tracker, &mut rt, InputSample { now_utc_ms: t1 + 44 * 60_000, now_tick_ms: tick + 2_640_000, last_input_tick_ms: tick + 2_635_000 }).unwrap();
        assert!(ev_early.is_empty());
        // Repeat after 30 min -> fires again.
        let ev2 = step_with_sample(&mut tracker, &mut rt, InputSample { now_utc_ms: t1 + 45 * 60_000, now_tick_ms: tick + 2_700_000, last_input_tick_ms: tick + 2_695_000 }).unwrap();
        assert_eq!(ev2, vec![OutgoingNotification::NoTimerWorking]);

        // I20: Autumn DST Sunday 2026-10-25 (with Sunday allowed): 16:59 CET = 15:59Z (in hours), 17:00 CET = 16:00Z (out).
        let mut sun_settings = AttentionSettings::default();
        sun_settings.workdays = vec![7];
        assert_eq!(work_window_at(&sun_settings, "Europe/Warsaw", DateTime::parse_from_rfc3339("2026-10-25T15:59:00Z").unwrap().timestamp_millis(), None).1, true);
        assert_eq!(work_window_at(&sun_settings, "Europe/Warsaw", DateTime::parse_from_rfc3339("2026-10-25T16:00:00Z").unwrap().timestamp_millis(), None).1, false);

        // I21: long timer fires at 4h and 8h, silent at 12h.
        let run_start = t0;
        let run_iso = "2026-11-30T09:00:00Z";
        tracker.db.execute("INSERT INTO time_entries(id,project_id,started_at) VALUES(9,1,?1)", [run_iso]).unwrap();
        tracker.running_since = Some(RunningClock { since: Instant::now(), power: crate::PowerSample { total_ms: 1_000, awake_ms: 1_000 } });
        let mut rt2 = AttentionRuntime::new(dir.clone());
        let l1 = step_with_sample(&mut tracker, &mut rt2, InputSample { now_utc_ms: run_start + 4 * 3_600_000, now_tick_ms: 9_000_000, last_input_tick_ms: 9_000_000 }).unwrap();
        let l2 = step_with_sample(&mut tracker, &mut rt2, InputSample { now_utc_ms: run_start + 8 * 3_600_000, now_tick_ms: 9_000_000, last_input_tick_ms: 9_000_000 }).unwrap();
        let l3 = step_with_sample(&mut tracker, &mut rt2, InputSample { now_utc_ms: run_start + 12 * 3_600_000, now_tick_ms: 9_000_000, last_input_tick_ms: 9_000_000 }).unwrap();
        assert_eq!(l1, vec![OutgoingNotification::TimerRunningLong]);
        assert_eq!(l2, vec![OutgoingNotification::TimerRunningLong]);
        assert!(l3.is_empty());
        assert_eq!(rt2.long_timer_reminder.as_ref().map(|r| r.level), Some(2));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn i21_switch_to_another_entry_clears_the_previous_long_timer_reminder() {
        let (mut tracker, _, dir) = setup_tracker("2026-11-25T09:00:00Z", false);
        let start = DateTime::parse_from_rfc3339("2026-11-30T09:00:00Z").unwrap().timestamp_millis();
        tracker.db.execute("INSERT INTO time_entries(id,project_id,started_at) VALUES(9,1,'2026-11-30T09:00:00Z')", []).unwrap();
        tracker.running_since = Some(RunningClock { since: Instant::now(), power: crate::PowerSample { total_ms: 1_000, awake_ms: 1_000 } });
        let mut rt = AttentionRuntime::new(dir.clone());
        let at = |ms: i64| InputSample { now_utc_ms: ms, now_tick_ms: 9_000_000, last_input_tick_ms: 9_000_000 };
        let four_hours = start + 4 * 3_600_000;
        assert_eq!(step_with_sample(&mut tracker, &mut rt, at(four_hours)).unwrap(), vec![OutgoingNotification::TimerRunningLong]);
        assert_eq!(rt.long_timer_reminder.as_ref().map(|r| r.entry_id), Some(9));
        // Switch straight to entry 10: no step sees the app without a running timer.
        tracker.db.execute("UPDATE time_entries SET ended_at='2026-11-30T13:00:30Z', duration_seconds=14430 WHERE id=9", []).unwrap();
        tracker.db.execute("INSERT INTO time_entries(id,project_id,started_at) VALUES(10,1,'2026-11-30T13:00:30Z')", []).unwrap();
        assert!(step_with_sample(&mut tracker, &mut rt, at(four_hours + 60_000)).unwrap().is_empty());
        assert!(rt.long_timer_reminder.is_none(), "the reminder of entry 9 must not stay while entry 10 runs");
        // Entry 10 gets its own reminder after its own 4 hours.
        let ev = step_with_sample(&mut tracker, &mut rt, at(four_hours + 30_000 + 4 * 3_600_000)).unwrap();
        assert_eq!(ev, vec![OutgoingNotification::TimerRunningLong]);
        assert_eq!(rt.long_timer_reminder.as_ref().map(|r| r.entry_id), Some(10));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    // Away from `from_min` and back at `back_min` (minutes after the entry start), seen by two
    // verified poll steps: still away 30 s before coming back, then 5 s after the input.
    fn away_and_back(tracker: &mut Tracker, rt: &mut AttentionRuntime, start: i64, from_min: i64, back_min: i64) -> CompletedIdlePrompt {
        let from = start + from_min * 60_000;
        let back = start + back_min * 60_000;
        let before = back - 30_000;
        step_with_sample(tracker, rt, InputSample { now_utc_ms: before, now_tick_ms: tick_at(start, before), last_input_tick_ms: tick_at(start, from) }).unwrap();
        assert_eq!(rt.open_idle.map(|o| o.2), Some(from), "idle open from the last input");
        let after = back + 5_000;
        let events = step_with_sample(tracker, rt, InputSample { now_utc_ms: after, now_tick_ms: tick_at(start, after), last_input_tick_ms: tick_at(start, back) }).unwrap();
        assert_eq!(events, vec![OutgoingNotification::ReturnedFromIdle]);
        let prompt = rt.completed_idle.clone().expect("prompt");
        assert_eq!((prompt.started_ms, prompt.ended_ms), (from, back));
        prompt
    }

    // A database file, so a test can close it and open it again like a restart. New connections
    // wait for locks (busy_timeout) instead of failing.
    fn open_file_db(path: &std::path::Path) -> Connection {
        let mut db = Connection::open(path).unwrap();
        db.busy_timeout(std::time::Duration::from_secs(5)).unwrap();
        initialise(&mut db).unwrap();
        db
    }

    fn file_tracker(path: &std::path::Path) -> (Tracker, i64) {
        let db = open_file_db(path);
        db.execute_batch("INSERT INTO clients(id,name) VALUES(1,'Klient'); INSERT INTO projects(id,client_id,name) VALUES(1,1,'Projekt'); INSERT INTO time_entries(id,project_id,started_at) VALUES(1,1,'2026-11-25T09:00:00Z');").unwrap();
        let start = DateTime::parse_from_rfc3339("2026-11-25T09:00:00Z").unwrap().timestamp_millis();
        let clock = RunningClock { since: Instant::now(), power: crate::PowerSample { total_ms: 1_000_000, awake_ms: 1_000_000 } };
        (Tracker { db, running_since: Some(clock), restored: false }, start)
    }

    #[derive(Clone, Copy, Debug, PartialEq)]
    enum IdleAnswer { Include, Exclude, Later, StopAtStart }

    // I04 (TECH-12 §2.1): every answer to the prompt after 30 min of work, 15 min away (09:30–09:45)
    // and work until 10:00. The entry, the report and the CSV agree; a second click changes nothing,
    // and neither does a restart or a later poll. „Później” keeps the period pending and on the list.
    #[test]
    fn i04_every_answer_agrees_in_entry_report_and_csv_after_retry_and_restart() {
        for (answer, expected, listed) in [(IdleAnswer::Include, 3_600, 0), (IdleAnswer::Exclude, 2_700, 0), (IdleAnswer::Later, 2_700, 1), (IdleAnswer::StopAtStart, 1_800, 0)] {
            let dir = temp_dir("i04");
            let db_path = dir.join("tracker.sqlite3");
            let (mut tracker, start) = file_tracker(&db_path);
            let shared: SharedAttention = Arc::new(Mutex::new(AttentionRuntime::new(dir.clone())));
            let prompt = away_and_back(&mut tracker, &mut shared.lock().unwrap(), start, 30, 45);
            let click = start + 46 * 60_000;
            match answer {
                IdleAnswer::Include | IdleAnswer::Exclude => {
                    let include = answer == IdleAnswer::Include;
                    // As resolve_sleep_period: the decision, then the prompt of this period closes.
                    sleep_periods::resolve(&mut tracker.db, 1, prompt.period_id, include, click).unwrap();
                    assert!(clear_prompt_for_period(&shared, prompt.period_id).is_some());
                    assert!(sleep_periods::resolve(&mut tracker.db, 1, prompt.period_id, include, click + 500).is_err(), "{answer:?}: second click");
                    assert!(sleep_periods::resolve(&mut tracker.db, 1, prompt.period_id, !include, click + 900).is_err(), "{answer:?}: no change of mind by a stale click");
                    assert!(clear_prompt_for_period(&shared, prompt.period_id).is_none());
                }
                IdleAnswer::Later => {
                    for _ in 0..2 { shared.lock().unwrap().postpone_prompt(prompt.period_id); }
                    assert!(shared.lock().unwrap().completed_idle.is_none());
                }
                IdleAnswer::StopAtStart => {
                    stop_entry_at_idle_start_with_power(&mut tracker, 1, prompt.period_id, DateTime::from_timestamp_millis(click).unwrap(), Ok(awake_power(start, click))).unwrap();
                    assert!(stop_entry_at_idle_start_with_power(&mut tracker, 1, prompt.period_id, DateTime::from_timestamp_millis(click + 500).unwrap(), Ok(awake_power(start, click + 500))).is_err(), "second click");
                }
            }
            if answer != IdleAnswer::StopAtStart {
                optional_task_migration::transition_with_power(&mut tracker, Some(1), "2026-11-25T10:00:00.000Z", optional_task_migration::TimerAction::Stop, Ok(awake_power(start, start + 3_600_000))).unwrap();
            }
            let check = |tracker: &Tracker, label: &str| {
                let stored: i64 = tracker.db.query_row("SELECT duration_seconds FROM time_entries WHERE id=1 AND ended_at IS NOT NULL", [], |r| r.get(0)).unwrap();
                let report = crate::report_data(tracker, DateTime::from_timestamp_millis(start + 7_200_000).unwrap(), Err("unused".into())).unwrap();
                let csv = crate::client_export_data(&tracker.db, 1).unwrap();
                assert_eq!((stored, report.entries[0].duration_seconds, csv.entries[0].duration_seconds), (expected, expected, expected), "{answer:?} {label}");
                let pending = crate::pending_sleep(&tracker.db).unwrap();
                assert_eq!(pending.iter().map(|p| (p.id, p.source.as_str(), p.ended_ms)).collect::<Vec<_>>(),
                    if listed == 1 { vec![(prompt.period_id, "idle", Some(prompt.ended_ms))] } else { vec![] }, "{answer:?} {label}");
            };
            check(&tracker, "before restart");
            drop(tracker);
            let mut tracker = Tracker { db: open_file_db(&db_path), running_since: None, restored: false };
            check(&tracker, "after restart");
            // A fresh engine after the restart neither prompts again nor writes anything.
            let mut fresh = AttentionRuntime::new(dir.clone());
            step_with_sample(&mut tracker, &mut fresh, InputSample { now_utc_ms: start + 7_200_000, now_tick_ms: 50_000, last_input_tick_ms: 10_000 }).unwrap();
            assert!(fresh.completed_idle.is_none() && fresh.open_idle.is_none());
            assert_eq!(sleep_periods::list_for_entry(&tracker.db, 1).unwrap().len(), 1);
            check(&tracker, "after a poll");
            drop(tracker);
            std::fs::remove_dir_all(&dir).unwrap();
        }
    }

    // I05 (D12-A): „Później”, then the app restarts while the timer runs. The entry is recovered; the
    // period stays pending and is listed as „Bezczynność” for the start banner; the new engine does
    // not prompt or write again; manual recovery keeps the period outside the sum.
    #[test]
    fn i05_later_and_restart_keep_the_idle_period_pending_and_listed() {
        let dir = temp_dir("i05");
        let db_path = dir.join("tracker.sqlite3");
        let (mut tracker, start) = file_tracker(&db_path);
        let mut rt = AttentionRuntime::new(dir.clone());
        let prompt = away_and_back(&mut tracker, &mut rt, start, 30, 45);
        rt.postpone_prompt(prompt.period_id);
        assert!(rt.completed_idle.is_none());
        drop(tracker);
        let mut tracker = Tracker { db: open_file_db(&db_path), running_since: None, restored: false };
        let listed = |tracker: &Tracker| crate::pending_sleep(&tracker.db).unwrap().iter().map(|p| (p.id, p.source.clone(), p.ended_ms)).collect::<Vec<_>>();
        assert_eq!(listed(&tracker), [(prompt.period_id, "idle".to_string(), Some(prompt.ended_ms))]);
        assert!(crate::snapshot(&tracker).unwrap().active.expect("entry still open").recovered);
        let mut fresh = AttentionRuntime::new(dir.clone());
        let now = start + 70 * 60_000;
        step_with_sample(&mut tracker, &mut fresh, InputSample { now_utc_ms: now, now_tick_ms: 5_000_000, last_input_tick_ms: 5_000_000 - 20 * 60_000 }).unwrap();
        assert!(fresh.completed_idle.is_none() && fresh.open_idle.is_none());
        assert_eq!(sleep_periods::list_for_entry(&tracker.db, 1).unwrap().len(), 1, "nothing new for a recovered entry");
        crate::resolve_recovered(&mut tracker, "2026-11-25T10:00:00.000Z", DateTime::from_timestamp_millis(start + 7_200_000).unwrap()).unwrap();
        let stored: i64 = tracker.db.query_row("SELECT duration_seconds FROM time_entries WHERE id=1", [], |r| r.get(0)).unwrap();
        assert_eq!(stored, 2_700, "1 h minus the pending 15 min");
        assert_eq!(listed(&tracker), [(prompt.period_id, "idle".to_string(), Some(prompt.ended_ms))]);
        drop(tracker);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    // I09 (#62, O5 b): a short sleep (< 5 min) while the absence is still below the threshold is
    // auto-included as before. The idle period found after the wake starts at the resume, never
    // inside the sleep, so the absence counted silently stays within the threshold.
    #[test]
    fn i09_short_sleep_before_the_threshold_is_auto_included() {
        let (mut tracker, start, dir) = setup_tracker("2026-11-25T09:00:00Z", true);
        let mut rt = AttentionRuntime::new(dir.clone());
        let last_input = start + 20 * 60_000;
        let suspend = start + 24 * 60_000;
        let resume = start + 26 * 60_000;
        let input_tick = tick_at(start, last_input);
        let at_suspend = InputSample { now_utc_ms: suspend, now_tick_ms: tick_at(start, suspend), last_input_tick_ms: input_tick };
        step_with_sample(&mut tracker, &mut rt, at_suspend).unwrap();
        assert!(sleep_periods::list_for_entry(&tracker.db, 1).unwrap().is_empty(), "4 min away: below the threshold");
        rt.on_suspend(suspend, Some(at_suspend));
        let sleep = sleep_periods::record_suspend(&mut tracker.db, 1, suspend).unwrap();
        sleep_periods::record_resume(&mut tracker.db, 1, sleep, resume).unwrap();
        rt.on_resume(resume);
        let periods = sleep_periods::list_for_entry(&tracker.db, 1).unwrap();
        assert_eq!(periods.iter().map(|p| (p.source.as_str(), p.decision.as_str())).collect::<Vec<_>>(), [("sleep", "auto_included")]);
        // Awake, still no input: 1 min after the wake the absence since 09:20 is 7 min, nothing new.
        let early = resume + 60_000;
        step_with_sample(&mut tracker, &mut rt, InputSample { now_utc_ms: early, now_tick_ms: tick_at(start, early), last_input_tick_ms: input_tick }).unwrap();
        assert_eq!(sleep_periods::list_for_entry(&tracker.db, 1).unwrap().len(), 1);
        // At 09:30:30 the absence (sleep included) passes the threshold: the period starts at the resume.
        let now = start + 30 * 60_000 + 30_000;
        step_with_sample(&mut tracker, &mut rt, InputSample { now_utc_ms: now, now_tick_ms: tick_at(start, now), last_input_tick_ms: input_tick }).unwrap();
        let periods = sleep_periods::list_for_entry(&tracker.db, 1).unwrap();
        assert_eq!(periods.iter().map(|p| (p.source.as_str(), p.started_ms, p.ended_ms, p.decision.as_str())).collect::<Vec<_>>(),
            [("sleep", suspend, Some(resume), "auto_included"), ("idle", resume, None, "pending")]);
        let threshold = i64::from(rt.settings.idle_threshold_minutes) * 60_000;
        assert!(periods[1].started_ms - last_input <= threshold, "counted silently: at most the threshold");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    // I23 / AC4: after a full scenario (two absences answered, a short absence, polls without a
    // timer change) the schema is unchanged, no other table changed, the only new rows are idle
    // periods of at least the threshold with a decision, and the engine wrote no file.
    #[test]
    fn i23_schema_and_database_content_after_a_full_scenario() {
        let (mut tracker, start, dir) = setup_tracker("2026-11-25T09:00:00Z", true);
        let schema = |db: &Connection| -> Vec<(String, String, Option<String>)> {
            db.prepare("SELECT type,name,sql FROM sqlite_master ORDER BY type,name").unwrap()
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap().map(Result::unwrap).collect()
        };
        let counts = |db: &Connection| -> Vec<(String, i64)> {
            let names: Vec<String> = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name<>'sleep_periods' ORDER BY name").unwrap()
                .query_map([], |r| r.get(0)).unwrap().map(Result::unwrap).collect();
            names.into_iter().map(|name| { let count = db.query_row(&format!("SELECT COUNT(*) FROM \"{name}\""), [], |r| r.get(0)).unwrap(); (name, count) }).collect()
        };
        let schema_before = schema(&tracker.db);
        let counts_before = counts(&tracker.db);
        let mut rt = AttentionRuntime::new(dir.clone());
        let first = away_and_back(&mut tracker, &mut rt, start, 30, 45);
        sleep_periods::resolve(&mut tracker.db, 1, first.period_id, true, start + 46 * 60_000).unwrap();
        let second = away_and_back(&mut tracker, &mut rt, start, 60, 80);
        sleep_periods::resolve(&mut tracker.db, 1, second.period_id, false, start + 81 * 60_000).unwrap();
        // 5 min away and back: below the threshold, nothing is written.
        for (now_min, input_min) in [(95, 90), (96, 96)] {
            let now = start + now_min * 60_000;
            step_with_sample(&mut tracker, &mut rt, InputSample { now_utc_ms: now, now_tick_ms: tick_at(start, now), last_input_tick_ms: tick_at(start, start + input_min * 60_000) }).unwrap();
        }
        assert_eq!(schema(&tracker.db), schema_before, "no new table, column, index or trigger");
        assert_eq!(counts(&tracker.db), counts_before, "no other table changed");
        let mut columns: Vec<String> = tracker.db.prepare("SELECT name FROM pragma_table_info('sleep_periods')").unwrap()
            .query_map([], |r| r.get(0)).unwrap().map(Result::unwrap).collect();
        columns.sort();
        assert_eq!(columns, ["decided_ms", "decision", "ended_ms", "entry_id", "id", "manual_resume", "source", "started_ms"]);
        let threshold = i64::from(rt.settings.idle_threshold_minutes) * 60_000;
        let rows = sleep_periods::list_for_entry(&tracker.db, 1).unwrap();
        assert_eq!(rows.iter().map(|p| (p.id, p.decision.as_str())).collect::<Vec<_>>(), [(first.period_id, "included"), (second.period_id, "excluded")]);
        for row in &rows {
            assert_eq!(row.source, "idle");
            assert!(row.ended_ms.unwrap() - row.started_ms >= threshold, "only periods of at least the threshold");
        }
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0, "no activity log or other file");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    // I24: the Windows notification fails, or is switched off. The in-app state with the prompt
    // (banner) is still emitted, before any notification, and the state does not depend on it.
    #[test]
    fn i24_failed_notification_still_leaves_the_banner() {
        let (mut tracker, start, dir) = setup_tracker("2026-11-25T09:00:00Z", true);
        let mut rt = AttentionRuntime::new(dir.clone());
        let before = start + 44 * 60_000 + 30_000;
        step_with_sample(&mut tracker, &mut rt, InputSample { now_utc_ms: before, now_tick_ms: tick_at(start, before), last_input_tick_ms: tick_at(start, start + 30 * 60_000) }).unwrap();
        let prev = rt.snapshot();
        let after = start + 45 * 60_000 + 5_000;
        let events = step_with_sample(&mut tracker, &mut rt, InputSample { now_utc_ms: after, now_tick_ms: tick_at(start, after), last_input_tick_ms: tick_at(start, start + 45 * 60_000) }).unwrap();
        let next = rt.snapshot();
        let period_id = next.completed_idle.as_ref().expect("banner state").period_id;
        for enabled in [true, false] {
            let log = std::cell::RefCell::new(Vec::<String>::new());
            let failed = dispatch_step(&prev, &next, &events, enabled,
                |note| { log.borrow_mut().push(format!("notify {}", note.title())); Err(()) },
                |snapshot| log.borrow_mut().push(format!("emit {}", snapshot.completed_idle.as_ref().map_or(0, |p| p.period_id))));
            let mut expected = vec![format!("emit {period_id}")];
            if enabled { expected.push("notify Wykryto przerwę w pracy".to_string()); }
            assert_eq!((failed, log.into_inner()), (usize::from(enabled), expected), "notifications enabled: {enabled}");
        }
        assert_eq!(rt.snapshot(), next, "the state does not depend on the notification");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    // PR #78 B1 with DEV-39: while a suspend is only in the journal (not yet in SQLite), no idle
    // bounds are written: neither a new period at the threshold nor the end of an open one.
    // Without the journal the same samples write both.
    #[test]
    fn a_pending_suspend_journal_blocks_idle_bounds() {
        let (mut tracker, start, dir) = setup_tracker("2026-11-25T09:00:00Z", true);
        let mut rt = AttentionRuntime::new(dir.clone());
        let t1 = start + 45 * 60_000;
        let away = InputSample { now_utc_ms: t1, now_tick_ms: tick_at(start, t1), last_input_tick_ms: tick_at(start, start + 30 * 60_000) };
        step_with_journal(&mut tracker, &mut rt, away, true).unwrap();
        assert!(sleep_periods::list_for_entry(&tracker.db, 1).unwrap().is_empty() && rt.open_idle.is_none());
        step_with_journal(&mut tracker, &mut rt, away, false).unwrap();
        let (period_id, _, started_ms, _) = rt.open_idle.expect("idle open without the journal");
        assert_eq!(started_ms, start + 30 * 60_000);
        let t2 = start + 46 * 60_000;
        let input = start + 45 * 60_000 + 30_000;
        let back = InputSample { now_utc_ms: t2, now_tick_ms: tick_at(start, t2), last_input_tick_ms: tick_at(start, input) };
        assert!(step_with_journal(&mut tracker, &mut rt, back, true).unwrap().is_empty());
        assert_eq!(sleep_periods::list_for_entry(&tracker.db, 1).unwrap()[0].ended_ms, None);
        assert_eq!(step_with_journal(&mut tracker, &mut rt, back, false).unwrap(), vec![OutgoingNotification::ReturnedFromIdle]);
        let period = sleep_periods::list_for_entry(&tracker.db, 1).unwrap().remove(0);
        assert_eq!((period.id, period.ended_ms), (period_id, Some(input)));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    // I25: verify source files contain zero forbidden Win32 spy/hook APIs.
    #[test]
    fn i25_privacy_no_hooks_or_window_spying() {
        let src = include_str!("attention.rs");
        let code = src.split("#[cfg(test)]").next().unwrap();
        for banned in ["SetWindowsHookEx", "GetForegroundWindow", "GetWindowText", "RegisterRawInputDevices"] {
            assert!(!code.contains(banned), "forbidden Win32 import/reference: {banned}");
        }
    }
}
