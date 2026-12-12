//! Safe, interruptible, WAL-consistent migration and dual-location conflict protection
//! between `%APPDATA%\<identifier>` (legacy) and `%USERPROFILE%\TrackerMaster\<identifier>`.

use chrono::{DateTime, Utc};
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
    time::{SystemTime, UNIX_EPOCH},
};

use crate::{
    app_paths::AppDataPaths,
    storage_safety::{self, DatabaseHealth},
};

pub const DB_FILE: &str = "tracker.sqlite3";

const DB_COMPANIONS: &[&str] = &[
    "tracker.sqlite3",
    "tracker.sqlite3-wal",
    "tracker.sqlite3-shm",
    "tracker.sqlite3-journal",
];

const USER_PREF_FILES: &[&str] = &[
    "report-date-filter.txt",
    "report-scope.json",
    "widget-on-top.txt",
    "draft-sort.txt",
    "shortcut.txt",
    "widget-position.txt",
    "attention-settings.json",
    SUSPEND_JOURNAL_FILE,
];

/// Belongs to one database: a suspend that is not yet in SQLite (power_events.rs). It is never copied with the
/// settings, only written by `apply_suspend_journal` once the database it belongs to is in place.
const SUSPEND_JOURNAL_FILE: &str = "suspend-journal.txt";

const STAGING_DIR: &str = ".migration-staging";
const IN_PROGRESS_FILE: &str = ".migration-in-progress.v1.json";
const COMPLETE_FILE: &str = ".migration-complete.v1.json";

static TEMP_SEQ: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FileFingerprint {
    pub len: u64,
    pub modified_ns: Option<u128>,
    pub digest: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct LegacyFingerprint {
    pub db: Option<FileFingerprint>,
    pub wal: Option<FileFingerprint>,
    pub journal: Option<FileFingerprint>,
    pub aux_digest: String,
}

/// The database file with its WAL and rollback journal.
type DatabaseFiles = [Option<FileFingerprint>; 3];

#[derive(Debug, Clone, Serialize, Deserialize)]
struct InProgressState {
    started_at: String,
    target_snapshot_digest: Option<String>,
    /// Legacy profile as it was when the snapshot was taken. Recovery compares with this one, never with the
    /// current state: an older build may have saved time between the interruption and the next start.
    #[serde(default)]
    legacy_fingerprint: Option<LegacyFingerprint>,
    /// Suspend journal that belongs to the snapshot (None: the legacy profile had no journal).
    #[serde(default)]
    suspend_journal: Option<Vec<u8>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct MigrationRecord {
    version: u32,
    completed_at: String,
    resolution: String,
    legacy_fingerprint: LegacyFingerprint,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProfileStats {
    pub has_database: bool,
    pub valid: bool,
    pub health: Option<DatabaseHealth>,
    pub modified_at: Option<String>,
    pub has_settings_or_drafts: bool,
    pub backup_created: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DataConflictSummary {
    pub target: ProfileStats,
    pub legacy: ProfileStats,
    pub backups_saved: bool,
}

#[derive(Debug, Clone)]
pub struct ConflictContext {
    pub paths: AppDataPaths,
    pub summary: DataConflictSummary,
    /// What the summary describes. Keeping the target is refused when either side is no longer the one shown.
    shown_target: DatabaseFiles,
    shown_legacy: LegacyFingerprint,
}

#[derive(Debug)]
pub enum StartupOutcome {
    Ready,
    Conflict(ConflictContext),
}

#[derive(Debug)]
pub struct StartupError {
    pub legacy_running: bool,
    pub user_message: String,
}

impl StartupError {
    fn fatal(message: impl Into<String>) -> Self {
        Self {
            legacy_running: false,
            user_message: message.into(),
        }
    }

    fn legacy_running(message: impl Into<String>) -> Self {
        Self {
            legacy_running: true,
            user_message: message.into(),
        }
    }
}

#[cfg(test)]
thread_local! {
    static INTERRUPT_AT: std::cell::Cell<Option<&'static str>> = const { std::cell::Cell::new(None) };
}

/// Tests stop the migration here, as a crash or power loss would. Does nothing in the application.
#[cfg(test)]
fn interruption_point(name: &str) -> Result<(), StartupError> {
    if INTERRUPT_AT.with(|at| at.get()) == Some(name) {
        return Err(StartupError::fatal(format!("test interruption: {name}")));
    }
    Ok(())
}
#[cfg(not(test))]
fn interruption_point(_name: &str) -> Result<(), StartupError> {
    Ok(())
}

fn next_stamp() -> (u128, u64) {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
    (nanos, seq)
}

#[cfg(windows)]
fn sha256_bytes(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(bytes);
    format!("{digest:x}")
}

#[cfg(not(windows))]
fn sha256_bytes(bytes: &[u8]) -> String {
    // Fallback deterministic FNV-1a digest when compiled outside Windows CI.
    let mut hash: u64 = 0xcbf29ce484222325;
    for &b in bytes {
        hash ^= u64::from(b);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("{hash:016x}-{}", bytes.len())
}

#[cfg(windows)]
fn sha256_file(path: &Path) -> io::Result<String> {
    use sha2::{Digest, Sha256};
    let mut file = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 65536];
    loop {
        let read = file.read(&mut buf)?;
        if read == 0 {
            break;
        }
        hasher.update(&buf[..read]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

#[cfg(not(windows))]
fn sha256_file(path: &Path) -> io::Result<String> {
    let mut file = File::open(path)?;
    let mut buf = Vec::new();
    file.read_to_end(&mut buf)?;
    Ok(sha256_bytes(&buf))
}

fn modified_ns(meta: &fs::Metadata) -> Option<u128> {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
}

fn fingerprint_file(path: &Path) -> io::Result<Option<FileFingerprint>> {
    match fs::metadata(path) {
        Ok(meta) if meta.is_file() => {
            let digest = sha256_file(path)?;
            Ok(Some(FileFingerprint {
                len: meta.len(),
                modified_ns: modified_ns(&meta),
                digest,
            }))
        }
        Ok(_) => Ok(None),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err),
    }
}

fn aux_digest(dir: &Path) -> String {
    let mut summary = String::new();
    for &name in USER_PREF_FILES {
        let path = dir.join(name);
        if let Ok(meta) = fs::metadata(&path) {
            if meta.is_file() {
                summary.push_str(&format!(
                    "f:{name}:{}:{:?};",
                    meta.len(),
                    modified_ns(&meta)
                ));
            }
        }
    }
    for subdir in ["backups", "entry-drafts"] {
        let path = dir.join(subdir);
        if let Ok(entries) = fs::read_dir(&path) {
            let mut names: Vec<(String, u64, Option<u128>)> = entries
                .filter_map(|e| e.ok())
                .filter_map(|e| {
                    let meta = e.metadata().ok()?;
                    if meta.is_file() {
                        Some((
                            e.file_name().to_string_lossy().into_owned(),
                            meta.len(),
                            modified_ns(&meta),
                        ))
                    } else {
                        None
                    }
                })
                .collect();
            names.sort_by(|a, b| a.0.cmp(&b.0));
            for (name, len, mtime) in names {
                summary.push_str(&format!("d:{subdir}/{name}:{len}:{mtime:?};"));
            }
        }
    }
    sha256_bytes(summary.as_bytes())
}

fn capture_legacy_fingerprint(legacy_dir: &Path) -> io::Result<LegacyFingerprint> {
    Ok(LegacyFingerprint {
        db: fingerprint_file(&legacy_dir.join("tracker.sqlite3"))?,
        wal: fingerprint_file(&legacy_dir.join("tracker.sqlite3-wal"))?,
        journal: fingerprint_file(&legacy_dir.join("tracker.sqlite3-journal"))?,
        aux_digest: aux_digest(legacy_dir),
    })
}

fn capture_database_files(dir: &Path) -> io::Result<DatabaseFiles> {
    Ok([
        fingerprint_file(&dir.join("tracker.sqlite3"))?,
        fingerprint_file(&dir.join("tracker.sqlite3-wal"))?,
        fingerprint_file(&dir.join("tracker.sqlite3-journal"))?,
    ])
}

pub fn verify_writable_directory(dir: &Path) -> Result<(), StartupError> {
    fs::create_dir_all(dir).map_err(|_| {
        StartupError::fatal(
            "Nie można utworzyć katalogu danych aplikacji. Sprawdź uprawnienia zapisu w profilu użytkownika.",
        )
    })?;
    let (nanos, seq) = next_stamp();
    let probe = dir.join(format!(
        ".write-probe-{}-{nanos}-{seq}.tmp",
        std::process::id()
    ));
    let written = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&probe)
        .and_then(|mut file| {
            file.write_all(b"ok")?;
            file.sync_all()
        });
    let _ = fs::remove_file(&probe);
    written.map_err(|_| {
        StartupError::fatal(
            "Nie można zapisać danych w katalogu aplikacji. Sprawdź uprawnienia oraz wolne miejsce na dysku.",
        )
    })
}

fn write_atomic_bytes(dest: &Path, bytes: &[u8]) -> io::Result<()> {
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent)?;
    }
    let (nanos, seq) = next_stamp();
    let name = dest
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "file".into());
    let temp = dest.with_file_name(format!(
        ".{name}.{}-{nanos}-{seq}.tmp",
        std::process::id()
    ));
    let write_result = (|| -> io::Result<()> {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&temp, dest)?;
        Ok(())
    })();
    if write_result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    write_result
}

fn copy_file_atomic(src: &Path, dest: &Path) -> io::Result<()> {
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent)?;
    }
    let (nanos, seq) = next_stamp();
    let name = dest
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "file".into());
    let temp = dest.with_file_name(format!(
        ".{name}.{}-{nanos}-{seq}.tmp",
        std::process::id()
    ));
    let copy_result = (|| -> io::Result<()> {
        let mut reader = File::open(src)?;
        let mut writer = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp)?;
        io::copy(&mut reader, &mut writer)?;
        writer.sync_all()?;
        drop(writer);
        fs::rename(&temp, dest)?;
        Ok(())
    })();
    if copy_result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    copy_result
}

fn dir_has_regular_files(dir: &Path) -> bool {
    fs::read_dir(dir)
        .ok()
        .map(|entries| {
            entries
                .filter_map(|e| e.ok())
                .any(|e| e.metadata().map(|m| m.is_file()).unwrap_or(false))
        })
        .unwrap_or(false)
}

pub fn has_user_settings_or_drafts(dir: &Path) -> bool {
    USER_PREF_FILES.iter().any(|name| dir.join(name).is_file())
        || dir_has_regular_files(&dir.join("backups"))
        || dir_has_regular_files(&dir.join("entry-drafts"))
}

