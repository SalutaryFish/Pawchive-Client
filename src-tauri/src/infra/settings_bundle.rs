use crate::shared::error::{AppError, AppResult};
use crate::shared::models::{AppSettings, SettingsBundle, MAX_SETTINGS_BUNDLE_BYTES};
use std::path::{Path, PathBuf};

/// Write a backup atomically so a crash or a full disk cannot leave a
/// half-written settings file behind.
pub(crate) fn write(path: &Path, bundle: &SettingsBundle) -> AppResult<()> {
    bundle.validate()?;
    let parent = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    std::fs::create_dir_all(parent)?;
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .filter(|name| !name.is_empty())
        .unwrap_or("pawchive-settings.json");
    let temp = parent.join(format!(".{file_name}.{}.tmp", uuid::Uuid::new_v4()));
    let bytes = serde_json::to_vec_pretty(bundle)?;
    check_size(bytes.len())?;
    std::fs::write(&temp, bytes)?;
    super::files::publish(&temp, path)
}

/// Mobile exports have no save dialog, so they land in the app's documents
/// folder (visible through the Files app on iOS) with a timestamped name.
pub(crate) fn default_export_path(directory: &Path) -> PathBuf {
    let stamp = jiff::Zoned::now().strftime("%Y-%m-%d-%H%M%S").to_string();
    directory.join(format!("pawchive-settings-{stamp}.json"))
}

fn check_size(bytes: usize) -> AppResult<()> {
    if bytes > MAX_SETTINGS_BUNDLE_BYTES {
        return Err(AppError::Validation(format!(
            "the settings backup is too large (max {} MB)",
            MAX_SETTINGS_BUNDLE_BYTES / (1024 * 1024)
        )));
    }
    Ok(())
}

pub(crate) fn parse(contents: &str) -> AppResult<SettingsBundle> {
    check_size(contents.len())?;
    let contents = contents.trim_start_matches('\u{feff}');
    let mut value = serde_json::from_str::<serde_json::Value>(contents).map_err(|error| {
        AppError::Validation(format!("could not read the settings backup: {error}"))
    })?;
    for (flag, collection) in [
        ("favoritesIncluded", "favorites"),
        ("creatorFiltersIncluded", "creatorFilters"),
    ] {
        if value.get(flag).and_then(serde_json::Value::as_bool) == Some(true)
            && value.get(collection).is_none()
        {
            return Err(AppError::Validation(format!(
                "missing backup collection {collection}"
            )));
        }
    }
    // Older bundles predate newer settings. Add only migrated defaults, then
    // require all other fields in the shape check.
    let version = value.get("version").and_then(serde_json::Value::as_u64);
    if matches!(version, Some(1 | 2)) {
        if let Some(settings) = value
            .get_mut("settings")
            .and_then(serde_json::Value::as_object_mut)
        {
            if version == Some(1) {
                settings
                    .entry("skipSeconds")
                    .or_insert_with(|| AppSettings::default().skip_seconds.into());
            }
            settings
                .entry("showOfflineLibrary")
                .or_insert_with(|| AppSettings::default().show_offline_library.into());
        }
        value["version"] = 3.into();
    }
    validate_settings_shape(&value)?;
    let bundle = serde_json::from_value::<SettingsBundle>(value).map_err(|error| {
        AppError::Validation(format!("could not read the settings backup: {error}"))
    })?;
    bundle.validate()?;
    Ok(bundle)
}

