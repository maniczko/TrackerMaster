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
    if version >= 16 { crate::favorites::validate(db)?; }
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

struct TempFileGuard(PathBuf);
impl Drop for TempFileGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

fn unique_stamp() -> std::result::Result<u128, String> {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let seq = u128::from(NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed));
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| "Błąd zegara podczas tworzenia kopii.".to_string())?
        .as_nanos();
    Ok(nanos.saturating_add(seq))
}

/// Create a verified encrypted `.tmbak` backup snapshot without leaving plaintext snapshots on disk.
pub fn create_encrypted_backup(
    db: &Connection,
    app_data_dir: &Path,
    passphrase: &str,
) -> std::result::Result<(PathBuf, Vec<u8>), String> {
    crate::encrypted_backup::validate_passphrase_for_creation(passphrase)?;
    validate_database(db)
        .map_err(|_| "Nie można utworzyć kopii: obecna baza danych jest uszkodzona.".to_string())?;

    let backup_dir = app_data_dir.join("backups");
    std::fs::create_dir_all(&backup_dir)
        .map_err(|_| "Nie można przygotować katalogu kopii zapasowych.".to_string())?;
    let stamp = unique_stamp()?;
    let staging_path = backup_dir.join(format!("tracker-{}-{stamp}.stage.partial", std::process::id()));
    let _staging_guard = TempFileGuard(staging_path.clone());
    let temp_sql = staging_path.to_string_lossy().into_owned();
    db.execute("VACUUM INTO ?1", [temp_sql.as_str()])
        .map_err(|_| "Nie udało się utworzyć spójnego obrazu bazy danych.".to_string())?;
    preflight_existing(&staging_path)
        .map_err(|_| "Nie udało się zweryfikować integralności obrazu bazy danych.".to_string())?;
    let raw_bytes = std::fs::read(&staging_path)
        .map_err(|_| "Nie udało się odczytać tymczasowego obrazu bazy danych.".to_string())?;
    drop(_staging_guard);

    let sealed = crate::encrypted_backup::seal_sqlite_bytes(&raw_bytes, passphrase)?;
    let utc_stamp = chrono::Utc::now().format("%Y%m%d-%H%M%S");
    let filename = format!("TrackerMaster-backup-{utc_stamp}-{}.tmbak", std::process::id());
    let destination = backup_dir.join(filename);
    let partial = destination.with_extension("tmbak.partial");
    let _partial_guard = TempFileGuard(partial.clone());
    std::fs::write(&partial, &sealed)
        .map_err(|_| "Nie udało się zapisać zaszyfrowanej kopii zapasowej.".to_string())?;
    std::fs::rename(&partial, &destination)
        .map_err(|_| "Nie udało się sfinalizować pliku zaszyfrowanej kopii.".to_string())?;
    Ok((destination, sealed))
}

/// Validate either an encrypted `.tmbak` or a legacy raw `.sqlite3` byte buffer into memory.
pub fn prepare_restore_from_bytes(
    bytes: &[u8],
    scratch_dir: &Path,
    passphrase: Option<&str>,
) -> std::result::Result<PreparedRestore, String> {
    if bytes.len() > crate::encrypted_backup::MAX_BACKUP_CIPHER_BYTES {
        return Err("Wybrany plik kopii przekracza dopuszczalny rozmiar (64 MB).".into());
    }
    let raw_sqlite = if crate::encrypted_backup::is_encrypted_backup(bytes) {
        crate::encrypted_backup::open_sqlite_bytes(bytes, passphrase.unwrap_or(""))?
    } else if bytes.starts_with(crate::encrypted_backup::SQLITE_HEADER_MAGIC) {
        bytes.to_vec()
    } else {
        return Err("Nie można odczytać tej kopii lub jej format jest niezgodny. Bieżące dane nie zostały zmienione.".into());
    };

    std::fs::create_dir_all(scratch_dir)
        .map_err(|_| "Nie można przygotować katalogu roboczego do weryfikacji kopii.".to_string())?;
    let stamp = unique_stamp()?;
    let stage_path = scratch_dir.join(format!("restore-stage-{}-{stamp}.sqlite3", std::process::id()));
    let _stage_guard = TempFileGuard(stage_path.clone());
    std::fs::write(&stage_path, &raw_sqlite)
        .map_err(|_| "Nie udało się zapisać pliku tymczasowego kopii.".to_string())?;
    prepare_restore(&stage_path)
        .map_err(|_| "Kopia zawiera nieprawidłowy schemat lub uszkodzoną bazę danych. Bieżące dane nie zostały zmienione.".to_string())
}

