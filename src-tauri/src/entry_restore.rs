// BL-03 (owner decision 06.12.2026, replacing the D12-A rule "no undelete"): a deleted entry can be
// restored under its own id. The deletion is not erased: every restore keeps the deletion time it
// undid in entry_restorations, so the entry's history shows "deleted … restored …". A restore never
// creates time out of nothing: the entry gets back exactly its own range, and it is refused when that
// range now overlaps another entry (D10) or the entry was restored or changed elsewhere.
use rusqlite::{params, Connection, OptionalExtension, Result, TransactionBehavior};
use serde::Serialize;

pub const SCHEMA_VERSION: i64 = 16;

const SCHEMA: &str = "CREATE TABLE entry_restorations (id INTEGER PRIMARY KEY, entry_id INTEGER NOT NULL REFERENCES time_entries(id), deleted_at TEXT NOT NULL, restored_at TEXT NOT NULL); CREATE INDEX entry_restorations_entry ON entry_restorations(entry_id);";

/// v15 → v16 in one transaction; the caller has already made and verified a backup.
pub fn migrate(db: &mut Connection) -> Result<()> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let version: i64 = tx.pragma_query_value(None, "user_version", |r| r.get(0))?;
    let foreign_keys: i64 = tx.pragma_query_value(None, "foreign_keys", |r| r.get(0))?;
    if version != SCHEMA_VERSION - 1 || foreign_keys != 1 { return Err(rusqlite::Error::InvalidQuery); }
    let exists: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name='entry_restorations')", [], |r| r.get(0))?;
    if exists { return Err(rusqlite::Error::InvalidQuery); }
    tx.execute_batch(SCHEMA)?;
    validate_schema(&tx)?;
    tx.pragma_update(None, "user_version", SCHEMA_VERSION)?;
    tx.commit()
}

/// From v16 the table must exist with its columns, key and reference; older files have none.
pub fn validate(db: &Connection) -> Result<()> {
    let version: i64 = db.pragma_query_value(None, "user_version", |r| r.get(0))?;
    if version < SCHEMA_VERSION { return Ok(()); }
    validate_schema(db)
}

fn validate_schema(db: &Connection) -> Result<()> {
    db.prepare("SELECT id,entry_id,deleted_at,restored_at FROM entry_restorations LIMIT 0")?;
    let ok: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_foreign_key_list('entry_restorations') WHERE \"from\"='entry_id' AND \"table\"='time_entries' AND \"to\"='id') \
         AND (SELECT COUNT(*) FROM pragma_table_info('entry_restorations') WHERE name IN ('entry_id','deleted_at','restored_at') AND \"notnull\"=1)=3 \
         AND EXISTS(SELECT 1 FROM pragma_table_info('entry_restorations') WHERE name='id' AND pk=1) \
         AND (SELECT COUNT(*) FROM pragma_table_info('entry_restorations'))=4",
        [], |r| r.get(0))?;
    if !ok { return Err(rusqlite::Error::InvalidQuery); }
    Ok(())
}

#[derive(Serialize, Debug, PartialEq)]
pub struct Restoration { pub id: i64, pub deleted_at: String, pub restored_at: String }

/// Restores one deleted, completed entry. `expected_deleted_at` is the deletion the user saw in the list:
/// if the entry was restored (and maybe deleted again) in another window, nothing changes.
/// `ensure_no_overlap` is the same check every other write uses (D10).
pub fn restore(db: &mut Connection, entry_id: i64, expected_deleted_at: &str, restored_at: &str,
               ensure_no_overlap: impl Fn(&Connection, &str, &str, i64) -> std::result::Result<(), String>) -> std::result::Result<(), String> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate).map_err(write_error)?;
    let row: Option<(String, Option<String>, String)> = tx.query_row(
        "SELECT e.started_at,e.ended_at,d.deleted_at FROM entry_deletions d JOIN time_entries e ON e.id=d.entry_id WHERE d.entry_id=?1",
        [entry_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).optional().map_err(write_error)?;
    let (start, end, deleted_at) = row.ok_or("Ten wpis nie jest już usunięty. Odśwież listę usuniętych wpisów.")?;
    if deleted_at != expected_deleted_at { return Err("Lista usuniętych wpisów zmieniła się w innym oknie. Odśwież ją przed przywróceniem.".into()); }
    let end = end.ok_or("Nie można przywrócić niezakończonego wpisu.")?;
    ensure_no_overlap(&*tx, &start, &end, entry_id)?;
    tx.execute("INSERT INTO entry_restorations(entry_id,deleted_at,restored_at) VALUES(?1,?2,?3)", params![entry_id, deleted_at, restored_at]).map_err(write_error)?;
    tx.execute("DELETE FROM entry_deletions WHERE entry_id=?1", [entry_id]).map_err(write_error)?;
    tx.commit().map_err(write_error)
}

pub fn restorations(db: &Connection, entry_id: i64) -> Result<Vec<Restoration>> {
    let mut stmt = db.prepare("SELECT id,deleted_at,restored_at FROM entry_restorations WHERE entry_id=?1 ORDER BY id DESC")?;
    let rows = stmt.query_map([entry_id], |r| Ok(Restoration { id: r.get(0)?, deleted_at: r.get(1)?, restored_at: r.get(2)? }))?;
    rows.collect()
}

fn write_error(_: rusqlite::Error) -> String { "Nie udało się przywrócić wpisu. Dane pozostały bez zmian.".into() }