pub fn has_user_data(dir: &Path) -> bool {
    if !dir.exists() {
        return false;
    }
    DB_COMPANIONS.iter().any(|name| dir.join(name).exists()) || has_user_settings_or_drafts(dir)
}

fn read_in_progress(target_dir: &Path) -> Option<InProgressState> {
    let raw = fs::read_to_string(target_dir.join(IN_PROGRESS_FILE)).ok()?;
    serde_json::from_str(&raw).ok()
}

fn write_in_progress(target_dir: &Path, state: &InProgressState) -> io::Result<()> {
    let json = serde_json::to_vec_pretty(state).map_err(io::Error::other)?;
    write_atomic_bytes(&target_dir.join(IN_PROGRESS_FILE), &json)
}

/// Startup must not continue with a leftover marker: the next start would treat it as an unfinished migration.
fn clear_in_progress(target_dir: &Path) -> Result<(), StartupError> {
    match fs::remove_file(target_dir.join(IN_PROGRESS_FILE)) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err(StartupError::fatal(
            "Nie udało się zakończyć przenoszenia danych. Sprawdź uprawnienia katalogu aplikacji i uruchom ją ponownie.",
        )),
    }
}

fn read_suspend_journal(dir: &Path) -> Result<Option<Vec<u8>>, StartupError> {
    match fs::read(dir.join(SUSPEND_JOURNAL_FILE)) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err(StartupError::fatal(
            "Nie udało się odczytać dziennika uśpienia starszego profilu. Nie zmieniono żadnych danych.",
        )),
    }
}

/// New, empty-on-creation directory for files of the replaced profile.
fn replaced_files_dir(data_dir: &Path, label: &str) -> PathBuf {
    let (nanos, seq) = next_stamp();
    data_dir
        .join("backups")
        .join(format!("replaced-{label}-{}-{nanos}-{seq}", std::process::id()))
}

/// Make the suspend journal in `data_dir` the one that belongs to the database just put in place. A journal of
/// the replaced database would be replayed onto an unrelated open timer. It is archived, never only deleted.
fn apply_suspend_journal(data_dir: &Path, journal: Option<&[u8]>) -> Result<(), StartupError> {
    let failed = |_: io::Error| {
        StartupError::fatal(
            "Nie udało się przenieść dziennika uśpienia. Sprawdź uprawnienia i wolne miejsce na dysku.",
        )
    };
    let dest = data_dir.join(SUSPEND_JOURNAL_FILE);
    let current = match fs::read(&dest) {
        Ok(bytes) => Some(bytes),
        Err(err) if err.kind() == io::ErrorKind::NotFound => None,
        Err(err) => return Err(failed(err)),
    };
    if current.as_deref() == journal {
        return Ok(());
    }
    if current.is_some() {
        let archive = replaced_files_dir(data_dir, "suspend-journal").join(SUSPEND_JOURNAL_FILE);
        copy_file_atomic(&dest, &archive).map_err(failed)?;
    }
    match journal {
        Some(bytes) => write_atomic_bytes(&dest, bytes).map_err(failed),
        None => fs::remove_file(&dest).map_err(failed),
    }
}

/// The marker of an interrupted migration whose database is already in place, with the journal of that database
/// settled. None when there is no such migration.
fn settle_committed_snapshot(data_dir: &Path) -> Result<Option<InProgressState>, StartupError> {
    let Some(state) = read_in_progress(data_dir) else {
        return Ok(None);
    };
    let target_db = data_dir.join(DB_FILE);
    if state.legacy_fingerprint.is_none()
        || state.target_snapshot_digest.is_none()
        || sha256_file(&target_db).ok() != state.target_snapshot_digest
        || storage_safety::preflight_existing(&target_db).is_err()
        || !has_pre_migration_backup(data_dir)
    {
        return Ok(None);
    }
    apply_suspend_journal(data_dir, state.suspend_journal.as_deref())?;
    Ok(Some(state))
}

fn read_complete(target_dir: &Path) -> Option<MigrationRecord> {
    let raw = fs::read_to_string(target_dir.join(COMPLETE_FILE)).ok()?;
    serde_json::from_str(&raw).ok()
}

fn write_complete(target_dir: &Path, record: &MigrationRecord) -> io::Result<()> {
    let json = serde_json::to_vec_pretty(record).map_err(io::Error::other)?;
    write_atomic_bytes(&target_dir.join(COMPLETE_FILE), &json)
}

fn has_pre_migration_backup(target_dir: &Path) -> bool {
    fs::read_dir(target_dir.join("backups"))
        .ok()
        .map(|entries| {
            entries.filter_map(|e| e.ok()).any(|entry| {
                let name = entry.file_name().to_string_lossy().into_owned();
                name.starts_with("pre-migration-") && name.ends_with(".sqlite3")
            })
        })
        .unwrap_or(false)
}

/// Consolidate `source_dir/tracker.sqlite3` (including WAL/SHM/journal if present) into a clean,
/// self-contained, validated SQLite file at `out_path` without ever writing to `source_dir`.
fn consolidate_sqlite_readonly(
    source_dir: &Path,
    staging_dir: &Path,
    out_path: &Path,
) -> Result<DatabaseHealth, StartupError> {
    let src_db = source_dir.join(DB_FILE);
    let meta = fs::metadata(&src_db).map_err(|_| {
        StartupError::fatal(
            "Nie można odczytać dotychczasowej bazy danych. Nie usuwaj plików i sprawdź uprawnienia.",
        )
    })?;
    if !meta.is_file() || meta.len() == 0 {
        return Err(StartupError::fatal(
            "Dotychczasowy plik bazy danych jest pusty lub uszkodzony. Nie utworzono pustej nowej bazy; sprawdź kopię zapasową.",
        ));
    }

    let source_stage = staging_dir.join("source");
    let _ = fs::remove_dir_all(&source_stage);
    fs::create_dir_all(&source_stage).map_err(|_| {
        StartupError::fatal("Nie można przygotować katalogu roboczego migracji bazy danych.")
    })?;

    // A WAL next to a rollback-mode database belongs to another database, and SQLite would read its frames
    // into the copy (storage_safety::recover_pending_write); the snapshot is made without it.
    let foreign_wal = storage_safety::rollback_mode_header(&src_db);
    for companion in DB_COMPANIONS {
        let candidate = source_dir.join(companion);
        if foreign_wal && matches!(*companion, "tracker.sqlite3-wal" | "tracker.sqlite3-shm") {
            continue;
        }
        if candidate.is_file() {
            copy_file_atomic(&candidate, &source_stage.join(companion)).map_err(|_| {
                StartupError::fatal(
                    "Nie udało się skopiować plików bazy danych do bezpiecznej weryfikacji. Sprawdź wolne miejsce na dysku.",
                )
            })?;
        }
    }

    let staged_db = source_stage.join(DB_FILE);
    let conn = Connection::open(&staged_db).map_err(|_| {
        StartupError::fatal(
            "Nie można otworzyć kopii roboczej dotychczasowej bazy danych do weryfikacji.",
        )
    })?;
    let _ = conn.busy_timeout(std::time::Duration::from_secs(5));
    let _ = conn.execute_batch("PRAGMA trusted_schema = OFF;");
    let health = storage_safety::diagnose_database(&conn).map_err(|_| {
        StartupError::fatal(
            "Dotychczasowa baza danych nie przeszła weryfikacji spójności. Nie nadpisano żadnych danych; użyj kopii zapasowej.",
        )
    })?;

    if let Some(parent) = out_path.parent() {
        fs::create_dir_all(parent).map_err(|_| {
            StartupError::fatal("Nie można utworzyć katalogu docelowego kopii migracji.")
        })?;
    }
    if out_path.exists() {
        let _ = fs::remove_file(out_path);
    }
    let out_str = out_path.to_string_lossy().into_owned();
    conn.execute("VACUUM INTO ?1", [out_str.as_str()])
        .map_err(|_| {
            StartupError::fatal(
                "Nie udało się zapisać spójnego obrazu bazy danych (sprawdź wolne miejsce na dysku).",
            )
        })?;
    drop(conn);

    storage_safety::preflight_existing(out_path).map_err(|_| {
        StartupError::fatal(
            "Zweryfikowany obraz bazy po migracji jest niespójny. Zmiany nie zostały zatwierdzone.",
        )
    })?;
    Ok(health)
}

fn publish_verified_backup(
    verified_db: &Path,
    backup_dir: &Path,
    prefix: &str,
) -> Result<PathBuf, StartupError> {
    fs::create_dir_all(backup_dir).map_err(|_| {
        StartupError::fatal("Nie można utworzyć katalogu kopii zapasowych w nowej lokalizacji.")
    })?;
    let (nanos, seq) = next_stamp();
    let filename = format!("{prefix}-{}-{nanos}-{seq}.sqlite3", std::process::id());
    let dest = backup_dir.join(filename);
    let partial = dest.with_extension("sqlite3.partial");
    let copy_res = copy_file_atomic(verified_db, &partial);
    if copy_res.is_err() {
        let _ = fs::remove_file(&partial);
        return Err(StartupError::fatal(
            "Nie udało się utworzyć kopii bezpieczeństwa przed migracją (sprawdź wolne miejsce na dysku).",
        ));
    }
    if storage_safety::preflight_existing(&partial).is_err() {
        let _ = fs::remove_file(&partial);
        return Err(StartupError::fatal(
            "Kopia bezpieczeństwa przed migracją nie przeszła weryfikacji spójności.",
        ));
    }
    fs::rename(&partial, &dest).map_err(|_| {
        let _ = fs::remove_file(&partial);
        StartupError::fatal("Nie udało się zapisać zweryfikowanej kopii bezpieczeństwa.")
    })?;
    Ok(dest)
}

fn copy_raw_db_files(source_dir: &Path, dest_dir: &Path) -> io::Result<()> {
    fs::create_dir_all(dest_dir)?;
    for name in DB_COMPANIONS {
        let candidate = source_dir.join(name);
        if candidate.is_file() {
            copy_file_atomic(&candidate, &dest_dir.join(name))?;
        }
    }
    Ok(())
}

fn same_contents(a: &Path, b: &Path) -> io::Result<bool> {
    Ok(fs::metadata(a)?.len() == fs::metadata(b)?.len() && sha256_file(a)? == sha256_file(b)?)
}

