//! Windows suspend/resume notifications. The registered context remains valid
//! for the lifetime of the process; Windows releases the handle on exit.
//!
//! Fail closed (PR #78 B1): returning from the PBT_APMSUSPEND callback lets Windows
//! sleep, so the suspend boundary is made durable *before* the callback returns.
//! 1. The callback waits a bounded time for the tracker lock and commits the open
//!    sleep period synchronously (SQLite rollback journal, synchronous=FULL).
//! 2. If the power check refuses the suspend, the period is still written, without
//!    the check: a pending period is never counted as work.
//! 3. If the lock is busy or SQLite fails, the suspend time is appended and flushed
//!    to a journal file next to the database. The journal is replayed at the next
//!    power event and at start-up, before a recovered timer can be ended, so a crash
//!    or power loss during sleep leaves an unresolved, pending period.
//! 4. Only when the journal cannot be written either is the event lost; it is
//!    counted (`lost_events`) and the power-counter check still marks the live
//!    timer as uncertain. No queue, no worker thread.
#[cfg(windows)]
use std::{path::{Path, PathBuf}, sync::{atomic::{AtomicU32, Ordering}, MutexGuard, OnceLock, TryLockError}, time::{Duration, Instant}};
#[cfg(windows)]
use crate::{Shared, Tracker};

#[cfg(windows)]
static TRACKER: OnceLock<Shared> = OnceLock::new();
#[cfg(windows)]
static JOURNAL: OnceLock<PathBuf> = OnceLock::new();
#[cfg(windows)]
static REGISTRATION: OnceLock<usize> = OnceLock::new();
#[cfg(windows)]
static LOST_EVENTS: AtomicU32 = AtomicU32::new(0);

/// How long the suspend callback waits for a report read or backup to release the tracker.
/// Windows gives a suspend notification about two seconds.
#[cfg(windows)]
const LOCK_WAIT: Duration = Duration::from_millis(1_500);
#[cfg(windows)]
pub const JOURNAL_FILE: &str = "suspend-journal.txt";

#[cfg(windows)]
#[repr(C)]
struct SubscribeParameters {
    callback: Option<unsafe extern "system" fn(*const std::ffi::c_void, u32, *const std::ffi::c_void) -> u32>,
    context: *const std::ffi::c_void,
}

#[cfg(windows)]
#[link(name = "PowrProf")]
extern "system" {
    fn PowerRegisterSuspendResumeNotification(flags: u32, recipient: *const SubscribeParameters, handle: *mut *mut std::ffi::c_void) -> u32;
}

/// What happened to one power event. Every variant except `Lost` leaves a durable trace
/// or an unresolved period that the user must confirm.
#[cfg(windows)]
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Outcome {
    /// Handled with the power check (including "no running timer": nothing to record).
    Recorded,
    /// The power check refused; the suspend boundary was written without it, pending.
    RecordedUnchecked,
    /// The tracker or SQLite was unavailable; the suspend time is in the journal.
    Journaled,
    /// A resume that could not be handled; the open sleep period stays unresolved.
    Unresolved,
    /// Neither SQLite nor the journal could be written (counted in `lost_events`).
    Lost,
}

/// Number of suspend events lost since start (diagnostics; never reset).
#[cfg(windows)]
#[allow(dead_code)]
pub fn lost_events() -> u32 { LOST_EVENTS.load(Ordering::SeqCst) }

#[cfg(windows)]
fn lock_within(shared: &Shared, wait: Duration) -> Option<MutexGuard<'_, Tracker>> {
    let deadline = Instant::now() + wait;
    loop {
        match shared.try_lock() {
            Ok(guard) => return Some(guard),
            // A poisoned tracker is not trusted; the event goes to the journal.
            Err(TryLockError::Poisoned(_)) => return None,
            Err(TryLockError::WouldBlock) if Instant::now() >= deadline => return None,
            Err(TryLockError::WouldBlock) => std::thread::sleep(Duration::from_millis(5)),
        }
    }
}

/// Write a suspend boundary at `at_ms` for the running entry without the power check.
/// Nothing is written when no entry is open, the time is before its start, or a sleep
/// period is already open (the entry is already protected: an open period never counts).
#[cfg(windows)]
fn record_unchecked(tracker: &mut Tracker, at_ms: i64) -> Result<(), String> {
    use rusqlite::OptionalExtension;
    let row: Option<(i64, String)> = tracker.db.query_row("SELECT id,started_at FROM time_entries WHERE ended_at IS NULL", [], |r| Ok((r.get(0)?, r.get(1)?))).optional().map_err(crate::db_err)?;
    let Some((id, start)) = row else { return Ok(()); };
    let start = chrono::DateTime::parse_from_rfc3339(&start).map_err(|_| "Niepoprawny czas.")?.timestamp_millis();
    if at_ms < start { return Ok(()); }
    let periods = crate::sleep_periods::list_for_entry(&tracker.db, id).map_err(crate::db_err)?;
    if periods.iter().any(|p| p.is_sleep() && p.ended_ms.is_none()) { return Ok(()); }
    crate::sleep_periods::record_suspend(&mut tracker.db, id, at_ms).map(|_| ()).map_err(crate::db_err)
}

