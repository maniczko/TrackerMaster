//! DEV-18: optional per-user start at Windows logon, off by default, no administrator rights.
//!
//! Two mechanisms, chosen by how the process runs (PR #86 B1):
//! - **Store MSIX package:** the manifest's `windows.startupTask` extension, driven through WinRT
//!   `Windows.ApplicationModel.StartupTask`. A packaged app's writes under HKCU are copied to a
//!   private per-package location, so a HKCU\Run value written from the package is never read at
//!   logon; the package therefore never writes one.
//! - **Unpackaged build:** the classic HKCU\Software\Microsoft\Windows\CurrentVersion\Run value.
//!
//! Fail closed: every status is read back from Windows after a change, and "enabled" means only
//! what Windows confirms (a StartupTask in `Enabled`/`EnabledByPolicy`, or our own Run command
//! that Settings and policy have not turned off). Starting through autostart never starts a timer.

use serde::Serialize;
use std::path::Path;

/// The state Windows reports; the settings card shows exactly this.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AutostartState {
    Disabled,
    Enabled,
    /// Turned off in Settings (Apps → Startup) or Task Manager; only the user can turn it on there.
    DisabledByUser,
    /// Turned off by an administrator or group policy, or not supported on this platform.
    DisabledByPolicy,
    /// Turned on by an administrator or group policy; cannot be turned off in the app.
    EnabledByPolicy,
    /// Unpackaged only: a Run value with our name points to another program.
    OtherProgram,
}

impl AutostartState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Disabled => "disabled",
            Self::Enabled => "enabled",
            Self::DisabledByUser => "disabled_by_user",
            Self::DisabledByPolicy => "disabled_by_policy",
            Self::EnabledByPolicy => "enabled_by_policy",
            Self::OtherProgram => "other_program",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Mechanism {
    StartupTask,
    RunKey,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct AutostartStatus {
    /// True only when Windows confirms the app starts at the next logon.
    pub enabled: bool,
    pub state: AutostartState,
    /// Whether the app may change the setting (false for Settings- or policy-controlled states).
    pub can_change: bool,
    pub mechanism: Mechanism,
    pub packaged_msix: bool,
    /// Run value name (unpackaged) or empty (package).
    pub registry_value: String,
    /// The Run command found in the registry (unpackaged), if any.
    pub command: Option<String>,
    pub note: String,
}

impl AutostartStatus {
    pub fn new(state: AutostartState, mechanism: Mechanism, registry_value: String, command: Option<String>) -> Self {
        Self {
            enabled: matches!(state, AutostartState::Enabled | AutostartState::EnabledByPolicy),
            state,
            can_change: matches!(state, AutostartState::Disabled | AutostartState::Enabled | AutostartState::OtherProgram),
            mechanism,
            packaged_msix: mechanism == Mechanism::StartupTask,
            registry_value,
            command,
            note: note(state, mechanism),
        }
    }
}

const RUN_SUBKEY: &str = "Software\\Microsoft\\Windows\\CurrentVersion\\Run";
/// Written by Settings → Apps → Startup and Task Manager for Run entries.
const APPROVED_SUBKEY: &str = "Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run";
/// `DisableCurrentUserRun` (HKLM or HKCU) makes Windows ignore HKCU\Run.
const POLICY_SUBKEY: &str = "Software\\Microsoft\\Windows\\CurrentVersion\\Policies\\Explorer";
const TEST_IDENTIFIER: &str = "pl.tracker.personal.testonly";
/// `desktop:StartupTask TaskId` in packaging/msix/AppxManifest.template.xml (both identities).
pub const STARTUP_TASK_ID: &str = "TrackerMasterStartup";
pub const AUTOSTART_FLAG: &str = "--autostart";

pub fn value_name(identifier: &str) -> &'static str {
    if identifier == TEST_IDENTIFIER {
        "TrackerMasterTest"
    } else {
        "TrackerMaster"
    }
}

pub fn format_run_command(exe_path: &Path) -> Result<String, String> {
    let text = exe_path
        .to_str()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "Nie można ustalić ścieżki programu do autostartu.".to_string())?;
    if text.contains('\0') || text.contains('\r') || text.contains('\n') || text.contains('"') {
        return Err("Ścieżka programu zawiera znaki niedozwolone w wpisie autostartu.".into());
    }
    Ok(format!("\"{text}\" {AUTOSTART_FLAG}"))
}

pub fn launched_via_autostart<I, S>(args: I) -> bool
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    args.into_iter().any(|arg| arg.as_ref() == AUTOSTART_FLAG)
}

