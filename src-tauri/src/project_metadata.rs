//! Custom project colour overrides (`1..=8`) and the built-in `"Wewnętrzne / Bez klienta"` category.
//!
//! Both features share one schema version (after entry target revisions) while staying strictly compatible with D7 client
//! separation and existing deterministic colour fallbacks (`projectId % 8 + 1`).

use rusqlite::{params, Connection, Error, OptionalExtension, Result, Transaction, TransactionBehavior};
use serde::Serialize;

pub const SCHEMA_VERSION: i64 = crate::entry_target::SCHEMA_VERSION + 1;
pub const MIN_COLOUR: i64 = 1;
pub const MAX_COLOUR: i64 = 8;
pub const INTERNAL_CLIENT_NAME: &str = "Wewnętrzne / Bez klienta";
pub const INTERNAL_KIND: &str = "internal";

const METADATA_SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS project_colours (
    project_id INTEGER PRIMARY KEY REFERENCES projects(id),
    colour INTEGER NOT NULL CHECK(colour BETWEEN 1 AND 8)
);
CREATE TABLE IF NOT EXISTS system_clients (
    client_id INTEGER PRIMARY KEY REFERENCES clients(id),
    kind TEXT NOT NULL UNIQUE CHECK(kind = 'internal')
);
";

const SCHEMA_TABLES: [&str; 2] = ["project_colours", "system_clients"];

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CreatedInternalProject {
    pub client_id: i64,
    pub project_id: i64,
}

/// Validate an optional colour slot (`1..=8`, matching `--project-1`..`--project-8`).
pub fn valid_colour(colour: Option<i64>) -> std::result::Result<Option<i64>, String> {
    match colour {
        None => Ok(None),
        Some(value) if (MIN_COLOUR..=MAX_COLOUR).contains(&value) => Ok(Some(value)),
        Some(_) => Err("Wybierz jeden z 8 dostępnych kolorów projektu.".into()),
    }
}

/// Migrate a verified database one version up (from entry target revisions) in a single transaction.
pub fn migrate(db: &mut Connection) -> Result<()> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let version: i64 = tx.pragma_query_value(None, "user_version", |r| r.get(0))?;
    let foreign_keys: i64 = tx.pragma_query_value(None, "foreign_keys", |r| r.get(0))?;
    if version != SCHEMA_VERSION - 1 || foreign_keys != 1 {
        return Err(Error::InvalidQuery);
    }
    tx.execute_batch(METADATA_SCHEMA)?;
    validate(&tx)?;
    tx.pragma_update(None, "user_version", SCHEMA_VERSION)?;
    tx.commit()
}

/// Validate the metadata schema and invariants (preflight, backup, restore, startup).
pub fn validate(db: &Connection) -> Result<()> {
    let canonical = Connection::open_in_memory()?;
    canonical.execute_batch(
        "CREATE TABLE clients(id INTEGER PRIMARY KEY);
         CREATE TABLE projects(id INTEGER PRIMARY KEY);",
    )?;
    canonical.execute_batch(METADATA_SCHEMA)?;
    for name in SCHEMA_TABLES {
        let expected: String =
            canonical.query_row("SELECT sql FROM sqlite_master WHERE name=?1", [name], |r| r.get(0))?;
        let actual: String =
            db.query_row("SELECT sql FROM sqlite_master WHERE name=?1", [name], |r| r.get(0))?;
        if actual != expected {
            return Err(Error::InvalidQuery);
        }
    }

    let invalid: bool = db.query_row(
        "SELECT EXISTS(
            SELECT 1 FROM project_colours pc
            LEFT JOIN projects p ON p.id = pc.project_id
            WHERE p.id IS NULL OR typeof(pc.colour) != 'integer' OR pc.colour < ?1 OR pc.colour > ?2
        ) OR (SELECT COUNT(*) FROM system_clients) > 1
        OR EXISTS(
            SELECT 1 FROM system_clients s
            LEFT JOIN clients c ON c.id = s.client_id
            WHERE c.id IS NULL OR s.kind != ?3
               OR EXISTS(SELECT 1 FROM client_archives a WHERE a.client_id = s.client_id)
        )",
        params![MIN_COLOUR, MAX_COLOUR, INTERNAL_KIND],
        |r| r.get(0),
    )?;
    if invalid {
        return Err(Error::InvalidQuery);
    }
    Ok(())
}

