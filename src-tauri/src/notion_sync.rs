//! V1.2 Notion read-only integration (DEV-19, DEV-20, D9).
//! Stores Notion database configuration and masked credentials locally, imports tasks read-only
//! into SQLite `notion_tasks` for offline use (PTT-29), preserves cached tasks on error (PTT-30),
//! and archives removed tasks without touching historical time entries (PTT-31).

use chrono::{SecondsFormat, Utc};
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    fs,
    io,
    path::Path,
    process::Command,
    thread,
    time::Duration,
};
use tauri::{AppHandle, Manager, State};

use crate::{locked, ui_preferences::save_preference, Cmd, Shared};

const NOTION_CONFIG_FILE: &str = "notion-config.json";
const NOTION_TOKEN_FILE: &str = "notion-token.secret";
const MAX_SYNC_RETRIES: usize = 2;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NotionConfig {
    pub database_id: String,
    pub title_property: String,
    pub status_property: String,
    pub default_project_id: Option<i64>,
    pub last_sync_at: Option<String>,
    pub last_error: Option<String>,
}

impl Default for NotionConfig {
    fn default() -> Self {
        Self {
            database_id: String::new(),
            title_property: "Nazwa".into(),
            status_property: "Status".into(),
            default_project_id: None,
            last_sync_at: None,
            last_error: None,
        }
    }
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NotionConfigView {
    pub database_id: String,
    pub title_property: String,
    pub status_property: String,
    pub default_project_id: Option<i64>,
    pub token_stored: bool,
    pub token_hint: Option<String>,
    pub last_sync_at: Option<String>,
    pub last_error: Option<String>,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NotionTaskRecord {
    pub notion_page_id: String,
    pub title: String,
    pub status: Option<String>,
    pub notion_url: String,
    pub project_id: Option<i64>,
    pub archived: bool,
    pub last_synced_at: String,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NotionSyncResult {
    pub imported: usize,
    pub archived: usize,
    pub retries_used: usize,
    pub synced_at: String,
    pub offline_preserved: bool,
    pub error: Option<String>,
    pub tasks: Vec<NotionTaskRecord>,
}

pub(crate) fn ensure_tables(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS notion_tasks (
            notion_page_id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            status TEXT,
            notion_url TEXT NOT NULL,
            project_id INTEGER,
            archived INTEGER NOT NULL DEFAULT 0,
            last_synced_at TEXT NOT NULL
        );",
    )
}

pub fn normalize_database_id(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    // Find the first contiguous 32-hex-digit segment (ignoring optional hyphens within a UUID).
    for (start, _) in trimmed.char_indices() {
        let mut hex = String::with_capacity(32);
        let mut valid = true;
        for ch in trimmed[start..].chars() {
            if ch.is_ascii_hexdigit() {
                hex.push(ch);
                if hex.len() == 32 {
                    return Some(
                        format!(
                            "{}-{}-{}-{}-{}",
                            &hex[0..8],
                            &hex[8..12],
                            &hex[12..16],
                            &hex[16..20],
                            &hex[20..32]
                        )
                        .to_lowercase(),
                    );
                }
            } else if ch == '-' && !hex.is_empty() {
                continue;
            } else {
                valid = false;
                break;
            }
        }
        if !valid {
            continue;
        }
    }
    None
}

pub fn mask_token(token: &str) -> Option<String> {
    let trimmed = token.trim();
    if trimmed.is_empty() {
        return None;
    }
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() <= 8 {
        return Some("****".into());
    }
    let prefix: String = chars[..4].iter().collect();
    let suffix: String = chars[chars.len() - 4..].iter().collect();
    Some(format!("{prefix}...{suffix}"))
}

fn read_config_file(dir: &Path) -> NotionConfig {
    match fs::read_to_string(dir.join(NOTION_CONFIG_FILE)) {
        Ok(raw) => serde_json::from_str(&raw).unwrap_or_default(),
        Err(_) => NotionConfig::default(),
    }
}

fn write_config_file(dir: &Path, config: &NotionConfig) -> io::Result<()> {
    let json = serde_json::to_string_pretty(config).map_err(io::Error::other)?;
    save_preference(dir, NOTION_CONFIG_FILE, &json)
}

fn read_token_file(dir: &Path) -> Option<String> {
    fs::read_to_string(dir.join(NOTION_TOKEN_FILE))
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn config_view(config: &NotionConfig, token: Option<&str>) -> NotionConfigView {
    NotionConfigView {
        database_id: config.database_id.clone(),
        title_property: config.title_property.clone(),
        status_property: config.status_property.clone(),
        default_project_id: config.default_project_id,
        token_stored: token.is_some(),
        token_hint: token.and_then(mask_token),
        last_sync_at: config.last_sync_at.clone(),
        last_error: config.last_error.clone(),
    }
}

pub trait NotionTransport {
    fn query_database(&self, database_id: &str, token: &str) -> Result<String, SyncFetchError>;
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SyncFetchError {
    Transient(String),
    Fatal(String),
}

struct CurlNotionTransport;

impl NotionTransport for CurlNotionTransport {
    fn query_database(&self, database_id: &str, token: &str) -> Result<String, SyncFetchError> {
        let url = format!("https://api.notion.com/v1/databases/{database_id}/query");
        let output = Command::new("curl.exe")
            .args([
                "-sS",
                "--fail-with-body",
                "--max-time",
                "15",
                "-X",
                "POST",
                &url,
                "-H",
                &format!("Authorization: Bearer {token}"),
                "-H",
                "Notion-Version: 2022-06-28",
                "-H",
                "Content-Type: application/json",
                "-d",
                "{\"page_size\":100}",
            ])
            .output()
            .map_err(|err| {
                SyncFetchError::Transient(format!("Nie udało się uruchomić klienta sieciowego: {err}"))
            })?;

        let body = String::from_utf8_lossy(&output.stdout).to_string();
        if output.status.success() {
            return Ok(body);
        }
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        if body.contains("\"status\":401") || body.contains("\"status\":403") || body.contains("\"status\":404") {
            return Err(SyncFetchError::Fatal(
                "Brak dostępu lub nieprawidłowy token/baza Notion (401/403/404).".into(),
            ));
        }
        if body.contains("\"status\":429") || body.contains("\"status\":5") || !stderr.is_empty() {
            return Err(SyncFetchError::Transient(
                "Tymczasowy problem połączenia z Notion. Ponowiono próbę.".into(),
            ));
        }
        Err(SyncFetchError::Fatal("Nieoczekiwana odpowiedź API Notion.".into()))
    }
}

pub fn parse_notion_query_response(
    raw_json: &str,
    title_property: &str,
    status_property: &str,
    default_project_id: Option<i64>,
    synced_at: &str,
) -> Result<Vec<NotionTaskRecord>, String> {
    let parsed: Value = serde_json::from_str(raw_json)
        .map_err(|_| "Nieprawidłowa odpowiedź JSON z API Notion.".to_string())?;
    let results = parsed
        .get("results")
        .and_then(|v| v.as_array())
        .ok_or_else(|| "Odpowiedź Notion nie zawiera listy wyników.".to_string())?;

    let mut items = Vec::with_capacity(results.len());
    for page in results {
        let Some(page_id) = page.get("id").and_then(|v| v.as_str()) else {
            continue;
        };
        let archived = page.get("archived").and_then(|v| v.as_bool()).unwrap_or(false);
        let notion_url = page
            .get("url")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let props = page.get("properties");
        let title = props
            .and_then(|p| p.get(title_property))
            .and_then(|tp| tp.get("title"))
            .and_then(|arr| arr.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|t| t.get("plain_text").and_then(|s| s.as_str()))
                    .collect::<Vec<_>>()
                    .join("")
            })
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| format!("Zadanie {page_id}"));

        let status = props.and_then(|p| p.get(status_property)).and_then(|sp| {
            sp.get("status")
                .and_then(|s| s.get("name"))
                .and_then(|n| n.as_str())
                .or_else(|| {
                    sp.get("select")
                        .and_then(|s| s.get("name"))
                        .and_then(|n| n.as_str())
                })
                .map(|s| s.to_string())
        });

        items.push(NotionTaskRecord {
            notion_page_id: page_id.to_string(),
            title,
            status,
            notion_url,
            project_id: default_project_id,
            archived,
            last_synced_at: synced_at.to_string(),
        });
    }
    Ok(items)
}

pub fn list_cached_tasks(db: &Connection) -> rusqlite::Result<Vec<NotionTaskRecord>> {
    ensure_tables(db)?;
    let mut stmt = db.prepare(
        "SELECT notion_page_id, title, status, notion_url, project_id, archived, last_synced_at
         FROM notion_tasks
         ORDER BY archived ASC, title ASC",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok(NotionTaskRecord {
            notion_page_id: row.get(0)?,
            title: row.get(1)?,
            status: row.get(2)?,
            notion_url: row.get(3)?,
            project_id: row.get(4)?,
            archived: row.get::<_, i64>(5)? != 0,
            last_synced_at: row.get(6)?,
        })
    })?;
    rows.collect()
}