/// `Windows.ApplicationModel.StartupTaskState` (0..=4). Anything else is an error, never a guess.
pub fn state_from_task(value: i32) -> Result<AutostartState, String> {
    match value {
        0 => Ok(AutostartState::Disabled),
        1 => Ok(AutostartState::DisabledByUser),
        2 => Ok(AutostartState::Enabled),
        3 => Ok(AutostartState::DisabledByPolicy),
        4 => Ok(AutostartState::EnabledByPolicy),
        _ => Err(format!("Windows zwrócił nieznany stan autostartu pakietu ({value}).")),
    }
}

/// Unpackaged state from what the registry holds. `approved` is the StartupApproved\Run value:
/// Settings/Task Manager write 02 or 06 as the first byte for "on" and an odd value for "off";
/// anything we cannot read as "on" counts as turned off (fail closed).
pub fn run_key_state(value: Option<&str>, expected: &str, approved: Option<&[u8]>, policy_disabled: bool) -> AutostartState {
    if policy_disabled {
        return AutostartState::DisabledByPolicy;
    }
    let Some(command) = value.map(str::trim).filter(|v| !v.is_empty()) else {
        return AutostartState::Disabled;
    };
    if !command.eq_ignore_ascii_case(expected) {
        return AutostartState::OtherProgram;
    }
    match approved {
        None => AutostartState::Enabled,
        Some(bytes) if matches!(bytes.first(), Some(0x02) | Some(0x06)) => AutostartState::Enabled,
        Some(_) => AutostartState::DisabledByUser,
    }
}

pub fn note(state: AutostartState, mechanism: Mechanism) -> String {
    let base = match mechanism {
        Mechanism::StartupTask => "Wersja z pakietu MSIX: autostart to zadanie autostartu pakietu (StartupTask), a jego stan podaje Windows.",
        Mechanism::RunKey => "Dotyczy tylko bieżącego użytkownika (HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run).",
    };
    let detail = match state {
        AutostartState::Disabled | AutostartState::Enabled => "",
        AutostartState::DisabledByUser => " Autostart wyłączono w Ustawieniach Windows (Aplikacje → Autostart) lub w Menedżerze zadań. TrackerMaster nie może go włączyć sam — włącz go tam.",
        AutostartState::DisabledByPolicy => " Autostart jest wyłączony przez zasady (administrator lub zasady grupy) albo ta wersja Windows go nie obsługuje. Nie można go zmienić w aplikacji.",
        AutostartState::EnabledByPolicy => " Autostart jest włączony przez zasady (administrator lub zasady grupy). Nie można go wyłączyć w aplikacji.",
        AutostartState::OtherProgram => " Wpis autostartu o tej nazwie wskazuje inny program. Włączenie zastąpi go bieżącą ścieżką TrackerMaster; wyłączenie go nie usuwa.",
    };
    format!("{base}{detail} Uruchomienie przez autostart nigdy nie rozpoczyna pomiaru czasu.")
}

/// Registry locations used for the unpackaged build (tests pass their own subkeys under HKCU).
pub struct RunKeys<'a> {
    pub run: &'a str,
    pub approved: &'a str,
    /// Checked under HKLM and HKCU; `None` skips the policy check.
    pub policy: Option<&'a str>,
}

const PRODUCTION_KEYS: RunKeys<'static> = RunKeys { run: RUN_SUBKEY, approved: APPROVED_SUBKEY, policy: Some(POLICY_SUBKEY) };

#[cfg(windows)]
mod platform {
    use super::{format_run_command, run_key_state, AutostartState, AutostartStatus, Mechanism, RunKeys};
    use std::{ffi::OsStr, os::windows::ffi::OsStrExt, path::Path, ptr};
    use windows_sys::Win32::{
        Foundation::{ERROR_FILE_NOT_FOUND, ERROR_SUCCESS},
        System::Registry::{
            RegCloseKey, RegCreateKeyExW, RegDeleteValueW, RegOpenKeyExW, RegQueryValueExW,
            RegSetValueExW, HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_READ, KEY_WRITE,
            REG_DWORD, REG_EXPAND_SZ, REG_OPTION_NON_VOLATILE, REG_SZ,
        },
    };

    #[link(name = "kernel32")]
    extern "system" {
        fn GetCurrentPackageFullName(
            package_full_name_length: *mut u32,
            package_full_name: *mut u16,
        ) -> i32;
    }

    /// APPMODEL_ERROR_NO_PACKAGE: the process has no package identity.
    const APPMODEL_ERROR_NO_PACKAGE: i32 = 15700;
    const ERROR_INSUFFICIENT_BUFFER: i32 = 122;

