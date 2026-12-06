//! Android runtime bridges and cross-platform testable helpers:
//! - Same-boot running-clock persistence (`Settings.Global.BOOT_COUNT` + `CLOCK_BOOTTIME`)
//! - Safe MediaStore `Downloads/TrackerMaster` export writer (zero permissions on API 30+)
//! - Filename sanitization for CSV/XLSX/encrypted-backup exports

#[cfg(any(target_os = "android", test))]
use serde::{Deserialize, Serialize};
#[cfg(any(target_os = "android", test))]
use std::path::{Path, PathBuf};

#[cfg(any(target_os = "android", test))]
pub const CLOCK_ANCHOR_FILE: &str = "android_running_clock.json";

#[cfg(any(target_os = "android", test))]
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq)]
pub struct ClockAnchor {
    pub entry_id: i64,
    pub boot_count: u64,
    pub boot_ms: u64,
}

/// Validate a single-segment export filename (no path separators, traversal, or control bytes).
pub fn sanitize_export_filename(name: &str) -> Result<String, String> {
    let trimmed = name.trim();
    if trimmed.is_empty()
        || trimmed.len() > 160
        || trimmed == "."
        || trimmed == ".."
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains('\0')
        || trimmed.chars().any(char::is_control)
    {
        return Err("Nieprawidłowa nazwa pliku eksportu.".into());
    }
    Ok(trimmed.to_string())
}

#[cfg(any(target_os = "android", test))]
fn anchor_path(dir: &Path) -> PathBuf {
    dir.join(CLOCK_ANCHOR_FILE)
}

/// Persist the current running timer's monotonic boot anchor atomically.
#[cfg(any(target_os = "android", test))]
pub fn save_clock_anchor(dir: &Path, anchor: &ClockAnchor) -> Result<(), String> {
    let payload = serde_json::to_vec(anchor)
        .map_err(|_| "Nie udało się przygotować stanu zegara.".to_string())?;
    let target = anchor_path(dir);
    let temp = dir.join(format!("{CLOCK_ANCHOR_FILE}.{}.partial", std::process::id()));
    std::fs::write(&temp, &payload)
        .map_err(|_| "Nie udało się zapisać stanu zegara.".to_string())?;
    if let Err(err) = std::fs::rename(&temp, &target) {
        let _ = std::fs::remove_file(&temp);
        return Err(format!("Nie udało się sfinalizować stanu zegara: {err}"));
    }
    Ok(())
}

/// Read the saved running-clock anchor, returning `None` if absent or unreadable.
#[cfg(any(target_os = "android", test))]
pub fn load_clock_anchor(dir: &Path) -> Option<ClockAnchor> {
    let bytes = std::fs::read(anchor_path(dir)).ok()?;
    serde_json::from_slice::<ClockAnchor>(&bytes).ok()
}

/// Remove any saved running-clock anchor after stop, recovery, or restore.
#[cfg(any(target_os = "android", test))]
pub fn clear_clock_anchor(dir: &Path) {
    let _ = std::fs::remove_file(anchor_path(dir));
}

/// Verify that the saved clock anchor belongs to `active_entry_id` and was recorded
/// during the same OS boot session (`BOOT_COUNT` matches and `CLOCK_BOOTTIME` did not reset).
#[cfg(any(target_os = "android", test))]
pub fn verify_clock_anchor(
    anchor: &ClockAnchor,
    active_entry_id: i64,
    current_boot_count: Option<u64>,
    current_boot_ms: Option<u64>,
) -> Option<u64> {
    let boot_count = current_boot_count?;
    let now_boot_ms = current_boot_ms?;
    if anchor.entry_id != active_entry_id
        || anchor.boot_count == 0
        || anchor.boot_count != boot_count
        || now_boot_ms < anchor.boot_ms
    {
        return None;
    }
    Some(anchor.boot_ms)
}

#[cfg(target_os = "android")]
mod jni_bridge {
    use super::sanitize_export_filename;
    use jni::objects::{JObject, JValue};
    use jni::JNIEnv;
    use std::mem::ManuallyDrop;

    fn clear_exception(env: &mut JNIEnv<'_>) {
        if env.exception_check().unwrap_or(false) {
            let _ = env.exception_clear();
        }
    }

    fn with_android_context<T>(
        f: impl FnOnce(&mut JNIEnv<'_>, &JObject<'_>) -> jni::errors::Result<T>,
    ) -> Option<T> {
        let ctx = ndk_context::android_context();
        if ctx.vm().is_null() || ctx.context().is_null() {
            return None;
        }
        let vm = unsafe { jni::JavaVM::from_raw(ctx.vm().cast()) }.ok()?;
        let mut env = vm.attach_current_thread().ok()?;
        let context = ManuallyDrop::new(unsafe { JObject::from_raw(ctx.context().cast()) });
        match f(&mut env, &context) {
            Ok(value) => Some(value),
            Err(_) => {
                clear_exception(&mut env);
                None
            }
        }
    }

