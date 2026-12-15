use super::{AppSettings, MediaFilter};
use crate::shared::error::{AppError, AppResult};
use crate::shared::version::APP_VERSION;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// Marker stored in exported settings backups. Import rejects other files so a
/// random JSON document cannot partially overwrite the app settings.
pub const SETTINGS_BUNDLE_FORMAT: &str = "pawchive-settings";
pub const SETTINGS_BUNDLE_VERSION: u32 = 2;
/// Imports larger than this are rejected before parsing. A backup with 5,000
/// creator filters is far below the limit.
pub const MAX_SETTINGS_BUNDLE_BYTES: usize = 5 * 1024 * 1024;

const MAX_CREATOR_FILTERS: usize = 5_000;
pub(crate) const MAX_FAVORITES: usize = 5_000;
const MAX_FILTER_KEYWORDS: usize = 100;
const MAX_FAVORITE_NAME_CHARS: usize = 300;
const MAX_FAVORITE_PUBLIC_ID_CHARS: usize = 300;

/// One locally starred creator. The archive's own `favorited` count is not
/// local state and is not part of the backup.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct FavoriteCreatorSnapshot {
    pub service: String,
    pub creator_id: String,
    pub name: String,
    pub public_id: Option<String>,
    /// Unix seconds used to keep the newest-first order after a restore.
    pub added_at: i64,
}

impl FavoriteCreatorSnapshot {
    pub(crate) fn normalized(mut self) -> AppResult<Self> {
        self.service = crate::shared::security::validate_service(&self.service)?;
        self.creator_id = crate::shared::security::validate_id(&self.creator_id, "creator id")?;
        self.name = self.name.trim().to_string();
        self.public_id = self
            .public_id
            .map(|public_id| public_id.trim().to_string())
            .filter(|public_id| !public_id.is_empty());
        if self.name.chars().count() > MAX_FAVORITE_NAME_CHARS {
            return Err(AppError::Validation(
                "a favorite creator name is too long".into(),
            ));
        }
        if self
            .public_id
            .as_ref()
            .is_some_and(|public_id| public_id.chars().count() > MAX_FAVORITE_PUBLIC_ID_CHARS)
        {
            return Err(AppError::Validation(
                "a favorite creator public id is too long".into(),
            ));
        }
        if self.added_at < 0 {
            return Err(AppError::Validation(
                "a favorite creator has an invalid added time".into(),
            ));
        }
        Ok(self)
    }
}

/// The persisted shape of one per-creator filter. It mirrors
/// `CreatorFilter` in `src/shared/lib/creatorFilters.ts`; the frontend owns
/// the filters, but the backend validates them at the backup boundary.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CreatorFilterSnapshot {
    pub audio_only: bool,
    pub media_filter: MediaFilter,
    pub hide_unavailable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub media_filter_override: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hide_unavailable_override: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub show_filtered_posts: Option<bool>,
    pub override_global_keywords: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub first_image_only: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auto_comic_mode: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fetch_drive_info: Option<bool>,
    pub keywords: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub asmr: Option<bool>,
}

impl CreatorFilterSnapshot {
    fn validate(&self, key: &str) -> AppResult<()> {
        if self.keywords.len() > MAX_FILTER_KEYWORDS {
            return Err(AppError::Validation(format!(
                "creator filter {key} has too many keywords (max {MAX_FILTER_KEYWORDS})"
            )));
        }
        Ok(())
    }
}

/// Portable Pawchive settings. The bundle deliberately contains no provider
/// passwords, account session or media cache paths.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsBundle {
    pub format: String,
    pub version: u32,
    #[serde(default)]
    pub exported_at: String,
    #[serde(default)]
    pub app_version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub creator_filters_included: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub favorites_included: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub library: Option<super::LibraryBackup>,
    pub settings: AppSettings,
    #[serde(default)]
    pub creator_filters: BTreeMap<String, CreatorFilterSnapshot>,
    #[serde(default)]
    pub favorites: Vec<FavoriteCreatorSnapshot>,
}

impl SettingsBundle {
    pub fn new(
        mut settings: AppSettings,
        creator_filters: BTreeMap<String, CreatorFilterSnapshot>,
        favorites: Vec<FavoriteCreatorSnapshot>,
    ) -> AppResult<Self> {
        // The folder is machine-specific and is never restored from a backup,
        // so do not write the user's path into a file they may share.
        settings.download_dir.clear();
        let bundle = Self {
            format: SETTINGS_BUNDLE_FORMAT.to_string(),
            version: SETTINGS_BUNDLE_VERSION,
            library: None,
            creator_filters_included: None,
            favorites_included: None,
            exported_at: jiff::Timestamp::now()
                .strftime("%Y-%m-%dT%H:%M:%SZ")
                .to_string(),
            app_version: APP_VERSION.to_string(),
            settings,
            creator_filters,
            favorites,
        };
        bundle.validate()?;
        Ok(bundle)
    }