    /// Whether the process runs with MSIX package identity. An unexpected answer is an error, so
    /// the app never falls back to HKCU\Run inside a package by mistake.
    pub fn is_packaged_msix() -> Result<bool, String> {
        let mut len: u32 = 0;
        let rc = unsafe { GetCurrentPackageFullName(&mut len, ptr::null_mut()) };
        match rc {
            0 | ERROR_INSUFFICIENT_BUFFER => Ok(true),
            APPMODEL_ERROR_NO_PACKAGE => Ok(false),
            other => Err(format!("Nie można ustalić, czy aplikacja działa z pakietu MSIX ({other}).")),
        }
    }

    pub(super) fn to_wide(value: &str) -> Vec<u16> {
        OsStr::new(value).encode_wide().chain(Some(0)).collect()
    }

    pub(super) struct RegKey(pub(super) HKEY);
    impl Drop for RegKey {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    RegCloseKey(self.0);
                }
            }
        }
    }

    pub(super) fn open_key(root: HKEY, subkey: &str, access: u32) -> Result<Option<RegKey>, u32> {
        let wide = to_wide(subkey);
        let mut handle: HKEY = ptr::null_mut();
        let rc = unsafe { RegOpenKeyExW(root, wide.as_ptr(), 0, access, &mut handle) };
        if rc == ERROR_FILE_NOT_FOUND {
            Ok(None)
        } else if rc == ERROR_SUCCESS {
            Ok(Some(RegKey(handle)))
        } else {
            Err(rc)
        }
    }

    pub(super) fn create_key(subkey: &str, access: u32) -> Result<RegKey, u32> {
        let wide = to_wide(subkey);
        let mut handle: HKEY = ptr::null_mut();
        let rc = unsafe {
            RegCreateKeyExW(
                HKEY_CURRENT_USER,
                wide.as_ptr(),
                0,
                ptr::null(),
                REG_OPTION_NON_VOLATILE,
                access,
                ptr::null(),
                &mut handle,
                ptr::null_mut(),
            )
        };
        if rc == ERROR_SUCCESS {
            Ok(RegKey(handle))
        } else {
            Err(rc)
        }
    }

    /// The raw value (type and bytes), `None` when it does not exist.
    fn query_raw(key: &RegKey, name: &str) -> Result<Option<(u32, Vec<u8>)>, ()> {
        let name_w = to_wide(name);
        let mut value_type: u32 = 0;
        let mut bytes: u32 = 0;
        let rc = unsafe {
            RegQueryValueExW(key.0, name_w.as_ptr(), ptr::null(), &mut value_type, ptr::null_mut(), &mut bytes)
        };
        if rc == ERROR_FILE_NOT_FOUND {
            return Ok(None);
        }
        if rc != ERROR_SUCCESS {
            return Err(());
        }
        let mut buf = vec![0u8; (bytes as usize).max(1)];
        let mut actual = u32::try_from(buf.len()).map_err(|_| ())?;
        let rc = unsafe {
            RegQueryValueExW(key.0, name_w.as_ptr(), ptr::null(), &mut value_type, buf.as_mut_ptr(), &mut actual)
        };
        if rc != ERROR_SUCCESS {
            return Err(());
        }
        buf.truncate(actual as usize);
        Ok(Some((value_type, buf)))
    }

    fn query_string(key: &RegKey, name: &str) -> Result<Option<String>, String> {
        let Some((value_type, bytes)) = query_raw(key, name)
            .map_err(|_| "Nie udało się odczytać wpisu autostartu w rejestrze Windows.".to_string())?
        else {
            return Ok(None);
        };
        if value_type != REG_SZ && value_type != REG_EXPAND_SZ {
            return Err("Wpis autostartu w rejestrze ma nieprawidłowy typ.".into());
        }
        let units: Vec<u16> = bytes.chunks_exact(2).map(|pair| u16::from_le_bytes([pair[0], pair[1]])).collect();
        let text = units.split(|&c| c == 0).next().unwrap_or(&[]);
        Ok(Some(String::from_utf16_lossy(text)))
    }

    fn policy_disables_run(subkey: &str) -> Result<bool, String> {
        for root in [HKEY_LOCAL_MACHINE, HKEY_CURRENT_USER] {
            let key = open_key(root, subkey, KEY_READ)
                .map_err(|_| "Nie udało się odczytać zasad autostartu Windows.".to_string())?;
            let Some(key) = key else { continue };
            let value = query_raw(&key, "DisableCurrentUserRun")
                .map_err(|_| "Nie udało się odczytać zasad autostartu Windows.".to_string())?;
            if let Some((value_type, bytes)) = value {
                // A policy value we cannot read as 0 counts as "Run disabled" (fail closed).
                let off = value_type == REG_DWORD && bytes.len() >= 4 && bytes[..4] == [0, 0, 0, 0];
                if !off {
                    return Ok(true);
                }
            }
        }
        Ok(false)
    }

    pub fn read_run_key(keys: &RunKeys, name: &str, exe_path: &Path) -> Result<AutostartStatus, String> {
        let expected = format_run_command(exe_path)?;
        let command = match open_key(HKEY_CURRENT_USER, keys.run, KEY_READ) {
            Ok(Some(key)) => query_string(&key, name)?,
            Ok(None) => None,
            Err(_) => return Err("Nie udało się otworzyć ustawień autostartu w rejestrze Windows.".into()),
        };
        let approved = match open_key(HKEY_CURRENT_USER, keys.approved, KEY_READ) {
            Ok(Some(key)) => query_raw(&key, name)
                .map_err(|_| "Nie udało się odczytać zgody na autostart w Ustawieniach Windows.".to_string())?
                .map(|(_, bytes)| bytes),
            Ok(None) => None,
            Err(_) => return Err("Nie udało się odczytać zgody na autostart w Ustawieniach Windows.".into()),
        };
        let policy = match keys.policy {
            Some(subkey) => policy_disables_run(subkey)?,
            None => false,
        };
        let state = run_key_state(command.as_deref(), &expected, approved.as_deref(), policy);
        Ok(AutostartStatus::new(state, Mechanism::RunKey, name.to_string(), command))
    }

    /// Writes or removes only our own value, then reads the state back from the registry.
    pub fn set_run_key(keys: &RunKeys, name: &str, exe_path: &Path, enabled: bool) -> Result<AutostartStatus, String> {
        let current = read_run_key(keys, name, exe_path)?;
        if enabled {
            if !current.can_change {
                return Ok(current);
            }
            let cmd = format_run_command(exe_path)?;
            let cmd_w = to_wide(&cmd);
            let key = create_key(keys.run, KEY_WRITE)
                .map_err(|_| "Nie udało się zapisać autostartu w rejestrze Windows.".to_string())?;
            let name_w = to_wide(name);
            let byte_len = u32::try_from(cmd_w.len() * 2)
                .map_err(|_| "Polecenie autostartu jest zbyt długie.".to_string())?;
            let rc = unsafe {
                RegSetValueExW(key.0, name_w.as_ptr(), 0, REG_SZ, cmd_w.as_ptr().cast::<u8>(), byte_len)
            };
            if rc != ERROR_SUCCESS {
                return Err("Nie udało się włączyć autostartu w rejestrze Windows.".into());
            }
        } else if current.command.is_some() && current.state != AutostartState::OtherProgram {
            // Never delete a value with our name that points to another program (N1).
            if let Some(key) = open_key(HKEY_CURRENT_USER, keys.run, KEY_WRITE)
                .map_err(|_| "Nie udało się otworzyć rejestru autostartu Windows.".to_string())?
            {
                let name_w = to_wide(name);
                let rc = unsafe { RegDeleteValueW(key.0, name_w.as_ptr()) };
                if rc != ERROR_SUCCESS && rc != ERROR_FILE_NOT_FOUND {
                    return Err("Nie udało się wyłączyć autostartu w rejestrze Windows.".into());
                }
            }
        }
        read_run_key(keys, name, exe_path)
    }

    #[cfg(test)]
    pub fn delete_test_key(subkey: &str) {
        use windows_sys::Win32::System::Registry::RegDeleteKeyW;
        let wide = to_wide(subkey);
        unsafe {
            RegDeleteKeyW(HKEY_CURRENT_USER, wide.as_ptr());
        }
    }

    #[cfg(test)]
    pub fn set_test_value(subkey: &str, name: &str, value_type: u32, data: &[u8]) {
        let key = create_key(subkey, KEY_WRITE).unwrap();
        let name_w = to_wide(name);
        let rc = unsafe { RegSetValueExW(key.0, name_w.as_ptr(), 0, value_type, data.as_ptr(), data.len() as u32) };
        assert_eq!(rc, ERROR_SUCCESS);
    }

    #[cfg(test)]
    pub fn test_string_value(subkey: &str, name: &str) -> Option<String> {
        let key = open_key(HKEY_CURRENT_USER, subkey, KEY_READ).unwrap()?;
        query_string(&key, name).unwrap()
    }
}

