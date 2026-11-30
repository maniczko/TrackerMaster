// Build profile classification, shared by build.rs (include!) and the unit tests in src/main.rs.
// packaging/msix/New-TestMsix.ps1 packages only these two exact combinations:
// - "testonly": the isolated identifier (tauri.isolated.conf.json) AND VITE_TRACKER_TEST_MODE=1 -> Test variant;
// - "production": the production identifier (tauri.conf.json) AND no test mode -> Store variant.
// Every other combination is "mixed" and neither variant accepts it (for example a test-mode frontend with the
// production data folder, or the isolated data folder without the test banner).
pub const ISOLATED_IDENTIFIER: &str = "pl.tracker.personal.testonly";
pub const PRODUCTION_IDENTIFIER: &str = "pl.tracker.personal";

pub fn classify_build_profile(identifier: Option<&str>, test_mode: Option<&str>) -> &'static str {
    let test_mode = match test_mode {
        Some("1") => Some(true),
        None | Some("") | Some("0") => Some(false),
        Some(_) => None,
    };
    match (identifier, test_mode) {
        (Some(ISOLATED_IDENTIFIER), Some(true)) => "testonly",
        (Some(PRODUCTION_IDENTIFIER), Some(false)) => "production",
        _ => "mixed",
    }
}