#[cfg(windows)]
fn append_journal(journal: &Path, at_ms: i64) -> std::io::Result<()> {
    use std::io::Write;
    let mut file = std::fs::OpenOptions::new().create(true).append(true).open(journal)?;
    writeln!(file, "{at_ms}")?;
    file.sync_all()
}

/// Apply the earliest journaled suspend to the running entry and remove the journal.
/// On a database error the journal is kept for the next attempt.
#[cfg(windows)]
pub(crate) fn replay_journal(tracker: &mut Tracker, journal: &Path) -> Result<(), String> {
    let text = match std::fs::read_to_string(journal) {
        Ok(text) => text,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(err.to_string()),
    };
    if let Some(at_ms) = text.lines().filter_map(|line| line.trim().parse::<i64>().ok()).min() {
        record_unchecked(tracker, at_ms)?;
    }
    std::fs::remove_file(journal).map_err(|err| err.to_string())
}

/// PBT_APMSUSPEND. Returns only after the boundary is durable (SQLite or journal).
///
/// Idle detection (TECH-12 §1.5, DEV-39): `record_suspend` ends an open idle period at the
/// suspend time in the same transaction as the new sleep period, so both boundaries are
/// committed together before the callback returns, on the checked and the unchecked path.
/// A journaled suspend leaves the idle period open; the idle engine writes no idle bounds
/// while the journal exists, and the replay later ends it at the journaled suspend time.
/// The idle engine is told only after the boundary is durable, with a bounded wait of its
/// own, so it can never delay or block the durable write.
#[cfg(windows)]
pub(crate) fn on_suspend(shared: &Shared, journal: &Path, now_ms: i64, power: Result<crate::PowerSample, String>, wait: Duration) -> Outcome {
    let outcome = write_suspend(shared, journal, now_ms, power, wait);
    crate::attention::notify_suspend(now_ms);
    outcome
}

#[cfg(windows)]
fn write_suspend(shared: &Shared, journal: &Path, now_ms: i64, power: Result<crate::PowerSample, String>, wait: Duration) -> Outcome {
    if let Some(mut tracker) = lock_within(shared, wait) {
        let _ = replay_journal(&mut tracker, journal);
        let checked = power.and_then(|power| handle_suspend(&mut tracker, now_ms, power));
        if checked.is_ok() { return Outcome::Recorded; }
        if record_unchecked(&mut tracker, now_ms).is_ok() { return Outcome::RecordedUnchecked; }
    }
    match append_journal(journal, now_ms) {
        Ok(()) => Outcome::Journaled,
        Err(_) => { LOST_EVENTS.fetch_add(1, Ordering::SeqCst); Outcome::Lost }
    }
}

/// PBT_APMRESUMEAUTOMATIC. A resume that cannot be checked is never invented: the open
/// sleep period stays unresolved and the user confirms the wake time.
#[cfg(windows)]
pub(crate) fn on_resume(shared: &Shared, journal: &Path, now_ms: i64, power: Result<crate::PowerSample, String>, wait: Duration) -> Outcome {
    let outcome = write_resume(shared, journal, now_ms, power, wait);
    // After the write: new idle periods start at or after the wake (TECH-12 §1.5, I10).
    crate::attention::notify_resume(now_ms);
    outcome
}

#[cfg(windows)]
fn write_resume(shared: &Shared, journal: &Path, now_ms: i64, power: Result<crate::PowerSample, String>, wait: Duration) -> Outcome {
    let Some(mut tracker) = lock_within(shared, wait) else { return Outcome::Unresolved; };
    let _ = replay_journal(&mut tracker, journal);
    match power.and_then(|power| handle_resume(&mut tracker, now_ms, power)) {
        Ok(()) => Outcome::Recorded,
        Err(_) => Outcome::Unresolved,
    }
}

#[cfg(windows)]
unsafe extern "system" fn callback(_: *const std::ffi::c_void, event: u32, _: *const std::ffi::c_void) -> u32 {
    // Never unwind through an operating-system callback. The work is synchronous:
    // returning lets Windows sleep, so the suspend is durable first.
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let (Some(shared), Some(journal)) = (TRACKER.get(), JOURNAL.get()) else { return; };
        let now = chrono::Utc::now().timestamp_millis();
        match event {
            4 => { on_suspend(shared, journal, now, crate::power_sample(), LOCK_WAIT); }, // PBT_APMSUSPEND
            18 => { on_resume(shared, journal, now, crate::power_sample(), LOCK_WAIT); }, // PBT_APMRESUMEAUTOMATIC
            _ => (),
        }
    }));
    0
}

/// A suspend is in the journal and not yet in SQLite. The idle engine writes no idle
/// bounds meanwhile: a period completed after the wake would overlap the journaled sleep
/// and make the replay fail, which would block ending a recovered timer.
#[cfg(windows)]
pub fn suspend_journal_pending() -> bool {
    JOURNAL.get().is_some_and(|journal| journal.exists())
}
#[cfg(not(windows))]
pub fn suspend_journal_pending() -> bool { false }

/// Replay before a recovered timer is ended (`recover_timer`). An error refuses the
/// end: the journaled sleep must be written first.
#[cfg(windows)]
pub fn replay_pending(tracker: &mut Tracker) -> Result<(), String> {
    match JOURNAL.get() {
        Some(journal) => replay_journal(tracker, journal).map_err(|_| "Nie można odtworzyć zapisanego uśpienia. Spróbuj ponownie; pomiar pozostaje nierozliczony.".into()),
        None => Ok(()),
    }
}

