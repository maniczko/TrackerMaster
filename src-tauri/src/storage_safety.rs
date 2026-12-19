//! Data safety helpers for the native Tauri application.
//! The Node.js reference preview is intentionally not imported into production.

use rusqlite::{params, Connection, Error, OpenFlags, Result};
use rusqlite::backup::{Backup, StepResult};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

fn invalid() -> Error {
    Error::InvalidQuery
}

/// Reject an existing damaged or incomplete database *before* initialise()
/// can create missing tables during a legacy migration. A missing path is
/// permitted only for first installation.
pub fn preflight_existing(path: &Path) -> Result<()> {
    if !path.exists() {
        return Ok(());
    }
    if std::fs::metadata(path).map_err(|_| Error::InvalidPath(path.to_path_buf()))?.len() == 0 {
        return Err(invalid());
    }
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    db.execute_batch("PRAGMA trusted_schema = OFF;")?;
    validate_database(&db)
}

#[derive(Debug, PartialEq, Eq)]
pub enum PendingWriteError {
    /// The files as found could not be copied: nothing was opened or changed.
    RawCopy,
    /// SQLite could not open or read the database after the raw copy was saved.
    Recovery,
}

static RAW_COPY_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
const RAW_COPY_PREFIX: &str = "pre-recovery-raw-";

fn has_contents(path: &Path) -> bool {
    std::fs::metadata(path).map(|m| m.is_file() && m.len() > 0).unwrap_or(false)
}

fn same_bytes(a: &Path, b: &Path) -> std::io::Result<bool> {
    use std::io::Read;
    if std::fs::metadata(a)?.len() != std::fs::metadata(b)?.len() {
        return Ok(false);
    }
    let (mut a, mut b) = (std::fs::File::open(a)?, std::fs::File::open(b)?);
    let (mut buf_a, mut buf_b) = (vec![0u8; 64 * 1024], vec![0u8; 64 * 1024]);
    loop {
        let n = a.read(&mut buf_a)?;
        if n == 0 {
            return Ok(true);
        }
        b.read_exact(&mut buf_b[..n])?;
        if buf_a[..n] != buf_b[..n] {
            return Ok(false);
        }
    }
}

/// A raw copy already holding exactly these files, so a start that cannot get further does not copy the whole
/// database again each time. Files set aside later in that folder are not compared.
fn identical_raw_copy(backups_dir: &Path, files: &[PathBuf]) -> Option<PathBuf> {
    std::fs::read_dir(backups_dir).ok()?.filter_map(|e| e.ok()).map(|e| e.path()).find(|dir| {
        dir.file_name().map(|n| n.to_string_lossy().starts_with(RAW_COPY_PREFIX)).unwrap_or(false)
            && files.iter().all(|file| {
                let copy = dir.join(file.file_name().unwrap_or_default());
                if file.is_file() {
                    same_bytes(file, &copy).unwrap_or(false)
                } else {
                    !copy.exists()
                }
            })
    })
}

/// The files as found, in `backups_dir/pre-recovery-raw-…`. Written under a `partial-` name first, so a copy cut
/// off half way is never taken for a complete one.
fn save_raw_copy(backups_dir: &Path, files: &[PathBuf]) -> std::io::Result<PathBuf> {
    // Left by a copy that a power loss cut off; never a complete copy.
    if let Ok(entries) = std::fs::read_dir(backups_dir) {
        for entry in entries.filter_map(|e| e.ok()) {
            if entry.file_name().to_string_lossy().starts_with(&format!("partial-{RAW_COPY_PREFIX}")) {
                let _ = std::fs::remove_dir_all(entry.path());
            }
        }
    }
    if let Some(existing) = identical_raw_copy(backups_dir, files) {
        return Ok(existing);
    }
    let stamp = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    let seq = RAW_COPY_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let name = format!("{RAW_COPY_PREFIX}{}-{stamp}-{seq}", std::process::id());
    let raw_dir = backups_dir.join(&name);
    let partial = backups_dir.join(format!("partial-{name}"));
    let result = (|| -> std::io::Result<()> {
        std::fs::create_dir_all(&partial)?;
        for source in files.iter().filter(|f| f.is_file()) {
            let name = source.file_name().ok_or(std::io::ErrorKind::InvalidInput)?;
            let mut file = std::fs::File::create(partial.join(name))?;
            std::io::copy(&mut std::fs::File::open(source)?, &mut file)?;
            file.sync_all()?;
        }
        std::fs::rename(&partial, &raw_dir)
    })();
    if result.is_err() {
        let _ = std::fs::remove_dir_all(&partial);
    }
    result.map(|()| raw_dir)
}

/// Moves `file` into the raw copy folder (never deletes it).
fn set_aside(file: &Path, raw_dir: &Path) -> std::io::Result<()> {
    let name = file.file_name().ok_or(std::io::ErrorKind::InvalidInput)?.to_string_lossy().into_owned();
    let mut destination = raw_dir.join(format!("{name}.set-aside"));
    let mut n = 1;
    while destination.exists() {
        destination = raw_dir.join(format!("{name}.set-aside-{n}"));
        n += 1;
    }
    std::fs::rename(file, destination)
}

/// The header of a database in rollback-journal mode (file format bytes 18 and 19 = 1). Such a database never has
/// committed data in a WAL: SQLite checkpoints and deletes the WAL before leaving WAL mode.
pub(crate) fn rollback_mode_header(path: &Path) -> bool {
    use std::io::Read;
    let mut header = [0u8; 20];
    std::fs::File::open(path).and_then(|mut f| f.read_exact(&mut header)).is_ok()
        && &header[..16] == b"SQLite format 3\0"
        && header[18] == 1
        && header[19] == 1
}

/// Let SQLite finish what a crash or power loss left of a write to the application's own `path`: a hot rollback
/// journal is rolled back (a WAL of a WAL-mode database is recovered) the standard way, by opening the database
/// for writing and reading it. A read-only connection cannot do that (SQLITE_READONLY_ROLLBACK), so the good
/// database would look damaged, and removing the journal instead would keep part of an unfinished transaction.
///
/// The files as found are first copied to `backups_dir/pre-recovery-raw-…`; without that copy nothing is opened.
/// Companion files that cannot belong to the database are set aside into that folder, not deleted:
/// - a WAL next to a rollback-mode database (SQLite would still open it and replay its frames into this database);
/// - a non-empty journal SQLite did not treat as hot (e.g. zero-filled by a power loss), which would otherwise stay
///   and stop every start. Whether the database itself is good is left to `preflight_existing`.
///
/// Returns whether there was anything to recover. Only for the application's own data folder, never the legacy one.
pub fn recover_pending_write(path: &Path, backups_dir: &Path) -> std::result::Result<bool, PendingWriteError> {
    let companion = |suffix: &str| {
        let mut name = path.as_os_str().to_owned();
        name.push(suffix);
        PathBuf::from(name)
    };
    let (journal, wal, shm) = (companion("-journal"), companion("-wal"), companion("-shm"));
    if !path.is_file() || !(has_contents(&journal) || has_contents(&wal)) {
        return Ok(false);
    }
    let files = [path.to_path_buf(), journal.clone(), wal.clone(), shm.clone()];
    let raw_dir = save_raw_copy(backups_dir, &files).map_err(|_| PendingWriteError::RawCopy)?;

    if has_contents(&wal) && rollback_mode_header(path) {
        set_aside(&wal, &raw_dir).map_err(|_| PendingWriteError::Recovery)?;
        if shm.is_file() {
            set_aside(&shm, &raw_dir).map_err(|_| PendingWriteError::Recovery)?;
        }
    }

    // Without SQLITE_OPEN_CREATE: a database that disappeared is not replaced by an empty one.
    let db = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|_| PendingWriteError::Recovery)?;
    db.busy_timeout(std::time::Duration::from_secs(5)).map_err(|_| PendingWriteError::Recovery)?;
    db.execute_batch("PRAGMA trusted_schema = OFF;").map_err(|_| PendingWriteError::Recovery)?;
    // The first read takes the shared lock, at which point SQLite rolls a hot journal back.
    db.query_row("SELECT COUNT(*) FROM sqlite_master", [], |row| row.get::<_, i64>(0))
        .map_err(|_| PendingWriteError::Recovery)?;
    // SQLite also skips the rollback while another connection holds the write lock (RESERVED): then the journal is
    // that program's live one. The instance lock does not exclude other programs (a database browser or a backup
    // tool), so the write lock is taken here; if it is busy, nothing is set aside.
    db.execute_batch("BEGIN IMMEDIATE;").map_err(|_| PendingWriteError::Recovery)?;
    // Still here with the write lock held: SQLite found nothing to roll back in it and nobody is writing.
    let set_aside_result = if has_contents(&journal) { set_aside(&journal, &raw_dir) } else { Ok(()) };
    db.execute_batch("ROLLBACK;").map_err(|_| PendingWriteError::Recovery)?;
    db.close().map_err(|_| PendingWriteError::Recovery)?;
    set_aside_result.map_err(|_| PendingWriteError::Recovery)?;
    Ok(true)
}