fn copy_dir_files_atomic(
    src_dir: &Path,
    dest_dir: &Path,
    prefix_on_collision: Option<&str>,
) -> io::Result<()> {
    if !src_dir.is_dir() {
        return Ok(());
    }
    fs::create_dir_all(dest_dir)?;
    for entry in fs::read_dir(src_dir)? {
        let entry = entry?;
        let meta = entry.metadata()?;
        if !meta.is_file() {
            continue;
        }
        let name = entry.file_name();
        let mut dest = dest_dir.join(&name);
        if dest.exists() {
            if let Some(prefix) = prefix_on_collision {
                // Already copied by an attempt that did not finish.
                if same_contents(&entry.path(), &dest)? {
                    continue;
                }
                let prefixed = format!("{prefix}-{}", name.to_string_lossy());
                dest = dest_dir.join(prefixed);
                if dest.exists() {
                    continue;
                }
            }
        }
        copy_file_atomic(&entry.path(), &dest)?;
    }
    Ok(())
}

/// Backups of the legacy profile. Only adds files, so it runs before the database is replaced: they are full
/// database copies, and running out of space there must leave the user with the profile they had.
fn copy_legacy_backups(source_dir: &Path, target_dir: &Path) -> Result<(), StartupError> {
    copy_dir_files_atomic(
        &source_dir.join("backups"),
        &target_dir.join("backups"),
        Some("legacy"),
    )
    .map_err(|_| {
        StartupError::fatal("Nie udało się przenieść dotychczasowych kopii zapasowych.")
    })
}

/// Settings and drafts of the chosen profile. Those already in the target are archived in `backups` first, so
/// the database is paired only with its own files. The suspend journal is handled separately.
fn copy_settings_and_drafts(source_dir: &Path, target_dir: &Path) -> Result<(), StartupError> {
    let settings_archive = replaced_files_dir(target_dir, "settings");
    for &name in USER_PREF_FILES {
        if name == SUSPEND_JOURNAL_FILE {
            continue;
        }
        let src = source_dir.join(name);
        let dest = target_dir.join(name);
        (|| -> io::Result<()> {
            if src.is_file() && dest.is_file() && same_contents(&src, &dest)? {
                return Ok(());
            }
            if dest.is_file() {
                copy_file_atomic(&dest, &settings_archive.join(name))?;
            }
            if src.is_file() {
                copy_file_atomic(&src, &dest)?;
            } else if dest.is_file() {
                fs::remove_file(&dest)?;
            }
            Ok(())
        })()
        .map_err(|_| {
            StartupError::fatal(
                "Nie udało się skopiować ustawień aplikacji do nowej lokalizacji. Sprawdź uprawnienia i wolne miejsce.",
            )
        })?;
    }

    let target_drafts = target_dir.join("entry-drafts");
    if dir_has_regular_files(&target_drafts) {
        let archive_dir = replaced_files_dir(target_dir, "entry-drafts");
        copy_dir_files_atomic(&target_drafts, &archive_dir, None).map_err(|_| {
            StartupError::fatal("Nie udało się zarchiwizować dotychczasowych szkiców wpisów.")
        })?;
        if let Ok(entries) = fs::read_dir(&target_drafts) {
            for entry in entries.flatten() {
                if entry.metadata().map(|m| m.is_file()).unwrap_or(false) {
                    let _ = fs::remove_file(entry.path());
                }
            }
        }
    }
    copy_dir_files_atomic(&source_dir.join("entry-drafts"), &target_drafts, None).map_err(|_| {
        StartupError::fatal("Nie udało się skopiować szkiców wpisów do nowej lokalizacji.")
    })?;
    Ok(())
}

fn migrate_legacy_to_target(
    paths: &AppDataPaths,
    resolution: &str,
) -> Result<(), StartupError> {
    let legacy_fp = capture_legacy_fingerprint(&paths.legacy_dir).map_err(|_| {
        StartupError::fatal("Nie można odczytać metadanych dotychczasowego profilu danych.")
    })?;
    let suspend_journal = read_suspend_journal(&paths.legacy_dir)?;

    let staging_dir = paths.data_dir.join(STAGING_DIR);
    let _ = fs::remove_dir_all(&staging_dir);

    let legacy_db_exists = paths.legacy_dir.join(DB_FILE).exists()
        || paths.legacy_dir.join("tracker.sqlite3-wal").exists()
        || paths.legacy_dir.join("tracker.sqlite3-journal").exists();

    let mut consolidated_path = None;
    let mut snapshot_digest = None;
    if legacy_db_exists {
        let out_db = staging_dir.join("consolidated.sqlite3");
        consolidate_sqlite_readonly(&paths.legacy_dir, &staging_dir, &out_db)?;
        let digest = sha256_file(&out_db).map_err(|_| {
            StartupError::fatal("Nie udało się obliczyć sumy kontrolnej migrowanej bazy danych.")
        })?;
        consolidated_path = Some(out_db);
        snapshot_digest = Some(digest);
    }

    // Before the first file appears in the target: a backup without the marker would look like an independent
    // profile at the next start and lead to a conflict with a database-less target.
    write_in_progress(
        &paths.data_dir,
        &InProgressState {
            started_at: Utc::now().to_rfc3339(),
            target_snapshot_digest: snapshot_digest,
            legacy_fingerprint: Some(legacy_fp.clone()),
            suspend_journal: suspend_journal.clone(),
        },
    )
    .map_err(|_| {
        StartupError::fatal("Nie udało się zapisać znacznika bezpiecznej migracji.")
    })?;
    if let Some(consolidated) = &consolidated_path {
        publish_verified_backup(consolidated, &paths.data_dir.join("backups"), "pre-migration")?;
    }
    interruption_point("backup-published")?;

    copy_legacy_backups(&paths.legacy_dir, &paths.data_dir)?;
    copy_settings_and_drafts(&paths.legacy_dir, &paths.data_dir)?;

    if let Some(consolidated) = consolidated_path {
        let migrating_db = paths.data_dir.join(".tracker.sqlite3.migrating");
        let _ = fs::remove_file(&migrating_db);
        copy_file_atomic(&consolidated, &migrating_db).map_err(|_| {
            StartupError::fatal(
                "Nie udało się zapisać przeniesionej bazy danych w docelowym katalogu.",
            )
        })?;
        if storage_safety::preflight_existing(&migrating_db).is_err() {
            let _ = fs::remove_file(&migrating_db);
            return Err(StartupError::fatal(
                "Przeniesiona baza danych nie przeszła końcowej weryfikacji spójności.",
            ));
        }
        fs::rename(&migrating_db, paths.data_dir.join(DB_FILE)).map_err(|_| {
            let _ = fs::remove_file(&migrating_db);
            StartupError::fatal(
                "Nie udało się zatwierdzić przeniesionej bazy danych w docelowym katalogu.",
            )
        })?;
    }
    interruption_point("database-committed")?;
    apply_suspend_journal(&paths.data_dir, suspend_journal.as_deref())?;

    let record = MigrationRecord {
        version: 1,
        completed_at: Utc::now().to_rfc3339(),
        resolution: resolution.into(),
        legacy_fingerprint: legacy_fp,
    };
    write_complete(&paths.data_dir, &record).map_err(|_| {
        StartupError::fatal("Nie udało się zapisać potwierdzenia zakończenia migracji.")
    })?;

    clear_in_progress(&paths.data_dir)?;
    let _ = fs::remove_dir_all(&staging_dir);
    Ok(())
}

/// Let SQLite finish what a power loss left of a write to the database in the application's own folder, after
/// saving the files as found in `backups` (storage_safety::recover_pending_write). Never for the legacy profile,
/// which is read only through copies. A database SQLite cannot recover is left as it is, to be judged damaged.
/// Ok(true): something was recovered or set aside now.
fn recover_target_pending_write(data_dir: &Path) -> Result<bool, StartupError> {
    match storage_safety::recover_pending_write(&data_dir.join(DB_FILE), &data_dir.join("backups")) {
        Ok(recovered) => Ok(recovered),
        Err(storage_safety::PendingWriteError::Recovery) => Ok(false),
        Err(storage_safety::PendingWriteError::RawCopy) => Err(StartupError::fatal(
            "Baza w nowej lokalizacji ma niedokończony zapis, ale nie udało się zachować kopii jej plików przed jego wycofaniem. Nic nie zmieniono; sprawdź wolne miejsce na dysku i uprawnienia.",
        )),
    }
}

/// Before the target database is replaced or removed. Any error stops the switch: a companion file left next to
/// the next database would be read as part of it.
fn remove_target_companions(data_dir: &Path) -> Result<(), StartupError> {
    for name in &DB_COMPANIONS[1..] {
        match fs::remove_file(data_dir.join(name)) {
            Ok(()) => {}
            Err(err) if err.kind() == io::ErrorKind::NotFound => {}
            Err(_) => {
                return Err(StartupError::fatal(
                    "Nie udało się usunąć plików pomocniczych obecnej bazy danych, więc nie została podmieniona. Zamknij programy, które mogą jej używać, i wybierz starszy profil ponownie.",
                ))
            }
        }
    }
    Ok(())
}

fn latest_db_modified(dir: &Path) -> Option<String> {
    let candidates = [
        dir.join("tracker.sqlite3"),
        dir.join("tracker.sqlite3-wal"),
        dir.join("tracker.sqlite3-journal"),
    ];
    candidates
        .iter()
        .filter_map(|p| fs::metadata(p).ok().and_then(|m| m.modified().ok()))
        .max()
        .map(|time| DateTime::<Utc>::from(time).to_rfc3339())
}

fn inspect_and_backup_profile(
    profile_dir: &Path,
    backup_target_dir: &Path,
    staging_dir: &Path,
    label: &str,
) -> ProfileStats {
    let has_database = profile_dir.join(DB_FILE).exists()
        || profile_dir.join("tracker.sqlite3-wal").exists()
        || profile_dir.join("tracker.sqlite3-journal").exists();
    let has_settings = has_user_settings_or_drafts(profile_dir);
    let modified_at = latest_db_modified(profile_dir);

    if !has_database {
        return ProfileStats {
            has_database: false,
            valid: true,
            health: None,
            modified_at,
            has_settings_or_drafts: has_settings,
            backup_created: false,
        };
    }

    let out_db = staging_dir.join(format!("{label}-snapshot.sqlite3"));
    match consolidate_sqlite_readonly(profile_dir, &staging_dir.join(label), &out_db) {
        Ok(health) => {
            let backup_ok =
                publish_verified_backup(&out_db, backup_target_dir, &format!("conflict-{label}"))
                    .is_ok();
            ProfileStats {
                has_database: true,
                valid: true,
                health: Some(health),
                modified_at,
                has_settings_or_drafts: has_settings,
                backup_created: backup_ok,
            }
        }
        Err(_) => {
            let (nanos, seq) = next_stamp();
            let raw_dir = backup_target_dir.join(format!(
                "conflict-{label}-raw-{}-{nanos}-{seq}",
                std::process::id()
            ));
            let backup_ok = copy_raw_db_files(profile_dir, &raw_dir).is_ok();
            ProfileStats {
                has_database: true,
                valid: false,
                health: None,
                modified_at,
                has_settings_or_drafts: has_settings,
                backup_created: backup_ok,
            }
        }
    }
}