    pub fn validate(&self) -> AppResult<()> {
        if let Some(library) = &self.library {
            library.validate()?;
        }
        if self.format != SETTINGS_BUNDLE_FORMAT {
            return Err(AppError::Validation(
                "this file is not a Pawchive settings backup".into(),
            ));
        }
        if self.version != SETTINGS_BUNDLE_VERSION {
            return Err(AppError::Validation(format!(
                "this settings backup uses unsupported version {}",
                self.version
            )));
        }
        if (self.creator_filters_included == Some(false) && !self.creator_filters.is_empty())
            || (self.favorites_included == Some(false) && !self.favorites.is_empty())
        {
            return Err(AppError::Validation(
                "excluded backup collections must be empty".into(),
            ));
        }
        self.settings.validate()?;
        if self.creator_filters.len() > MAX_CREATOR_FILTERS {
            return Err(AppError::Validation(format!(
                "the backup has too many creator filters (max {MAX_CREATOR_FILTERS})"
            )));
        }
        for (key, filter) in &self.creator_filters {
            validate_filter_key(key)?;
            filter.validate(key)?;
        }
        if self.favorites.len() > MAX_FAVORITES {
            return Err(AppError::Validation(format!(
                "the backup has too many favorite creators (max {MAX_FAVORITES})"
            )));
        }
        let mut seen = std::collections::HashSet::new();
        for favorite in &self.favorites {
            let normalized = favorite.clone().normalized()?;
            if !seen.insert((normalized.service, normalized.creator_id)) {
                return Err(AppError::Validation(
                    "the backup contains duplicate favorite creators".into(),
                ));
            }
        }
        Ok(())
    }
}