/// Replays a journal left by a crash or power loss during sleep, then subscribes.
/// A failed replay keeps the journal (retried by `replay_pending` and the next power
/// event) and is reported after the subscription is in place.
#[cfg(windows)]
pub fn register(shared: Shared, journal: PathBuf) -> Result<(), &'static str> {
    let replayed = match shared.lock() {
        Ok(mut tracker) => replay_journal(&mut tracker, &journal).map_err(|_| "Nie można odtworzyć zapisu uśpienia."),
        Err(_) => Err("Nie można odczytać stanu pomiaru."),
    };
    TRACKER.set(shared).map_err(|_| "Rejestracja monitora uśpienia już istnieje.")?;
    JOURNAL.set(journal).map_err(|_| "Rejestracja monitora uśpienia już istnieje.")?;
    let params = SubscribeParameters { callback: Some(callback), context: std::ptr::null() };
    let mut handle = std::ptr::null_mut();
    // DEVICE_NOTIFY_CALLBACK is 2. No caller-owned context is passed to Windows.
    let status = unsafe { PowerRegisterSuspendResumeNotification(2, &params, &mut handle) };
    if status != 0 || handle.is_null() { return Err("Nie można uruchomić monitorowania uśpienia."); }
    REGISTRATION.set(handle as usize).map_err(|_| "Rejestracja monitora uśpienia już istnieje.")?;
    replayed
}

#[cfg(windows)]
fn active(tracker: &Tracker, now_ms: i64, sample: crate::PowerSample) -> Result<Option<(i64, Vec<crate::sleep_periods::SleepPeriod>, u64)>, String> {
    use rusqlite::OptionalExtension;
    let Some(clock) = tracker.running_since.as_ref() else { return Ok(None); };
    let row: Option<(i64,String)> = tracker.db.query_row("SELECT id,started_at FROM time_entries WHERE ended_at IS NULL", [], |r| Ok((r.get(0)?,r.get(1)?))).optional().map_err(crate::db_err)?;
    let Some((id,start)) = row else { return Ok(None); };
    let start = chrono::DateTime::parse_from_rfc3339(&start).map_err(|_| "Niepoprawny czas.")?.timestamp_millis();
    let wall = now_ms.checked_sub(start).and_then(|x| u64::try_from(x).ok()).ok_or("Niepoprawny czas.")?;
    let total = sample.total_ms.checked_sub(clock.power.total_ms).ok_or("Niepoprawny zegar.")?;
    let awake = sample.awake_ms.checked_sub(clock.power.awake_ms).ok_or("Niepoprawny zegar.")?;
    if wall.abs_diff(total) > 2_000 || awake > total.saturating_add(2_000) { return Err("Wykryto zmianę zegara.".into()); }
    let sleep_ms = total.saturating_sub(awake);
    let periods = crate::sleep_periods::list_for_entry(&tracker.db,id).map_err(crate::db_err)?;
    Ok(Some((id,periods,sleep_ms)))
}

// Only sleep periods are compared with the power counters; an idle period is time awake
// (TECH-12 §1.7, B1). An open sleep period means a missed resume and fails.
#[cfg(windows)]
fn known_sleep(periods: &[crate::sleep_periods::SleepPeriod]) -> Option<u64> {
    periods.iter().filter(|period| period.is_sleep()).try_fold(0u64, |sum, period| {
        let duration = u64::try_from(period.ended_ms?.checked_sub(period.started_ms)?).ok()?;
        sum.checked_add(duration)
    })
}

#[cfg(windows)]
fn handle_suspend(tracker: &mut Tracker, now_ms: i64, power: crate::PowerSample) -> Result<(), String> {
    let Some((id,periods,actual)) = active(tracker,now_ms,power)? else { return Ok(()); };
    let known = known_sleep(&periods).ok_or("Nierozstrzygnięty koniec uśpienia.")?;
    if known.abs_diff(actual) > 4_000 { return Err("Nie można ustalić czasu uśpienia.".into()); }
    // record_suspend first ends an open idle period at the suspend time, in the same transaction.
    crate::sleep_periods::record_suspend(&mut tracker.db,id,now_ms).map_err(crate::db_err)?;
    Ok(())
}

