//! Notification-area (tray) icon that shows the measurement state.
//!
//! Owner decision 06.12.2026, concept A "Pierścień" (premium-ui-makiety/09-ikony-marka.html, section 3): a monochrome
//! glyph without a plate in three states — idle (the mark), running (accent-filled centre) and attention (amber badge:
//! a timer to verify, a period to resolve or an open idle prompt) — each for a light and a dark taskbar. The variant
//! follows the taskbar (`SystemUsesLightTheme`), not the app theme, and is checked again on every report, so a theme
//! change while the app runs swaps the icon on the next report.
//!
//! The main window reports the state (`set_tray_state`); it knows the same facts it shows on screen. The icon only
//! mirrors them: it never reads or changes time data, and a failure to update it changes nothing else.
//! The images are raw straight-alpha RGBA made by `icons/source/generate-tray-icons.mjs`, so no image decoder feature
//! of Tauri is needed.
use std::sync::Mutex;
use tauri::{AppHandle, Manager, Runtime};

pub const TRAY_ID: &str = "tracker-tray";
pub const SIZES: [u32; 4] = [16, 20, 24, 32];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TrayState { Idle, Running, Attention }

impl TrayState {
    pub fn parse(value: &str) -> Result<Self, String> {
        match value {
            "idle" => Ok(Self::Idle),
            "running" => Ok(Self::Running),
            "attention" => Ok(Self::Attention),
            _ => Err(format!("Nieznany stan ikony zasobnika: {value}")),
        }
    }

    pub fn tooltip(self) -> &'static str {
        match self {
            Self::Idle => "TrackerMaster",
            Self::Running => "TrackerMaster — pomiar trwa",
            Self::Attention => "TrackerMaster — wymaga uwagi",
        }
    }
}

macro_rules! glyph {
    ($state:literal, $theme:literal, $size:literal) => {
        include_bytes!(concat!(env!("CARGO_MANIFEST_DIR"), "/icons/tray/", $state, "-", $theme, "-", $size, ".rgba"))
    };
}

/// RGBA pixels of one variant; `size` is one of `SIZES` (anything else falls back to 32 px).
pub fn pixels(state: TrayState, light: bool, size: u32) -> &'static [u8] {
    use TrayState::*;
    match (state, light, size) {
        (Idle, true, 16) => glyph!("idle", "light", "16"),
        (Idle, true, 20) => glyph!("idle", "light", "20"),
        (Idle, true, 24) => glyph!("idle", "light", "24"),
        (Idle, true, _) => glyph!("idle", "light", "32"),
        (Idle, false, 16) => glyph!("idle", "dark", "16"),
        (Idle, false, 20) => glyph!("idle", "dark", "20"),
        (Idle, false, 24) => glyph!("idle", "dark", "24"),
        (Idle, false, _) => glyph!("idle", "dark", "32"),
        (Running, true, 16) => glyph!("running", "light", "16"),
        (Running, true, 20) => glyph!("running", "light", "20"),
        (Running, true, 24) => glyph!("running", "light", "24"),
        (Running, true, _) => glyph!("running", "light", "32"),
        (Running, false, 16) => glyph!("running", "dark", "16"),
        (Running, false, 20) => glyph!("running", "dark", "20"),
        (Running, false, 24) => glyph!("running", "dark", "24"),
        (Running, false, _) => glyph!("running", "dark", "32"),
        (Attention, true, 16) => glyph!("attention", "light", "16"),
        (Attention, true, 20) => glyph!("attention", "light", "20"),
        (Attention, true, 24) => glyph!("attention", "light", "24"),
        (Attention, true, _) => glyph!("attention", "light", "32"),
        (Attention, false, 16) => glyph!("attention", "dark", "16"),
        (Attention, false, 20) => glyph!("attention", "dark", "20"),
        (Attention, false, 24) => glyph!("attention", "dark", "24"),
        (Attention, false, _) => glyph!("attention", "dark", "32"),
    }
}

/// The smallest drawn size that covers the system's small-icon size (16 px at 100 %, 20 at 125 %, 24 at 150 %).
pub fn pick_size(small_icon: i32) -> u32 {
    SIZES.iter().copied().find(|&size| size as i32 >= small_icon).unwrap_or(32)
}