pub fn sync_with_transport<T: NotionTransport>(
    db: &mut Connection,
    config: &mut NotionConfig,
    token: &str,
    transport: &T,
    retry_delay_ms: u64,
) -> NotionSyncResult {
    let synced_at = Utc::now().to_rfc3339_opts(SecondsFormat::Secs, true);
    let mut retries_used = 0usize;
    let mut last_err: Option<String> = None;
    let mut raw_body: Option<String> = None;

    for attempt in 0..=MAX_SYNC_RETRIES {
        match transport.query_database(&config.database_id, token) {
            Ok(body) => {
                raw_body = Some(body);
                last_err = None;
                break;
            }
            Err(SyncFetchError::Fatal(msg)) => {
                last_err = Some(msg);
                break;
            }
            Err(SyncFetchError::Transient(msg)) => {
                last_err = Some(msg);
                if attempt < MAX_SYNC_RETRIES {
                    retries_used += 1;
                    if retry_delay_ms > 0 {
                        thread::sleep(Duration::from_millis(retry_delay_ms * (attempt as u64 + 1)));
                    }
                }
            }
        }
    }

    if let Some(err) = last_err {
        config.last_error = Some(err.clone());
        let cached = list_cached_tasks(db).unwrap_or_default();
        return NotionSyncResult {
            imported: 0,
            archived: 0,
            retries_used,
            synced_at,
            offline_preserved: true,
            error: Some(err),
            tasks: cached,
        };
    }

    let parsed = match parse_notion_query_response(
        raw_body.as_deref().unwrap_or(""),
        &config.title_property,
        &config.status_property,
        config.default_project_id,
        &synced_at,
    ) {
        Ok(items) => items,
        Err(err) => {
            config.last_error = Some(err.clone());
            let cached = list_cached_tasks(db).unwrap_or_default();
            return NotionSyncResult {
                imported: 0,
                archived: 0,
                retries_used,
                synced_at,
                offline_preserved: true,
                error: Some(err),
                tasks: cached,
            };
        }
    };

    if let Err(err) = ensure_tables(db) {
        let msg = format!("Błąd zapisu lokalnej bazy zadań Notion: {err}");
        config.last_error = Some(msg.clone());
        return NotionSyncResult {
            imported: 0,
            archived: 0,
            retries_used,
            synced_at,
            offline_preserved: true,
            error: Some(msg),
            tasks: vec![],
        };
    }

    let tx = match db.transaction() {
        Ok(t) => t,
        Err(err) => {
            let msg = format!("Nie można rozpocząć transakcji Notion: {err}");
            config.last_error = Some(msg.clone());
            return NotionSyncResult {
                imported: 0,
                archived: 0,
                retries_used,
                synced_at,
                offline_preserved: true,
                error: Some(msg),
                tasks: vec![],
            };
        }
    };

    let mut seen_ids: Vec<String> = Vec::with_capacity(parsed.len());
    for item in &parsed {
        seen_ids.push(item.notion_page_id.clone());
        if let Err(err) = tx.execute(
            "INSERT INTO notion_tasks (notion_page_id, title, status, notion_url, project_id, archived, last_synced_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(notion_page_id) DO UPDATE SET
               title = excluded.title,
               status = excluded.status,
               notion_url = excluded.notion_url,
               project_id = excluded.project_id,
               archived = excluded.archived,
               last_synced_at = excluded.last_synced_at",
            params![
                item.notion_page_id,
                item.title,
                item.status,
                item.notion_url,
                item.project_id,
                if item.archived { 1 } else { 0 },
                item.last_synced_at
            ],
        ) {
            let msg = format!("Błąd zapisu zadania Notion: {err}");
            config.last_error = Some(msg.clone());
            return NotionSyncResult {
                imported: 0,
                archived: 0,
                retries_used,
                synced_at,
                offline_preserved: true,
                error: Some(msg),
                tasks: vec![],
            };
        }
    }

    // Archive tasks that disappeared from Notion query without deleting local history (PTT-31).
    let mut archived_count = 0usize;
    let existing_ids: Vec<String> = tx
        .prepare("SELECT notion_page_id FROM notion_tasks WHERE archived = 0")
        .and_then(|mut stmt| {
            let rows = stmt.query_map([], |row| row.get(0))?;
            rows.collect()
        })
        .unwrap_or_default();

    for id in existing_ids {
        if !seen_ids.iter().any(|seen| seen == &id) {
            if let Ok(changed) = tx.execute(
                "UPDATE notion_tasks SET archived = 1 WHERE notion_page_id = ?1",
                params![id],
            ) {
                archived_count += changed;
            }
        }
    }

    if let Err(err) = tx.commit() {
        let msg = format!("Błąd zatwierdzania synchronizacji Notion: {err}");
        config.last_error = Some(msg.clone());
        return NotionSyncResult {
            imported: 0,
            archived: 0,
            retries_used,
            synced_at,
            offline_preserved: true,
            error: Some(msg),
            tasks: vec![],
        };
    }

    config.last_sync_at = Some(synced_at.clone());
    config.last_error = None;
    let tasks = list_cached_tasks(db).unwrap_or(parsed);

    NotionSyncResult {
        imported: seen_ids.len(),
        archived: archived_count,
        retries_used,
        synced_at,
        offline_preserved: false,
        error: None,
        tasks,
    }
}

