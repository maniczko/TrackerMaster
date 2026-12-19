//! Persistent per-user data directory resolution outside AppData virtualization.
//!
//! MSIX Store packages cannot declare `unvirtualizedResources` (Microsoft Store policy 10.6.3).
//! Storing TrackerMaster data under `%USERPROFILE%\TrackerMaster\<identifier>` keeps user data
//! private to the current Windows account, unvirtualized across MSIX updates and normal
//! uninstall/reinstall, and isolated between `pl.tracker.personal` and
//! `pl.tracker.personal.testonly`, while legacy installs under `%APPDATA%\<identifier>` are
//! detected for safe one-time migration.

use std::path::{Path, PathBuf};
use tauri::Manager;

pub const PERSISTENT_ROOT_FOLDER: &str = "TrackerMaster";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AppDataPaths {
    pub data_dir: PathBuf,
    pub legacy_dir: PathBuf,
}

pub fn persistent_data_dir_from_profile(profile_dir: &Path, identifier: &str) -> PathBuf {
    profile_dir.join(PERSISTENT_ROOT_FOLDER).join(identifier)
}

pub fn resolve_paths_with(profile_dir: &Path, legacy_dir: &Path, identifier: &str) -> AppDataPaths {
    AppDataPaths {
        data_dir: persistent_data_dir_from_profile(profile_dir, identifier),
        legacy_dir: legacy_dir.to_path_buf(),
    }
}

pub fn resolve_paths(app: &tauri::AppHandle) -> Result<AppDataPaths, String> {
    let identifier = app.config().identifier.as_str();
    let profile_dir = app
        .path()
        .home_dir()
        .map_err(|_| "Nie można ustalić katalogu profilu użytkownika.".to_string())?;
    let legacy_dir = app
        .path()
        .app_data_dir()
        .map_err(|_| "Nie można ustalić poprzedniego katalogu danych aplikacji.".to_string())?;
    Ok(resolve_paths_with(&profile_dir, &legacy_dir, identifier))
}

pub fn data_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    resolve_paths(app).map(|paths| paths.data_dir)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn isolates_production_and_test_identifiers_and_supports_unicode_profiles() {
        let profile = PathBuf::from(r"C:\Users\Łukasz Żynda");
        let legacy_prod = PathBuf::from(r"C:\Users\Łukasz Żynda\AppData\Roaming\pl.tracker.personal");
        let legacy_test = PathBuf::from(
            r"C:\Users\Łukasz Żynda\AppData\Roaming\pl.tracker.personal.testonly",
        );

        let prod = resolve_paths_with(&profile, &legacy_prod, "pl.tracker.personal");
        let test = resolve_paths_with(&profile, &legacy_test, "pl.tracker.personal.testonly");

        assert_eq!(
            prod.data_dir,
            PathBuf::from(r"C:\Users\Łukasz Żynda\TrackerMaster\pl.tracker.personal")
        );
        assert_eq!(
            test.data_dir,
            PathBuf::from(r"C:\Users\Łukasz Żynda\TrackerMaster\pl.tracker.personal.testonly")
        );
        assert_ne!(prod.data_dir, test.data_dir);
        assert_ne!(prod.data_dir, prod.legacy_dir);
    }
}