/// WinRT `Windows.ApplicationModel.StartupTask` for the packaged build. Only called with package
/// identity; every result is the state Windows reports after the call.
#[cfg(windows)]
mod startup_task {
    use super::{state_from_task, AutostartState, AutostartStatus, Mechanism, STARTUP_TASK_ID};
    use windows::core::HSTRING;
    use windows::ApplicationModel::StartupTask;

    fn code(error: &windows::core::Error) -> String {
        format!("{:#010x}", error.code().0)
    }

    fn task() -> Result<StartupTask, String> {
        StartupTask::GetAsync(&HSTRING::from(STARTUP_TASK_ID))
            .and_then(|operation| operation.join())
            .map_err(|e| format!("Windows nie zwrócił zadania autostartu pakietu ({}).", code(&e)))
    }

    fn state(task: &StartupTask) -> Result<AutostartState, String> {
        let state = task
            .State()
            .map_err(|e| format!("Nie udało się odczytać stanu autostartu pakietu ({}).", code(&e)))?;
        state_from_task(state.0)
    }

    pub fn status() -> Result<AutostartStatus, String> {
        Ok(AutostartStatus::new(state(&task()?)?, Mechanism::StartupTask, String::new(), None))
    }

    /// Enabling asks Windows (no consent dialog for packaged desktop apps); a task the user or a
    /// policy turned off is left alone. The answer is a fresh read of the task.
    pub fn set(enabled: bool) -> Result<AutostartStatus, String> {
        let task = task()?;
        match (enabled, state(&task)?) {
            (true, AutostartState::Disabled) => {
                task.RequestEnableAsync()
                    .and_then(|operation| operation.join())
                    .map_err(|e| format!("Windows odrzucił włączenie autostartu pakietu ({}).", code(&e)))?;
            }
            (false, AutostartState::Enabled) => {
                task.Disable()
                    .map_err(|e| format!("Windows odrzucił wyłączenie autostartu pakietu ({}).", code(&e)))?;
            }
            _ => {}
        }
        status()
    }
}