/// The index name and UNIQUE/PARTIAL flags alone are insufficient:
/// an index on task_id would allow multiple simultaneous active tasks.
pub fn validate_timer_index(db: &Connection) -> Result<()> {
    let (unique, partial, sql): (i64, i64, String) = db.query_row(
        "SELECT il.\"unique\", il.partial, sm.sql
         FROM pragma_index_list('time_entries') AS il
         JOIN sqlite_master AS sm ON sm.name=il.name AND sm.type='index'
         WHERE il.name='one_running_timer'",
        [],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )?;
    if unique != 1 || partial != 1 {
        return Err(invalid());
    }
    // The native schema intentionally indexes a constant 1 for *all*
    // unfinished entries; validate this actual definition rather than its name.
    let normalized: String = sql.chars()
        .filter(|c| !c.is_ascii_whitespace() && !matches!(*c, '"' | '`' | '[' | ']'))
        .flat_map(|c| c.to_lowercase())
        .collect();
    if !normalized.trim_end_matches(';')
        .ends_with("ontime_entries((1))whereended_atisnull")
    {
        return Err(invalid());
    }
    Ok(())
}

fn validate_database(db: &Connection) -> Result<()> {
    let integrity: String =
        db.pragma_query_value(None, "integrity_check", |row| row.get(0))?;
    if integrity != "ok" {
        return Err(invalid());
    }
    let version: i64 = db.pragma_query_value(None, "user_version", |row| row.get(0))?;
    if !(0..=crate::LATEST_SCHEMA_VERSION).contains(&version) {
        return Err(invalid());
    }

    let table_count: i64 = db.query_row(
        "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name IN ('clients','projects','tasks','time_entries')",
        [],
        |row| row.get(0),
    )?;
    if table_count != 4 {
        return Err(invalid());
    }
    // These four tables and their core columns existed even in the
    // unversioned prototype, so an existing file missing one is not new.
    for query in [
        "SELECT id, name FROM clients LIMIT 0",
        "SELECT id, client_id, name FROM projects LIMIT 0",
        "SELECT id, project_id, name FROM tasks LIMIT 0",
        "SELECT id, task_id, started_at, ended_at, duration_seconds FROM time_entries LIMIT 0",
    ] {
        db.prepare(query)?;
    }
    if version >= 2 {
        db.prepare("SELECT manually_resolved FROM time_entries LIMIT 0")?;
    }
    if version >= 3 {
        db.prepare("SELECT archived FROM projects LIMIT 0")?;
        crate::validate_schema(db)?;
        validate_timer_index(db)?;
    }
    if version >= 4 { crate::validate_revisions_schema(db)?; }
    if version >= 5 { crate::validate_deletions_schema(db)?; }
    if version >= 6 { crate::validate_settings_schema(db)?; }
    if version >= 7 { crate::validate_client_archives_schema(db)?; }
    if version >= 8 { crate::validate_billing_schema(db)?; }
    if version >= 9 { crate::validate_task_archives_schema(db)?; }
    if version >= 10 { crate::validate_description_schema(db)?; }
    if version >= 11 { crate::optional_task_migration::validate(db)?; crate::validate_project_timer_activity(db)?; }
    if version >= 12 { crate::sleep_periods::validate(db)?; }
    if version >= 13 { crate::entry_drafts::validate_resolution_schema(db)?; }
    if version >= crate::entry_restore::SCHEMA_VERSION { crate::entry_restore::validate(db)?; }
    if version >= crate::entry_target::SCHEMA_VERSION { crate::entry_target::validate(db)?; }
    if version >= crate::project_metadata::SCHEMA_VERSION {
        crate::project_metadata::validate(db)?;
    }
    // A PRAGMA integrity_check does not detect broken relationships, and
    // stored data may have been written with foreign_keys disabled.
    for (table, from, target, to) in [
        ("projects", "client_id", "clients", "id"),
        ("tasks", "project_id", "projects", "id"),
        ("time_entries", "task_id", "tasks", "id"),
    ] {
        let found: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_foreign_key_list(?1) WHERE \"from\"=?2 AND \"table\"=?3 AND \"to\"=?4)",
            params![table, from, target, to],
            |row| row.get(0),
        )?;
        if !found {
            return Err(invalid());
        }
    }
    if db.prepare("PRAGMA foreign_key_check")?.query([])?.next()?.is_some() {
        return Err(invalid());
    }
    Ok(())
}

/// Read-only health indicators. Never return client names, time-entry
/// descriptions, paths, tokens or other business content to diagnostics.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct DatabaseHealth {
    pub schema_version: i64,
    pub clients: i64,
    pub projects: i64,
    pub tasks: i64,
    pub completed_entries: i64,
    pub open_entries: i64,
}

/// Validate the full database and then return only aggregate counts.
/// Any integrity or relationship violation fails closed.
pub fn diagnose_database(db: &Connection) -> Result<DatabaseHealth> {
    validate_database(db)?;
    let count = |query: &str| -> Result<i64> {
        db.query_row(query, [], |row| row.get(0))
    };
    Ok(DatabaseHealth {
        schema_version: db.pragma_query_value(None, "user_version", |row| row.get(0))?,
        clients: count("SELECT COUNT(*) FROM clients")?,
        projects: count("SELECT COUNT(*) FROM projects")?,
        tasks: count("SELECT COUNT(*) FROM tasks")?,
        completed_entries: if db.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))? >= 5 {
            count("SELECT COUNT(*) FROM time_entries WHERE ended_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM entry_deletions d WHERE d.entry_id=time_entries.id)")?
        } else { count("SELECT COUNT(*) FROM time_entries WHERE ended_at IS NOT NULL")? },
        open_entries: count("SELECT COUNT(*) FROM time_entries WHERE ended_at IS NULL")?,
    })
}

/// Consistent SQLite snapshot, including changes in WAL, without copying
/// an open database file. Only produces a backup in the user's app data
/// folder; restoring is deliberately not exposed until its safety contract
/// has been accepted and tested on Windows.
pub fn create_backup(db: &Connection, app_data_dir: &Path) -> Result<PathBuf> {
    validate_database(db)?;
    let backup_dir = app_data_dir.join("backups");
    std::fs::create_dir_all(&backup_dir)
        .map_err(|_| Error::InvalidPath(backup_dir.clone()))?;

    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| invalid())?
        .as_nanos();
    let filename = format!("tracker-{}-{stamp}.sqlite3", std::process::id());
    let destination = backup_dir.join(filename);
    let partial = destination.with_extension("sqlite3.partial");
    if destination.exists() || partial.exists() {
        return Err(invalid());
    }

    // VACUUM INTO creates a consistent snapshot outside the current
    // transaction. Publish only after validating the resulting file.
    let result = (|| -> Result<()> {
        let temp_path = partial.to_string_lossy().into_owned();
        db.execute("VACUUM INTO ?1", [temp_path.as_str()])?;
        preflight_existing(&partial)?;
        std::fs::rename(&partial, &destination)
            .map_err(|_| Error::InvalidPath(destination.clone()))?;
        Ok(())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&partial);
    }
    result?;
    Ok(destination)
}