    fn read_boot_count_inner(
        env: &mut JNIEnv<'_>,
        context: &JObject<'_>,
    ) -> jni::errors::Result<Option<u64>> {
        let resolver = env
            .call_method(
                context,
                "getContentResolver",
                "()Landroid/content/ContentResolver;",
                &[],
            )?
            .l()?;
        if resolver.is_null() {
            return Ok(None);
        }
        let settings_class = env.find_class("android/provider/Settings$Global")?;
        let key = env
            .get_static_field(&settings_class, "BOOT_COUNT", "Ljava/lang/String;")?
            .l()?;
        let count = env
            .call_static_method(
                &settings_class,
                "getInt",
                "(Landroid/content/ContentResolver;Ljava/lang/String;I)I",
                &[
                    JValue::Object(&resolver),
                    JValue::Object(&key),
                    JValue::Int(-1),
                ],
            )?
            .i()?;
        Ok((count > 0).then_some(count as u64))
    }

    pub fn read_boot_count() -> Option<u64> {
        with_android_context(read_boot_count_inner).flatten()
    }

    fn put_content_string(
        env: &mut JNIEnv<'_>,
        values: &JObject<'_>,
        key: &JObject<'_>,
        val: &str,
    ) -> jni::errors::Result<()> {
        let jval = env.new_string(val)?;
        env.call_method(
            values,
            "put",
            "(Ljava/lang/String;Ljava/lang/String;)V",
            &[JValue::Object(key), JValue::Object(&jval)],
        )?;
        Ok(())
    }

    fn put_content_int(
        env: &mut JNIEnv<'_>,
        values: &JObject<'_>,
        key: &JObject<'_>,
        val: i32,
    ) -> jni::errors::Result<()> {
        let boxed = env
            .call_static_method(
                "java/lang/Integer",
                "valueOf",
                "(I)Ljava/lang/Integer;",
                &[JValue::Int(val)],
            )?
            .l()?;
        env.call_method(
            values,
            "put",
            "(Ljava/lang/String;Ljava/lang/Integer;)V",
            &[JValue::Object(key), JValue::Object(&boxed)],
        )?;
        Ok(())
    }

    fn save_downloads_inner(
        env: &mut JNIEnv<'_>,
        context: &JObject<'_>,
        filename: &str,
        mime_type: &str,
        bytes: &[u8],
    ) -> jni::errors::Result<Option<String>> {
        let resolver = env
            .call_method(
                context,
                "getContentResolver",
                "()Landroid/content/ContentResolver;",
                &[],
            )?
            .l()?;
        if resolver.is_null() {
            return Ok(None);
        }

        let downloads_class = env.find_class("android/provider/MediaStore$Downloads")?;
        let collection = env
            .get_static_field(&downloads_class, "EXTERNAL_CONTENT_URI", "Landroid/net/Uri;")?
            .l()?;
        let cols_class = env.find_class("android/provider/MediaStore$MediaColumns")?;
        let k_display = env
            .get_static_field(&cols_class, "DISPLAY_NAME", "Ljava/lang/String;")?
            .l()?;
        let k_mime = env
            .get_static_field(&cols_class, "MIME_TYPE", "Ljava/lang/String;")?
            .l()?;
        let k_rel = env
            .get_static_field(&cols_class, "RELATIVE_PATH", "Ljava/lang/String;")?
            .l()?;
        let k_pending = env
            .get_static_field(&cols_class, "IS_PENDING", "Ljava/lang/String;")?
            .l()?;
        let env_class = env.find_class("android/os/Environment")?;
        let downloads_dir_obj = env
            .get_static_field(&env_class, "DIRECTORY_DOWNLOADS", "Ljava/lang/String;")?
            .l()?;
        let downloads_dir: String = env
            .get_string((&downloads_dir_obj).into())?
            .into();
        let relative_path = format!("{downloads_dir}/TrackerMaster");

        let values = env.new_object("android/content/ContentValues", "()V", &[])?;
        put_content_string(env, &values, &k_display, filename)?;
        put_content_string(env, &values, &k_mime, mime_type)?;
        put_content_string(env, &values, &k_rel, &relative_path)?;
        put_content_int(env, &values, &k_pending, 1)?;

        let uri = env
            .call_method(
                &resolver,
                "insert",
                "(Landroid/net/Uri;Landroid/content/ContentValues;)Landroid/net/Uri;",
                &[JValue::Object(&collection), JValue::Object(&values)],
            )?
            .l()?;
        if uri.is_null() {
            return Ok(None);
        }

        let write_result: jni::errors::Result<()> = (|| {
            let out = env
                .call_method(
                    &resolver,
                    "openOutputStream",
                    "(Landroid/net/Uri;)Ljava/io/OutputStream;",
                    &[JValue::Object(&uri)],
                )?
                .l()?;
            if out.is_null() {
                return Err(jni::errors::Error::NullPtr("openOutputStream"));
            }
            for chunk in bytes.chunks(512 * 1024) {
                env.with_local_frame(8, |env| -> jni::errors::Result<()> {
                    let arr = env.byte_array_from_slice(chunk)?;
                    env.call_method(
                        &out,
                        "write",
                        "([B)V",
                        &[JValue::Object(&arr)],
                    )?;
                    Ok(())
                })?;
            }
            env.call_method(&out, "flush", "()V", &[])?;
            env.call_method(&out, "close", "()V", &[])?;

            let done_values = env.new_object("android/content/ContentValues", "()V", &[])?;
            put_content_int(env, &done_values, &k_pending, 0)?;
            let empty_sel = JObject::null();
            let empty_args = JObject::null();
            env.call_method(
                &resolver,
                "update",
                "(Landroid/net/Uri;Landroid/content/ContentValues;Ljava/lang/String;[Ljava/lang/String;)I",
                &[
                    JValue::Object(&uri),
                    JValue::Object(&done_values),
                    JValue::Object(&empty_sel),
                    JValue::Object(&empty_args),
                ],
            )?;
            Ok(())
        })();

        if let Err(err) = write_result {
            clear_exception(env);
            let empty_sel = JObject::null();
            let empty_args = JObject::null();
            let _ = env.call_method(
                &resolver,
                "delete",
                "(Landroid/net/Uri;Ljava/lang/String;[Ljava/lang/String;)I",
                &[
                    JValue::Object(&uri),
                    JValue::Object(&empty_sel),
                    JValue::Object(&empty_args),
                ],
            );
            clear_exception(env);
            return Err(err);
        }

        Ok(Some(format!("Pobrane/TrackerMaster/{filename}")))
    }