#[cfg(windows)]
fn handle_resume(tracker: &mut Tracker, now_ms: i64, power: crate::PowerSample) -> Result<(), String> {
    let Some((id,periods,actual)) = active(tracker,now_ms,power)? else { return Ok(()); };
    // The open sleep period, never an open idle period; earlier sleep only (TECH-12 §1.7, B1).
    let Some(open) = periods.iter().find(|p| p.ended_ms.is_none() && p.is_sleep()) else { return Ok(()); };
    let previous = periods.iter().filter(|p| p.id != open.id && p.is_sleep()).try_fold(0u64, |sum,p| {
        sum.checked_add(u64::try_from(p.ended_ms?.checked_sub(p.started_ms)?).ok()?)
    }).ok_or("Niepoprawne okresy uśpienia.")?;
    let current = u64::try_from(now_ms.checked_sub(open.started_ms).ok_or("Niepoprawny czas.")?).map_err(|_| "Niepoprawny czas.")?;
    let expected = previous.checked_add(current).ok_or("Niepoprawny czas.")?;
    if actual.abs_diff(expected) > 4_000 { return Err("Nie można ustalić czasu wybudzenia.".into()); }
    crate::sleep_periods::record_resume(&mut tracker.db,id,open.id,now_ms).map_err(crate::db_err)
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use crate::{PowerSample, RunningClock, Tracker};
    use chrono::DateTime;
    use rusqlite::Connection;
    use std::time::Instant;

    fn fixture() -> (Tracker,i64) {
        let mut db=Connection::open_in_memory().unwrap();
        crate::initialise(&mut db).unwrap();
        db.execute_batch("INSERT INTO clients(id,name) VALUES(1,'Klient'); INSERT INTO projects(id,client_id,name) VALUES(1,1,'Projekt'); INSERT INTO time_entries(id,project_id,started_at) VALUES(1,1,'2026-01-01T10:00:00Z');").unwrap();
        let start=DateTime::parse_from_rfc3339("2026-01-01T10:00:00Z").unwrap().timestamp_millis();
        let clock=RunningClock { since:Instant::now(), power:PowerSample { total_ms:1_000_000,awake_ms:1_000_000 } };
        (Tracker { db,running_since:Some(clock),restored:false },start)
    }
    #[test]
    fn notifications_record_suspend_and_resume_without_duplicate_periods() {
        let (mut tracker,start)=fixture();
        let before=PowerSample { total_ms:4_600_000,awake_ms:4_600_000 };
        handle_suspend(&mut tracker,start+3_600_000,before).unwrap();
        assert!(handle_suspend(&mut tracker,start+3_600_000,before).is_err());
        let after=PowerSample { total_ms:11_800_000,awake_ms:4_600_000 };
        handle_resume(&mut tracker,start+10_800_000,after).unwrap();
        handle_resume(&mut tracker,start+10_800_000,after).unwrap();
        let periods=crate::sleep_periods::list_for_entry(&tracker.db,1).unwrap();
        assert_eq!(periods.len(),1);
        assert_eq!((periods[0].started_ms,periods[0].ended_ms,periods[0].decision.as_str()),(start+3_600_000,Some(start+10_800_000),"pending"));
        let second_before=PowerSample { total_ms:12_400_000,awake_ms:5_200_000 };
        handle_suspend(&mut tracker,start+11_400_000,second_before).unwrap();
        let second_after=PowerSample { total_ms:13_600_000,awake_ms:5_200_000 };
        handle_resume(&mut tracker,start+12_600_000,second_after).unwrap();
        let periods=crate::sleep_periods::list_for_entry(&tracker.db,1).unwrap();
        assert_eq!(periods.len(),2);
        assert_eq!((periods[1].started_ms,periods[1].ended_ms),(start+11_400_000,Some(start+12_600_000)));
    }
    #[test]
    fn clock_change_does_not_invent_a_resume_time() {
        let (mut tracker,start)=fixture();
        handle_suspend(&mut tracker,start+3_600_000,PowerSample { total_ms:4_600_000,awake_ms:4_600_000 }).unwrap();
        assert!(handle_resume(&mut tracker,start+10_810_000,PowerSample { total_ms:11_800_000,awake_ms:4_600_000 }).is_err());
        let periods=crate::sleep_periods::list_for_entry(&tracker.db,1).unwrap();
        assert_eq!(periods[0].ended_ms,None);
    }

    #[test]
    fn short_observed_sleep_is_counted_without_a_question_and_five_minutes_asks() {
        let (mut tracker,start)=fixture();
        // 2 min sleep at 11:00 (power counters agree with the wall clock).
        handle_suspend(&mut tracker,start+3_600_000,PowerSample { total_ms:4_600_000,awake_ms:4_600_000 }).unwrap();
        handle_resume(&mut tracker,start+3_720_000,PowerSample { total_ms:4_720_000,awake_ms:4_600_000 }).unwrap();
        // Exactly 5 min at 11:06:40: the boundary asks.
        handle_suspend(&mut tracker,start+4_000_000,PowerSample { total_ms:5_000_000,awake_ms:4_880_000 }).unwrap();
        handle_resume(&mut tracker,start+4_300_000,PowerSample { total_ms:5_300_000,awake_ms:4_880_000 }).unwrap();
        let periods=crate::sleep_periods::list_for_entry(&tracker.db,1).unwrap();
        assert_eq!(periods.iter().map(|p| (p.ended_ms.unwrap()-p.started_ms,p.decision.as_str())).collect::<Vec<_>>(),
            [(120_000,"auto_included"),(crate::sleep_periods::SHORT_SLEEP_AUTO_INCLUDE_MS,"pending")]);
        // A repeated resume event changes nothing.
        handle_resume(&mut tracker,start+4_300_000,PowerSample { total_ms:5_300_000,awake_ms:4_880_000 }).unwrap();
        assert_eq!(crate::sleep_periods::list_for_entry(&tracker.db,1).unwrap(),periods);
    }

    // I07 (TECH-12 §1.5, §1.7 B1): away since 10:48 (an open idle period, written here directly;
    // the idle engine is DEV-39 PR 2), then the computer sleeps 11:00–12:00. With power counters
    // consistent with that hour the sleep is recorded and finished next to the idle period, the
    // two touch at the suspend time, and the projection is verified, not uncertain.
    #[test]
    fn sleep_after_idle_is_recorded_next_to_it_and_the_projection_stays_verified() {
        let (mut tracker,start)=fixture();
        tracker.db.execute("INSERT INTO sleep_periods(entry_id,source,started_ms) VALUES(1,'idle',?1)",[start+2_880_000]).unwrap();
        handle_suspend(&mut tracker,start+3_600_000,PowerSample { total_ms:4_600_000,awake_ms:4_600_000 }).unwrap();
        handle_resume(&mut tracker,start+7_200_000,PowerSample { total_ms:8_200_000,awake_ms:4_600_000 }).unwrap();
        let periods=crate::sleep_periods::list_for_entry(&tracker.db,1).unwrap();
        assert_eq!(periods.iter().map(|p| (p.source.as_str(),p.started_ms,p.ended_ms,p.decision.as_str())).collect::<Vec<_>>(),
            [("idle",start+2_880_000,Some(start+3_600_000),"pending"),("sleep",start+3_600_000,Some(start+7_200_000),"pending")]);
        // 12:10, awake since the resume: 2 h 10 min minus the pending 12 min away and 1 h of sleep.
        let current=DateTime::parse_from_rfc3339("2026-01-01T12:10:00Z").unwrap().with_timezone(&chrono::Utc);
        let projection=crate::active_projection(&tracker.db,tracker.running_since.as_ref(),1,"2026-01-01T10:00:00Z",current,&Ok(PowerSample { total_ms:8_800_000,awake_ms:5_200_000 })).expect("verified projection");
        assert_eq!((projection.seconds,projection.excluded_sleep_ms),(7_800-720-3_600,4_320_000));
        crate::sleep_periods::validate(&tracker.db).unwrap();
    }

    // I07b: a finished idle period before the first sleep and a second idle period after the wake.
    // handle_resume finds the open sleep, never the idle period, and earlier time counts sleep only.
    #[test]
    fn resume_finds_the_open_sleep_and_counts_only_earlier_sleep_next_to_idle_periods() {
        let (mut tracker,start)=fixture();
        // Away 10:30–10:45 (the user came back), then sleep 11:00–11:30.
        tracker.db.execute("INSERT INTO sleep_periods(entry_id,source,started_ms,ended_ms) VALUES(1,'idle',?1,?2)",[start+1_800_000,start+2_700_000]).unwrap();
        handle_suspend(&mut tracker,start+3_600_000,PowerSample { total_ms:4_600_000,awake_ms:4_600_000 }).unwrap();
        handle_resume(&mut tracker,start+5_400_000,PowerSample { total_ms:6_400_000,awake_ms:4_600_000 }).unwrap();
        // Away again from 11:40; a stray resume event while only idle is open changes nothing.
        tracker.db.execute("INSERT INTO sleep_periods(entry_id,source,started_ms) VALUES(1,'idle',?1)",[start+6_000_000]).unwrap();
        handle_resume(&mut tracker,start+6_600_000,PowerSample { total_ms:7_600_000,awake_ms:5_800_000 }).unwrap();
        assert_eq!(crate::sleep_periods::list_for_entry(&tracker.db,1).unwrap()[2].ended_ms,None);
        // Second sleep 12:00–12:20: suspend ends the idle period, resume counts the first sleep only.
        handle_suspend(&mut tracker,start+7_200_000,PowerSample { total_ms:8_200_000,awake_ms:6_400_000 }).unwrap();
        handle_resume(&mut tracker,start+8_400_000,PowerSample { total_ms:9_400_000,awake_ms:6_400_000 }).unwrap();
        let periods=crate::sleep_periods::list_for_entry(&tracker.db,1).unwrap();
        assert_eq!(periods.iter().map(|p| (p.source.as_str(),p.started_ms,p.ended_ms,p.decision.as_str())).collect::<Vec<_>>(), [
            ("idle",start+1_800_000,Some(start+2_700_000),"pending"),
            ("sleep",start+3_600_000,Some(start+5_400_000),"pending"),
            ("idle",start+6_000_000,Some(start+7_200_000),"pending"),
            ("sleep",start+7_200_000,Some(start+8_400_000),"pending")]);
        crate::sleep_periods::validate(&tracker.db).unwrap();
    }

    // ---- PR #78 B1: the suspend boundary is durable before the callback returns ----

    struct Profile(PathBuf);
    impl Drop for Profile { fn drop(&mut self) { let _ = std::fs::remove_dir_all(&self.0); } }

    /// A synthetic file database (not in memory), so a second connection shows what is committed.
    fn file_fixture(name: &str) -> (Profile, Shared, PathBuf, PathBuf, i64) {
        let dir = std::env::temp_dir().join(format!("tm-b1-{name}-{}-{}", std::process::id(), chrono::Utc::now().timestamp_nanos_opt().unwrap()));
        std::fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("tracker.sqlite3");
        let mut db = Connection::open(&db_path).unwrap();
        crate::initialise(&mut db).unwrap();
        db.execute_batch("INSERT INTO clients(id,name) VALUES(1,'Klient'); INSERT INTO projects(id,client_id,name) VALUES(1,1,'Projekt'); INSERT INTO time_entries(id,project_id,started_at) VALUES(1,1,'2026-01-01T10:00:00Z');").unwrap();
        let start = DateTime::parse_from_rfc3339("2026-01-01T10:00:00Z").unwrap().timestamp_millis();
        let clock = RunningClock { since: Instant::now(), power: PowerSample { total_ms: 1_000_000, awake_ms: 1_000_000 } };
        let shared: Shared = std::sync::Arc::new(std::sync::Mutex::new(Tracker { db, running_since: Some(clock), restored: false }));
        let journal = dir.join(JOURNAL_FILE);
        (Profile(dir), shared, db_path, journal, start)
    }

    /// Sleep rows as another connection sees them: only committed data.
    fn committed(db_path: &Path) -> Vec<(i64, Option<i64>, String)> {
        let db = Connection::open(db_path).unwrap();
        let mut statement = db.prepare("SELECT started_ms,ended_ms,decision FROM sleep_periods WHERE entry_id=1 AND source='sleep' ORDER BY id").unwrap();
        let rows = statement.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap().map(Result::unwrap).collect();
        rows
    }

    /// Holds the tracker lock on another thread (a report read or backup) for `ms`.
    fn hold(shared: &Shared, ms: u64) -> std::thread::JoinHandle<()> {
        let shared = shared.clone();
        let (held, ready) = std::sync::mpsc::channel();
        let thread = std::thread::spawn(move || {
            let _guard = shared.lock().unwrap();
            held.send(()).unwrap();
            std::thread::sleep(Duration::from_millis(ms));
        });
        ready.recv().unwrap();
        thread
    }

    const BEFORE: PowerSample = PowerSample { total_ms: 4_600_000, awake_ms: 4_600_000 };
    const AFTER: PowerSample = PowerSample { total_ms: 11_800_000, awake_ms: 4_600_000 };

    #[test]
    fn suspend_is_committed_before_the_callback_returns() {
        let (_profile, shared, db_path, journal, start) = file_fixture("commit");
        let suspend = start + 3_600_000;
        assert_eq!(on_suspend(&shared, &journal, suspend, Ok(BEFORE), LOCK_WAIT), Outcome::Recorded);
        // A separate connection already sees the open period: it was committed before the return.
        assert_eq!(committed(&db_path), [(suspend, None, "pending".to_string())]);
        assert!(!journal.exists());
        assert!(shared.try_lock().is_ok(), "the callback releases the tracker");
    }

    #[test]
    fn a_brief_report_read_delays_the_suspend_but_does_not_skip_it() {
        let (_profile, shared, db_path, journal, start) = file_fixture("brief");
        let suspend = start + 3_600_000;
        let holder = hold(&shared, 200);
        let begun = Instant::now();
        // On main a held lock made try_lock fail and the event was skipped.
        assert_eq!(on_suspend(&shared, &journal, suspend, Ok(BEFORE), LOCK_WAIT), Outcome::Recorded);
        assert!(begun.elapsed() >= Duration::from_millis(150), "waited for the lock");
        holder.join().unwrap();
        assert_eq!(committed(&db_path), [(suspend, None, "pending".to_string())]);
        assert!(!journal.exists());
    }

    #[test]
    fn a_busy_tracker_journals_the_suspend_and_the_resume_replays_it_once() {
        let (_profile, shared, db_path, journal, start) = file_fixture("busy");
        let (suspend, resume) = (start + 3_600_000, start + 10_800_000);
        let holder = hold(&shared, 800);
        let begun = Instant::now();
        assert_eq!(on_suspend(&shared, &journal, suspend, Ok(BEFORE), Duration::from_millis(100)), Outcome::Journaled);
        assert!(begun.elapsed() < Duration::from_millis(700), "the wait is bounded");
        // The journal is flushed before the return; SQLite has nothing yet.
        assert_eq!(std::fs::read_to_string(&journal).unwrap().trim(), suspend.to_string());
        holder.join().unwrap();
        assert!(committed(&db_path).is_empty());
        assert_eq!(on_resume(&shared, &journal, resume, Ok(AFTER), LOCK_WAIT), Outcome::Recorded);
        assert_eq!(committed(&db_path), [(suspend, Some(resume), "pending".to_string())]);
        assert!(!journal.exists());
        // A repeated resume adds nothing.
        on_resume(&shared, &journal, resume, Ok(AFTER), LOCK_WAIT);
        assert_eq!(committed(&db_path).len(), 1);
    }

    // The reviewer's scenario: timer from 10:00, sleep at 11:00, the battery runs out during
    // sleep (no resume event, the process is gone). After restart the timer is recovered and
    // the user ends it at 13:00, after the wake. The sleep stays pending, never work.
    #[test]
    fn crash_during_sleep_leaves_the_period_unresolved_and_never_counts_it_as_work() {
        for journaled in [false, true] {
            let (_profile, shared, db_path, journal, start) = file_fixture(if journaled { "crash-journal" } else { "crash-sqlite" });
            let suspend = start + 3_600_000;
            if journaled {
                let holder = hold(&shared, 400);
                assert_eq!(on_suspend(&shared, &journal, suspend, Ok(BEFORE), Duration::from_millis(50)), Outcome::Journaled);
                holder.join().unwrap();
            } else {
                assert_eq!(on_suspend(&shared, &journal, suspend, Ok(BEFORE), LOCK_WAIT), Outcome::Recorded);
            }
            drop(shared); // power lost: no resume, no further writes
            let db = Connection::open(&db_path).unwrap();
            let mut tracker = Tracker { db, running_since: None, restored: false };
            replay_journal(&mut tracker, &journal).unwrap(); // what register() does at start-up
            assert!(!journal.exists());
            assert_eq!(committed(&db_path), [(suspend, None, "pending".to_string())], "journaled={journaled}");
            let now = DateTime::parse_from_rfc3339("2026-01-01T14:00:00Z").unwrap().with_timezone(&chrono::Utc);
            crate::resolve_recovered(&mut tracker, "2026-01-01T13:00:00Z", now).unwrap();
            let seconds: i64 = tracker.db.query_row("SELECT duration_seconds FROM time_entries WHERE id=1", [], |r| r.get(0)).unwrap();
            assert_eq!(seconds, 3_600, "only 10:00-11:00 is work; journaled={journaled}");
            let periods = crate::sleep_periods::list_for_entry(&tracker.db, 1).unwrap();
            assert_eq!(periods.iter().map(|p| (p.started_ms, p.ended_ms, p.manual_resume, p.decision.as_str())).collect::<Vec<_>>(),
                [(suspend, Some(start + 10_800_000), true, "pending")]);
        }
    }

    #[test]
    fn a_refused_power_check_still_writes_the_suspend_as_pending() {
        // No clock sample at all.
        let (_profile, shared, db_path, journal, start) = file_fixture("nosample");
        assert_eq!(on_suspend(&shared, &journal, start + 3_600_000, Err("zegar".into()), LOCK_WAIT), Outcome::RecordedUnchecked);
        assert_eq!(committed(&db_path), [(start + 3_600_000, None, "pending".to_string())]);
        // Counters that disagree with the wall clock (a clock change).
        let (_profile2, shared, db_path, journal, start) = file_fixture("clock");
        let changed = PowerSample { total_ms: 9_000_000, awake_ms: 9_000_000 };
        assert_eq!(on_suspend(&shared, &journal, start + 3_600_000, Ok(changed), LOCK_WAIT), Outcome::RecordedUnchecked);
        assert_eq!(committed(&db_path), [(start + 3_600_000, None, "pending".to_string())]);
        assert!(!journal.exists());
    }

    #[test]
    fn a_poisoned_tracker_is_not_trusted_and_the_suspend_is_journaled() {
        let (_profile, shared, db_path, journal, start) = file_fixture("poison");
        let poison = shared.clone();
        let _ = std::thread::spawn(move || { let _guard = poison.lock().unwrap(); panic!("poison"); }).join();
        assert!(shared.is_poisoned());
        assert_eq!(on_suspend(&shared, &journal, start + 3_600_000, Ok(BEFORE), LOCK_WAIT), Outcome::Journaled);
        assert_eq!(std::fs::read_to_string(&journal).unwrap().trim(), (start + 3_600_000).to_string());
        assert!(committed(&db_path).is_empty());
    }

    #[test]
    fn a_suspend_that_cannot_be_written_anywhere_is_counted_not_silent() {
        let (profile, shared, db_path, _journal, start) = file_fixture("lost");
        let unwritable = profile.0.join("missing-directory").join(JOURNAL_FILE);
        let lost = lost_events();
        let holder = hold(&shared, 400);
        assert_eq!(on_suspend(&shared, &unwritable, start + 3_600_000, Ok(BEFORE), Duration::from_millis(50)), Outcome::Lost);
        holder.join().unwrap();
        assert!(lost_events() > lost);
        assert!(committed(&db_path).is_empty());
        // The live timer is then protected by the power-counter check: the missed sleep
        // makes the projection uncertain instead of counting the sleep as work.
        let tracker = shared.lock().unwrap();
        let current = DateTime::parse_from_rfc3339("2026-01-01T13:00:00Z").unwrap().with_timezone(&chrono::Utc);
        assert!(crate::active_projection(&tracker.db, tracker.running_since.as_ref(), 1, "2026-01-01T10:00:00Z", current, &Ok(AFTER)).is_none());
    }

    #[test]
    fn a_resume_that_cannot_lock_is_never_invented() {
        let (_profile, shared, db_path, journal, start) = file_fixture("resume");
        assert_eq!(on_suspend(&shared, &journal, start + 3_600_000, Ok(BEFORE), LOCK_WAIT), Outcome::Recorded);
        let holder = hold(&shared, 400);
        assert_eq!(on_resume(&shared, &journal, start + 10_800_000, Ok(AFTER), Duration::from_millis(50)), Outcome::Unresolved);
        holder.join().unwrap();
        assert_eq!(committed(&db_path), [(start + 3_600_000, None, "pending".to_string())]);
    }

    #[test]
    fn replay_never_backdates_or_duplicates_a_period() {
        let (_profile, shared, db_path, journal, start) = file_fixture("replay");
        let mut tracker = shared.lock().unwrap();
        // Before the running entry started: dropped.
        std::fs::write(&journal, format!("{}\n", start - 1)).unwrap();
        replay_journal(&mut tracker, &journal).unwrap();
        assert!(!journal.exists());
        assert!(committed(&db_path).is_empty());
        // Already protected by an open sleep period: no second period.
        crate::sleep_periods::record_suspend(&mut tracker.db, 1, start + 600_000).unwrap();
        std::fs::write(&journal, format!("{}\n{}\n", start + 1_200_000, start + 900_000)).unwrap();
        replay_journal(&mut tracker, &journal).unwrap();
        assert!(!journal.exists());
        assert_eq!(committed(&db_path), [(start + 600_000, None, "pending".to_string())]);
    }

    #[test]
    fn replay_without_a_running_entry_writes_nothing() {
        let (_profile, shared, db_path, journal, start) = file_fixture("ended");
        let mut tracker = shared.lock().unwrap();
        tracker.db.execute("UPDATE time_entries SET ended_at='2026-01-01T10:05:00.000Z',duration_seconds=300 WHERE id=1", []).unwrap();
        std::fs::write(&journal, format!("{}\n", start + 120_000)).unwrap();
        replay_journal(&mut tracker, &journal).unwrap();
        assert!(!journal.exists());
        assert!(committed(&db_path).is_empty());
    }

    // ---- DEV-39 (#81 / #91) with PR #78 B1: an open idle period at the suspend ----

    /// Every period as another connection sees it: kind, start, end, decision.
    fn committed_all(db_path: &Path) -> Vec<(String, i64, Option<i64>, String)> {
        let db = Connection::open(db_path).unwrap();
        db.busy_timeout(Duration::from_secs(5)).unwrap();
        let mut statement = db.prepare("SELECT source,started_ms,ended_ms,decision FROM sleep_periods WHERE entry_id=1 ORDER BY started_ms,id").unwrap();
        let rows = statement.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))).unwrap().map(Result::unwrap).collect();
        rows
    }

    fn row(source: &str, started: i64, ended: Option<i64>) -> (String, i64, Option<i64>, String) {
        (source.to_string(), started, ended, "pending".to_string())
    }

    // TECH-12 §1.5: suspend while the user is away (idle open since 10:30). On the checked and on
    // the unchecked path, record_suspend ends the idle period at the suspend time and opens the
    // sleep there in one transaction, committed before the callback returns: the two touch and
    // do not overlap, and the idle engine is told only afterwards.
    #[test]
    fn suspend_with_an_open_idle_period_ends_it_at_the_suspend_time_before_returning() {
        for checked in [true, false] {
            let (_profile, shared, db_path, journal, start) = file_fixture(if checked { "idle-checked" } else { "idle-unchecked" });
            let idle = start + 1_800_000;
            crate::sleep_periods::record_idle(&mut shared.lock().unwrap().db, 1, idle).unwrap();
            let suspend = start + 3_600_000;
            let power = if checked { Ok(BEFORE) } else { Err("zegar".to_string()) };
            let expected = if checked { Outcome::Recorded } else { Outcome::RecordedUnchecked };
            assert_eq!(on_suspend(&shared, &journal, suspend, power, LOCK_WAIT), expected);
            assert_eq!(committed_all(&db_path), [row("idle", idle, Some(suspend)), row("sleep", suspend, None)], "checked={checked}");
            assert!(!journal.exists());
            assert!(shared.try_lock().is_ok(), "the callback releases the tracker");
            crate::sleep_periods::validate(&shared.lock().unwrap().db).unwrap();
        }
    }

    // The tracker is busy at the suspend: the suspend goes to the journal and the idle period stays
    // open. While the journal exists the idle engine writes no idle bounds, even with the user
    // back after the wake, so the replay at the resume ends the idle period at the journaled
    // suspend time (no overlap, the replay cannot fail) and records the sleep. Only then does the
    // engine work again.
    #[test]
    fn journaled_suspend_with_an_open_idle_period_is_replayed_before_any_idle_bound() {
        let (profile, shared, db_path, journal, start) = file_fixture("idle-journal");
        let idle = start + 1_800_000;
        crate::sleep_periods::record_idle(&mut shared.lock().unwrap().db, 1, idle).unwrap();
        let (suspend, resume) = (start + 3_600_000, start + 10_800_000);
        let holder = hold(&shared, 800);
        assert_eq!(on_suspend(&shared, &journal, suspend, Ok(BEFORE), Duration::from_millis(100)), Outcome::Journaled);
        holder.join().unwrap();
        assert_eq!(committed_all(&db_path), [row("idle", idle, None)]);
        // The user is back one minute after the wake, before the resume event is handled.
        let mut rt = crate::attention::AttentionRuntime::new(profile.0.clone());
        let tick = |t: i64| 1_000_000u32 + u32::try_from(t - start).unwrap();
        let back = resume + 60_000;
        let sample = crate::attention::InputSample { now_utc_ms: back + 5_000, now_tick_ms: tick(back + 5_000), last_input_tick_ms: tick(back) };
        let events = crate::attention::step_with_journal(&mut shared.lock().unwrap(), &mut rt, sample, journal.exists()).unwrap();
        assert!(events.is_empty());
        assert_eq!(committed_all(&db_path), [row("idle", idle, None)], "no idle bound while the suspend is only in the journal");
        assert_eq!(on_resume(&shared, &journal, resume, Ok(AFTER), LOCK_WAIT), Outcome::Recorded);
        assert!(!journal.exists());
        let expected = [row("idle", idle, Some(suspend)), row("sleep", suspend, Some(resume))];
        assert_eq!(committed_all(&db_path), expected);
        // The journal is replayed: the engine works again and finds nothing open to end.
        crate::attention::step_with_journal(&mut shared.lock().unwrap(), &mut rt, sample, journal.exists()).unwrap();
        assert_eq!(committed_all(&db_path), expected);
        crate::sleep_periods::validate(&shared.lock().unwrap().db).unwrap();
    }
}