#[cfg(windows)]
fn acquire_legacy_lock_if_present(
    legacy_dir: &Path,
) -> Result<Option<crate::InstanceGuard>, StartupError> {
    if !legacy_dir.exists() {
        return Ok(None);
    }
    match crate::lock_instance(legacy_dir) {
        Ok(guard) => Ok(Some(guard)),
        Err(err) if err.raw_os_error() == Some(crate::instance_activation::SHARING_VIOLATION) => {
            Err(StartupError::legacy_running(
                "Poprzednia wersja TrackerMaster jest nadal uruchomiona. Zamknij ją przed przeniesieniem danych.",
            ))
        }
        Err(_) => Ok(None),
    }
}

pub fn prepare_startup(paths: &AppDataPaths) -> Result<StartupOutcome, StartupError> {
    if paths.data_dir == paths.legacy_dir {
        return Err(StartupError::fatal(
            "Konfiguracja katalogów danych jest nieprawidłowa (ta sama ścieżka źródłowa i docelowa).",
        ));
    }

    verify_writable_directory(&paths.data_dir)?;

    #[cfg(windows)]
    let _legacy_guard = acquire_legacy_lock_if_present(&paths.legacy_dir)?;

    let staging_dir = paths.data_dir.join(STAGING_DIR);
    let _ = fs::remove_dir_all(&staging_dir);
    let _ = fs::remove_file(paths.data_dir.join(".tracker.sqlite3.migrating"));

    let legacy_has_data = has_user_data(&paths.legacy_dir);
    let target_db = paths.data_dir.join(DB_FILE);
    // Before the target is judged, compared with a snapshot or shown on the conflict screen.
    recover_target_pending_write(&paths.data_dir)?;

    if read_in_progress(&paths.data_dir).is_some() && !target_db.exists() {
        if legacy_has_data {
            migrate_legacy_to_target(paths, "migrated-retry")?;
            return Ok(StartupOutcome::Ready);
        }
    } else if let Some(snapshot_fp) =
        settle_committed_snapshot(&paths.data_dir)?.and_then(|state| state.legacy_fingerprint)
    {
        // Complete only when the legacy profile has not changed since the snapshot. Otherwise it holds data that
        // was never migrated, and the conflict below lets the user choose.
        if capture_legacy_fingerprint(&paths.legacy_dir).ok().as_ref() == Some(&snapshot_fp) {
            // The backups were copied before the database was put in place.
            copy_settings_and_drafts(&paths.legacy_dir, &paths.data_dir)?;
            write_complete(
                &paths.data_dir,
                &MigrationRecord {
                    version: 1,
                    completed_at: Utc::now().to_rfc3339(),
                    resolution: "migrated-recovered".into(),
                    legacy_fingerprint: snapshot_fp,
                },
            )
            .map_err(|_| {
                StartupError::fatal("Nie udało się zapisać potwierdzenia zakończenia migracji.")
            })?;
            clear_in_progress(&paths.data_dir)?;
            return Ok(StartupOutcome::Ready);
        }
    }

    let target_has_data = has_user_data(&paths.data_dir);

    if !legacy_has_data {
        clear_in_progress(&paths.data_dir)?;
        return Ok(StartupOutcome::Ready);
    }
    if !target_has_data {
        migrate_legacy_to_target(paths, "migrated")?;
        return Ok(StartupOutcome::Ready);
    }

    if let Some(record) = read_complete(&paths.data_dir) {
        if let Ok(current_legacy) = capture_legacy_fingerprint(&paths.legacy_dir) {
            if current_legacy == record.legacy_fingerprint {
                clear_in_progress(&paths.data_dir)?;
                return Ok(StartupOutcome::Ready);
            }
        }
    }

    let unreadable =
        |_: io::Error| StartupError::fatal("Nie można odczytać plików jednego z profili danych.");
    let shown_target = capture_database_files(&paths.data_dir).map_err(unreadable)?;
    let shown_legacy = capture_legacy_fingerprint(&paths.legacy_dir).map_err(unreadable)?;

    let backup_dir = paths.data_dir.join("backups");
    let target_stats =
        inspect_and_backup_profile(&paths.data_dir, &backup_dir, &staging_dir, "target");
    let legacy_stats =
        inspect_and_backup_profile(&paths.legacy_dir, &backup_dir, &staging_dir, "legacy");
    let _ = fs::remove_dir_all(&staging_dir);

    let backups_saved = (!target_stats.has_database || target_stats.backup_created)
        && (!legacy_stats.has_database || legacy_stats.backup_created);
    if !backups_saved {
        return Err(StartupError::fatal(
            "Wykryto dane w dwóch lokalizacjach, ale nie udało się zapisać obu kopii bezpieczeństwa. Sprawdź uprawnienia i wolne miejsce na dysku.",
        ));
    }

    Ok(StartupOutcome::Conflict(ConflictContext {
        paths: paths.clone(),
        summary: DataConflictSummary {
            target: target_stats,
            legacy: legacy_stats,
            backups_saved,
        },
        shown_target,
        shown_legacy,
    }))
}

pub fn resolve_conflict_keep_target(ctx: &ConflictContext) -> Result<(), StartupError> {
    verify_writable_directory(&ctx.paths.data_dir)?;
    #[cfg(windows)]
    let _legacy_guard = acquire_legacy_lock_if_present(&ctx.paths.legacy_dir)?;

    // Normally done at startup, before the screen was shown. Before the comparison: if it changes anything now,
    // the target is no longer the one on the screen.
    let recovered_now = recover_target_pending_write(&ctx.paths.data_dir)?;
    // A switch that failed after replacing the database leaves the legacy one here, while the screen still
    // describes the previous one.
    let current_target = capture_database_files(&ctx.paths.data_dir).map_err(|_| {
        StartupError::fatal(
            "Nie można teraz odczytać bazy w nowej lokalizacji. Nic nie zmieniono; spróbuj ponownie za chwilę.",
        )
    })?;
    if current_target != ctx.shown_target {
        // Only a switch leaves the marker. Without one, never advise choosing the legacy profile.
        return Err(StartupError::fatal(if ctx.paths.data_dir.join(IN_PROGRESS_FILE).exists() {
            "Przełączanie na starszy profil już się rozpoczęło i baza w nowej lokalizacji została zmieniona. Wybierz starszy profil ponownie, aby dokończyć. Poprzednia baza jest w katalogu backups (pre-conflict-switch)."
        } else if recovered_now {
            "Baza w nowej lokalizacji miała niedokończony zapis, który został właśnie bezpiecznie wycofany (pliki sprzed tego są w katalogu backups\\pre-recovery-raw-…). Nic nie wybrano; zamknij aplikację i uruchom ją ponownie, aby zobaczyć aktualne dane."
        } else {
            "Baza w nowej lokalizacji zmieniła się po wyświetleniu tego ekranu. Zamknij aplikację i uruchom ją ponownie, aby zobaczyć aktualne dane."
        }));
    }
    let legacy_fp = capture_legacy_fingerprint(&ctx.paths.legacy_dir).map_err(|_| {
        StartupError::fatal("Nie udało się zabezpieczyć stanu starszego profilu.")
    })?;
    // Recording the new state as decided would hide time saved by an older build while the screen was open.
    if legacy_fp != ctx.shown_legacy {
        return Err(StartupError::fatal(
            "Starszy profil zmienił się po wyświetleniu tego ekranu. Zamknij aplikację i uruchom ją ponownie, aby zobaczyć aktualne dane.",
        ));
    }

    let target_db = ctx.paths.data_dir.join(DB_FILE);
    if target_db.exists() {
        storage_safety::preflight_existing(&target_db).map_err(|_| {
            StartupError::fatal(
                "Baza w nowej lokalizacji jest uszkodzona. Wybierz starszy profil lub przywróć kopię z katalogu backups.",
            )
        })?;
    }
    // Normally done at startup; repeated in case the database could not be read at that moment.
    settle_committed_snapshot(&ctx.paths.data_dir)?;

    write_complete(
        &ctx.paths.data_dir,
        &MigrationRecord {
            version: 1,
            completed_at: Utc::now().to_rfc3339(),
            resolution: "conflict-kept-target".into(),
            legacy_fingerprint: legacy_fp,
        },
    )
    .map_err(|_| StartupError::fatal("Nie udało się zapisać wyboru profilu."))?;
    clear_in_progress(&ctx.paths.data_dir)
}