/// A frozen, validated copy of the selected file. The live database is not
/// touched while the user inspects the prospective restore.
pub struct PreparedRestore {
    staged: Connection,
    pub health: DatabaseHealth,
}

fn copy_database(source: &Connection, destination: &mut Connection) -> Result<()> {
    let backup = Backup::new(source, destination)?;
    // A single SQLite backup step holds a consistent read snapshot. If it
    // cannot finish, dropping the handle rolls back the destination write.
    if !matches!(backup.step(-1)?, StepResult::Done) { return Err(invalid()); }
    Ok(())
}

pub fn prepare_restore(path: &Path) -> Result<PreparedRestore> {
    if !path.is_file() { return Err(Error::InvalidPath(path.to_path_buf())); }
    let source = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    source.execute_batch("PRAGMA trusted_schema = OFF;")?;
    let mut staged = Connection::open_in_memory()?;
    staged.execute_batch("PRAGMA trusted_schema = OFF;")?;
    copy_database(&source, &mut staged)?;
    validate_database(&staged)?;
    // Migrate only the isolated copy, never the selected source file.
    crate::initialise(&mut staged)?;
    let health = diagnose_database(&staged)?;
    Ok(PreparedRestore { staged, health })
}

/// The caller must hold the tracker lock and obtain explicit confirmation.
/// SQLite rolls back an incomplete backup into the destination. A verified
/// safety copy of the current data is created before replacement begins.
pub fn restore_prepared(db: &mut Connection, prepared: &PreparedRestore, app_data_dir: &Path) -> Result<PathBuf> {
    validate_database(db)?;
    validate_database(&prepared.staged)?;
    let running = db.query_row("SELECT EXISTS(SELECT 1 FROM time_entries WHERE ended_at IS NULL)", [], |row| row.get::<_, bool>(0))?;
    if running { return Err(invalid()); }
    let safety_copy = create_backup(db, app_data_dir)?;
    copy_database(&prepared.staged, db)?;
    Ok(safety_copy)
}

/// A real hot rollback journal, as a power loss in the middle of a write leaves it.
#[cfg(test)]
pub(crate) mod hot_journal_fixture {
    use rusqlite::{Connection, OpenFlags};
    use std::path::Path;

    pub const ROWS: i64 = 2000;
    pub const COMMITTED: &str = "Zatwierdzony";
    pub const UNCOMMITTED: &str = "Niezatwierdzony";

    /// `dir/tracker.sqlite3` with `ROWS` committed clients named `Zatwierdzony-…` and a transaction that renamed
    /// them all to `Niezatwierdzony-…` cut off after part of its pages reached the database file. The original pages
    /// are in `dir/tracker.sqlite3-journal`, so only SQLite's rollback gives back the committed state.
    pub fn write(dir: &Path) {
        let work = dir.join(".hot-journal-work");
        let _ = std::fs::remove_dir_all(&work);
        std::fs::create_dir_all(&work).unwrap();
        let db_path = work.join("tracker.sqlite3");
        {
            let mut db = Connection::open(&db_path).unwrap();
            crate::initialise(&mut db).unwrap();
            let mode: String = db.query_row("PRAGMA journal_mode", [], |r| r.get(0)).unwrap();
            assert_eq!(mode.to_lowercase(), "delete", "the application uses a rollback journal");
            let tx = db.transaction().unwrap();
            for i in 0..ROWS {
                tx.execute(
                    "INSERT INTO clients(name) VALUES(?1)",
                    [format!("{COMMITTED}-{i:05}-{}", "x".repeat(160))],
                )
                .unwrap();
            }
            tx.commit().unwrap();
        }
        let db = Connection::open(&db_path).unwrap();
        // A small cache makes SQLite write changed pages to the database file before the commit (cache spill),
        // after saving their originals in the journal: the state a power loss interrupts.
        db.execute_batch(&format!(
            "PRAGMA cache_size = 10; BEGIN; UPDATE clients SET name = replace(name, '{COMMITTED}', '{UNCOMMITTED}');"
        ))
        .unwrap();
        // File::open shares read, write and delete on Windows, so the files open in SQLite can be read.
        for name in ["tracker.sqlite3", "tracker.sqlite3-journal"] {
            let bytes = std::fs::read(work.join(name)).unwrap();
            assert!(!bytes.is_empty(), "{name}");
            std::fs::write(dir.join(name), bytes).unwrap();
        }
        db.execute_batch("ROLLBACK").unwrap();
        drop(db);
        // Without its journal the copy holds part of the transaction: the fixture really is a hot journal.
        let torn = work.join("torn.sqlite3");
        std::fs::copy(dir.join("tracker.sqlite3"), &torn).unwrap();
        assert!(count(&torn, UNCOMMITTED) > 0, "no page of the transaction reached the database file");
        std::fs::remove_dir_all(&work).unwrap();
        assert!(dir.join("tracker.sqlite3-journal").metadata().unwrap().len() > 0);
    }

    /// Clients whose name starts with `prefix`, read without a journal next to `path` (or with SQLite's rollback).
    pub fn count(path: &Path, prefix: &str) -> i64 {
        let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        db.query_row(
            "SELECT COUNT(*) FROM clients WHERE substr(name, 1, length(?1) + 1) = ?1 || '-'",
            [prefix],
            |r| r.get(0),
        )
        .unwrap()
    }

    /// A good rollback-mode `dir/tracker.sqlite3` with `n` clients named `<prefix>-…`.
    pub fn write_good(dir: &Path, prefix: &str, n: i64) -> std::path::PathBuf {
        let path = dir.join("tracker.sqlite3");
        let mut db = Connection::open(&path).unwrap();
        crate::initialise(&mut db).unwrap();
        let tx = db.transaction().unwrap();
        for i in 0..n {
            tx.execute("INSERT INTO clients(name) VALUES(?1)", [format!("{prefix}-{i:05}")]).unwrap();
        }
        tx.commit().unwrap();
        path
    }

    /// A good database with a non-empty journal whose header is zeros, as NTFS can leave it when a power loss
    /// comes after the size was recorded and before the data reached the disk. SQLite does not treat it as hot.
    pub fn write_zero_filled_journal(dir: &Path) {
        write_good(dir, COMMITTED, 50);
        std::fs::write(dir.join("tracker.sqlite3-journal"), vec![0u8; 4096]).unwrap();
    }

    /// A good rollback-mode database (`Wlasny-…`) next to a WAL left by another database: a copy of it renamed to
    /// `Obcy-…` in WAL mode, with the frames never checkpointed.
    pub fn write_stale_wal(dir: &Path) {
        write_good(dir, "Wlasny", 50);
        let work = dir.join(".stale-wal-work");
        let _ = std::fs::remove_dir_all(&work);
        std::fs::create_dir_all(&work).unwrap();
        let other = work.join("other.sqlite3");
        std::fs::copy(dir.join("tracker.sqlite3"), &other).unwrap();
        let db = Connection::open(&other).unwrap();
        let mode: String = db.query_row("PRAGMA journal_mode = WAL", [], |r| r.get(0)).unwrap();
        assert_eq!(mode.to_lowercase(), "wal");
        db.execute_batch("PRAGMA wal_autocheckpoint = 0; UPDATE clients SET name = replace(name, 'Wlasny', 'Obcy');")
            .unwrap();
        let frames = std::fs::read(work.join("other.sqlite3-wal")).unwrap();
        assert!(!frames.is_empty());
        std::fs::write(dir.join("tracker.sqlite3-wal"), frames).unwrap();
        drop(db);
        std::fs::remove_dir_all(&work).unwrap();
    }

    pub fn raw_copies(backups_dir: &Path) -> Vec<std::path::PathBuf> {
        std::fs::read_dir(backups_dir)
            .map(|entries| {
                entries
                    .filter_map(|e| e.ok())
                    .filter(|e| e.file_name().to_string_lossy().starts_with("pre-recovery-raw-"))
                    .map(|e| e.path())
                    .collect()
            })
            .unwrap_or_default()
    }