/// `AppSettings` has `#[serde(default)]` so old SQLite rows keep loading after
/// a field is added. That is the wrong behavior for a backup: a hand-edited or
/// truncated file with `settings: {}` would silently reset every setting.
/// After migration every field must be present.
fn validate_settings_shape(value: &serde_json::Value) -> AppResult<()> {
    let Some(settings) = value.get("settings").and_then(serde_json::Value::as_object) else {
        return Err(AppError::Validation(
            "the settings backup is missing the settings object".into(),
        ));
    };
    let expected = serde_json::to_value(AppSettings::default()).map_err(|error| {
        AppError::Internal(format!("could not read the default settings: {error}"))
    })?;
    let Some(expected) = expected.as_object() else {
        return Err(AppError::Internal(
            "default settings did not serialize to an object".into(),
        ));
    };
    let missing: Vec<&str> = expected
        .keys()
        .filter(|key| !settings.contains_key(*key))
        .map(String::as_str)
        .collect();
    if !missing.is_empty() {
        return Err(AppError::Validation(format!(
            "the settings backup is incomplete (missing {})",
            missing.join(", ")
        )));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::shared::models::{AppSettings, CreatorFilterSnapshot};
    use std::collections::BTreeMap;

    fn sample() -> SettingsBundle {
        SettingsBundle::new(
            AppSettings {
                volume: 0.35,
                hidden_keywords: vec!["spoiler".into()],
                ..Default::default()
            },
            BTreeMap::from([(
                "fanbox:7".to_string(),
                CreatorFilterSnapshot {
                    keywords: vec!["sketch".into()],
                    ..Default::default()
                },
            )]),
            Vec::new(),
        )
        .unwrap()
    }

    #[test]
    fn distinguishes_empty_excluded_and_legacy_collections() {
        let mut backup = sample();
        backup.creator_filters.clear();
        backup.favorites.clear();
        let mut data = serde_json::to_value(backup).unwrap();
        assert_eq!(parse(&data.to_string()).unwrap().favorites_included, None);
        data["favoritesIncluded"] = true.into();
        data["creatorFiltersIncluded"] = false.into();
        let parsed = parse(&data.to_string()).unwrap();
        assert_eq!(parsed.favorites_included, Some(true));
        assert_eq!(parsed.creator_filters_included, Some(false));
        data.as_object_mut().unwrap().remove("favorites");
        assert!(parse(&data.to_string()).is_err());
    }

    #[test]
    fn refuses_incomplete_library_backups() {
        let mut value = serde_json::to_value(sample()).unwrap();
        value["library"] = serde_json::json!({"playlists": []});
        assert!(parse(&value.to_string()).is_err());
    }

    #[test]
    fn writes_and_reads_a_bundle() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("backup.json");
        write(&path, &sample()).unwrap();

        let raw = std::fs::read_to_string(&path).unwrap();
        let parsed = parse(&raw).unwrap();
        assert_eq!(parsed.settings.volume, 0.35);
        assert_eq!(parsed.settings.hidden_keywords, ["spoiler"]);
        assert_eq!(parsed.creator_filters["fanbox:7"].keywords, ["sketch"]);
        let leftovers: Vec<_> = std::fs::read_dir(directory.path())
            .unwrap()
            .filter_map(Result::ok)
            .filter(|entry| entry.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty());
    }

    #[test]
    fn replaces_an_existing_backup() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("backup.json");
        write(&path, &sample()).unwrap();
        let mut changed = sample();
        changed.settings.volume = 0.8;
        write(&path, &changed).unwrap();

        let parsed = parse(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(parsed.settings.volume, 0.8);
    }

    #[test]
    fn oversized_export_preserves_the_previous_backup() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("backup.json");
        write(&path, &sample()).unwrap();
        let mut large = sample();
        large.creator_filters.get_mut("fanbox:7").unwrap().keywords =
            vec!["a".repeat(MAX_SETTINGS_BUNDLE_BYTES)];
        assert!(matches!(write(&path, &large), Err(AppError::Validation(_))));
        assert!(parse(&std::fs::read_to_string(path).unwrap()).is_ok());
    }

    #[test]
    fn accepts_legacy_skip_default_and_validates_new_intervals() {
        let mut backup = serde_json::to_value(sample()).unwrap();
        backup["settings"]
            .as_object_mut()
            .unwrap()
            .remove("skipSeconds");
        assert!(parse(&backup.to_string()).is_err());
        backup["version"] = 1.into();
        let migrated = parse(&backup.to_string()).unwrap();
        assert_eq!(migrated.version, 3);
        assert_eq!(migrated.settings.skip_seconds, 10);
        backup["settings"]["skipSeconds"] = 10.into();
        backup["version"] = 2.into();
        backup["settings"]["showOfflineLibrary"] = true.into();
        let migrated = parse(&backup.to_string()).unwrap();
        assert_eq!(migrated.version, 3);
        assert!(migrated.settings.show_offline_library);
        backup["version"] = 3.into();
        backup["settings"]["skipSeconds"] = 30.into();
        assert_eq!(
            parse(&backup.to_string()).unwrap().settings.skip_seconds,
            30
        );
        backup["settings"]["skipSeconds"] = 0.into();
        assert!(parse(&backup.to_string()).is_err());
    }

    #[test]
    fn accepts_a_utf8_bom() {
        let raw = format!("\u{feff}{}", serde_json::to_string(&sample()).unwrap());
        assert!(parse(&raw).is_ok());
    }

    #[test]
    fn rejects_other_json_documents() {
        assert!(parse(r#"{"hello":"world"}"#).is_err());
        assert!(parse("not json").is_err());
    }

    #[test]
    fn rejects_incomplete_settings_instead_of_resetting_them() {
        let raw = r#"{"format":"pawchive-settings","version":1,"settings":{}}"#;
        let error = parse(raw).unwrap_err().to_string();
        assert!(error.contains("incomplete"), "{error}");
        assert!(parse(r#"{"format":"pawchive-settings","version":1}"#).is_err());
    }

    #[test]
    fn rejects_oversized_documents_before_parsing() {
        let contents = " ".repeat(MAX_SETTINGS_BUNDLE_BYTES + 1);
        assert!(parse(&contents).is_err());
    }

    #[test]
    fn default_path_uses_a_timestamped_name() {
        let path = default_export_path(Path::new("/tmp"));
        let name = path.file_name().unwrap().to_str().unwrap();
        assert!(name.starts_with("pawchive-settings-"));
        assert!(name.ends_with(".json"));
    }
}