pub fn resolve_conflict_use_legacy(ctx: &ConflictContext) -> Result<(), StartupError> {
    verify_writable_directory(&ctx.paths.data_dir)?;
    #[cfg(windows)]
    let _legacy_guard = acquire_legacy_lock_if_present(&ctx.paths.legacy_dir)?;

    let staging_dir = ctx.paths.data_dir.join(STAGING_DIR);
    let _ = fs::remove_dir_all(&staging_dir);
    let backup_dir = ctx.paths.data_dir.join("backups");
    // Before anything is judged or removed: the companion files go before the database is replaced, and a hot
    // journal removed without its rollback would leave part of an unfinished transaction in the file. A target
    // SQLite cannot recover is replaced only with its raw copy saved, as the user chose the other profile.
    recover_target_pending_write(&ctx.paths.data_dir)?;
    // A retry after a switch that replaced the database: pair it with its journal before the marker changes.
    settle_committed_snapshot(&ctx.paths.data_dir)?;

    // Back up current target database right before replacing it.
    let target_db = ctx.paths.data_dir.join(DB_FILE);
    if target_db.exists() {
        let target_snap = staging_dir.join("target-pre-switch.sqlite3");
        if consolidate_sqlite_readonly(&ctx.paths.data_dir, &staging_dir.join("target"), &target_snap)
            .is_ok()
        {
            publish_verified_backup(&target_snap, &backup_dir, "pre-conflict-switch")?;
        } else {
            let (nanos, seq) = next_stamp();
            let raw_dir = backup_dir.join(format!(
                "pre-conflict-switch-raw-{}-{nanos}-{seq}",
                std::process::id()
            ));
            copy_raw_db_files(&ctx.paths.data_dir, &raw_dir).map_err(|_| {
                StartupError::fatal(
                    "Nie udało się zachować kopii obecnej bazy przed przełączeniem profilu.",
                )
            })?;
        }
    }

    let legacy_fp = capture_legacy_fingerprint(&ctx.paths.legacy_dir)
        .map_err(|_| StartupError::fatal("Nie udało się odczytać starszego profilu danych."))?;
    let suspend_journal = read_suspend_journal(&ctx.paths.legacy_dir)?;
    let legacy_db_exists = ctx.paths.legacy_dir.join(DB_FILE).exists()
        || ctx.paths.legacy_dir.join("tracker.sqlite3-wal").exists()
        || ctx.paths.legacy_dir.join("tracker.sqlite3-journal").exists();

    let mut consolidated_legacy = None;
    let mut snapshot_digest = None;
    if legacy_db_exists {
        let out_db = staging_dir.join("legacy-consolidated.sqlite3");
        consolidate_sqlite_readonly(&ctx.paths.legacy_dir, &staging_dir.join("legacy"), &out_db)?;
        let digest = sha256_file(&out_db).map_err(|_| {
            StartupError::fatal("Nie udało się obliczyć sumy kontrolnej starszej bazy.")
        })?;
        publish_verified_backup(&out_db, &backup_dir, "pre-migration")?;
        consolidated_legacy = Some(out_db);
        snapshot_digest = Some(digest);
    }
    // Everything likely to fail goes before the database is replaced. The staged settings and drafts are not
    // used: copying them proves that they can be read, so finishing the switch later does not get stuck.
    copy_legacy_backups(&ctx.paths.legacy_dir, &ctx.paths.data_dir)?;
    copy_settings_and_drafts(&ctx.paths.legacy_dir, &staging_dir.join("readable"))?;

    write_in_progress(
        &ctx.paths.data_dir,
        &InProgressState {
            started_at: Utc::now().to_rfc3339(),
            target_snapshot_digest: snapshot_digest,
            legacy_fingerprint: Some(legacy_fp.clone()),
            suspend_journal: suspend_journal.clone(),
        },
    )
    .map_err(|_| StartupError::fatal("Nie udało się rozpocząć przełączania profilu."))?;
    interruption_point("switch-started")?;

    if let Some(consolidated) = consolidated_legacy {
        let migrating_db = ctx.paths.data_dir.join(".tracker.sqlite3.migrating");
        let _ = fs::remove_file(&migrating_db);
        copy_file_atomic(&consolidated, &migrating_db).map_err(|_| {
            StartupError::fatal("Nie udało się zapisać wybranej bazy danych.")
        })?;
        if storage_safety::preflight_existing(&migrating_db).is_err() {
            let _ = fs::remove_file(&migrating_db);
            return Err(StartupError::fatal(
                "Wybrana starsza baza danych nie przeszła końcowej weryfikacji spójności.",
            ));
        }
        remove_target_companions(&ctx.paths.data_dir).map_err(|err| {
            let _ = fs::remove_file(&migrating_db);
            err
        })?;
        interruption_point("sidecars-removed")?;
        fs::rename(&migrating_db, &target_db).map_err(|_| {
            let _ = fs::remove_file(&migrating_db);
            StartupError::fatal("Nie udało się podmienić pliku bazy danych.")
        })?;
    } else if target_db.exists() {
        remove_target_companions(&ctx.paths.data_dir)?;
        fs::remove_file(&target_db).map_err(|_| {
            StartupError::fatal("Nie udało się podmienić pliku bazy danych.")
        })?;
    }
    interruption_point("switch-committed")?;
    // Only after the database: an interruption before it was replaced leaves the target with its own suspend
    // journal, drafts and settings; from here on the marker finishes the switch at the next start.
    apply_suspend_journal(&ctx.paths.data_dir, suspend_journal.as_deref())
        .and_then(|()| copy_settings_and_drafts(&ctx.paths.legacy_dir, &ctx.paths.data_dir))
        .map_err(|err| {
            StartupError::fatal(format!(
                "Przełączanie na starszy profil już się rozpoczęło, ale nie zostało dokończone. Wybierz starszy profil ponownie lub uruchom aplikację jeszcze raz. {}",
                err.user_message
            ))
        })?;

    write_complete(
        &ctx.paths.data_dir,
        &MigrationRecord {
            version: 1,
            completed_at: Utc::now().to_rfc3339(),
            resolution: "conflict-used-legacy".into(),
            legacy_fingerprint: legacy_fp,
        },
    )
    .map_err(|_| StartupError::fatal("Nie udało się zapisać zakończenia przełączenia profilu."))?;
    clear_in_progress(&ctx.paths.data_dir)?;
    let _ = fs::remove_dir_all(&staging_dir);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::app_paths::resolve_paths_with;

    struct TempRoot(PathBuf);
    impl TempRoot {
        fn new(label: &str) -> Self {
            let (nanos, seq) = next_stamp();
            let path = std::env::temp_dir().join(format!(
                "tm-mig-{label}-{}-{nanos}-{seq}",
                std::process::id()
            ));
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }
    }
    impl Drop for TempRoot {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn seed_db_with_client(dir: &Path, client_name: &str, wal_mode: bool) {
        fs::create_dir_all(dir).unwrap();
        let db_path = dir.join(DB_FILE);
        let mut db = Connection::open(&db_path).unwrap();
        if wal_mode {
            let mode: String = db
                .pragma_query_value(None, "journal_mode", |r| r.get(0))
                .unwrap();
            if mode.to_lowercase() != "wal" {
                db.pragma_update(None, "journal_mode", "WAL").unwrap();
            }
        }
        crate::initialise(&mut db).unwrap();
        db.execute("INSERT INTO clients(name) VALUES(?1)", [client_name])
            .unwrap();
        if wal_mode {
            // Keep WAL frames dirty without checkpointing into main file before closing/copying.
            let project_id: i64 = {
                db.execute(
                    "INSERT INTO projects(client_id, name) VALUES(last_insert_rowid(), 'ProjWAL')",
                    [],
                )
                .unwrap();
                db.last_insert_rowid()
            };
            let _ = project_id;
            assert!(
                dir.join("tracker.sqlite3-wal").exists()
                    || db
                        .pragma_query_value(None, "journal_mode", |r| r.get::<_, String>(0))
                        .unwrap()
                        .eq_ignore_ascii_case("wal")
            );
        }
    }

    fn count_clients(db_path: &Path) -> i64 {
        let db = Connection::open_with_flags(db_path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        db.query_row("SELECT COUNT(*) FROM clients", [], |r| r.get(0))
            .unwrap()
    }

    fn has_client(db_path: &Path, name: &str) -> bool {
        let db = Connection::open_with_flags(db_path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        db.query_row(
            "SELECT EXISTS(SELECT 1 FROM clients WHERE name=?1)",
            [name],
            |r| r.get(0),
        )
        .unwrap()
    }

    #[test]
    fn clean_install_leaves_legacy_untouched_and_prepares_ready() {
        let root = TempRoot::new("clean");
        let paths = resolve_paths_with(
            &root.0.join("profile"),
            &root.0.join("appdata/pl.tracker.personal.testonly"),
            "pl.tracker.personal.testonly",
        );

        let outcome = prepare_startup(&paths).unwrap();
        assert!(matches!(outcome, StartupOutcome::Ready));
        assert!(paths.data_dir.is_dir());
        assert!(!paths.legacy_dir.exists());
    }

    #[test]
    fn migrates_legacy_wal_database_prefs_and_drafts_preserving_legacy_copy() {
        let root = TempRoot::new("wal");
        let profile = root.0.join("profile-Żółć");
        let legacy = root.0.join("appdata/pl.tracker.personal");
        let paths = resolve_paths_with(&profile, &legacy, "pl.tracker.personal");

        seed_db_with_client(&legacy, "KlientLegacyWAL", true);
        fs::write(legacy.join("shortcut.txt"), "CommandOrControl+Shift+T").unwrap();
        fs::create_dir_all(legacy.join("entry-drafts")).unwrap();
        fs::write(legacy.join("entry-drafts/entry-1.json"), "{}").unwrap();

        let outcome = prepare_startup(&paths).unwrap();
        assert!(matches!(outcome, StartupOutcome::Ready));

        let target_db = paths.data_dir.join(DB_FILE);
        assert!(target_db.is_file());
        assert!(has_client(&target_db, "KlientLegacyWAL"));
        assert_eq!(
            fs::read_to_string(paths.data_dir.join("shortcut.txt")).unwrap(),
            "CommandOrControl+Shift+T"
        );
        assert_eq!(
            fs::read_to_string(paths.data_dir.join("entry-drafts/entry-1.json")).unwrap(),
            "{}"
        );
        assert!(has_pre_migration_backup(&paths.data_dir));
        // Old copy must remain intact until verified removal path exists.
        assert!(legacy.join(DB_FILE).is_file());

        // Subsequent restart sees identical legacy fingerprint and stays Ready without conflict.
        let second = prepare_startup(&paths).unwrap();
        assert!(matches!(second, StartupOutcome::Ready));
    }

    #[test]
    fn interrupted_migration_retries_cleanly_without_losing_legacy() {
        let root = TempRoot::new("retry");
        let profile = root.0.join("profile");
        let legacy = root.0.join("appdata/pl.tracker.personal.testonly");
        let paths = resolve_paths_with(&profile, &legacy, "pl.tracker.personal.testonly");

        seed_db_with_client(&legacy, "KlientRetry", false);
        fs::write(legacy.join("widget-on-top.txt"), "1").unwrap();

        // Simulate partial crash: in-progress marker + partial pref already written, DB not committed.
        fs::create_dir_all(&paths.data_dir).unwrap();
        fs::write(paths.data_dir.join("widget-on-top.txt"), "0").unwrap();
        write_in_progress(
            &paths.data_dir,
            &InProgressState {
                started_at: Utc::now().to_rfc3339(),
                target_snapshot_digest: None,
                legacy_fingerprint: None,
                suspend_journal: None,
            },
        )
        .unwrap();

        let outcome = prepare_startup(&paths).unwrap();
        assert!(matches!(outcome, StartupOutcome::Ready));
        assert!(has_client(&paths.data_dir.join(DB_FILE), "KlientRetry"));
        assert_eq!(
            fs::read_to_string(paths.data_dir.join("widget-on-top.txt")).unwrap(),
            "1"
        );
        assert!(!paths.data_dir.join(IN_PROGRESS_FILE).exists());
        assert!(paths.data_dir.join(COMPLETE_FILE).is_file());
    }

    #[test]
    fn dual_location_triggers_explicit_conflict_backups_both_and_supports_both_resolutions() {
        let root = TempRoot::new("conflict");
        let profile = root.0.join("profile");
        let legacy = root.0.join("appdata/pl.tracker.personal");
        let paths = resolve_paths_with(&profile, &legacy, "pl.tracker.personal");

        seed_db_with_client(&legacy, "OldClient", false);
        seed_db_with_client(&paths.data_dir, "NewClient", false);
        fs::write(legacy.join("shortcut.txt"), "Alt+Shift+1").unwrap();
        fs::write(paths.data_dir.join("shortcut.txt"), "Alt+Shift+2").unwrap();

        let outcome = prepare_startup(&paths).unwrap();
        let ctx = match outcome {
            StartupOutcome::Conflict(ctx) => ctx,
            StartupOutcome::Ready => panic!("Expected dual-location conflict"),
        };
        assert!(ctx.summary.backups_saved);
        assert_eq!(ctx.summary.legacy.health.as_ref().unwrap().clients, 1);
        assert_eq!(ctx.summary.target.health.as_ref().unwrap().clients, 1);

        // Neither live DB was overwritten before explicit choice.
        assert!(has_client(&paths.data_dir.join(DB_FILE), "NewClient"));
        assert!(!has_client(&paths.data_dir.join(DB_FILE), "OldClient"));

        // Resolution 1: keep target -> subsequent restart is Ready without re-prompting.
        resolve_conflict_keep_target(&ctx).unwrap();
        assert!(has_client(&paths.data_dir.join(DB_FILE), "NewClient"));
        assert!(matches!(prepare_startup(&paths).unwrap(), StartupOutcome::Ready));

        // Now simulate legacy modifying later (e.g. downgraded build ran) -> triggers conflict again!
        seed_db_with_client(&legacy, "OldClientSecondWrite", false);
        let ctx2 = match prepare_startup(&paths).unwrap() {
            StartupOutcome::Conflict(ctx) => ctx,
            StartupOutcome::Ready => panic!("Expected conflict after legacy diverged"),
        };
        assert_eq!(ctx2.summary.legacy.health.as_ref().unwrap().clients, 2);

        // Resolution 2: switch to legacy -> safety backup of target saved, legacy wins in target!
        resolve_conflict_use_legacy(&ctx2).unwrap();
        assert!(has_client(&paths.data_dir.join(DB_FILE), "OldClient"));
        assert!(has_client(&paths.data_dir.join(DB_FILE), "OldClientSecondWrite"));
        assert_eq!(count_clients(&paths.data_dir.join(DB_FILE)), 2);
        assert_eq!(
            fs::read_to_string(paths.data_dir.join("shortcut.txt")).unwrap(),
            "Alt+Shift+1"
        );
        assert!(matches!(prepare_startup(&paths).unwrap(), StartupOutcome::Ready));
    }

    #[test]
    fn corrupt_legacy_db_fails_closed_without_creating_empty_target_db() {
        let root = TempRoot::new("corrupt");
        let paths = resolve_paths_with(
            &root.0.join("profile"),
            &root.0.join("appdata/pl.tracker.personal"),
            "pl.tracker.personal",
        );
        fs::create_dir_all(&paths.legacy_dir).unwrap();
        fs::write(paths.legacy_dir.join(DB_FILE), b"not-a-sqlite-file").unwrap();

        assert!(prepare_startup(&paths).is_err());
        assert!(!paths.data_dir.join(DB_FILE).exists());
    }

    #[test]
    fn non_writable_target_fails_closed() {
        let root = TempRoot::new("unwritable");
        let blocker = root.0.join("file-blocker");
        fs::write(&blocker, b"block").unwrap();
        let paths = resolve_paths_with(
            &blocker,
            &root.0.join("appdata/pl.tracker.personal"),
            "pl.tracker.personal",
        );

        assert!(prepare_startup(&paths).is_err());
    }

    #[test]
    fn testonly_and_production_migrations_stay_strictly_isolated() {
        let root = TempRoot::new("isolation");
        let profile = root.0.join("profile");
        let test_paths = resolve_paths_with(
            &profile,
            &root.0.join("appdata/pl.tracker.personal.testonly"),
            "pl.tracker.personal.testonly",
        );
        let prod_paths = resolve_paths_with(
            &profile,
            &root.0.join("appdata/pl.tracker.personal"),
            "pl.tracker.personal",
        );

        seed_db_with_client(&test_paths.legacy_dir, "TestOnlyClient", false);
        assert!(matches!(
            prepare_startup(&test_paths).unwrap(),
            StartupOutcome::Ready
        ));
        assert!(test_paths.data_dir.join(DB_FILE).is_file());
        assert!(!prod_paths.data_dir.exists());
    }

    #[test]
    fn migrates_uncheckpointed_wal_frames_even_while_wal_file_is_still_present() {
        let root = TempRoot::new("dirtywal");
        let paths = resolve_paths_with(
            &root.0.join("profile"),
            &root.0.join("appdata/pl.tracker.personal"),
            "pl.tracker.personal",
        );
        fs::create_dir_all(&paths.legacy_dir).unwrap();
        let legacy_db = paths.legacy_dir.join(DB_FILE);
        let mut db = Connection::open(&legacy_db).unwrap();
        db.pragma_update(None, "journal_mode", "WAL").unwrap();
        db.pragma_update(None, "wal_autocheckpoint", 0).unwrap();
        crate::initialise(&mut db).unwrap();
        // Hold an active WAL read snapshot so closing the writer keeps dirty frames in -wal on disk.
        let _reader = Connection::open_with_flags(&legacy_db, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        _reader.execute_batch("BEGIN; SELECT COUNT(*) FROM clients;").unwrap();
        db.execute("INSERT INTO clients(name) VALUES('DirtyWalClient')", []).unwrap();
        drop(db);
        assert!(paths.legacy_dir.join("tracker.sqlite3-wal").is_file());

        let outcome = prepare_startup(&paths).unwrap();
        assert!(matches!(outcome, StartupOutcome::Ready));
        drop(_reader);
        assert!(has_client(&paths.data_dir.join(DB_FILE), "DirtyWalClient"));
    }

    /// Run `action` so that it stops at the named interruption point, as after a crash.
    fn interrupted_at<T: std::fmt::Debug>(
        point: &'static str,
        action: impl FnOnce() -> Result<T, StartupError>,
    ) {
        INTERRUPT_AT.with(|at| at.set(Some(point)));
        let result = action();
        INTERRUPT_AT.with(|at| at.set(None));
        // Not any error: the point itself must have been reached.
        assert_eq!(result.unwrap_err().user_message, format!("test interruption: {point}"));
    }

    fn production_paths(root: &TempRoot) -> AppDataPaths {
        resolve_paths_with(
            &root.0.join("profile"),
            &root.0.join("appdata/pl.tracker.personal"),
            "pl.tracker.personal",
        )
    }

    fn expect_conflict(paths: &AppDataPaths) -> ConflictContext {
        match prepare_startup(paths).unwrap() {
            StartupOutcome::Conflict(ctx) => ctx,
            StartupOutcome::Ready => panic!("Expected a conflict"),
        }
    }

    fn expect_ready(paths: &AppDataPaths) {
        assert!(matches!(prepare_startup(paths).unwrap(), StartupOutcome::Ready));
        assert!(!paths.data_dir.join(IN_PROGRESS_FILE).exists());
    }

    fn journal(dir: &Path) -> Option<String> {
        fs::read_to_string(dir.join(SUSPEND_JOURNAL_FILE)).ok()
    }

    /// Contents of `name` in every `backups/replaced-*` archive.
    fn archived(data_dir: &Path, name: &str) -> Vec<String> {
        fs::read_dir(data_dir.join("backups"))
            .unwrap()
            .filter_map(|entry| entry.ok())
            .filter(|entry| entry.file_name().to_string_lossy().starts_with("replaced-"))
            .filter_map(|entry| fs::read_to_string(entry.path().join(name)).ok())
            .collect()
    }

    #[test]
    fn interruption_after_the_backup_resumes_instead_of_offering_an_empty_target() {
        let root = TempRoot::new("after-backup");
        let paths = production_paths(&root);
        seed_db_with_client(&paths.legacy_dir, "KlientPrzedPrzerwaniem", false);

        interrupted_at("backup-published", || prepare_startup(&paths));
        assert!(has_pre_migration_backup(&paths.data_dir));
        assert!(!paths.data_dir.join(DB_FILE).exists());

        expect_ready(&paths);
        assert!(has_client(&paths.data_dir.join(DB_FILE), "KlientPrzedPrzerwaniem"));
    }

    #[test]
    fn interruption_after_the_commit_finishes_when_the_legacy_profile_is_unchanged() {
        let root = TempRoot::new("after-commit");
        let paths = production_paths(&root);
        seed_db_with_client(&paths.legacy_dir, "KlientZatwierdzony", false);
        fs::write(paths.legacy_dir.join("shortcut.txt"), "Alt+Shift+1").unwrap();
        fs::write(paths.legacy_dir.join(SUSPEND_JOURNAL_FILE), "1700000000000\n").unwrap();
        fs::create_dir_all(paths.legacy_dir.join("backups")).unwrap();
        fs::write(paths.legacy_dir.join("backups/old.sqlite3"), "kopia").unwrap();

        interrupted_at("database-committed", || prepare_startup(&paths));
        assert!(paths.data_dir.join(DB_FILE).is_file());
        assert!(!paths.data_dir.join(COMPLETE_FILE).exists());

        expect_ready(&paths);
        assert!(has_client(&paths.data_dir.join(DB_FILE), "KlientZatwierdzony"));
        assert_eq!(fs::read_to_string(paths.data_dir.join("shortcut.txt")).unwrap(), "Alt+Shift+1");
        // The sleep that is not yet in SQLite must reach the migrated database.
        assert_eq!(journal(&paths.data_dir).as_deref(), Some("1700000000000\n"));
        // Finishing copies nothing twice.
        assert!(paths.data_dir.join("backups/old.sqlite3").is_file());
        assert!(!paths.data_dir.join("backups/legacy-old.sqlite3").exists());
        assert!(archived(&paths.data_dir, "shortcut.txt").is_empty());
        expect_ready(&paths);
    }

    #[test]
    fn legacy_writes_after_an_interrupted_commit_are_reported_as_a_conflict() {
        let root = TempRoot::new("late-legacy");
        let paths = production_paths(&root);
        seed_db_with_client(&paths.legacy_dir, "KlientPierwszy", false);
        interrupted_at("database-committed", || prepare_startup(&paths));

        // An older build runs before the new one starts again.
        seed_db_with_client(&paths.legacy_dir, "KlientDopisany", false);

        let ctx = expect_conflict(&paths);
        assert_eq!(ctx.summary.target.health.as_ref().unwrap().clients, 1);
        assert_eq!(ctx.summary.legacy.health.as_ref().unwrap().clients, 2);
        // Not answered: asked again, never accepted silently.
        let ctx = expect_conflict(&paths);
        resolve_conflict_use_legacy(&ctx).unwrap();
        assert!(has_client(&paths.data_dir.join(DB_FILE), "KlientDopisany"));
        expect_ready(&paths);
    }

    #[test]
    fn switching_to_legacy_replaces_the_journal_and_settings_and_archives_the_old_ones() {
        let root = TempRoot::new("switch-journal");
        let paths = production_paths(&root);
        seed_db_with_client(&paths.legacy_dir, "Starszy", false);
        seed_db_with_client(&paths.data_dir, "Nowszy", false);
        // The legacy profile has neither file: the journal of the target must not reach the legacy database.
        fs::write(paths.data_dir.join(SUSPEND_JOURNAL_FILE), "1700000000000\n").unwrap();
        fs::write(paths.data_dir.join("report-scope.json"), "{}").unwrap();

        resolve_conflict_use_legacy(&expect_conflict(&paths)).unwrap();

        assert!(has_client(&paths.data_dir.join(DB_FILE), "Starszy"));
        assert_eq!(journal(&paths.data_dir), None);
        assert!(!paths.data_dir.join("report-scope.json").exists());
        assert_eq!(archived(&paths.data_dir, SUSPEND_JOURNAL_FILE), ["1700000000000\n"]);
        assert_eq!(archived(&paths.data_dir, "report-scope.json"), ["{}"]);
        expect_ready(&paths);
    }

    #[test]
    fn switch_interrupted_before_the_commit_keeps_the_target_with_its_own_files() {
        let root = TempRoot::new("switch-before");
        let paths = production_paths(&root);
        seed_db_with_client(&paths.legacy_dir, "Starszy", false);
        seed_db_with_client(&paths.data_dir, "Nowszy", false);
        fs::write(paths.legacy_dir.join(SUSPEND_JOURNAL_FILE), "1600000000000\n").unwrap();
        fs::write(paths.data_dir.join(SUSPEND_JOURNAL_FILE), "1700000000000\n").unwrap();
        fs::create_dir_all(paths.data_dir.join("entry-drafts")).unwrap();
        fs::write(paths.data_dir.join("entry-drafts/entry-1.json"), "nowszy").unwrap();

        let ctx = expect_conflict(&paths);
        interrupted_at("switch-started", || resolve_conflict_use_legacy(&ctx));

        resolve_conflict_keep_target(&expect_conflict(&paths)).unwrap();
        assert!(has_client(&paths.data_dir.join(DB_FILE), "Nowszy"));
        assert_eq!(journal(&paths.data_dir).as_deref(), Some("1700000000000\n"));
        assert_eq!(
            fs::read_to_string(paths.data_dir.join("entry-drafts/entry-1.json")).unwrap(),
            "nowszy"
        );
        expect_ready(&paths);
    }

    #[test]
    fn switch_interrupted_after_the_commit_is_finished_with_the_legacy_files() {
        let root = TempRoot::new("switch-after");
        let paths = production_paths(&root);
        seed_db_with_client(&paths.legacy_dir, "Starszy", false);
        seed_db_with_client(&paths.data_dir, "Nowszy", false);
        fs::write(paths.legacy_dir.join(SUSPEND_JOURNAL_FILE), "1600000000000\n").unwrap();
        fs::write(paths.legacy_dir.join("shortcut.txt"), "Alt+Shift+1").unwrap();
        fs::write(paths.data_dir.join(SUSPEND_JOURNAL_FILE), "1700000000000\n").unwrap();

        let ctx = expect_conflict(&paths);
        interrupted_at("switch-committed", || resolve_conflict_use_legacy(&ctx));
        assert_eq!(journal(&paths.data_dir).as_deref(), Some("1700000000000\n"));

        expect_ready(&paths);
        assert!(has_client(&paths.data_dir.join(DB_FILE), "Starszy"));
        assert_eq!(journal(&paths.data_dir).as_deref(), Some("1600000000000\n"));
        assert_eq!(fs::read_to_string(paths.data_dir.join("shortcut.txt")).unwrap(), "Alt+Shift+1");
        assert_eq!(archived(&paths.data_dir, SUSPEND_JOURNAL_FILE), ["1700000000000\n"]);
    }

    #[test]
    fn keeping_the_target_is_refused_once_a_failed_switch_has_replaced_it() {
        let root = TempRoot::new("switch-failed-keep");
        let paths = production_paths(&root);
        seed_db_with_client(&paths.legacy_dir, "Starszy", false);
        seed_db_with_client(&paths.data_dir, "Nowszy", false);
        fs::write(paths.data_dir.join(SUSPEND_JOURNAL_FILE), "1700000000000\n").unwrap();

        // Same session: the switch failed after replacing the database and the user picks the other button.
        let ctx = expect_conflict(&paths);
        interrupted_at("switch-committed", || resolve_conflict_use_legacy(&ctx));
        let err = resolve_conflict_keep_target(&ctx).unwrap_err();
        assert!(err.user_message.contains("już się rozpoczęło"), "{}", err.user_message);
        assert!(!paths.data_dir.join(COMPLETE_FILE).exists());

        // The switch can be finished from the same screen, and the replaced database is still there.
        resolve_conflict_use_legacy(&ctx).unwrap();
        assert!(has_client(&paths.data_dir.join(DB_FILE), "Starszy"));
        let replaced = fs::read_dir(paths.data_dir.join("backups"))
            .unwrap()
            .filter_map(|entry| entry.ok())
            .filter(|entry| entry.file_name().to_string_lossy().starts_with("pre-conflict-switch-"))
            .any(|entry| has_client(&entry.path(), "Nowszy"));
        assert!(replaced);
        assert_eq!(journal(&paths.data_dir), None);
        assert_eq!(archived(&paths.data_dir, SUSPEND_JOURNAL_FILE), ["1700000000000\n"]);
        expect_ready(&paths);
    }

    #[test]
    fn keeping_the_target_is_refused_after_a_switch_to_a_profile_without_a_database() {
        let root = TempRoot::new("switch-no-db");
        let paths = production_paths(&root);
        fs::create_dir_all(&paths.legacy_dir).unwrap();
        fs::write(paths.legacy_dir.join("shortcut.txt"), "Alt+Shift+1").unwrap();
        seed_db_with_client(&paths.data_dir, "Nowszy", false);

        let ctx = expect_conflict(&paths);
        interrupted_at("switch-committed", || resolve_conflict_use_legacy(&ctx));
        assert!(!paths.data_dir.join(DB_FILE).exists());
        // Accepting it would open a new, empty database under the name of the one with the user's time.
        assert!(resolve_conflict_keep_target(&ctx).is_err());
        assert!(!paths.data_dir.join(COMPLETE_FILE).exists());
    }

    #[test]
    fn legacy_writes_while_the_conflict_screen_is_open_are_shown_before_a_choice_is_accepted() {
        let root = TempRoot::new("late-choice");
        let paths = production_paths(&root);
        seed_db_with_client(&paths.legacy_dir, "Starszy", false);
        seed_db_with_client(&paths.data_dir, "Nowszy", false);

        let ctx = expect_conflict(&paths);
        seed_db_with_client(&paths.legacy_dir, "DopisanyPrzyEkranie", false);
        let err = resolve_conflict_keep_target(&ctx).unwrap_err();
        assert!(err.user_message.contains("Starszy profil zmienił się"), "{}", err.user_message);

        let ctx = expect_conflict(&paths);
        assert_eq!(ctx.summary.legacy.health.as_ref().unwrap().clients, 2);
        resolve_conflict_keep_target(&ctx).unwrap();
        assert!(has_client(&paths.data_dir.join(DB_FILE), "Nowszy"));
        expect_ready(&paths);
    }

    #[test]
    fn a_target_changed_without_a_switch_is_not_described_as_a_started_switch() {
        let root = TempRoot::new("target-changed");
        let paths = production_paths(&root);
        seed_db_with_client(&paths.legacy_dir, "Starszy", false);
        seed_db_with_client(&paths.data_dir, "Nowszy", false);

        let ctx = expect_conflict(&paths);
        seed_db_with_client(&paths.data_dir, "Dopisany", false);
        let err = resolve_conflict_keep_target(&ctx).unwrap_err();
        assert!(err.user_message.contains("uruchom ją ponownie"), "{}", err.user_message);
        assert!(!err.user_message.contains("Wybierz starszy profil"), "{}", err.user_message);

        resolve_conflict_keep_target(&expect_conflict(&paths)).unwrap();
        assert!(has_client(&paths.data_dir.join(DB_FILE), "Dopisany"));
        expect_ready(&paths);
    }

    #[cfg(windows)]
    #[test]
    fn a_target_locked_for_a_moment_is_reported_as_unreadable_and_can_be_kept_later() {
        use std::os::windows::fs::OpenOptionsExt;
        let root = TempRoot::new("target-locked");
        let paths = production_paths(&root);
        seed_db_with_client(&paths.legacy_dir, "Starszy", false);
        seed_db_with_client(&paths.data_dir, "Nowszy", false);

        let ctx = expect_conflict(&paths);
        let lock = OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(paths.data_dir.join(DB_FILE))
            .unwrap();
        let err = resolve_conflict_keep_target(&ctx).unwrap_err();
        assert!(err.user_message.contains("spróbuj ponownie"), "{}", err.user_message);
        drop(lock);
        resolve_conflict_keep_target(&ctx).unwrap();
        assert!(has_client(&paths.data_dir.join(DB_FILE), "Nowszy"));
        expect_ready(&paths);
    }

    /// A real copy error, not an interruption point: the file is open without sharing.
    #[cfg(windows)]
    #[test]
    fn unreadable_legacy_files_stop_the_switch_before_the_database_is_replaced() {
        use std::os::windows::fs::OpenOptionsExt;
        for file in ["backups/old.sqlite3", "entry-drafts/entry-1.json", "shortcut.txt"] {
            let root = TempRoot::new("switch-unreadable");
            let paths = production_paths(&root);
            seed_db_with_client(&paths.legacy_dir, "Starszy", false);
            seed_db_with_client(&paths.data_dir, "Nowszy", false);
            let held = paths.legacy_dir.join(file);
            fs::create_dir_all(held.parent().unwrap()).unwrap();
            fs::write(&held, "{}").unwrap();

            let ctx = expect_conflict(&paths);
            let lock = OpenOptions::new().read(true).share_mode(0).open(&held).unwrap();
            assert!(resolve_conflict_use_legacy(&ctx).is_err(), "{file}");
            assert!(has_client(&paths.data_dir.join(DB_FILE), "Nowszy"), "{file}");
            // The other choice still works, and so does the next start.
            resolve_conflict_keep_target(&ctx).unwrap();
            drop(lock);
            assert!(has_client(&paths.data_dir.join(DB_FILE), "Nowszy"), "{file}");
            expect_ready(&paths);
        }
    }

    /// Every file of the legacy profile with its contents, except the instance lock the startup opens there.
    fn legacy_files(dir: &Path) -> Vec<(PathBuf, Vec<u8>)> {
        let mut out = Vec::new();
        let mut pending = vec![dir.to_path_buf()];
        while let Some(current) = pending.pop() {
            for entry in fs::read_dir(&current).unwrap().filter_map(|e| e.ok()) {
                let path = entry.path();
                if path.is_dir() {
                    pending.push(path);
                } else if entry.file_name() != "instance.lock" {
                    out.push((path.clone(), fs::read(&path).unwrap()));
                }
            }
        }
        out.sort();
        out
    }

    fn hot_journal_conflict(label: &str) -> (TempRoot, AppDataPaths, Vec<(PathBuf, Vec<u8>)>) {
        let root = TempRoot::new(label);
        let paths = production_paths(&root);
        seed_db_with_client(&paths.legacy_dir, "Starszy", false);
        fs::create_dir_all(&paths.data_dir).unwrap();
        storage_safety::hot_journal_fixture::write(&paths.data_dir);
        let legacy = legacy_files(&paths.legacy_dir);
        (root, paths, legacy)
    }

    fn assert_committed_state_only(db: &Path) {
        use storage_safety::hot_journal_fixture::{count, COMMITTED, ROWS, UNCOMMITTED};
        assert_eq!(count(db, UNCOMMITTED), 0, "part of an unfinished transaction is in {}", db.display());
        assert_eq!(count(db, COMMITTED), ROWS);
    }

    /// Power loss during a write in the new location. The database is good: SQLite rolls the journal back.
    #[test]
    fn a_target_with_a_hot_journal_can_be_kept_from_the_conflict_screen() {
        let (_root, paths, legacy_before) = hot_journal_conflict("hot-keep");

        let ctx = expect_conflict(&paths);
        assert!(ctx.summary.target.valid);
        resolve_conflict_keep_target(&ctx).unwrap();

        let target_db = paths.data_dir.join(DB_FILE);
        assert_committed_state_only(&target_db);
        assert!(storage_safety::hot_journal_fixture::raw_copy_has_journal(&paths.data_dir.join("backups")));
        expect_ready(&paths);
        assert_committed_state_only(&target_db);
        assert_eq!(legacy_files(&paths.legacy_dir), legacy_before);
    }

    /// Without its journal the database holds part of a transaction and integrity_check still says ok, so it must
    /// be rolled back before its companion files can go.
    #[test]
    fn a_switch_interrupted_after_removing_the_companion_files_leaves_the_target_consistent() {
        let (_root, paths, legacy_before) = hot_journal_conflict("hot-switch");

        let ctx = expect_conflict(&paths);
        interrupted_at("sidecars-removed", || resolve_conflict_use_legacy(&ctx));
        let target_db = paths.data_dir.join(DB_FILE);
        assert!(!paths.data_dir.join("tracker.sqlite3-journal").exists());
        assert_committed_state_only(&target_db);

        // The next start asks again, and the target the user had can still be kept.
        resolve_conflict_keep_target(&expect_conflict(&paths)).unwrap();
        assert_committed_state_only(&target_db);
        expect_ready(&paths);
        assert_eq!(legacy_files(&paths.legacy_dir), legacy_before);
    }

    /// Keeping the target must lead to a database the application then opens, also with a journal SQLite does not
    /// roll back (zero-filled by a power loss).
    #[test]
    fn a_target_with_a_zero_filled_journal_can_be_kept_and_opened() {
        let root = TempRoot::new("zero-journal-keep");
        let paths = production_paths(&root);
        seed_db_with_client(&paths.legacy_dir, "Starszy", false);
        fs::create_dir_all(&paths.data_dir).unwrap();
        storage_safety::hot_journal_fixture::write_zero_filled_journal(&paths.data_dir);
        let legacy_before = legacy_files(&paths.legacy_dir);

        let ctx = expect_conflict(&paths);
        assert!(ctx.summary.target.valid);
        resolve_conflict_keep_target(&ctx).unwrap();
        drop(crate::open_tracker_database(&paths.data_dir).unwrap());
        expect_ready(&paths);
        drop(crate::open_tracker_database(&paths.data_dir).unwrap());

        let target_db = paths.data_dir.join(DB_FILE);
        use storage_safety::hot_journal_fixture::{count, raw_copies, COMMITTED};
        assert_eq!(count(&target_db, COMMITTED), 50);
        assert_eq!(raw_copies(&paths.data_dir.join("backups")).len(), 1);
        assert_eq!(legacy_files(&paths.legacy_dir), legacy_before);
    }

    /// A WAL left by another database next to the rollback-mode target is set aside, never replayed into it.
    #[test]
    fn a_stale_wal_next_to_the_target_is_not_replayed_into_it() {
        let root = TempRoot::new("stale-wal-keep");
        let paths = production_paths(&root);
        seed_db_with_client(&paths.legacy_dir, "Starszy", false);
        fs::create_dir_all(&paths.data_dir).unwrap();
        storage_safety::hot_journal_fixture::write_stale_wal(&paths.data_dir);

        resolve_conflict_keep_target(&expect_conflict(&paths)).unwrap();
        drop(crate::open_tracker_database(&paths.data_dir).unwrap());
        expect_ready(&paths);

        let target_db = paths.data_dir.join(DB_FILE);
        use storage_safety::hot_journal_fixture::{count, raw_copies};
        assert_eq!(count(&target_db, "Wlasny"), 50);
        assert_eq!(count(&target_db, "Obcy"), 0);
        assert!(!paths.data_dir.join("tracker.sqlite3-wal").exists());
        assert_eq!(raw_copies(&paths.data_dir.join("backups")).len(), 1);
    }

    /// The foreign WAL cannot be set aside at startup (held open without delete sharing by another program): the
    /// conflict screen snapshot and its backup are made without it, and the application does not open the target.
    /// Once it can be set aside, keeping the target is refused once with the reason, then works.
    #[cfg(windows)]
    #[test]
    fn a_foreign_wal_that_cannot_be_set_aside_stays_out_of_the_conflict_snapshot() {
        use std::os::windows::fs::OpenOptionsExt;
        use storage_safety::hot_journal_fixture::count;
        const FILE_SHARE_READ: u32 = 1;
        let root = TempRoot::new("stale-wal-held");
        let paths = production_paths(&root);
        seed_db_with_client(&paths.legacy_dir, "Starszy", false);
        fs::create_dir_all(&paths.data_dir).unwrap();
        storage_safety::hot_journal_fixture::write_stale_wal(&paths.data_dir);
        let wal = paths.data_dir.join("tracker.sqlite3-wal");

        let lock = OpenOptions::new().read(true).share_mode(FILE_SHARE_READ).open(&wal).unwrap();
        let ctx = expect_conflict(&paths);
        assert!(wal.is_file());
        let snapshot = fs::read_dir(paths.data_dir.join("backups"))
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.path())
            .find(|p| {
                let name = p.file_name().unwrap().to_string_lossy().into_owned();
                name.starts_with("conflict-target-") && name.ends_with(".sqlite3") && p.is_file()
            })
            .expect("conflict backup of the target");
        assert_eq!(count(&snapshot, "Wlasny"), 50);
        assert_eq!(count(&snapshot, "Obcy"), 0);
        assert!(crate::open_tracker_database(&paths.data_dir).is_err());
        drop(lock);

        let err = resolve_conflict_keep_target(&ctx).unwrap_err();
        assert!(err.user_message.contains("niedokończony zapis"), "{}", err.user_message);
        assert!(!paths.data_dir.join(COMPLETE_FILE).exists());

        resolve_conflict_keep_target(&expect_conflict(&paths)).unwrap();
        drop(crate::open_tracker_database(&paths.data_dir).unwrap());
        let target_db = paths.data_dir.join(DB_FILE);
        assert_eq!(count(&target_db, "Wlasny"), 50);
        assert_eq!(count(&target_db, "Obcy"), 0);
        expect_ready(&paths);
    }

    /// A real removal error: the file stays readable, so the backups succeed, but it cannot be deleted.
    #[cfg(windows)]
    #[test]
    fn a_companion_file_that_cannot_be_removed_stops_the_switch_before_the_database_is_replaced() {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_SHARE_READ: u32 = 1;
        let root = TempRoot::new("switch-sidecar-held");
        let paths = production_paths(&root);
        seed_db_with_client(&paths.legacy_dir, "Starszy", false);
        seed_db_with_client(&paths.data_dir, "Nowszy", false);
        let shm = paths.data_dir.join("tracker.sqlite3-shm");
        fs::write(&shm, b"").unwrap();

        let ctx = expect_conflict(&paths);
        let lock = OpenOptions::new().read(true).share_mode(FILE_SHARE_READ).open(&shm).unwrap();
        assert!(resolve_conflict_use_legacy(&ctx).is_err());
        let target_db = paths.data_dir.join(DB_FILE);
        assert!(has_client(&target_db, "Nowszy"));
        assert!(!has_client(&target_db, "Starszy"));
        drop(lock);

        resolve_conflict_use_legacy(&ctx).unwrap();
        assert!(has_client(&target_db, "Starszy"));
        expect_ready(&paths);
    }

    #[cfg(windows)]
    #[test]
    fn refuses_migration_while_legacy_instance_lock_is_held() {
        let root = TempRoot::new("legacylock");
        let paths = resolve_paths_with(
            &root.0.join("profile"),
            &root.0.join("appdata/pl.tracker.personal.testonly"),
            "pl.tracker.personal.testonly",
        );
        seed_db_with_client(&paths.legacy_dir, "LockedClient", false);
        let _active_legacy = crate::lock_instance(&paths.legacy_dir).unwrap();

        let err = prepare_startup(&paths).unwrap_err();
        assert!(err.legacy_running);
        assert!(!paths.data_dir.join(DB_FILE).exists());
    }
}
