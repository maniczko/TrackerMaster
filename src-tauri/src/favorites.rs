//! Schema v16 and storage helpers for user-pinned favorite timer presets ("Ulubione", DEV-44).
//!
//! Pinned presets keep their project, optional task, description, and billing preference inside
//! SQLite so backups and Android home-screen widgets stay consistent across restarts and restores.

use rusqlite::{params, Connection, Error, OptionalExtension, Result, TransactionBehavior};
use serde::Serialize;

pub const FAVORITES_SCHEMA_VERSION: i64 = 16;

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub(crate) struct FavoriteEntry {
    pub(crate) id: i64,
    pub(crate) project_id: i64,
    pub(crate) task_id: Option<i64>,
    pub(crate) description: String,
    pub(crate) billable: bool,
}

const CREATE_FAVORITES_SQL: &str = "
    CREATE TABLE favorite_entries (
        id INTEGER PRIMARY KEY,
        project_id INTEGER NOT NULL REFERENCES projects(id),
        task_id INTEGER REFERENCES tasks(id),
        description TEXT NOT NULL DEFAULT '' CHECK(length(description) <= 2000),
        billable INTEGER NOT NULL DEFAULT 1 CHECK(billable IN (0, 1)),
        created_at TEXT NOT NULL,
        FOREIGN KEY(task_id, project_id) REFERENCES tasks(id, project_id)
    );
    CREATE UNIQUE INDEX favorite_entries_identity
        ON favorite_entries(project_id, COALESCE(task_id, -1), description);
";

/// Validate the v16 `favorite_entries` table, foreign keys, unique identity index, and row bounds.
pub fn validate(db: &Connection) -> Result<()> {
    let version: i64 = db.pragma_query_value(None, "user_version", |r| r.get(0))?;
    if version < FAVORITES_SCHEMA_VERSION {
        return Err(Error::InvalidQuery);
    }
    db.prepare("SELECT id,project_id,task_id,description,billable,created_at FROM favorite_entries LIMIT 0")?;
    let columns: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('favorite_entries') WHERE name='id' AND UPPER(type)='INTEGER' AND pk=1)
         AND (SELECT COUNT(*) FROM pragma_table_info('favorite_entries') WHERE pk>0)=1
         AND (SELECT COUNT(*) FROM pragma_table_info('favorite_entries') WHERE name IN ('project_id','description','billable','created_at') AND \"notnull\"=1)=4
         AND EXISTS(SELECT 1 FROM pragma_table_info('favorite_entries') WHERE name='task_id' AND UPPER(type)='INTEGER' AND \"notnull\"=0)",
        [],
        |r| r.get(0),
    )?;
    let fks: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_foreign_key_list('favorite_entries') WHERE \"from\"='project_id' AND \"table\"='projects' AND \"to\"='id')
         AND EXISTS(SELECT 1 FROM pragma_foreign_key_list('favorite_entries') a JOIN pragma_foreign_key_list('favorite_entries') b ON a.id=b.id WHERE a.\"table\"='tasks' AND b.\"table\"='tasks' AND a.\"from\"='task_id' AND a.\"to\"='id' AND b.\"from\"='project_id' AND b.\"to\"='project_id')",
        [],
        |r| r.get(0),
    )?;
    let unique_idx: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_index_list('favorite_entries') WHERE name='favorite_entries_identity' AND \"unique\"=1)",
        [],
        |r| r.get(0),
    )?;
    let invalid_rows: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM favorite_entries WHERE length(description)>2000 OR billable NOT IN (0,1))",
        [],
        |r| r.get(0),
    )?;
    if !columns
        || !fks
        || !unique_idx
        || invalid_rows
        || db.prepare("PRAGMA foreign_key_check('favorite_entries')")?.query([])?.next()?.is_some()
    {
        return Err(Error::InvalidQuery);
    }
    Ok(())
}

/// Migrate a validated v15 database to v16 by adding the `favorite_entries` table.
pub fn migrate(db: &mut Connection) -> Result<()> {
    let foreign_keys: i64 = db.pragma_query_value(None, "foreign_keys", |r| r.get(0))?;
    if foreign_keys != 1 {
        return Err(Error::InvalidQuery);
    }
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let version: i64 = tx.pragma_query_value(None, "user_version", |r| r.get(0))?;
    if version != FAVORITES_SCHEMA_VERSION - 1 {
        return Err(Error::InvalidQuery);
    }
    let exists: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name='favorite_entries')",
        [],
        |r| r.get(0),
    )?;
    if exists {
        return Err(Error::InvalidQuery);
    }
    tx.execute_batch(CREATE_FAVORITES_SQL)?;
    tx.pragma_update(None, "user_version", FAVORITES_SCHEMA_VERSION)?;
    validate(&tx)?;
    tx.commit()
}