#[cfg(windows)]
fn read_status(identifier: &str) -> Result<AutostartStatus, String> {
    if platform::is_packaged_msix()? {
        startup_task::status()
    } else {
        let exe = std::env::current_exe()
            .map_err(|_| "Nie można odczytać ścieżki aplikacji TrackerMaster.".to_string())?;
        platform::read_run_key(&PRODUCTION_KEYS, value_name(identifier), &exe)
    }
}

#[cfg(windows)]
fn write_status(identifier: &str, enabled: bool) -> Result<AutostartStatus, String> {
    if platform::is_packaged_msix()? {
        startup_task::set(enabled)
    } else {
        let exe = std::env::current_exe()
            .map_err(|_| "Nie można odczytać ścieżki aplikacji TrackerMaster.".to_string())?;
        platform::set_run_key(&PRODUCTION_KEYS, value_name(identifier), &exe, enabled)
    }
}

#[cfg(not(windows))]
fn read_status(_identifier: &str) -> Result<AutostartStatus, String> {
    let _ = &PRODUCTION_KEYS;
    Err("Autostart Windows jest dostępny wyłącznie w systemie Windows.".into())
}

#[cfg(not(windows))]
fn write_status(_identifier: &str, _enabled: bool) -> Result<AutostartStatus, String> {
    Err("Autostart Windows jest dostępny wyłącznie w systemie Windows.".into())
}

async fn blocking<T: Send + 'static>(work: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|_| "Nie udało się sprawdzić autostartu Windows.".to_string())?
}

fn test_build(app: &tauri::AppHandle) -> bool {
    option_env!("VITE_TRACKER_TEST_MODE") == Some("1") && app.config().identifier == TEST_IDENTIFIER
}

#[tauri::command]
pub async fn get_autostart(app: tauri::AppHandle) -> Result<AutostartStatus, String> {
    let identifier = app.config().identifier.clone();
    blocking(move || read_status(&identifier)).await
}

#[tauri::command]
pub async fn set_autostart(app: tauri::AppHandle, enabled: bool) -> Result<AutostartStatus, String> {
    if test_build(&app) {
        use tauri::Manager as _;
        if let Ok(dir) = app.path().app_data_dir() {
            let marker = dir.join("fail-autostart-once.flag");
            if marker.exists() {
                let _ = std::fs::remove_file(&marker);
                return Err("Symulowany błąd zapisu autostartu w trybie testowym.".into());
            }
        }
    }
    let identifier = app.config().identifier.clone();
    blocking(move || write_status(&identifier, enabled)).await
}