#[cfg(test)]
mod tests {
    use super::*;

    fn db() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("PRAGMA foreign_keys=ON;
            CREATE TABLE time_entries (id INTEGER PRIMARY KEY, started_at TEXT NOT NULL, ended_at TEXT);
            CREATE TABLE entry_deletions (entry_id INTEGER PRIMARY KEY REFERENCES time_entries(id), deleted_at TEXT NOT NULL);
            INSERT INTO time_entries VALUES(1,'2026-12-01T09:00:00Z','2026-12-01T10:00:00Z');
            INSERT INTO entry_deletions VALUES(1,'2026-12-02T08:00:00Z');").unwrap();
        db.pragma_update(None, "user_version", SCHEMA_VERSION - 1).unwrap();
        db
    }
    fn no_overlap(_: &Connection, _: &str, _: &str, _: i64) -> std::result::Result<(), String> { Ok(()) }
    fn deleted(db: &Connection) -> i64 { db.query_row("SELECT COUNT(*) FROM entry_deletions", [], |r| r.get(0)).unwrap() }

    #[test]
    fn migration_adds_the_table_once_and_validates() {
        let mut db = db();
        validate(&db).unwrap();
        migrate(&mut db).unwrap();
        assert_eq!(db.pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0)).unwrap(), SCHEMA_VERSION);
        validate(&db).unwrap();
        assert!(migrate(&mut db).is_err(), "a second run is refused, not repeated");
    }

    #[test]
    fn migration_refuses_a_preexisting_table_and_validation_refuses_a_damaged_one() {
        let mut db = db();
        db.execute_batch("CREATE TABLE entry_restorations (id INTEGER PRIMARY KEY);").unwrap();
        assert!(migrate(&mut db).is_err());
        assert_eq!(db.pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0)).unwrap(), SCHEMA_VERSION - 1, "nothing committed");
        db.pragma_update(None, "user_version", SCHEMA_VERSION).unwrap();
        assert!(validate(&db).is_err());
    }

    #[test]
    fn restore_brings_back_the_entry_and_keeps_the_deletion_it_undid() {
        let mut db = db();
        migrate(&mut db).unwrap();
        restore(&mut db, 1, "2026-12-02T08:00:00Z", "2026-12-03T08:00:00Z", no_overlap).unwrap();
        assert_eq!(deleted(&db), 0);
        assert_eq!(restorations(&db, 1).unwrap(), vec![Restoration { id: 1, deleted_at: "2026-12-02T08:00:00Z".into(), restored_at: "2026-12-03T08:00:00Z".into() }]);
        let range: (String, String) = db.query_row("SELECT started_at,ended_at FROM time_entries WHERE id=1", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
        assert_eq!(range, ("2026-12-01T09:00:00Z".into(), "2026-12-01T10:00:00Z".into()), "the range is not touched");
        // Deleted again and restored again: both cycles stay in the history.
        db.execute("INSERT INTO entry_deletions VALUES(1,'2026-12-04T08:00:00Z')", []).unwrap();
        restore(&mut db, 1, "2026-12-04T08:00:00Z", "2026-12-05T08:00:00Z", no_overlap).unwrap();
        assert_eq!(restorations(&db, 1).unwrap().len(), 2);
    }

    #[test]
    fn restore_refuses_stale_lists_overlaps_and_entries_that_are_not_deleted() {
        let mut db = db();
        migrate(&mut db).unwrap();
        assert!(restore(&mut db, 1, "2026-12-01T00:00:00Z", "2026-12-03T08:00:00Z", no_overlap).unwrap_err().contains("zmieniła się"));
        let overlap = |_: &Connection, _: &str, _: &str, _: i64| -> std::result::Result<(), String> { Err("Ten czas nakłada się na istniejący pomiar. Popraw godziny przed zapisaniem.".into()) };
        assert!(restore(&mut db, 1, "2026-12-02T08:00:00Z", "2026-12-03T08:00:00Z", overlap).unwrap_err().contains("nakłada"));
        assert!(restore(&mut db, 2, "2026-12-02T08:00:00Z", "2026-12-03T08:00:00Z", no_overlap).unwrap_err().contains("nie jest już usunięty"));
        assert_eq!((deleted(&db), restorations(&db, 1).unwrap().len()), (1, 0), "refusals change nothing");
        restore(&mut db, 1, "2026-12-02T08:00:00Z", "2026-12-03T08:00:00Z", no_overlap).unwrap();
        assert!(restore(&mut db, 1, "2026-12-02T08:00:00Z", "2026-12-03T08:01:00Z", no_overlap).unwrap_err().contains("nie jest już usunięty"), "a double click restores once");
        assert_eq!(restorations(&db, 1).unwrap().len(), 1);
    }

    #[test]
    fn a_failed_write_rolls_back_the_whole_restore() {
        let mut db = db();
        migrate(&mut db).unwrap();
        db.execute_batch("CREATE TRIGGER reject_undelete BEFORE DELETE ON entry_deletions BEGIN SELECT RAISE(ABORT,'test'); END;").unwrap();
        assert!(restore(&mut db, 1, "2026-12-02T08:00:00Z", "2026-12-03T08:00:00Z", no_overlap).unwrap_err().contains("bez zmian"));
        assert_eq!((deleted(&db), restorations(&db, 1).unwrap().len()), (1, 0));
    }
}