/// Return whether `client_id` is the protected built-in internal client container.
pub fn is_system_client(db: &Connection, client_id: i64) -> Result<bool> {
    let version: i64 = db.pragma_query_value(None, "user_version", |r| r.get(0))?;
    if version < SCHEMA_VERSION {
        return Ok(false);
    }
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM system_clients WHERE client_id = ?1)",
        [client_id],
        |r| r.get(0),
    )
}

/// Insert a project for `client_id` and persist its optional colour override inside `tx`.
pub fn insert_project_in_tx(
    tx: &Transaction<'_>,
    client_id: i64,
    name: &str,
    colour: Option<i64>,
) -> std::result::Result<i64, String> {
    let name = crate::valid_name(name)?;
    let colour = valid_colour(colour)?;
    let active_client: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM clients WHERE id=?1 AND NOT EXISTS (SELECT 1 FROM client_archives a WHERE a.client_id=clients.id))",
            [client_id],
            |r| r.get(0),
        )
        .map_err(crate::db_err)?;
    if !active_client {
        return Err("Wybierz istniejącego klienta.".into());
    }
    tx.execute(
        "INSERT INTO projects(client_id, name) VALUES(?1, ?2)",
        params![client_id, name],
    )
    .map_err(crate::db_err)?;
    let project_id = tx.last_insert_rowid();
    if let Some(slot) = colour {
        tx.execute(
            "INSERT INTO project_colours(project_id, colour) VALUES(?1, ?2)",
            params![project_id, slot],
        )
        .map_err(crate::db_err)?;
    }
    Ok(project_id)
}

/// Lazily return or create the single built-in `"Wewnętrzne / Bez klienta"` client row.
pub fn ensure_internal_client(tx: &Transaction<'_>) -> std::result::Result<i64, String> {
    if let Some(client_id) = tx
        .query_row(
            "SELECT client_id FROM system_clients WHERE kind = ?1",
            [INTERNAL_KIND],
            |r| r.get::<_, i64>(0),
        )
        .optional()
        .map_err(crate::db_err)?
    {
        let archived: bool = tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM client_archives WHERE client_id = ?1)",
                [client_id],
                |r| r.get(0),
            )
            .map_err(crate::db_err)?;
        if archived {
            return Err("Wbudowana kategoria „Wewnętrzne / Bez klienta” jest niedostępna.".into());
        }
        return Ok(client_id);
    }

    tx.execute(
        "INSERT INTO clients(name) VALUES(?1)",
        [INTERNAL_CLIENT_NAME],
    )
    .map_err(crate::db_err)?;
    let client_id = tx.last_insert_rowid();
    tx.execute(
        "INSERT INTO system_clients(client_id, kind) VALUES(?1, ?2)",
        params![client_id, INTERNAL_KIND],
    )
    .map_err(crate::db_err)?;
    Ok(client_id)
}

/// Create a project under the built-in internal client, creating that container lazily on first use.
pub fn create_internal_project(
    db: &mut Connection,
    name: &str,
    colour: Option<i64>,
) -> std::result::Result<CreatedInternalProject, String> {
    let name = crate::valid_name(name)?.to_string();
    let colour = valid_colour(colour)?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(crate::db_err)?;
    let client_id = ensure_internal_client(&tx)?;
    let project_id = insert_project_in_tx(&tx, client_id, &name, colour)?;
    tx.commit().map_err(crate::db_err)?;
    Ok(CreatedInternalProject {
        client_id,
        project_id,
    })
}

/// Create a project for an explicit client with an optional colour override.
pub fn create_client_project(
    db: &mut Connection,
    client_id: i64,
    name: &str,
    colour: Option<i64>,
) -> std::result::Result<i64, String> {
    let name = crate::valid_name(name)?.to_string();
    let colour = valid_colour(colour)?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(crate::db_err)?;
    let project_id = insert_project_in_tx(&tx, client_id, &name, colour)?;
    tx.commit().map_err(crate::db_err)?;
    Ok(project_id)
}