    pub fn save_bytes_to_downloads(
        filename: &str,
        mime_type: &str,
        bytes: &[u8],
    ) -> Result<String, String> {
        let clean = sanitize_export_filename(filename)?;
        with_android_context(|env, context| {
            save_downloads_inner(env, context, &clean, mime_type, bytes)
        })
        .flatten()
        .ok_or_else(|| "Nie udało się zapisać pliku w folderze Pobrane urządzenia.".to_string())
    }
}

#[cfg(target_os = "android")]
pub use jni_bridge::{read_boot_count, save_bytes_to_downloads};

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(label: &str) -> PathBuf {
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let dir = std::env::temp_dir().join(format!("tm-android-plat-{label}-{}-{n}-{nanos}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn sanitize_filename_rejects_traversal_and_separators() {
        assert_eq!(
            sanitize_export_filename("TrackerMaster-2026-12-06.csv").unwrap(),
            "TrackerMaster-2026-12-06.csv"
        );
        for bad in ["", "   ", ".", "..", "../secret.csv", "a/b.csv", "a\\b.csv", "x\0y"] {
            assert!(sanitize_export_filename(bad).is_err(), "expected err for {bad:?}");
        }
    }

    #[test]
    fn clock_anchor_survives_process_kill_within_same_boot() {
        let anchor = ClockAnchor {
            entry_id: 42,
            boot_count: 7,
            boot_ms: 1_200_000,
        };
        assert_eq!(
            verify_clock_anchor(&anchor, 42, Some(7), Some(1_850_000)),
            Some(1_200_000)
        );
        assert_eq!(
            verify_clock_anchor(&anchor, 42, Some(7), Some(1_200_000)),
            Some(1_200_000)
        );
    }

    #[test]
    fn clock_anchor_fails_closed_on_reboot_mismatch_or_missing_boot_count() {
        let anchor = ClockAnchor {
            entry_id: 42,
            boot_count: 7,
            boot_ms: 1_200_000,
        };
        // Reboot bumped boot_count -> reject automatic elapsed calculation.
        assert_eq!(verify_clock_anchor(&anchor, 42, Some(8), Some(5_000_000)), None);
        // Boot_count unavailable -> fail closed.
        assert_eq!(verify_clock_anchor(&anchor, 42, None, Some(1_850_000)), None);
        // Monotonic boot clock regressed -> fail closed.
        assert_eq!(verify_clock_anchor(&anchor, 42, Some(7), Some(900_000)), None);
        // Entry ID mismatch -> fail closed.
        assert_eq!(verify_clock_anchor(&anchor, 43, Some(7), Some(1_850_000)), None);
    }

    #[test]
    fn clock_anchor_round_trip_file_persistence() {
        let dir = temp_dir("anchor");
        let anchor = ClockAnchor {
            entry_id: 11,
            boot_count: 3,
            boot_ms: 999_000,
        };
        save_clock_anchor(&dir, &anchor).unwrap();
        assert_eq!(load_clock_anchor(&dir), Some(anchor));
        clear_clock_anchor(&dir);
        assert_eq!(load_clock_anchor(&dir), None);
        let _ = std::fs::remove_dir_all(dir);
    }
}
