use tauri::{
    plugin::{Builder, TauriPlugin},
    Runtime,
};

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("tm-companion")
        .setup(|app, api| {
            #[cfg(target_os = "android")]
            let _ = api.register_android_plugin("pl.tracker.companion", "CompanionPlugin")?;
            let _ = (app, api);
            Ok(())
        })
        .build()
}
