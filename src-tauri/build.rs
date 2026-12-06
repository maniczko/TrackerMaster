// Build profile for the MSIX packaging check (packaging/msix/New-TestMsix.ps1), classified in build_profile.rs:
// "testonly" = isolated identifier (tauri.isolated.conf.json, passed by `tauri build --config` as TAURI_CONFIG)
// with VITE_TRACKER_TEST_MODE=1 (Test variant); "production" = production identifier without test mode (Store
// variant); anything else is "mixed" and cannot be packaged. The identifier text alone proves nothing: the
// production code contains both identifiers.
include!("build_profile.rs");

fn identifier_in(json: &str) -> Option<String> {
    serde_json::from_str::<serde_json::Value>(json).ok()?.get("identifier")?.as_str().map(str::to_owned)
}

// Same order as tauri-build: tauri.conf.json, then the TAURI_CONFIG patch merged over it.
fn effective_identifier() -> Option<String> {
    let base = std::fs::read_to_string("tauri.conf.json").ok().and_then(|text| identifier_in(&text));
    match std::env::var("TAURI_CONFIG") {
        Ok(patch) => identifier_in(&patch).or(base),
        Err(_) => base,
    }
}

fn main() {
    println!("cargo:rerun-if-env-changed=TAURI_CONFIG");
    println!("cargo:rerun-if-env-changed=VITE_TRACKER_TEST_MODE");
    println!("cargo:rerun-if-changed=tauri.conf.json");
    println!("cargo:rerun-if-changed=build_profile.rs");
    let test_mode = std::env::var("VITE_TRACKER_TEST_MODE").ok();
    let identifier = effective_identifier();
    let profile = classify_build_profile(identifier.as_deref(), test_mode.as_deref());
    println!("cargo:rustc-env=TRACKER_BUILD_PROFILE={profile}");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows")
        && std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc")
    {
        if let Ok(dir) = std::env::var("CARGO_MANIFEST_DIR") {
            let manifest = std::path::PathBuf::from(dir).join("windows-test.manifest");
            println!("cargo:rerun-if-changed={}", manifest.display());
            println!("cargo:rustc-link-arg=/MANIFEST:EMBED");
            println!("cargo:rustc-link-arg=/MANIFESTINPUT:{}", manifest.display());
        }
        let attrs = tauri_build::Attributes::new()
            .windows_attributes(tauri_build::WindowsAttributes::new_without_app_manifest());
        tauri_build::try_build(attrs).expect("failed to run tauri-build");
    } else {
        tauri_build::build();
    }
}