#[tauri::command]
pub(super) fn get_notion_config(app: AppHandle) -> Cmd<NotionConfigView> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|_| "Nie można ustalić katalogu ustawień.")?;
    let config = read_config_file(&dir);
    let token = read_token_file(&dir);
    Ok(config_view(&config, token.as_deref()))
}

#[tauri::command]
pub(super) fn save_notion_config(
    app: AppHandle,
    database_id: String,
    title_property: String,
    status_property: String,
    default_project_id: Option<i64>,
    token: Option<String>,
) -> Cmd<NotionConfigView> {
    let normalized = normalize_database_id(&database_id)
        .ok_or_else(|| "Podaj poprawny identyfikator lub link do bazy Notion (32 znaki UUID).".to_string())?;
    let title = title_property.trim();
    if title.is_empty() {
        return Err("Nazwa kolumny tytułu nie może być pusta.".into());
    }
    let status = status_property.trim();
    if status.is_empty() {
        return Err("Nazwa kolumny statusu nie może być pusta.".into());
    }
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|_| "Nie można ustalić katalogu ustawień.")?;
    let mut config = read_config_file(&dir);
    config.database_id = normalized;
    config.title_property = title.to_string();
    config.status_property = status.to_string();
    config.default_project_id = default_project_id;
    write_config_file(&dir, &config).map_err(|_| "Nie udało się zapisać konfiguracji Notion.")?;

    if let Some(raw_token) = token.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
        save_preference(&dir, NOTION_TOKEN_FILE, &raw_token)
            .map_err(|_| "Nie udało się zapisać tokena Notion.")?;
    }
    let current_token = read_token_file(&dir);
    Ok(config_view(&config, current_token.as_deref()))
}