/// List non-archived favorite presets, most recently pinned first.
pub(crate) fn list(db: &Connection) -> crate::Cmd<Vec<FavoriteEntry>> {
    let version: i64 = db
        .pragma_query_value(None, "user_version", |r| r.get(0))
        .map_err(crate::db_err)?;
    if version < FAVORITES_SCHEMA_VERSION {
        return Ok(Vec::new());
    }
    let mut stmt = db
        .prepare(
            "SELECT f.id, f.project_id, f.task_id, f.description, f.billable
             FROM favorite_entries f
             JOIN projects p ON p.id = f.project_id
             JOIN clients c ON c.id = p.client_id
             LEFT JOIN tasks t ON t.id = f.task_id
             WHERE p.archived = 0
               AND NOT EXISTS (SELECT 1 FROM client_archives ca WHERE ca.client_id = c.id)
               AND (f.task_id IS NULL OR NOT EXISTS (SELECT 1 FROM task_archives ta WHERE ta.task_id = t.id))
             ORDER BY f.id DESC",
        )
        .map_err(crate::db_err)?;
    let items = stmt
        .query_map([], |r| {
            Ok(FavoriteEntry {
                id: r.get(0)?,
                project_id: r.get(1)?,
                task_id: r.get(2)?,
                description: r.get(3)?,
                billable: r.get::<_, i64>(4)? != 0,
            })
        })
        .map_err(crate::db_err)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(crate::db_err)?;
    Ok(items)
}

/// Fetch one active (non-archived) favorite preset by ID.
pub(crate) fn find_active(db: &Connection, favorite_id: i64) -> crate::Cmd<FavoriteEntry> {
    let fav: FavoriteEntry = db
        .query_row(
            "SELECT id, project_id, task_id, description, billable FROM favorite_entries WHERE id = ?1",
            [favorite_id],
            |r| {
                Ok(FavoriteEntry {
                    id: r.get(0)?,
                    project_id: r.get(1)?,
                    task_id: r.get(2)?,
                    description: r.get(3)?,
                    billable: r.get::<_, i64>(4)? != 0,
                })
            },
        )
        .optional()
        .map_err(crate::db_err)?
        .ok_or("Nie znaleziono ulubionego skrótu.")?;
    crate::optional_task_migration::target_billing(db, fav.project_id, fav.task_id)?;
    Ok(fav)
}

/// Pin or unpin a `(project_id, task_id, description)` preset. Returns `true` when pinned.
pub(crate) fn toggle(
    db: &mut Connection,
    project_id: i64,
    task_id: Option<i64>,
    description: &str,
    billable_override: Option<bool>,
    at: &str,
) -> crate::Cmd<bool> {
    let version: i64 = db
        .pragma_query_value(None, "user_version", |r| r.get(0))
        .map_err(crate::db_err)?;
    if version < FAVORITES_SCHEMA_VERSION {
        return Err("Baza wymaga aktualizacji do obsługi Ulubionych.".into());
    }
    crate::valid_description(description)?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(crate::db_err)?;
    let existing_id: Option<i64> = tx
        .query_row(
            "SELECT id FROM favorite_entries WHERE project_id = ?1 AND task_id IS ?2 AND description = ?3",
            params![project_id, task_id, description],
            |r| r.get(0),
        )
        .optional()
        .map_err(crate::db_err)?;
    if let Some(id) = existing_id {
        tx.execute("DELETE FROM favorite_entries WHERE id = ?1", [id])
            .map_err(crate::db_err)?;
        tx.commit().map_err(crate::db_err)?;
        return Ok(false);
    }
    let default_billable = crate::optional_task_migration::target_billing(&tx, project_id, task_id)?;
    let billable = billable_override.unwrap_or(default_billable);
    tx.execute(
        "INSERT INTO favorite_entries(project_id, task_id, description, billable, created_at)
         VALUES(?1, ?2, ?3, ?4, ?5)",
        params![project_id, task_id, description, if billable { 1 } else { 0 }, at],
    )
    .map_err(crate::db_err)?;
    tx.commit().map_err(crate::db_err)?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn v15_database_migrates_to_v16_and_pins_unpins_favorites() {
        let mut db = Connection::open_in_memory().unwrap();
        crate::initialise(&mut db).unwrap();
        assert_eq!(
            db.pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0)).unwrap(),
            FAVORITES_SCHEMA_VERSION
        );
        validate(&db).unwrap();

        db.execute_batch(
            "INSERT INTO clients(id, name) VALUES(1, 'Klient');
             INSERT INTO projects(id, client_id, name) VALUES(10, 1, 'Portal');
             INSERT INTO tasks(id, project_id, name) VALUES(101, 10, 'UI');",
        )
        .unwrap();

        let pinned = toggle(&mut db, 10, Some(101), "Makietowanie", Some(false), "2026-12-07T10:00:00Z").unwrap();
        assert!(pinned);
        let pinned_project_only = toggle(&mut db, 10, None, "", None, "2026-12-07T10:01:00Z").unwrap();
        assert!(pinned_project_only);

        let items = list(&db).unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].task_id, None);
        assert!(!items[0].billable); // Project has no billable_projects row -> defaults false.
        assert_eq!(items[1].task_id, Some(101));
        assert_eq!(items[1].description, "Makietowanie");
        assert!(!items[1].billable);

        // Unpinning twice removes only the matching identity.
        let unpinned = toggle(&mut db, 10, Some(101), "Makietowanie", None, "2026-12-07T10:02:00Z").unwrap();
        assert!(!unpinned);
        assert_eq!(list(&db).unwrap().len(), 1);
    }

    #[test]
    fn migrate_refuses_unexpected_preexisting_favorite_entries_table() {
        let mut db = Connection::open_in_memory().unwrap();
        db.pragma_update(None, "foreign_keys", true).unwrap();
        db.pragma_update(None, "user_version", FAVORITES_SCHEMA_VERSION - 1).unwrap();
        db.execute_batch("CREATE TABLE favorite_entries(id INTEGER PRIMARY KEY);").unwrap();
        assert!(migrate(&mut db).is_err());
        assert_eq!(
            db.pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0)).unwrap(),
            FAVORITES_SCHEMA_VERSION - 1
        );
    }
}