#[cfg(windows)]
fn taskbar_is_light() -> bool {
    #[link(name = "advapi32")]
    extern "system" {
        fn RegGetValueW(key: isize, sub_key: *const u16, value: *const u16, flags: u32, kind: *mut u32, data: *mut std::ffi::c_void, size: *mut u32) -> i32;
    }
    // HKEY_CURRENT_USER is the sign-extended handle value 0x80000001.
    const HKEY_CURRENT_USER: isize = 0x8000_0001_u32 as i32 as isize;
    const RRF_RT_REG_DWORD: u32 = 0x0000_0010;
    let wide = |text: &str| text.encode_utf16().chain(std::iter::once(0)).collect::<Vec<u16>>();
    let key = wide(r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize");
    let name = wide("SystemUsesLightTheme");
    let mut value: u32 = 0;
    let mut size = std::mem::size_of::<u32>() as u32;
    // SAFETY: both strings are NUL-terminated and live until the call returns; `value` holds the DWORD it asks for.
    let status = unsafe {
        RegGetValueW(HKEY_CURRENT_USER, key.as_ptr(), name.as_ptr(), RRF_RT_REG_DWORD, std::ptr::null_mut(),
            &mut value as *mut u32 as *mut std::ffi::c_void, &mut size)
    };
    // A missing value means an older Windows default: a dark taskbar.
    status == 0 && value != 0
}

#[cfg(not(windows))]
fn taskbar_is_light() -> bool { false }

#[cfg(windows)]
fn small_icon_size() -> i32 {
    #[link(name = "user32")]
    extern "system" { fn GetSystemMetrics(index: i32) -> i32; }
    const SM_CXSMICON: i32 = 49;
    // SAFETY: GetSystemMetrics takes a plain index and has no other inputs.
    unsafe { GetSystemMetrics(SM_CXSMICON) }
}

#[cfg(not(windows))]
fn small_icon_size() -> i32 { 16 }

/// The variant shown now, so repeated reports of the same state do not redraw the icon.
#[derive(Default)]
pub struct TrayShown(Mutex<Option<(TrayState, bool, u32)>>);

pub fn show<R: Runtime>(app: &AppHandle<R>, state: TrayState) -> Result<(), String> {
    let wanted = (state, taskbar_is_light(), pick_size(small_icon_size()));
    let shown = app.state::<TrayShown>();
    let mut current = shown.0.lock().map_err(|_| "Stan ikony zasobnika jest niedostępny.".to_string())?;
    if *current == Some(wanted) {
        return Ok(());
    }
    let tray = app.tray_by_id(TRAY_ID).ok_or_else(|| "Brak ikony zasobnika.".to_string())?;
    let (state, light, size) = wanted;
    tray.set_icon(Some(tauri::image::Image::new_owned(pixels(state, light, size).to_vec(), size, size)))
        .map_err(|error| error.to_string())?;
    tray.set_tooltip(Some(state.tooltip())).map_err(|error| error.to_string())?;
    *current = Some(wanted);
    Ok(())
}

#[tauri::command]
pub fn set_tray_state(app: AppHandle, state: String) -> Result<(), String> {
    show(&app, TrayState::parse(&state)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pixel(state: TrayState, light: bool, size: u32, x: u32, y: u32) -> [u8; 4] {
        let data = pixels(state, light, size);
        let at = ((y * size + x) * 4) as usize;
        [data[at], data[at + 1], data[at + 2], data[at + 3]]
    }

    #[test]
    fn every_variant_is_a_full_image_with_a_visible_glyph() {
        for state in [TrayState::Idle, TrayState::Running, TrayState::Attention] {
            for light in [true, false] {
                for size in SIZES {
                    let data = pixels(state, light, size);
                    assert_eq!(data.len(), (size * size * 4) as usize, "{state:?} light={light} {size} px");
                    let opaque = data.chunks(4).filter(|px| px[3] > 128).count();
                    assert!(opaque > (size * size / 10) as usize, "{state:?} light={light} {size} px draws the glyph");
                    assert!(data.chunks(4).any(|px| px[3] == 0), "{state:?} light={light} {size} px keeps a transparent background");
                }
            }
        }
    }

    #[test]
    fn the_glyph_contrasts_with_its_taskbar_and_the_states_differ_where_the_mockup_says() {
        // The ring is dark on a light taskbar and white on a dark one (left edge of the ring, middle row).
        let ring = |light| pixels(TrayState::Idle, light, 32).chunks(4).filter(|px| px[3] > 200).map(|px| px[0] as u32 + px[1] as u32 + px[2] as u32).max().unwrap();
        assert!(ring(true) < 200, "light taskbar: a dark glyph");
        assert!(ring(false) > 600, "dark taskbar: a white glyph");
        // Running fills the centre with the accent; idle leaves it empty.
        assert_eq!(pixel(TrayState::Idle, true, 32, 16, 16)[3], 0);
        let centre = pixel(TrayState::Running, true, 32, 16, 16);
        assert!(centre[3] > 200 && centre[1] > centre[0], "teal centre: {centre:?}");
        // Attention adds the amber badge at the lower right (grid 12.4, 12.4); idle has no amber there.
        let badge = pixel(TrayState::Attention, false, 32, 25, 25);
        assert!(badge[3] > 200 && badge[0] > badge[1] && badge[1] > badge[2], "amber badge: {badge:?}");
        assert_ne!(pixel(TrayState::Idle, false, 32, 25, 25), badge);
    }

    #[test]
    fn sizes_follow_the_system_small_icon_and_unknown_states_are_refused() {
        assert_eq!(pick_size(16), 16);
        assert_eq!(pick_size(18), 20);
        assert_eq!(pick_size(24), 24);
        assert_eq!(pick_size(25), 32);
        assert_eq!(pick_size(48), 32);
        assert_eq!(TrayState::parse("running"), Ok(TrayState::Running));
        assert!(TrayState::parse("paused").is_err());
        assert_eq!(TrayState::Attention.tooltip(), "TrackerMaster — wymaga uwagi");
    }
}