fn validate_filter_key(key: &str) -> AppResult<()> {
    let Some((service, creator_id)) = key.split_once(':') else {
        return Err(AppError::Validation(
            "a creator filter key must look like service:creatorId".into(),
        ));
    };
    if service.is_empty()
        || creator_id.is_empty()
        || service.chars().count() > 40
        || creator_id.chars().count() > 200
    {
        return Err(AppError::Validation(format!(
            "invalid creator filter key {key}"
        )));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn filter(keywords: &[&str]) -> CreatorFilterSnapshot {
        CreatorFilterSnapshot {
            audio_only: true,
            media_filter: MediaFilter::FilesOnly,
            hide_unavailable: true,
            media_filter_override: Some(true),
            hide_unavailable_override: Some(true),
            show_filtered_posts: Some(true),
            override_global_keywords: true,
            first_image_only: Some(false),
            auto_comic_mode: Some(true),
            fetch_drive_info: Some(true),
            keywords: keywords.iter().map(|value| value.to_string()).collect(),
            asmr: Some(true),
        }
    }

    fn favorite() -> FavoriteCreatorSnapshot {
        FavoriteCreatorSnapshot {
            service: "fanbox".into(),
            creator_id: "7".into(),
            name: "Ada".into(),
            public_id: Some("ada".into()),
            added_at: 1_700_000_000,
        }
    }

    fn bundle() -> SettingsBundle {
        SettingsBundle::new(
            AppSettings::default(),
            BTreeMap::from([("patreon:42".to_string(), filter(&["sketch"]))]),
            vec![favorite()],
        )
        .unwrap()
    }

    #[test]
    fn stamps_the_current_format_and_version() {
        let bundle = bundle();
        assert_eq!(bundle.format, SETTINGS_BUNDLE_FORMAT);
        assert_eq!(bundle.version, SETTINGS_BUNDLE_VERSION);
        assert_eq!(bundle.app_version, APP_VERSION);
        assert!(!bundle.exported_at.is_empty());
        assert!(bundle.settings.download_dir.is_empty());
    }

    #[test]
    fn serializes_camel_case_and_skips_empty_overrides() {
        let value = serde_json::to_value(bundle()).unwrap();
        assert_eq!(value["format"], SETTINGS_BUNDLE_FORMAT);
        assert_eq!(value["creatorFilters"]["patreon:42"]["audioOnly"], true);
        assert_eq!(
            value["creatorFilters"]["patreon:42"]["mediaFilter"],
            "filesOnly"
        );
        assert_eq!(
            value["creatorFilters"]["patreon:42"]["mediaFilterOverride"],
            true
        );
        assert_eq!(
            value["creatorFilters"]["patreon:42"]["hideUnavailableOverride"],
            true
        );
        assert_eq!(
            value["creatorFilters"]["patreon:42"]["showFilteredPosts"],
            true
        );
        assert_eq!(
            value["creatorFilters"]["patreon:42"]["firstImageOnly"],
            false
        );
        assert_eq!(
            value["creatorFilters"]["patreon:42"]["fetchDriveInfo"],
            true
        );
        assert_eq!(value["favorites"][0]["service"], "fanbox");
        assert_eq!(value["favorites"][0]["creatorId"], "7");
        assert_eq!(value["favorites"][0]["publicId"], "ada");
        assert_eq!(value["favorites"][0]["addedAt"], 1_700_000_000);

        let minimal = CreatorFilterSnapshot::default();
        let value = serde_json::to_value(minimal).unwrap();
        assert!(value.get("mediaFilterOverride").is_none());
        assert!(value.get("hideUnavailableOverride").is_none());
        assert!(value.get("showFilteredPosts").is_none());
        assert!(value.get("firstImageOnly").is_none());
        assert!(value.get("autoComicMode").is_none());
        assert!(value.get("fetchDriveInfo").is_none());
        assert!(value.get("asmr").is_none());
    }

    #[test]
    fn rejects_other_files_and_unknown_versions() {
        let mut value = bundle();
        value.format = "something-else".into();
        assert!(value.validate().is_err());

        let mut value = bundle();
        value.version = SETTINGS_BUNDLE_VERSION + 1;
        assert!(value.validate().is_err());
    }

    #[test]
    fn rejects_invalid_creator_filter_keys() {
        for key in ["patreon", ":42", "patreon:"] {
            let bundle = SettingsBundle::new(
                AppSettings::default(),
                BTreeMap::from([(key.to_string(), filter(&[]))]),
                Vec::new(),
            );
            assert!(bundle.is_err(), "{key} should be rejected");
        }

        // Only the first colon separates the service; an id may contain one.
        let bundle = SettingsBundle::new(
            AppSettings::default(),
            BTreeMap::from([("patreon:a:b".to_string(), filter(&[]))]),
            Vec::new(),
        )
        .unwrap();
        assert!(bundle.creator_filters.contains_key("patreon:a:b"));
    }

    #[test]
    fn rejects_too_many_creator_filter_keywords() {
        let keywords: Vec<&str> = vec!["spoiler"; MAX_FILTER_KEYWORDS + 1];
        let result = SettingsBundle::new(
            AppSettings::default(),
            BTreeMap::from([("patreon:42".to_string(), filter(&keywords))]),
            Vec::new(),
        );
        assert!(result.is_err());
    }

    #[test]
    fn normalizes_favorite_creators() {
        let normalized = FavoriteCreatorSnapshot {
            service: " Fanbox ".into(),
            creator_id: " 7 ".into(),
            name: " Ada ".into(),
            public_id: Some("   ".into()),
            added_at: 1,
        }
        .normalized()
        .unwrap();
        assert_eq!(normalized.service, "fanbox");
        assert_eq!(normalized.creator_id, "7");
        assert_eq!(normalized.name, "Ada");
        assert_eq!(normalized.public_id, None);
    }

    #[test]
    fn rejects_duplicate_and_invalid_favorites() {
        let duplicate = SettingsBundle::new(
            AppSettings::default(),
            BTreeMap::new(),
            vec![favorite(), favorite()],
        );
        assert!(duplicate.is_err());

        let invalid_id = FavoriteCreatorSnapshot {
            creator_id: String::new(),
            ..favorite()
        };
        assert!(
            SettingsBundle::new(AppSettings::default(), BTreeMap::new(), vec![invalid_id],)
                .is_err()
        );

        let invalid_time = FavoriteCreatorSnapshot {
            added_at: -1,
            ..favorite()
        };
        assert!(
            SettingsBundle::new(AppSettings::default(), BTreeMap::new(), vec![invalid_time],)
                .is_err()
        );
    }

    #[test]
    fn rejects_too_many_favorites() {
        let favorites = (0..=MAX_FAVORITES)
            .map(|index| FavoriteCreatorSnapshot {
                creator_id: index.to_string(),
                ..favorite()
            })
            .collect();
        assert!(SettingsBundle::new(AppSettings::default(), BTreeMap::new(), favorites,).is_err());
    }
}