/// Opens Settings → Apps → Startup, where the user turns a startup entry they disabled back on.
#[tauri::command]
pub fn open_startup_settings() -> Result<(), String> {
    #[cfg(windows)]
    {
        std::process::Command::new("explorer.exe")
            .arg("ms-settings:startupapps")
            .spawn()
            .map(|_| ())
            .map_err(|_| "Nie udało się otworzyć Ustawień Windows.".to_string())
    }
    #[cfg(not(windows))]
    {
        Err("Ustawienia autostartu są dostępne wyłącznie w systemie Windows.".into())
    }
}

/// Isolated test build only (msix-lifecycle): when the test leaves `autostart-probe.request` in the
/// test profile, run the same status/enable/disable path as the settings card once and write what
/// Windows answered to `autostart-probe.txt`. The probe ends disabled, as the profile started.
pub fn run_test_probe(app: &tauri::AppHandle) {
    use tauri::Manager as _;
    if !test_build(app) {
        return;
    }
    let Ok(dir) = app.path().app_data_dir() else { return };
    let request = dir.join("autostart-probe.request");
    if !request.exists() {
        return;
    }
    let _ = std::fs::remove_file(&request);
    let identifier = app.config().identifier.clone();
    std::thread::spawn(move || {
        let mut lines = Vec::new();
        let mut step = |label: &str, result: Result<AutostartStatus, String>| match result {
            Ok(status) => {
                lines.push(format!("{label}={} enabled={} mechanism={} packaged={}", status.state.as_str(), status.enabled,
                    match status.mechanism { Mechanism::StartupTask => "startup_task", Mechanism::RunKey => "run_key" }, status.packaged_msix));
                true
            }
            Err(error) => {
                lines.push(format!("{label}-error={}", error.replace(&['\r', '\n'][..], " ")));
                false
            }
        };
        let _ = step("initial", read_status(&identifier))
            && step("after_enable", write_status(&identifier, true))
            && step("reread_enabled", read_status(&identifier))
            && step("after_disable", write_status(&identifier, false))
            && step("reread_disabled", read_status(&identifier));
        lines.push("done".into());
        let partial = dir.join("autostart-probe.tmp");
        if std::fs::write(&partial, lines.join("\n") + "\n").is_ok() {
            let _ = std::fs::rename(&partial, dir.join("autostart-probe.txt"));
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn formats_and_validates_run_command() {
        let cmd = format_run_command(Path::new(r"C:\Program Files\TrackerMaster\tracker-master.exe"))
            .unwrap();
        assert_eq!(
            cmd,
            "\"C:\\Program Files\\TrackerMaster\\tracker-master.exe\" --autostart"
        );
        assert!(format_run_command(Path::new("")).is_err());
        assert!(format_run_command(Path::new("bad\"path.exe")).is_err());
        assert!(format_run_command(Path::new("bad\npath.exe")).is_err());
        assert_eq!(value_name("pl.tracker.personal"), "TrackerMaster");
        assert_eq!(value_name("pl.tracker.personal.testonly"), "TrackerMasterTest");
        assert!(launched_via_autostart(["tracker-master.exe", "--autostart"]));
        assert!(!launched_via_autostart(["tracker-master.exe"]));
    }

    // B1: the StartupTask states map one to one; only Enabled/EnabledByPolicy count as enabled, and
    // only Disabled/Enabled may be changed in the app. An unknown value is an error, not a guess.
    #[test]
    fn startup_task_states_are_shown_as_windows_reports_them() {
        let expected = [
            (0, AutostartState::Disabled, false, true),
            (1, AutostartState::DisabledByUser, false, false),
            (2, AutostartState::Enabled, true, true),
            (3, AutostartState::DisabledByPolicy, false, false),
            (4, AutostartState::EnabledByPolicy, true, false),
        ];
        for (value, state, enabled, can_change) in expected {
            assert_eq!(state_from_task(value).unwrap(), state);
            let status = AutostartStatus::new(state, Mechanism::StartupTask, String::new(), None);
            assert_eq!((status.enabled, status.can_change, status.packaged_msix), (enabled, can_change, true), "{value}");
            assert!(status.note.contains("StartupTask") && status.note.contains("nigdy nie rozpoczyna pomiaru"));
        }
        assert!(state_from_task(5).is_err());
        assert!(state_from_task(-1).is_err());
        assert!(AutostartStatus::new(AutostartState::DisabledByUser, Mechanism::StartupTask, String::new(), None).note.contains("Ustawieniach Windows"));
        assert!(AutostartStatus::new(AutostartState::DisabledByPolicy, Mechanism::StartupTask, String::new(), None).note.contains("zasady"));
        let json = serde_json::to_value(AutostartStatus::new(AutostartState::DisabledByUser, Mechanism::StartupTask, String::new(), None)).unwrap();
        assert_eq!(json["state"], "disabled_by_user");
        assert_eq!(json["mechanism"], "startup_task");
    }

    // Unpackaged: "enabled" only for our own command that Settings and policy leave on (N1, N5).
    #[test]
    fn run_key_state_is_enabled_only_when_windows_would_run_our_command() {
        let ours = "\"C:\\Apps\\tracker-master.exe\" --autostart";
        assert_eq!(run_key_state(None, ours, None, false), AutostartState::Disabled);
        assert_eq!(run_key_state(Some("  "), ours, None, false), AutostartState::Disabled);
        assert_eq!(run_key_state(Some(ours), ours, None, false), AutostartState::Enabled);
        assert_eq!(run_key_state(Some(ours.to_uppercase().as_str()), ours, None, false), AutostartState::Enabled);
        assert_eq!(run_key_state(Some("\"C:\\Other\\other.exe\""), ours, None, false), AutostartState::OtherProgram);
        assert_eq!(run_key_state(Some(ours), ours, Some(&[0x02, 0, 0, 0]), false), AutostartState::Enabled);
        assert_eq!(run_key_state(Some(ours), ours, Some(&[0x06, 0, 0, 0]), false), AutostartState::Enabled);
        assert_eq!(run_key_state(Some(ours), ours, Some(&[0x03, 0, 0, 0]), false), AutostartState::DisabledByUser);
        assert_eq!(run_key_state(Some(ours), ours, Some(&[0x07, 0, 0, 0]), false), AutostartState::DisabledByUser);
        assert_eq!(run_key_state(Some(ours), ours, Some(&[]), false), AutostartState::DisabledByUser);
        assert_eq!(run_key_state(Some(ours), ours, None, true), AutostartState::DisabledByPolicy);
        assert_eq!(run_key_state(None, ours, None, true), AutostartState::DisabledByPolicy);
        let other = AutostartStatus::new(AutostartState::OtherProgram, Mechanism::RunKey, "TrackerMasterTest".into(), None);
        assert!(!other.enabled && other.can_change && !other.packaged_msix && other.note.contains("inny program"));
        let json = serde_json::to_value(&other).unwrap();
        assert_eq!(json["state"], "other_program");
        assert_eq!(json["mechanism"], "run_key");
    }

    #[cfg(windows)]
    struct TestKeys { run: String, approved: String, policy: String }

    #[cfg(windows)]
    impl TestKeys {
        fn new(label: &str) -> Self {
            let pid = std::process::id();
            Self {
                run: format!("Software\\TrackerMasterUnitTest\\{label}_Run_{pid}"),
                approved: format!("Software\\TrackerMasterUnitTest\\{label}_Approved_{pid}"),
                policy: format!("Software\\TrackerMasterUnitTest\\{label}_Policy_{pid}"),
            }
        }
        fn keys(&self) -> RunKeys<'_> {
            RunKeys { run: &self.run, approved: &self.approved, policy: Some(&self.policy) }
        }
    }

    #[cfg(windows)]
    impl Drop for TestKeys {
        fn drop(&mut self) {
            for key in [&self.run, &self.approved, &self.policy] {
                platform::delete_test_key(key);
            }
            platform::delete_test_key("Software\\TrackerMasterUnitTest");
        }
    }

    #[cfg(windows)]
    #[test]
    fn windows_hkcu_run_toggle_persists_and_cleans_up() {
        let keys = TestKeys::new("Toggle");
        let name = value_name("pl.tracker.personal.testonly");
        let exe = PathBuf::from(r"C:\Apps\Tracker Master\tracker-master.exe");

        let initial = platform::read_run_key(&keys.keys(), name, &exe).unwrap();
        assert!(!initial.enabled);
        assert_eq!(initial.command, None);

        let enabled = platform::set_run_key(&keys.keys(), name, &exe, true).unwrap();
        assert!(enabled.enabled);
        assert_eq!(
            enabled.command.as_deref(),
            Some("\"C:\\Apps\\Tracker Master\\tracker-master.exe\" --autostart")
        );

        let read_back = platform::read_run_key(&keys.keys(), name, &exe).unwrap();
        assert!(read_back.enabled);
        assert_eq!(read_back.command, enabled.command);

        let disabled = platform::set_run_key(&keys.keys(), name, &exe, false).unwrap();
        assert!(!disabled.enabled);
        assert_eq!(disabled.command, None);

        let after_disable = platform::read_run_key(&keys.keys(), name, &exe).unwrap();
        assert!(!after_disable.enabled);
        assert_eq!(after_disable.command, None);
    }

    // N5 / fail closed: Settings (StartupApproved) and policy (DisableCurrentUserRun) win over our
    // Run value; the card then says so and the app does not try to override them.
    #[cfg(windows)]
    #[test]
    fn windows_settings_and_policy_turn_off_our_run_value_and_the_status_says_so() {
        use windows_sys::Win32::System::Registry::{REG_BINARY, REG_DWORD};
        let keys = TestKeys::new("Approved");
        let name = value_name("pl.tracker.personal.testonly");
        let exe = PathBuf::from(r"C:\Apps\Tracker Master\tracker-master.exe");
        assert!(platform::set_run_key(&keys.keys(), name, &exe, true).unwrap().enabled);

        platform::set_test_value(&keys.approved, name, REG_BINARY, &[0x03, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
        let by_user = platform::read_run_key(&keys.keys(), name, &exe).unwrap();
        assert_eq!((by_user.state, by_user.enabled, by_user.can_change), (AutostartState::DisabledByUser, false, false));
        // Turning it on again from the app changes nothing: only the user can, in Settings.
        assert_eq!(platform::set_run_key(&keys.keys(), name, &exe, true).unwrap().state, AutostartState::DisabledByUser);

        platform::set_test_value(&keys.approved, name, REG_BINARY, &[0x02, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
        assert_eq!(platform::read_run_key(&keys.keys(), name, &exe).unwrap().state, AutostartState::Enabled);

        platform::set_test_value(&keys.policy, "DisableCurrentUserRun", REG_DWORD, &1u32.to_le_bytes());
        let by_policy = platform::read_run_key(&keys.keys(), name, &exe).unwrap();
        assert_eq!((by_policy.state, by_policy.enabled, by_policy.can_change), (AutostartState::DisabledByPolicy, false, false));
        platform::set_test_value(&keys.policy, "DisableCurrentUserRun", REG_DWORD, &0u32.to_le_bytes());
        assert_eq!(platform::read_run_key(&keys.keys(), name, &exe).unwrap().state, AutostartState::Enabled);

        assert!(!platform::set_run_key(&keys.keys(), name, &exe, false).unwrap().enabled);
        assert_eq!(platform::test_string_value(&keys.run, name), None);
    }

    // N1: a value with our name that points to another program is reported, replaced only on an
    // explicit "enable" and never deleted by "disable".
    #[cfg(windows)]
    #[test]
    fn windows_run_value_of_another_program_is_never_deleted() {
        use windows_sys::Win32::System::Registry::REG_SZ;
        let keys = TestKeys::new("Other");
        let name = value_name("pl.tracker.personal.testonly");
        let exe = PathBuf::from(r"C:\Apps\Tracker Master\tracker-master.exe");
        let other = "\"C:\\Other\\other.exe\"";
        let wide: Vec<u8> = other.encode_utf16().chain(Some(0)).flat_map(u16::to_le_bytes).collect();
        platform::set_test_value(&keys.run, name, REG_SZ, &wide);

        let found = platform::read_run_key(&keys.keys(), name, &exe).unwrap();
        assert_eq!((found.state, found.enabled), (AutostartState::OtherProgram, false));
        assert_eq!(found.command.as_deref(), Some(other));
        let kept = platform::set_run_key(&keys.keys(), name, &exe, false).unwrap();
        assert_eq!(kept.state, AutostartState::OtherProgram);
        assert_eq!(platform::test_string_value(&keys.run, name).as_deref(), Some(other));

        let replaced = platform::set_run_key(&keys.keys(), name, &exe, true).unwrap();
        assert_eq!(replaced.state, AutostartState::Enabled);
        assert_eq!(replaced.command.as_deref(), Some("\"C:\\Apps\\Tracker Master\\tracker-master.exe\" --autostart"));
        assert!(!platform::set_run_key(&keys.keys(), name, &exe, false).unwrap().enabled);
    }

    // A unit test runs without package identity, so it takes the HKCU\Run path, never StartupTask.
    #[cfg(windows)]
    #[test]
    fn unit_test_process_is_not_packaged() {
        assert_eq!(platform::is_packaged_msix(), Ok(false));
    }
}
