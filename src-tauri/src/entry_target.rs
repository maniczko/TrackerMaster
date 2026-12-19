// BL-02 (owner decision 06.12.2026): the project and task of a completed entry can be corrected, but only
// within the entry's own client. The time of the entry is not touched: the same seconds move from one
// project (or task) to another, so nothing is lost and nothing is counted twice. Every change keeps its
// before and after in entry_target_revisions, like the time, description and billing revisions.
// The change runs inside the caller's correction transaction (apply_entry_draft), so a retry with the same
// draft revision returns the earlier result instead of changing the entry a second time.
use rusqlite::{params, Connection, OptionalExtension, Result, TransactionBehavior};
use serde::Serialize;

pub const SCHEMA_VERSION: i64 = crate::entry_restore::SCHEMA_VERSION + 1;

const SCHEMA: &str = "CREATE TABLE entry_target_revisions (id INTEGER PRIMARY KEY, entry_id INTEGER NOT NULL REFERENCES time_entries(id), changed_at TEXT NOT NULL, before_project_id INTEGER NOT NULL REFERENCES projects(id), before_task_id INTEGER REFERENCES tasks(id), after_project_id INTEGER NOT NULL REFERENCES projects(id), after_task_id INTEGER REFERENCES tasks(id), CHECK(before_project_id IS NOT after_project_id OR before_task_id IS NOT after_task_id)); CREATE INDEX entry_target_revisions_entry ON entry_target_revisions(entry_id,id);";

/// One version up in one transaction; the caller has already made and verified a backup.
pub fn migrate(db: &mut Connection) -> Result<()> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let version: i64 = tx.pragma_query_value(None, "user_version", |r| r.get(0))?;
    let foreign_keys: i64 = tx.pragma_query_value(None, "foreign_keys", |r| r.get(0))?;
    if version != SCHEMA_VERSION - 1 || foreign_keys != 1 { return Err(rusqlite::Error::InvalidQuery); }
    let exists: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name='entry_target_revisions')", [], |r| r.get(0))?;
    if exists { return Err(rusqlite::Error::InvalidQuery); }
    tx.execute_batch(SCHEMA)?;
    validate_schema(&tx)?;
    tx.pragma_update(None, "user_version", SCHEMA_VERSION)?;
    tx.commit()
}

/// From this version on the table must exist with its columns and references; older files have none.
pub fn validate(db: &Connection) -> Result<()> {
    let version: i64 = db.pragma_query_value(None, "user_version", |r| r.get(0))?;
    if version < SCHEMA_VERSION { return Ok(()); }
    validate_schema(db)
}

fn validate_schema(db: &Connection) -> Result<()> {
    db.prepare("SELECT id,entry_id,changed_at,before_project_id,before_task_id,after_project_id,after_task_id FROM entry_target_revisions LIMIT 0")?;
    let ok: bool = db.query_row(
        "SELECT (SELECT COUNT(*) FROM pragma_foreign_key_list('entry_target_revisions') WHERE (\"from\",\"table\",\"to\") IN (VALUES('entry_id','time_entries','id'),('before_project_id','projects','id'),('before_task_id','tasks','id'),('after_project_id','projects','id'),('after_task_id','tasks','id')))=5 \
         AND (SELECT COUNT(*) FROM pragma_table_info('entry_target_revisions') WHERE name IN ('entry_id','changed_at','before_project_id','after_project_id') AND \"notnull\"=1)=4 \
         AND (SELECT COUNT(*) FROM pragma_table_info('entry_target_revisions') WHERE name IN ('before_task_id','after_task_id') AND \"notnull\"=0)=2 \
         AND EXISTS(SELECT 1 FROM pragma_table_info('entry_target_revisions') WHERE name='id' AND pk=1) \
         AND (SELECT COUNT(*) FROM pragma_table_info('entry_target_revisions'))=7",
        [], |r| r.get(0))?;
    if !ok { return Err(rusqlite::Error::InvalidQuery); }
    Ok(())
}

#[derive(Serialize, Debug, PartialEq)]
pub struct TargetRevision {
    pub id: i64,
    pub changed_at: String,
    pub before_project_id: i64,
    pub before_task_id: Option<i64>,
    pub after_project_id: i64,
    pub after_task_id: Option<i64>,
}