#[tauri::command]
pub(super) fn clear_notion_token(app: AppHandle) -> Cmd<NotionConfigView> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|_| "Nie można ustalić katalogu ustawień.")?;
    let token_path = dir.join(NOTION_TOKEN_FILE);
    if token_path.exists() {
        fs::remove_file(token_path).map_err(|_| "Nie udało się usunąć tokena Notion.")?;
    }
    let config = read_config_file(&dir);
    Ok(config_view(&config, None))
}

#[tauri::command]
pub(super) fn list_notion_tasks(state: State<'_, Shared>) -> Cmd<Vec<NotionTaskRecord>> {
    let tracker = locked(&state)?;
    list_cached_tasks(&tracker.db).map_err(|_| "Nie udało się odczytać zapisanych zadań Notion.".into())
}

#[tauri::command]
pub(super) fn sync_notion_tasks(app: AppHandle, state: State<'_, Shared>) -> Cmd<NotionSyncResult> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|_| "Nie można ustalić katalogu ustawień.")?;
    let mut config = read_config_file(&dir);
    if config.database_id.is_empty() {
        return Err("Najpierw zapisz identyfikator bazy Notion.".into());
    }
    let token = read_token_file(&dir)
        .ok_or_else(|| "Brak zapisanego tokena integracji Notion.".to_string())?;
    let mut tracker = locked(&state)?;
    let result = sync_with_transport(&mut tracker.db, &mut config, &token, &CurlNotionTransport, 250);
    let _ = write_config_file(&dir, &config);
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    struct MockTransport {
        responses: RefCell<Vec<Result<String, SyncFetchError>>>,
    }

    impl NotionTransport for MockTransport {
        fn query_database(&self, _database_id: &str, _token: &str) -> Result<String, SyncFetchError> {
            let mut queue = self.responses.borrow_mut();
            if queue.is_empty() {
                Err(SyncFetchError::Fatal("Brak danych testowych".into()))
            } else {
                queue.remove(0)
            }
        }
    }

    #[test]
    fn normalizes_database_url_and_masks_token() {
        assert_eq!(
            normalize_database_id("https://www.notion.so/418e1de1f67a8194bb2ff322c35744fe?v=123"),
            Some("418e1de1-f67a-8194-bb2f-f322c35744fe".into())
        );
        assert_eq!(normalize_database_id("invalid"), None);
        assert_eq!(mask_token("ntn_1234567890abcd"), Some("ntn_...abcd".into()));
    }

    #[test]
    fn retries_transient_error_preserves_offline_cache_and_archives_removed() {
        let mut db = Connection::open_in_memory().unwrap();
        let mut config = NotionConfig {
            database_id: "418e1de1-f67a-8194-bb2f-f322c35744fe".into(),
            title_property: "Nazwa".into(),
            status_property: "Status".into(),
            default_project_id: Some(7),
            ..Default::default()
        };

        let sample_one = r#"{
          "results": [
            {
              "id": "page-1",
              "archived": false,
              "url": "https://notion.so/page-1",
              "properties": {
                "Nazwa": { "title": [{ "plain_text": "DEV-19 Konfiguracja" }] },
                "Status": { "status": { "name": "W realizacji" } }
              }
            },
            {
              "id": "page-2",
              "archived": false,
              "url": "https://notion.so/page-2",
              "properties": {
                "Nazwa": { "title": [{ "plain_text": "DEV-20 Import" }] },
                "Status": { "select": { "name": "Gotowe" } }
              }
            }
          ]
        }"#;

        let transport = MockTransport {
            responses: RefCell::new(vec![
                Err(SyncFetchError::Transient("timeout".into())),
                Ok(sample_one.into()),
            ]),
        };

        let res1 = sync_with_transport(&mut db, &mut config, "secret_token", &transport, 0);
        assert_eq!(res1.error, None);
        assert_eq!(res1.retries_used, 1);
        assert_eq!(res1.imported, 2);
        assert_eq!(res1.tasks.len(), 2);

        // Total failure must preserve offline cached tasks (PTT-29, PTT-30).
        let failing = MockTransport {
            responses: RefCell::new(vec![Err(SyncFetchError::Fatal("401".into()))]),
        };
        let res2 = sync_with_transport(&mut db, &mut config, "secret_token", &failing, 0);
        assert!(res2.error.is_some());
        assert!(res2.offline_preserved);
        assert_eq!(res2.tasks.len(), 2);

        // Removing page-2 from Notion marks it archived locally (PTT-31).
        let sample_two = r#"{
          "results": [
            {
              "id": "page-1",
              "archived": false,
              "url": "https://notion.so/page-1",
              "properties": {
                "Nazwa": { "title": [{ "plain_text": "DEV-19 Konfiguracja" }] },
                "Status": { "status": { "name": "Zrobione" } }
              }
            }
          ]
        }"#;
        let res3 = sync_with_transport(
            &mut db,
            &mut config,
            "secret_token",
            &MockTransport {
                responses: RefCell::new(vec![Ok(sample_two.into())]),
            },
            0,
        );
        assert_eq!(res3.archived, 1);
        assert_eq!(res3.tasks.iter().filter(|t| t.archived).count(), 1);
        assert_eq!(res3.tasks.iter().filter(|t| !t.archived).count(), 1);
    }
}