/// Validate a backup file at `path`, supporting both encrypted `.tmbak` and unencrypted `.sqlite3`.
pub fn prepare_restore_with_passphrase(
    path: &Path,
    scratch_dir: &Path,
    passphrase: Option<&str>,
) -> std::result::Result<PreparedRestore, String> {
    let meta = std::fs::metadata(path)
        .map_err(|_| "Nie można odczytać tej kopii lub jej format jest niezgodny. Bieżące dane nie zostały zmienione.".to_string())?;
    if !meta.is_file() {
        return Err("Nie można odczytać tej kopii lub jej format jest niezgodny. Bieżące dane nie zostały zmienione.".into());
    }
    let mut header = [0u8; crate::encrypted_backup::BACKUP_MAGIC.len()];
    let mut file = std::fs::File::open(path)
        .map_err(|_| "Nie można odczytać tej kopii lub jej format jest niezgodny. Bieżące dane nie zostały zmienione.".to_string())?;
    let is_encrypted = std::io::Read::read_exact(&mut file, &mut header).is_ok()
        && crate::encrypted_backup::is_encrypted_backup(&header);
    if is_encrypted {
        if meta.len() > crate::encrypted_backup::MAX_BACKUP_CIPHER_BYTES as u64 {
            return Err("Wybrany plik kopii przekracza dopuszczalny rozmiar (64 MB).".into());
        }
        let bytes = std::fs::read(path)
            .map_err(|_| "Nie udało się odczytać pliku kopii zapasowej.".to_string())?;
        return prepare_restore_from_bytes(&bytes, scratch_dir, passphrase);
    }
    prepare_restore(path)
        .map_err(|_| "Nie można odczytać tej kopii lub jej format jest niezgodny. Bieżące dane nie zostały zmienione.".to_string())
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

    #[test]
    fn encrypted_backup_round_trip_restores_db_and_rejects_wrong_password() {
        let src_path = test_path("enc-src");
        let dst_path = test_path("enc-dst");
        let _src_clean = Cleanup(src_path.clone());
        let _dst_clean = Cleanup(dst_path.clone());
        let dir = dst_path.with_extension("dir");

        let mut src = Connection::open(&src_path).unwrap();
        crate::initialise(&mut src).unwrap();
        src.execute_batch("
            INSERT INTO clients(id,name) VALUES(1,'Klient Zaszyfrowany');
            INSERT INTO projects(id,client_id,name) VALUES(10,1,'Projekt Android');
            INSERT INTO time_entries(id,task_id,project_id,started_at,ended_at,duration_seconds)
              VALUES(100,NULL,10,'2026-12-06T08:00:00Z','2026-12-06T09:30:00Z',5400);
        ").unwrap();

        let (tmbak_path, tmbak_bytes) =
            create_encrypted_backup(&src, &dir, "MojeBezpieczneHaslo2026").unwrap();
        assert!(tmbak_path.extension().and_then(|s| s.to_str()) == Some("tmbak"));
        // Verify no staging file lingered after encryption finished.
        let staging_left = std::fs::read_dir(dir.join("backups"))
            .unwrap()
            .filter_map(std::result::Result::ok)
            .any(|e| e.file_name().to_string_lossy().contains("stage.partial"));
        assert!(!staging_left);

        // Wrong password and missing password must fail before touching destination DB.
        assert!(prepare_restore_with_passphrase(&tmbak_path, &dir, None).is_err());
        assert!(prepare_restore_with_passphrase(&tmbak_path, &dir, Some("ZleHaslo99")).is_err());
        assert!(prepare_restore_from_bytes(&tmbak_bytes, &dir, Some("ZleHaslo99")).is_err());

        // Restore via bytes (simulating Android SAF picker) into an isolated destination DB.
        let prepared =
            prepare_restore_from_bytes(&tmbak_bytes, &dir, Some("MojeBezpieczneHaslo2026"))
                .unwrap();
        assert_eq!((prepared.health.clients, prepared.health.completed_entries), (1, 1));
        let mut dst = Connection::open(&dst_path).unwrap();
        crate::initialise(&mut dst).unwrap();
        dst.execute("INSERT INTO clients(id,name) VALUES(5,'Stary Lokalny')", []).unwrap();

        restore_prepared(&mut dst, &prepared, &dir).unwrap();
        assert_eq!(
            dst.query_row("SELECT name FROM clients WHERE id=1", [], |r| r.get::<_, String>(0))
                .unwrap(),
            "Klient Zaszyfrowany"
        );
        assert_eq!(
            dst.query_row("SELECT COUNT(*) FROM clients WHERE id=5", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            0
        );
    }

    #[test]
    fn bytes_restore_rejects_corrupt_data_without_touching_live_db() {
        let dir = test_path("enc-corrupt").with_extension("dir");
        let _cleanup = Cleanup(dir.with_extension(""));
        assert!(prepare_restore_from_bytes(b"corrupted non sqlite bytes", &dir, Some("Haslo1234"))
            .is_err());
    }
}