    /// A raw copy of the files as found, made before SQLite rolled the journal back.
    pub fn raw_copy_has_journal(backups_dir: &Path) -> bool {
        std::fs::read_dir(backups_dir)
            .map(|entries| {
                entries.filter_map(|e| e.ok()).any(|entry| {
                    entry.file_name().to_string_lossy().starts_with("pre-recovery-raw-")
                        && entry.path().join("tracker.sqlite3").is_file()
                        && entry.path().join("tracker.sqlite3-journal").metadata().map(|m| m.len() > 0).unwrap_or(false)
                })
            })
            .unwrap_or(false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_path(label: &str) -> PathBuf {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH).unwrap().as_nanos();
        std::env::temp_dir().join(format!("tm-native-{label}-{}-{stamp}.sqlite3", std::process::id()))
    }
    struct Cleanup(PathBuf);
    impl Drop for Cleanup {
        fn drop(&mut self) {
            let _ = std::fs::remove_file(&self.0);
            let _ = std::fs::remove_dir_all(self.0.with_extension("dir"));
        }
    }

    fn test_dir(label: &str) -> (Cleanup, PathBuf) {
        let path = test_path(label);
        let dir = path.with_extension("dir");
        std::fs::create_dir_all(&dir).unwrap();
        (Cleanup(path), dir)
    }

    /// Checks what SQLite does with the WAL of another database next to a rollback-mode one: it opens the WAL and
    /// reads its frames (so it must never be opened in place), and recovery sets it aside instead.
    #[test]
    fn a_stale_wal_next_to_a_rollback_database_is_set_aside_not_replayed() {
        use hot_journal_fixture::{count, raw_copies};
        let (_cleanup, dir) = test_dir("stale-wal");
        hot_journal_fixture::write_stale_wal(&dir);
        let db = dir.join("tracker.sqlite3");

        let probe = dir.join("probe");
        std::fs::create_dir_all(&probe).unwrap();
        std::fs::copy(&db, probe.join("tracker.sqlite3")).unwrap();
        std::fs::copy(dir.join("tracker.sqlite3-wal"), probe.join("tracker.sqlite3-wal")).unwrap();
        let plain = Connection::open(probe.join("tracker.sqlite3")).unwrap();
        let foreign: i64 = plain
            .query_row("SELECT COUNT(*) FROM clients WHERE name LIKE 'Obcy-%'", [], |r| r.get(0))
            .unwrap();
        drop(plain);
        assert_eq!(foreign, 50, "SQLite reads a WAL present next to a rollback-mode database");

        let backups = dir.join("backups");
        assert_eq!(recover_pending_write(&db, &backups), Ok(true));
        assert!(!dir.join("tracker.sqlite3-wal").exists());
        let copies = raw_copies(&backups);
        assert_eq!(copies.len(), 1);
        assert!(copies[0].join("tracker.sqlite3-wal").is_file());
        assert!(copies[0].join("tracker.sqlite3-wal.set-aside").is_file());
        preflight_existing(&db).unwrap();
        assert_eq!(count(&db, "Wlasny"), 50);
        assert_eq!(count(&db, "Obcy"), 0);
        assert_eq!(recover_pending_write(&db, &backups), Ok(false));
    }

    /// Not hot for SQLite, so it stays after the database is read; set aside, and the database is judged as it is.
    #[test]
    fn a_journal_sqlite_does_not_roll_back_is_set_aside_and_preflight_decides() {
        use hot_journal_fixture::{count, raw_copies, COMMITTED};
        let (_cleanup, dir) = test_dir("zero-journal");
        hot_journal_fixture::write_zero_filled_journal(&dir);
        let db = dir.join("tracker.sqlite3");
        let found = std::fs::read(&db).unwrap();

        let backups = dir.join("backups");
        assert_eq!(recover_pending_write(&db, &backups), Ok(true));
        assert!(!dir.join("tracker.sqlite3-journal").exists());
        let copies = raw_copies(&backups);
        assert_eq!(copies.len(), 1);
        assert_eq!(std::fs::read(copies[0].join("tracker.sqlite3-journal.set-aside")).unwrap(), vec![0u8; 4096]);
        assert_eq!(std::fs::read(&db).unwrap(), found);
        preflight_existing(&db).unwrap();
        assert_eq!(count(&db, COMMITTED), 50);
        assert_eq!(recover_pending_write(&db, &backups), Ok(false));
        assert_eq!(raw_copies(&backups).len(), 1);
    }

    /// SQLite leaves the journal of a write another program is making (it holds the write lock). That journal is
    /// live: setting it aside would leave that program's half-written pages without it.
    #[test]
    fn a_journal_of_a_write_in_progress_in_another_connection_is_left_alone() {
        use hot_journal_fixture::{count, raw_copies};
        let (_cleanup, dir) = test_dir("live-journal");
        let db = hot_journal_fixture::write_good(&dir, "Wlasny", 50);
        let writer = Connection::open(&db).unwrap();
        writer.execute_batch("BEGIN IMMEDIATE; UPDATE clients SET name = name || '-zmiana';").unwrap();
        let journal = dir.join("tracker.sqlite3-journal");
        let live = std::fs::read(&journal).unwrap();
        assert!(!live.is_empty());

        let backups = dir.join("backups");
        assert_eq!(recover_pending_write(&db, &backups), Err(PendingWriteError::Recovery));
        assert_eq!(std::fs::read(&journal).unwrap(), live);
        for copy in raw_copies(&backups) {
            assert!(!copy.join("tracker.sqlite3-journal.set-aside").exists());
        }

        writer.execute_batch("ROLLBACK;").unwrap();
        drop(writer);
        assert!(!journal.exists());
        preflight_existing(&db).unwrap();
        assert_eq!(count(&db, "Wlasny"), 50);
    }

    /// A start that cannot get further does not copy the whole database again each time, and a copy cut off half
    /// way is not left under the name of a complete one.
    #[test]
    fn a_failing_recovery_is_copied_once_and_never_as_a_partial_copy() {
        use hot_journal_fixture::raw_copies;
        let (_cleanup, dir) = test_dir("recovery-repeat");
        let db = dir.join("tracker.sqlite3");
        let bytes = b"invalid sqlite database".repeat(200);
        std::fs::write(&db, &bytes).unwrap();
        std::fs::write(dir.join("tracker.sqlite3-journal"), vec![0u8; 4096]).unwrap();
        let backups = dir.join("backups");
        // Left by an earlier copy that a power loss cut off.
        std::fs::create_dir_all(backups.join("partial-pre-recovery-raw-1-2-3")).unwrap();
        std::fs::write(backups.join("partial-pre-recovery-raw-1-2-3/tracker.sqlite3"), b"cut off").unwrap();
        for _ in 0..3 {
            assert_eq!(recover_pending_write(&db, &backups), Err(PendingWriteError::Recovery));
        }
        assert_eq!(raw_copies(&backups).len(), 1);
        assert_eq!(std::fs::read(&db).unwrap(), bytes);
        let partial = std::fs::read_dir(&backups)
            .unwrap()
            .filter_map(|e| e.ok())
            .any(|e| e.file_name().to_string_lossy().starts_with("partial-"));
        assert!(!partial);
    }

    #[test]
    fn hot_journal_is_rolled_back_only_after_a_raw_copy_and_then_passes_preflight() {
        use hot_journal_fixture::{count, raw_copy_has_journal, COMMITTED, ROWS, UNCOMMITTED};
        let path = test_path("hot-journal");
        let _cleanup = Cleanup(path.clone());
        let dir = path.with_extension("dir");
        std::fs::create_dir_all(&dir).unwrap();
        hot_journal_fixture::write(&dir);
        let db = dir.join("tracker.sqlite3");
        let journal = dir.join("tracker.sqlite3-journal");
        let found = (std::fs::read(&db).unwrap(), std::fs::read(&journal).unwrap());

        // The state the review of #141 found: read-only verification rejects the good database.
        assert!(preflight_existing(&db).is_err());

        // No raw copy, no recovery: the files stay exactly as found.
        let blocked = dir.join("backups-blocked");
        std::fs::write(&blocked, b"file, not a folder").unwrap();
        assert_eq!(recover_pending_write(&db, &blocked), Err(PendingWriteError::RawCopy));
        assert_eq!((std::fs::read(&db).unwrap(), std::fs::read(&journal).unwrap()), found);

        let backups = dir.join("backups");
        assert_eq!(recover_pending_write(&db, &backups), Ok(true));
        assert!(raw_copy_has_journal(&backups));
        assert!(!journal.exists());
        preflight_existing(&db).unwrap();
        assert_eq!(count(&db, COMMITTED), ROWS);
        assert_eq!(count(&db, UNCOMMITTED), 0);

        // Nothing left to recover: no further copy.
        let copies = std::fs::read_dir(&backups).unwrap().count();
        assert_eq!(recover_pending_write(&db, &backups), Ok(false));
        assert_eq!(std::fs::read_dir(&backups).unwrap().count(), copies);
    }

    #[test]
    fn recovery_never_creates_a_missing_database() {
        let path = test_path("hot-journal-missing");
        let _cleanup = Cleanup(path.clone());
        let dir = path.with_extension("dir");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("tracker.sqlite3-journal"), b"orphaned journal").unwrap();
        assert_eq!(recover_pending_write(&dir.join("tracker.sqlite3"), &dir.join("backups")), Ok(false));
        assert!(!dir.join("tracker.sqlite3").exists());
        assert!(!dir.join("backups").exists());
    }