/// Update or clear (`None`) a project's explicit colour override using optimistic concurrency.
pub fn set_project_colour(
    db: &mut Connection,
    project_id: i64,
    expected: Option<i64>,
    colour: Option<i64>,
) -> std::result::Result<(), String> {
    let expected = valid_colour(expected)?;
    let colour = valid_colour(colour)?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(crate::db_err)?;
    let exists: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM projects WHERE id = ?1)",
            [project_id],
            |r| r.get(0),
        )
        .map_err(crate::db_err)?;
    if !exists {
        return Err("Nie znaleziono projektu.".into());
    }
    let current: Option<i64> = tx
        .query_row(
            "SELECT colour FROM project_colours WHERE project_id = ?1",
            [project_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(crate::db_err)?;
    if current != expected {
        return Err("Kolor projektu zmienił się w innym oknie. Odśwież dane i spróbuj ponownie.".into());
    }
    if current != colour {
        match colour {
            Some(slot) => {
                tx.execute(
                    "INSERT INTO project_colours(project_id, colour) VALUES(?1, ?2)
                     ON CONFLICT(project_id) DO UPDATE SET colour = excluded.colour",
                    params![project_id, slot],
                )
                .map_err(crate::db_err)?;
            }
            None => {
                tx.execute(
                    "DELETE FROM project_colours WHERE project_id = ?1",
                    [project_id],
                )
                .map_err(crate::db_err)?;
            }
        }
    }
    tx.commit().map_err(crate::db_err)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::LATEST_SCHEMA_VERSION;

    fn fresh_db() -> Connection {
        let mut db = Connection::open_in_memory().unwrap();
        crate::initialise(&mut db).unwrap();
        db
    }

    #[test]
    fn previous_version_migration_preserves_existing_data_and_validates_schema() {
        let mut db = Connection::open_in_memory().unwrap();
        crate::initialise_v10(&mut db).unwrap();
        crate::optional_task_migration::migrate(&mut db).unwrap();
        crate::sleep_periods::migrate(&mut db).unwrap();
        crate::entry_drafts::migrate_resolutions(&mut db).unwrap();
        crate::sleep_periods::migrate_auto_include(&mut db).unwrap();
        crate::sleep_periods::migrate_source(&mut db).unwrap();
        crate::entry_restore::migrate(&mut db).unwrap();
        crate::entry_target::migrate(&mut db).unwrap();
        let previous: i64 = db.pragma_query_value(None, "user_version", |r| r.get(0)).unwrap();
        assert_eq!(previous, SCHEMA_VERSION - 1);

        db.execute_batch(
            "INSERT INTO clients(id, name) VALUES (1, 'Klient A');
             INSERT INTO projects(id, client_id, name) VALUES (10, 1, 'Projekt A');",
        )
        .unwrap();

        crate::initialise(&mut db).unwrap();
        let migrated: i64 = db.pragma_query_value(None, "user_version", |r| r.get(0)).unwrap();
        assert_eq!(migrated, LATEST_SCHEMA_VERSION);
        crate::storage_safety::diagnose_database(&db).unwrap();

        let tracker = crate::Tracker {
            db,
            running_since: None,
            restored: false,
        };
        let snap = crate::snapshot(&tracker).unwrap();
        assert_eq!(snap.clients.len(), 1);
        assert!(!snap.clients[0].internal);
        assert_eq!(snap.projects.len(), 1);
        assert_eq!(snap.projects[0].colour, None);
    }

    #[test]
    fn project_colour_crud_validates_bounds_and_optimistic_concurrency() {
        let mut db = fresh_db();
        let cid = crate::add_client(&db, "Klient A").unwrap();
        let pid = create_client_project(&mut db, cid, "Projekt kolorowy", Some(4)).unwrap();
        assert!(create_client_project(&mut db, cid, "Zły kolor", Some(9)).is_err());
        assert!(create_client_project(&mut db, cid, "Zero", Some(0)).is_err());

        assert!(set_project_colour(&mut db, pid, None, Some(2)).is_err());
        set_project_colour(&mut db, pid, Some(4), Some(7)).unwrap();
        assert!(set_project_colour(&mut db, pid, Some(7), Some(9)).is_err());
        set_project_colour(&mut db, pid, Some(7), None).unwrap();

        let tracker = crate::Tracker {
            db,
            running_since: None,
            restored: false,
        };
        let snap = crate::snapshot(&tracker).unwrap();
        let project = snap.projects.iter().find(|p| p.id == pid).unwrap();
        assert_eq!(project.colour, None);
    }

    #[test]
    fn internal_client_is_lazy_single_protected_and_isolated_in_export() {
        let mut db = fresh_db();
        let health = crate::storage_safety::diagnose_database(&db).unwrap();
        assert_eq!(health.clients, 0);

        let first = create_internal_project(&mut db, "Administracja", Some(5)).unwrap();
        let second = create_internal_project(&mut db, "Rozwój własny", None).unwrap();
        assert_eq!(first.client_id, second.client_id);
        assert_ne!(first.project_id, second.project_id);

        assert!(crate::set_client_archived(&mut db, first.client_id, true).is_err());
        assert!(crate::rename_entity(&db, "client", first.client_id, INTERNAL_CLIENT_NAME, "Inna nazwa").is_err());

        crate::rename_entity(&db, "project", first.project_id, "Administracja", "Administracja 2").unwrap();
        crate::set_project_archived(&mut db, first.project_id, true).unwrap();

        let ext_client = crate::add_client(&db, "Klient zewnętrzny").unwrap();
        let ext_project = create_client_project(&mut db, ext_client, "Wdrożenie", Some(2)).unwrap();

        let mut tracker = crate::Tracker {
            db,
            running_since: None,
            restored: false,
        };
        let now = chrono::Utc::now();
        crate::optional_task_migration::insert_manual(
            &mut tracker,
            second.project_id,
            None,
            "2026-01-01T09:00:00Z",
            "2026-01-01T10:00:00Z",
            now,
            "Wewnętrzne spotkanie",
        )
        .unwrap();
        crate::optional_task_migration::insert_manual(
            &mut tracker,
            ext_project,
            None,
            "2026-01-01T10:00:00Z",
            "2026-01-01T11:00:00Z",
            now,
            "Praca dla klienta",
        )
        .unwrap();

        let ext_export = crate::client_export_data(&tracker.db, ext_client).unwrap();
        assert_eq!(ext_export.entries.len(), 1);
        assert_eq!(ext_export.entries[0].description, "Praca dla klienta");

        let int_export = crate::client_export_data(&tracker.db, first.client_id).unwrap();
        assert_eq!(int_export.client, INTERNAL_CLIENT_NAME);
        assert_eq!(int_export.entries.len(), 1);
        assert_eq!(int_export.entries[0].description, "Wewnętrzne spotkanie");

        let snap = crate::snapshot(&tracker).unwrap();
        let sys_client = snap.clients.iter().find(|c| c.id == first.client_id).unwrap();
        assert!(sys_client.internal);
        let ext = snap.clients.iter().find(|c| c.id == ext_client).unwrap();
        assert!(!ext.internal);
    }

    #[test]
    fn validation_rejects_corrupted_colour_or_archived_system_client() {
        let mut db = fresh_db();
        let created = create_internal_project(&mut db, "Wewnętrzne", Some(3)).unwrap();
        crate::storage_safety::diagnose_database(&db).unwrap();

        db.execute("INSERT INTO client_archives(client_id) VALUES (?1)", [created.client_id])
            .unwrap();
        assert!(validate(&db).is_err());
        assert!(crate::storage_safety::diagnose_database(&db).is_err());

        db.execute("DELETE FROM client_archives WHERE client_id = ?1", [created.client_id])
            .unwrap();
        crate::storage_safety::diagnose_database(&db).unwrap();
    }
}