/// Moves one completed entry to another project and/or task of the same client, on the caller's write
/// transaction. `expected_*` is the project and task the user saw; if the entry changed in the meantime
/// nothing is written. The target project, its client and the task must not be archived and the task must
/// belong to the project (the same rules as starting a timer). Returns whether anything changed.
pub fn change(db: &Connection, entry_id: i64, expected_project_id: i64, expected_task_id: Option<i64>,
              project_id: i64, task_id: Option<i64>, changed_at: &str) -> std::result::Result<bool, String> {
    if db.is_autocommit() { return Err("Zmiana projektu wymaga transakcji zapisu.".into()); }
    let current: Option<(i64, Option<i64>, i64)> = db.query_row(
        "SELECT e.project_id,e.task_id,p.client_id FROM time_entries e JOIN projects p ON p.id=e.project_id \
         WHERE e.id=?1 AND e.ended_at IS NOT NULL AND NOT EXISTS(SELECT 1 FROM entry_deletions d WHERE d.entry_id=e.id)",
        [entry_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).optional().map_err(write_error)?;
    let (current_project, current_task, client_id) = current.ok_or("Nie znaleziono zakończonego wpisu.")?;
    if current_project != expected_project_id || current_task != expected_task_id {
        return Err("Projekt lub zadanie wpisu zmieniło się w innym oknie. Odśwież dane.".into());
    }
    if current_project == project_id && current_task == task_id { return Ok(false); }
    let target_client: Option<i64> = db.query_row("SELECT client_id FROM projects WHERE id=?1", [project_id], |r| r.get(0)).optional().map_err(write_error)?;
    if target_client != Some(client_id) {
        return Err("Projekt wpisu można zmienić tylko na projekt tego samego klienta.".into());
    }
    crate::optional_task_migration::target_billing(db, project_id, task_id)?;
    db.execute("INSERT INTO entry_target_revisions(entry_id,changed_at,before_project_id,before_task_id,after_project_id,after_task_id) VALUES(?1,?2,?3,?4,?5,?6)",
        params![entry_id, changed_at, current_project, current_task, project_id, task_id]).map_err(write_error)?;
    db.execute("UPDATE time_entries SET project_id=?1,task_id=?2 WHERE id=?3", params![project_id, task_id, entry_id]).map_err(write_error)?;
    Ok(true)
}

pub fn revisions(db: &Connection, entry_id: i64) -> Result<Vec<TargetRevision>> {
    let mut stmt = db.prepare("SELECT id,changed_at,before_project_id,before_task_id,after_project_id,after_task_id FROM entry_target_revisions WHERE entry_id=?1 ORDER BY id DESC")?;
    let rows = stmt.query_map([entry_id], |r| Ok(TargetRevision {
        id: r.get(0)?, changed_at: r.get(1)?, before_project_id: r.get(2)?, before_task_id: r.get(3)?, after_project_id: r.get(4)?, after_task_id: r.get(5)?,
    }))?;
    rows.collect()
}

fn write_error(_: rusqlite::Error) -> String { "Nie udało się zmienić projektu wpisu. Dane pozostały bez zmian.".into() }

#[cfg(test)]
mod tests {
    use super::*;

    // Client 1: projects 1 and 2 (task 21 in project 2, task 22 archived), archived project 3.
    // Client 2: project 4. Entry 1 (completed) and entry 2 (running) in project 1.
    fn db() -> Connection {
        let mut db = Connection::open_in_memory().unwrap();
        crate::initialise(&mut db).unwrap();
        db.execute_batch(
            "INSERT INTO clients(id,name) VALUES(1,'A'),(2,'B');
             INSERT INTO projects(id,client_id,name) VALUES(1,1,'P1'),(2,1,'P2'),(4,2,'P4');
             INSERT INTO projects(id,client_id,name,archived) VALUES(3,1,'P3',1);
             INSERT INTO tasks(id,project_id,name) VALUES(21,2,'T21'),(22,2,'T22'),(41,4,'T41');
             INSERT INTO task_archives VALUES(22);
             INSERT INTO time_entries(id,project_id,started_at,ended_at,duration_seconds) VALUES(1,1,'2026-12-01T09:00:00.000Z','2026-12-01T10:00:00.000Z',3600);
             INSERT INTO time_entries(id,project_id,started_at) VALUES(2,1,'2026-12-01T11:00:00.000Z');").unwrap();
        db
    }
    fn target(db: &Connection, id: i64) -> (i64, Option<i64>, i64) {
        db.query_row("SELECT project_id,task_id,duration_seconds FROM time_entries WHERE id=?1", [id], |r| Ok((r.get(0)?, r.get(1)?, r.get::<_, Option<i64>>(2)?.unwrap_or(-1)))).unwrap()
    }
    fn in_tx<T>(db: &mut Connection, f: impl FnOnce(&Connection) -> T) -> T {
        let tx = db.transaction().unwrap();
        let result = f(&tx);
        tx.commit().unwrap();
        result
    }

    #[test]
    fn migration_adds_the_table_once_and_validates() {
        let mut db = db();
        db.execute_batch("DROP TABLE entry_target_revisions;").unwrap();
        db.pragma_update(None, "user_version", SCHEMA_VERSION - 1).unwrap();
        validate(&db).unwrap();
        migrate(&mut db).unwrap();
        assert_eq!(db.pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0)).unwrap(), SCHEMA_VERSION);
        validate(&db).unwrap();
        assert!(migrate(&mut db).is_err(), "a second run is refused, not repeated");
    }

    #[test]
    fn migration_refuses_a_preexisting_table_and_validation_refuses_a_damaged_one() {
        let mut db = db();
        db.execute_batch("DROP TABLE entry_target_revisions; CREATE TABLE entry_target_revisions (id INTEGER PRIMARY KEY, entry_id INTEGER);").unwrap();
        db.pragma_update(None, "user_version", SCHEMA_VERSION - 1).unwrap();
        assert!(migrate(&mut db).is_err());
        assert_eq!(db.pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0)).unwrap(), SCHEMA_VERSION - 1, "nothing committed");
        db.pragma_update(None, "user_version", SCHEMA_VERSION).unwrap();
        assert!(validate(&db).is_err());
    }

    #[test]
    fn change_moves_the_same_seconds_within_the_client_and_keeps_the_history() {
        let mut db = db();
        assert!(in_tx(&mut db, |tx| change(tx, 1, 1, None, 2, Some(21), "2026-12-02T08:00:00.000Z")).unwrap());
        assert_eq!(target(&db, 1), (2, Some(21), 3600), "only the target changed, the seconds stayed");
        // Back to the project without a task: a second revision, the first one stays.
        assert!(in_tx(&mut db, |tx| change(tx, 1, 2, Some(21), 1, None, "2026-12-02T09:00:00.000Z")).unwrap());
        let history = revisions(&db, 1).unwrap();
        assert_eq!(history.len(), 2);
        assert_eq!((history[0].before_project_id, history[0].before_task_id, history[0].after_project_id, history[0].after_task_id), (2, Some(21), 1, None));
        assert_eq!((history[1].before_project_id, history[1].after_project_id, history[1].after_task_id), (1, 2, Some(21)));
        // The same target again changes nothing and writes no revision.
        assert!(!in_tx(&mut db, |tx| change(tx, 1, 1, None, 1, None, "2026-12-02T10:00:00.000Z")).unwrap());
        assert_eq!(revisions(&db, 1).unwrap().len(), 2);
        let total: i64 = db.query_row("SELECT SUM(duration_seconds) FROM time_entries WHERE ended_at IS NOT NULL", [], |r| r.get(0)).unwrap();
        assert_eq!(total, 3600, "no time created or lost");
    }

    #[test]
    fn change_is_refused_across_clients_archives_foreign_tasks_stale_views_and_running_entries() {
        let mut db = db();
        let refused = |db: &mut Connection, entry: i64, expected: (i64, Option<i64>), to: (i64, Option<i64>)| -> String {
            in_tx(db, |tx| change(tx, entry, expected.0, expected.1, to.0, to.1, "2026-12-02T08:00:00.000Z")).unwrap_err()
        };
        assert!(refused(&mut db, 1, (1, None), (4, None)).contains("tego samego klienta"));
        assert!(refused(&mut db, 1, (1, None), (4, Some(41))).contains("tego samego klienta"));
        assert!(refused(&mut db, 1, (1, None), (99, None)).contains("tego samego klienta"));
        assert!(refused(&mut db, 1, (1, None), (3, None)).contains("archiwum"));
        assert!(refused(&mut db, 1, (1, None), (2, Some(22))).contains("archiwum"));
        assert!(refused(&mut db, 1, (1, None), (1, Some(21))).contains("nie należy do projektu"));
        assert!(refused(&mut db, 1, (2, None), (2, None)).contains("w innym oknie"));
        assert!(refused(&mut db, 2, (1, None), (2, None)).contains("zakończonego"));
        db.execute("INSERT INTO entry_deletions VALUES(1,'2026-12-02T07:00:00.000Z')", []).unwrap();
        assert!(refused(&mut db, 1, (1, None), (2, None)).contains("zakończonego"));
        db.execute("DELETE FROM entry_deletions", []).unwrap();

        db.execute("INSERT INTO client_archives VALUES(1)", []).unwrap();
        assert!(refused(&mut db, 1, (1, None), (2, None)).contains("archiwum"));
        assert_eq!(target(&db, 1), (1, None, 3600));
        assert!(revisions(&db, 1).unwrap().is_empty(), "refusals write nothing");
        assert!(change(&db, 1, 1, None, 2, None, "2026-12-02T08:00:00.000Z").unwrap_err().contains("transakcji"));
    }

    #[test]
    fn a_failed_write_rolls_back_the_whole_change() {
        let mut db = db();
        db.execute_batch("CREATE TRIGGER reject_move BEFORE UPDATE OF project_id ON time_entries BEGIN SELECT RAISE(ABORT,'test'); END;").unwrap();
        let tx = db.transaction().unwrap();
        assert!(change(&tx, 1, 1, None, 2, None, "2026-12-02T08:00:00.000Z").unwrap_err().contains("bez zmian"));
        drop(tx); // rolled back, as resolve_draft does on an error
        assert_eq!(target(&db, 1), (1, None, 3600));
        assert!(revisions(&db, 1).unwrap().is_empty());
    }
}