    #[test]
    fn new_path_allowed_and_existing_empty_file_rejected() {
        let path = test_path("empty");
        let _cleanup = Cleanup(path.clone());
        assert!(preflight_existing(&path).is_ok());
        std::fs::File::create(&path).unwrap();
        assert!(preflight_existing(&path).is_err());
    }

    #[test]
    fn incomplete_existing_database_is_not_silently_repaired() {
        let path = test_path("partial");
        let _cleanup = Cleanup(path.clone());
        let db = Connection::open(&path).unwrap();
        db.execute_batch("CREATE TABLE clients (id INTEGER PRIMARY KEY, name TEXT NOT NULL); PRAGMA user_version=0;").unwrap();
        drop(db);
        assert!(preflight_existing(&path).is_err());
        let db = Connection::open(&path).unwrap();
        let tables: i64 = db.query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='projects'",
            [], |row| row.get(0),
        ).unwrap();
        assert_eq!(tables, 0);
    }

    #[test]
    fn corrupted_database_rejected_without_changes() {
        let path = test_path("corrupt");
        let _cleanup = Cleanup(path.clone());
        let bytes = b"invalid sqlite database";
        std::fs::write(&path, bytes).unwrap();
        assert!(preflight_existing(&path).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
    }

    #[test]
    fn existing_legacy_database_passes_preflight_and_migrates() {
        let path = test_path("legacy");
        let _cleanup = Cleanup(path.clone());
        let db = Connection::open(&path).unwrap();
        db.execute_batch("
            CREATE TABLE clients (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
            CREATE TABLE projects (id INTEGER PRIMARY KEY, client_id INTEGER NOT NULL REFERENCES clients(id), name TEXT NOT NULL);
            CREATE TABLE tasks (id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL REFERENCES projects(id), name TEXT NOT NULL);
            CREATE TABLE time_entries (id INTEGER PRIMARY KEY, task_id INTEGER NOT NULL REFERENCES tasks(id), started_at TEXT NOT NULL, ended_at TEXT, duration_seconds INTEGER);
            INSERT INTO clients VALUES (1,'A');
            INSERT INTO projects VALUES (1,1,'P');
            INSERT INTO tasks VALUES (1,1,'T');
        ").unwrap();
        drop(db);
        preflight_existing(&path).unwrap();
        let mut db = Connection::open(&path).unwrap();
        crate::initialise_v10(&mut db).unwrap();
        assert_eq!(db.query_row("SELECT COUNT(*) FROM tasks", [], |row| row.get::<_, i64>(0)).unwrap(), 1);
    }

    #[test]
    fn backup_is_consistent_and_preserves_active_and_completed_entries() {
        let path = test_path("backup");
        let _cleanup = Cleanup(path.clone());
        let dir = path.with_extension("dir");
        let mut db = Connection::open(&path).unwrap();
        crate::initialise_v10(&mut db).unwrap();
        db.pragma_update(None, "journal_mode", "WAL").unwrap();
        db.execute_batch("
            INSERT INTO clients(id,name) VALUES(1,'Client');
            INSERT INTO projects(id,client_id,name) VALUES(1,1,'Project');
            INSERT INTO tasks(id,project_id,name) VALUES(1,1,'Task');
            INSERT INTO time_entries(task_id,started_at,ended_at,duration_seconds)
              VALUES(1,'2026-11-16T09:00:00Z','2026-11-16T10:00:00Z',3600);
            INSERT INTO time_entries(task_id,started_at)
              VALUES(1,'2026-11-16T10:01:00Z');
        ").unwrap();
        let backup = create_backup(&db, &dir).unwrap();
        assert!(backup.starts_with(dir.join("backups")));
        preflight_existing(&backup).unwrap();
        let copied = Connection::open_with_flags(&backup, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        let entries: i64 = copied.query_row("SELECT COUNT(*) FROM time_entries", [], |row| row.get(0)).unwrap();
        let running: i64 = copied.query_row("SELECT COUNT(*) FROM time_entries WHERE ended_at IS NULL", [], |row| row.get(0)).unwrap();
        assert_eq!((entries, running), (2, 1));
        assert_eq!(copied.query_row("SELECT SUM(duration_seconds) FROM time_entries", [], |row| row.get::<_, i64>(0)).unwrap(), 3600);
    }

    #[test]
    fn backup_preserves_revisions_and_deletion_markers_in_current_schema() {
        let path = test_path("backup-history-v5");
        let _cleanup = Cleanup(path.clone());
        let dir = path.with_extension("dir");
        let mut db = Connection::open(&path).unwrap();
        crate::initialise_v10(&mut db).unwrap();
        db.pragma_update(None, "journal_mode", "WAL").unwrap();
        db.execute_batch("
            INSERT INTO clients(id,name) VALUES(1,'Client');
            INSERT INTO projects(id,client_id,name) VALUES(1,1,'Project');
            INSERT INTO tasks(id,project_id,name) VALUES(1,1,'Task');
            INSERT INTO time_entries(id,task_id,started_at,ended_at,duration_seconds) VALUES(1,1,'2026-01-01T09:00:00Z','2026-01-01T10:00:00Z',3600);
            INSERT INTO entry_revisions(entry_id,changed_at,before_start,before_end,before_seconds,after_start,after_end,after_seconds) VALUES(1,'2026-01-02T00:00:00Z','2026-01-01T08:00:00Z','2026-01-01T09:00:00Z',3600,'2026-01-01T09:00:00Z','2026-01-01T10:00:00Z',3600);
            INSERT INTO entry_deletions(entry_id,deleted_at) VALUES(1,'2026-01-03T00:00:00Z');
            INSERT INTO time_entries(id,task_id,started_at) VALUES(2,1,'2026-01-04T10:00:00Z');
        ").unwrap();
        let health = diagnose_database(&db).unwrap();
        assert_eq!((health.schema_version, health.completed_entries, health.open_entries), (10, 0, 1));
        let backup = create_backup(&db, &dir).unwrap();
        let copy = Connection::open_with_flags(&backup, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        assert_eq!(copy.query_row("SELECT COUNT(*) FROM entry_revisions", [], |r| r.get::<_,i64>(0)).unwrap(), 1);
        assert_eq!(copy.query_row("SELECT COUNT(*) FROM entry_deletions", [], |r| r.get::<_,i64>(0)).unwrap(), 1);
        assert_eq!(copy.query_row("SELECT COUNT(*) FROM time_entries", [], |r| r.get::<_,i64>(0)).unwrap(), 2);
        assert_eq!(diagnose_database(&copy).unwrap().completed_entries, 0);
    }

    #[test]
    fn backup_rejects_missing_current_deletion_history() {
        let path = test_path("missing-deletions-v5");
        let _cleanup = Cleanup(path.clone());
        let dir = path.with_extension("dir");
        let mut db = Connection::open(&path).unwrap();
        crate::initialise_v10(&mut db).unwrap();
        db.execute_batch("DROP TABLE entry_deletions;").unwrap();
        assert!(create_backup(&db, &dir).is_err());
        assert!(!dir.join("backups").exists());
    }

    #[test]
    fn restore_uses_frozen_validated_copy_and_saves_previous_data() {
        let source_path = test_path("restore-source");
        let dest_path = test_path("restore-destination");
        let _source_cleanup = Cleanup(source_path.clone());
        let _dest_cleanup = Cleanup(dest_path.clone());
        let dir = dest_path.with_extension("dir");
        let mut source = Connection::open(&source_path).unwrap();
        crate::initialise_v10(&mut source).unwrap();
        crate::update_report_timezone(&source, "Europe/Warsaw", "Europe/London").unwrap();
        source.execute_batch("INSERT INTO clients VALUES(1,'Backup client'); INSERT INTO projects(id,client_id,name) VALUES(1,1,'P'); INSERT INTO tasks VALUES(1,1,'T'); INSERT INTO time_entries(id,task_id,started_at,ended_at,duration_seconds) VALUES(1,1,'2026-01-01T09:00:00Z','2026-01-01T10:00:00Z',3600); INSERT INTO entry_revisions(entry_id,changed_at,before_start,before_end,before_seconds,after_start,after_end,after_seconds) VALUES(1,'2026-01-02T00:00:00Z','2026-01-01T08:00:00Z','2026-01-01T09:00:00Z',3600,'2026-01-01T09:00:00Z','2026-01-01T10:00:00Z',3600); INSERT INTO entry_deletions VALUES(1,'2026-01-03T00:00:00Z'); INSERT INTO time_entries(id,task_id,started_at) VALUES(2,1,'2026-01-04T10:00:00Z');").unwrap();
        source.execute_batch("INSERT INTO billable_projects VALUES(1); INSERT INTO billable_entries VALUES(1); INSERT INTO billing_revisions(entry_id,changed_at,before_billable,after_billable) VALUES(1,'2026-01-02T00:00:00Z',0,1);").unwrap();
        source.execute_batch("INSERT INTO tasks(id,project_id,name) VALUES(2,1,'Archived task'); INSERT INTO task_archives VALUES(2);").unwrap();
        source.execute_batch("INSERT INTO entry_descriptions(entry_id,description) VALUES(1,'Opis testowy'); INSERT INTO description_revisions(entry_id,changed_at,before_description,after_description) VALUES(1,'2026-01-02T00:00:00Z','','Opis testowy');").unwrap();
        let prepared = prepare_restore(&source_path).unwrap();
        assert_eq!((prepared.health.clients, prepared.health.completed_entries, prepared.health.open_entries), (1, 0, 1));
        source.execute("UPDATE clients SET name='Changed after preview' WHERE id=1", []).unwrap();
        let mut dest = Connection::open(&dest_path).unwrap();
        crate::initialise_v10(&mut dest).unwrap();
        dest.pragma_update(None, "journal_mode", "WAL").unwrap();
        dest.execute("INSERT INTO clients VALUES(1,'Current client')", []).unwrap();
        let safety = restore_prepared(&mut dest, &prepared, &dir).unwrap();
        assert_eq!(dest.query_row("SELECT name FROM clients WHERE id=1", [], |r| r.get::<_,String>(0)).unwrap(), "Backup client");
        assert_eq!(dest.query_row("SELECT report_timezone FROM app_settings WHERE id=1", [], |r| r.get::<_,String>(0)).unwrap(), "Europe/London");
        assert_eq!(dest.query_row("SELECT COUNT(*) FROM entry_revisions", [], |r| r.get::<_,i64>(0)).unwrap(), 1);
        assert_eq!(dest.query_row("SELECT COUNT(*) FROM billable_projects", [], |r| r.get::<_,i64>(0)).unwrap(), 1);
        assert_eq!(dest.query_row("SELECT COUNT(*) FROM billable_entries", [], |r| r.get::<_,i64>(0)).unwrap(), 1);
        assert_eq!(dest.query_row("SELECT COUNT(*) FROM billing_revisions", [], |r| r.get::<_,i64>(0)).unwrap(), 1);
        assert_eq!(dest.query_row("SELECT COUNT(*) FROM task_archives WHERE task_id=2", [], |r| r.get::<_,i64>(0)).unwrap(), 1);
        assert_eq!(dest.query_row("SELECT description FROM entry_descriptions WHERE entry_id=1", [], |r| r.get::<_,String>(0)).unwrap(), "Opis testowy");
        assert_eq!(dest.query_row("SELECT COUNT(*) FROM description_revisions", [], |r| r.get::<_,i64>(0)).unwrap(), 1);
        assert_eq!(dest.query_row("SELECT COUNT(*) FROM entry_deletions", [], |r| r.get::<_,i64>(0)).unwrap(), 1);
        assert_eq!(dest.query_row("SELECT COUNT(*) FROM time_entries WHERE ended_at IS NULL", [], |r| r.get::<_,i64>(0)).unwrap(), 1);
        let previous = Connection::open_with_flags(&safety, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        assert_eq!(previous.query_row("SELECT name FROM clients WHERE id=1", [], |r| r.get::<_,String>(0)).unwrap(), "Current client");
        preflight_existing(&safety).unwrap();
        let tracker = crate::Tracker { db: dest, running_since: None, restored: false };
        let restored = crate::snapshot(&tracker).unwrap();
        assert!(restored.active.unwrap().recovered);
        assert!(restored.entries.is_empty());
    }

    #[test]
    fn backup_and_restore_preserve_project_entry_without_task() {
        let source_path=test_path("taskless-backup-source");
        let dest_path=test_path("taskless-backup-dest");
        let _source_cleanup=Cleanup(source_path.clone());
        let _dest_cleanup=Cleanup(dest_path.clone());
        let dir=dest_path.with_extension("dir");
        let mut source=Connection::open(&source_path).unwrap();
        crate::initialise(&mut source).unwrap();
        source.execute_batch("INSERT INTO clients(id,name) VALUES(1,'Klient'); INSERT INTO projects(id,client_id,name) VALUES(1,1,'Projekt'); INSERT INTO time_entries(id,task_id,project_id,started_at,ended_at,duration_seconds) VALUES(41,NULL,1,'2026-01-01T09:00:00Z','2026-01-01T10:00:00Z',3600); INSERT INTO entry_descriptions VALUES(41,'Opis'); INSERT INTO billable_entries VALUES(41);").unwrap();
        let backup=create_backup(&source,&dir).unwrap();
        let prepared=prepare_restore(&backup).unwrap();
        assert_eq!((prepared.health.schema_version,prepared.health.completed_entries),(crate::LATEST_SCHEMA_VERSION,1));
        let mut destination=Connection::open(&dest_path).unwrap();
        crate::initialise(&mut destination).unwrap();
        restore_prepared(&mut destination,&prepared,&dir).unwrap();
        let entry:(i64,Option<i64>,String,bool)=destination.query_row("SELECT project_id,task_id,(SELECT description FROM entry_descriptions WHERE entry_id=e.id),EXISTS(SELECT 1 FROM billable_entries b WHERE b.entry_id=e.id) FROM time_entries e WHERE id=41",[],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?))).unwrap();
        assert_eq!(entry,(1,None,"Opis".into(),true));
    }

    #[test]
    fn restore_rejects_corrupt_or_newer_files_and_active_destination() {
        let source_path = test_path("restore-valid");
        let dest_path = test_path("restore-active");
        let invalid_path = test_path("restore-invalid");
        let _source_cleanup = Cleanup(source_path.clone());
        let _dest_cleanup = Cleanup(dest_path.clone());
        let _invalid_cleanup = Cleanup(invalid_path.clone());
        let dir = dest_path.with_extension("dir");
        std::fs::write(&invalid_path, b"not a database").unwrap();
        assert!(prepare_restore(&invalid_path).is_err());
        let mut source = Connection::open(&source_path).unwrap();
        crate::initialise_v10(&mut source).unwrap();
        source.pragma_update(None, "user_version", crate::LATEST_SCHEMA_VERSION + 1).unwrap();
        assert!(prepare_restore(&source_path).is_err());
        source.pragma_update(None, "user_version", 10).unwrap();
        let prepared = prepare_restore(&source_path).unwrap();
        let mut dest = Connection::open(&dest_path).unwrap();
        crate::initialise_v10(&mut dest).unwrap();
        dest.execute_batch("INSERT INTO clients VALUES(1,'A'); INSERT INTO projects(id,client_id,name) VALUES(1,1,'P'); INSERT INTO tasks VALUES(1,1,'T'); INSERT INTO time_entries(task_id,started_at) VALUES(1,'2026-01-01T10:00:00Z');").unwrap();
        assert!(restore_prepared(&mut dest, &prepared, &dir).is_err());
        assert_eq!(dest.query_row("SELECT COUNT(*) FROM time_entries WHERE ended_at IS NULL", [], |r| r.get::<_,i64>(0)).unwrap(), 1);
        assert!(!dir.join("backups").exists());
    }

    #[test]
    fn prepare_restore_migrates_legacy_copy_without_changing_source() {
        let path = test_path("restore-legacy");
        let _cleanup = Cleanup(path.clone());
        let mut source = Connection::open(&path).unwrap();
        crate::initialise_v10(&mut source).unwrap();
        source.execute_batch("INSERT INTO clients VALUES(1,'Legacy'); DROP TABLE description_revisions; DROP TABLE entry_descriptions; DROP TABLE task_archives; DROP TABLE billing_revisions; DROP TABLE billable_entries; DROP TABLE billable_projects; DROP TABLE client_archives; DROP TABLE app_settings; DROP TABLE entry_deletions; DROP TABLE entry_revisions; PRAGMA user_version=3;").unwrap();
        let prepared = prepare_restore(&path).unwrap();
        assert_eq!((prepared.health.schema_version, prepared.health.clients), (crate::LATEST_SCHEMA_VERSION, 1));
        assert_eq!(source.pragma_query_value(None, "user_version", |r| r.get::<_,i64>(0)).unwrap(), 3);
        assert!(!source.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name='entry_revisions')", [], |r| r.get::<_,bool>(0)).unwrap());
    }

    #[test]
    fn interrupted_sqlite_copy_rolls_back_destination() {
        let source = Connection::open_in_memory().unwrap();
        source.execute_batch("CREATE TABLE replacement(payload BLOB); INSERT INTO replacement VALUES(zeroblob(262144));").unwrap();
        let mut destination = Connection::open_in_memory().unwrap();
        destination.execute_batch("CREATE TABLE original(value TEXT); INSERT INTO original VALUES('kept');").unwrap();
        {
            let backup = Backup::new(&source, &mut destination).unwrap();
            assert!(matches!(backup.step(1).unwrap(), StepResult::More));
            // Dropping an unfinished operation must not publish partial pages.
        }
        assert_eq!(destination.query_row("SELECT value FROM original", [], |r| r.get::<_,String>(0)).unwrap(), "kept");
        assert!(!destination.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name='replacement')", [], |r| r.get::<_,bool>(0)).unwrap());
    }

    #[test]
    fn existing_current_schema_with_wrong_unique_index_is_rejected() {
        let path = test_path("wrong-index");
        let _cleanup = Cleanup(path.clone());
        let mut db = Connection::open(&path).unwrap();
        crate::initialise_v10(&mut db).unwrap();
        db.execute_batch("
            DROP INDEX one_running_timer;
            CREATE UNIQUE INDEX one_running_timer ON time_entries(task_id)
              WHERE ended_at IS NULL;
        ").unwrap();
        drop(db);
        // A unique index on task_id is not a single-running-timer constraint.
        assert!(preflight_existing(&path).is_err());
    }

    #[test]
    fn existing_current_schema_with_orphaned_foreign_key_is_rejected() {
        let path = test_path("bad-fk");
        let _cleanup = Cleanup(path.clone());
        let mut db = Connection::open(&path).unwrap();
        crate::initialise_v10(&mut db).unwrap();
        db.pragma_update(None, "foreign_keys", false).unwrap();
        db.execute_batch("INSERT INTO projects(id,client_id,name) VALUES(99,999,'Orphan');").unwrap();
        drop(db);
        assert!(preflight_existing(&path).is_err());
    }

    #[test]
    fn diagnostics_return_only_aggregates_and_do_not_modify_entries() {
        let mut db = Connection::open_in_memory().unwrap();
        crate::initialise_v10(&mut db).unwrap();
        db.execute_batch("
          INSERT INTO clients(id,name) VALUES(1,'CONFIDENTIAL CUSTOMER');
          INSERT INTO projects(id,client_id,name) VALUES(1,1,'CONFIDENTIAL PROJECT');
          INSERT INTO tasks(id,project_id,name) VALUES(1,1,'CONFIDENTIAL TASK');
          INSERT INTO time_entries(task_id,started_at,ended_at,duration_seconds)
             VALUES(1,'2026-11-16T09:00:00Z','2026-11-16T09:01:00Z',60);
          INSERT INTO time_entries(task_id,started_at)
             VALUES(1,'2026-11-16T09:02:00Z');
        ").unwrap();
        let result = diagnose_database(&db).unwrap();
        assert_eq!(result, DatabaseHealth {
            schema_version: 10, clients: 1, projects: 1, tasks: 1,
            completed_entries: 1, open_entries: 1,
        });
        // No business strings in the exposed diagnostics model.
        assert!(!format!("{result:?}").contains("CONFIDENTIAL"));
        assert_eq!(db.query_row(
            "SELECT COUNT(*) FROM time_entries", [], |row| row.get::<_, i64>(0)
        ).unwrap(), 2);
        assert_eq!(db.query_row(
            "SELECT name FROM clients WHERE id=1", [], |row| row.get::<_, String>(0)
        ).unwrap(), "CONFIDENTIAL CUSTOMER");
    }

    #[test]
    fn diagnostics_fail_closed_for_broken_foreign_keys() {
        let mut db = Connection::open_in_memory().unwrap();
        crate::initialise_v10(&mut db).unwrap();
        db.pragma_update(None, "foreign_keys", false).unwrap();
        db.execute_batch("INSERT INTO projects(id,client_id,name) VALUES(77,999,'Orphan');").unwrap();
        assert!(diagnose_database(&db).is_err());
    }

    #[test]
    fn transfer_to_another_machine_replaces_not_merges_and_preserves_rollback() {
        // Independent application installations with distinct SQLite files and
        // independent app-data directories; no production paths or accounts.
        let a_path = test_path("machine-a");
        let b_path = test_path("machine-b");
        let transfer = test_path("usb-transfer");
        let corrupt_transfer = test_path("corrupt-transfer");
        let _a_cleanup = Cleanup(a_path.clone());
        let _b_cleanup = Cleanup(b_path.clone());
        let _transfer_cleanup = Cleanup(transfer.clone());
        let _corrupt_cleanup = Cleanup(corrupt_transfer.clone());
        let a_data = a_path.with_extension("dir");
        let b_data = b_path.with_extension("dir");

        let mut a = Connection::open(&a_path).unwrap();
        crate::initialise(&mut a).unwrap();
        a.pragma_update(None, "journal_mode", "WAL").unwrap();
        a.execute_batch("
            INSERT INTO clients(id,name) VALUES(1,'Client A'),(2,'Client B');
            INSERT INTO projects(id,client_id,name) VALUES(11,1,'Same project'),(22,2,'Same project');
            INSERT INTO tasks(id,project_id,name) VALUES(111,11,'Task A'),(222,22,'Task B');
            INSERT INTO time_entries(id,task_id,project_id,started_at,ended_at,duration_seconds)
              VALUES(1001,111,11,'2026-11-16T09:00:00Z','2026-11-16T10:00:00Z',3600);
            INSERT INTO time_entries(id,task_id,project_id,started_at,ended_at,duration_seconds)
              VALUES(2002,222,22,'2026-11-16T10:00:00Z','2026-11-16T10:30:00Z',1800);
            INSERT INTO entry_descriptions(entry_id,description) VALUES(1001,'Preserved text');
            INSERT INTO entry_revisions(entry_id,changed_at,before_start,before_end,before_seconds,after_start,after_end,after_seconds)
              VALUES(1001,'2026-11-16T12:00:00Z','2026-11-16T08:00:00Z','2026-11-16T09:00:00Z',3600,'2026-11-16T09:00:00Z','2026-11-16T10:00:00Z',3600);
            INSERT INTO billable_entries(entry_id) VALUES(1001);
        ").unwrap();
        let backup_a = create_backup(&a, &a_data).unwrap();
        assert_eq!(std::fs::copy(&backup_a, &transfer).unwrap(), std::fs::metadata(&backup_a).unwrap().len());
        // A's later changes must not leak into the frozen, transported backup.
        a.execute("INSERT INTO clients(id,name) VALUES(3,'Created after export')", []).unwrap();
        let preview = prepare_restore(&transfer).unwrap();
        assert_eq!((preview.health.clients, preview.health.projects, preview.health.completed_entries, preview.health.open_entries), (2, 2, 2, 0));

        let mut b = Connection::open(&b_path).unwrap();
        crate::initialise(&mut b).unwrap();
        b.pragma_update(None, "journal_mode", "WAL").unwrap();
        b.execute_batch("
            INSERT INTO clients(id,name) VALUES(77,'Only on destination');
            INSERT INTO projects(id,client_id,name) VALUES(77,77,'Local project');
            INSERT INTO tasks(id,project_id,name) VALUES(77,77,'Local task');
            INSERT INTO time_entries(id,task_id,project_id,started_at,ended_at,duration_seconds)
              VALUES(777,77,77,'2026-11-15T10:00:00Z','2026-11-15T10:15:00Z',900);
        ").unwrap();
        // A corrupted transfer is refused before replacing B's valid data.
        std::fs::write(&corrupt_transfer, b"corrupted transfer").unwrap();
        assert!(prepare_restore(&corrupt_transfer).is_err());
        assert_eq!(b.query_row("SELECT name FROM clients WHERE id=77", [], |r| r.get::<_, String>(0)).unwrap(), "Only on destination");

        let rollback_b = restore_prepared(&mut b, &preview, &b_data).unwrap();
        preflight_existing(&rollback_b).unwrap();
        assert_eq!(diagnose_database(&b).unwrap().clients, 2);
        assert_eq!(b.query_row("SELECT COUNT(*) FROM clients WHERE name='Created after export'", [], |r| r.get::<_, i64>(0)).unwrap(), 0);
        assert_eq!(b.query_row("SELECT COUNT(*) FROM clients WHERE name='Only on destination'", [], |r| r.get::<_, i64>(0)).unwrap(), 0);
        assert_eq!(b.query_row("SELECT SUM(duration_seconds) FROM time_entries", [], |r| r.get::<_, i64>(0)).unwrap(), 5400);
        assert_eq!(b.query_row("SELECT COUNT(*) FROM entry_revisions WHERE entry_id=1001", [], |r| r.get::<_, i64>(0)).unwrap(), 1);
        assert_eq!(b.query_row("SELECT description FROM entry_descriptions WHERE entry_id=1001", [], |r| r.get::<_, String>(0)).unwrap(), "Preserved text");
        assert_eq!(b.query_row("SELECT COUNT(*) FROM billable_entries WHERE entry_id=1001", [], |r| r.get::<_, i64>(0)).unwrap(), 1);

        // B's previous history is not merged, but the safety copy permits
        // explicit recovery of the exact old data after replacement.
        let old_b = prepare_restore(&rollback_b).unwrap();
        assert_eq!((old_b.health.clients, old_b.health.completed_entries), (1, 1));
        let rollback_db = &old_b.staged;
        assert_eq!(rollback_db.query_row("SELECT name FROM clients WHERE id=77", [], |r| r.get::<_, String>(0)).unwrap(), "Only on destination");
        assert_eq!(rollback_db.query_row("SELECT duration_seconds FROM time_entries WHERE id=777", [], |r| r.get::<_, i64>(0)).unwrap(), 900);
        // Complete an actual second restore to prove a full rollback, not just
        // that the fallback snapshot is readable.
        let safety_of_a = restore_prepared(&mut b, &old_b, &b_data).unwrap();
        preflight_existing(&safety_of_a).unwrap();
        assert_eq!(diagnose_database(&b).unwrap().clients, 1);
        assert_eq!(b.query_row("SELECT name FROM clients WHERE id=77", [], |r| r.get::<_, String>(0)).unwrap(), "Only on destination");
        assert_eq!(b.query_row("SELECT duration_seconds FROM time_entries WHERE id=777", [], |r| r.get::<_, i64>(0)).unwrap(), 900);
        assert_eq!(b.query_row("SELECT COUNT(*) FROM clients WHERE name='Client A'", [], |r| r.get::<_, i64>(0)).unwrap(), 0);
        assert_eq!(a.query_row("SELECT COUNT(*) FROM clients", [], |r| r.get::<_, i64>(0)).unwrap(), 3);
    }

    #[test]
    fn backup_refuses_invalid_source_without_publishing_file() {
        let path = test_path("invalid-source");
        let _cleanup = Cleanup(path.clone());
        let dir = path.with_extension("dir");
        let db = Connection::open(&path).unwrap();
        assert!(create_backup(&db, &dir).is_err());
        assert!(!dir.join("backups").exists());
    }

    #[test]
    fn v11_backup_migration_and_restore_preserve_pending_sleep() {
        let source_path=test_path("sleep-source");
        let dest_path=test_path("sleep-dest");
        let _source_cleanup=Cleanup(source_path.clone());
        let _dest_cleanup=Cleanup(dest_path.clone());
        let dir=dest_path.with_extension("dir");
        let mut source=Connection::open(&source_path).unwrap();
        crate::initialise_v10(&mut source).unwrap();
        crate::optional_task_migration::migrate(&mut source).unwrap();
        source.execute_batch("INSERT INTO clients(id,name) VALUES(1,'Klient'); INSERT INTO projects(id,client_id,name) VALUES(1,1,'Projekt'); INSERT INTO time_entries(id,project_id,started_at) VALUES(41,1,'2026-01-01T10:00:00Z');").unwrap();
        crate::initialise_with_backup(&mut source,&dir,true).unwrap();
        let backups:Vec<_>=std::fs::read_dir(dir.join("backups")).unwrap().map(|entry|entry.unwrap().path()).collect();
        assert_eq!(backups.len(),1);
        let before=Connection::open_with_flags(&backups[0],OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        assert_eq!(before.pragma_query_value(None,"user_version",|r|r.get::<_,i64>(0)).unwrap(),11);
        assert_eq!(before.query_row("SELECT COUNT(*) FROM time_entries WHERE id=41",[],|r|r.get::<_,i64>(0)).unwrap(),1);
        assert_eq!(source.pragma_query_value(None,"user_version",|r|r.get::<_,i64>(0)).unwrap(),crate::LATEST_SCHEMA_VERSION);
        let start=chrono::DateTime::parse_from_rfc3339("2026-01-01T11:00:00Z").unwrap().timestamp_millis();
        let id=crate::sleep_periods::record_suspend(&mut source,41,start).unwrap();
        crate::sleep_periods::record_resume(&mut source,41,id,start+7200000).unwrap();
        let backup=create_backup(&source,&dir).unwrap();
        let prepared=prepare_restore(&backup).unwrap();
        let mut dest=Connection::open(&dest_path).unwrap();
        crate::initialise(&mut dest).unwrap();
        restore_prepared(&mut dest,&prepared,&dir).unwrap();
        let periods=crate::sleep_periods::list_for_entry(&dest,41).unwrap();
        assert_eq!((periods.len(),periods[0].started_ms,periods[0].ended_ms,periods[0].decision.as_str()),(1,start,Some(start+7200000),"pending"));
        validate_database(&dest).unwrap();
    }

    #[test]
    fn backup_with_tampered_sleep_schema_is_refused() {
        let path=test_path("sleep-tampered");
        let _cleanup=Cleanup(path.clone());
        let mut db=Connection::open(&path).unwrap();
        crate::initialise(&mut db).unwrap();
        db.execute_batch("DROP TRIGGER sleep_periods_no_delete;").unwrap();
        drop(db);
        assert!(prepare_restore(&path).is_err());
    }
}

