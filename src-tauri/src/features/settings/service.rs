use crate::app::state::AppState;
use crate::shared::error::{AppError, AppResult};
use crate::shared::models::{
    AppSettings, CreatorFilterSnapshot, FavoriteCreatorSnapshot, LibraryBackup, LibraryRestored,
    ScheduleBackup, SettingsBundle,
};
use crate::shared::task::blocking;
use std::collections::BTreeMap;
use std::path::{Component, PathBuf};
use std::sync::Arc;

/// Application settings persistence and in-memory state.
pub(crate) struct SettingsService {
    state: AppState,
}

impl SettingsService {
    pub(crate) fn new(state: AppState) -> Self {
        Self { state }
    }

    pub(crate) fn current(&self) -> AppSettings {
        self.state.settings()
    }

    pub(crate) async fn save(&self, mut settings: AppSettings) -> AppResult<AppSettings> {
        let mut seen = std::collections::HashSet::new();
        settings.hidden_keywords = settings
            .hidden_keywords
            .into_iter()
            .map(|keyword| keyword.trim().to_string())
            .filter(|keyword| !keyword.is_empty())
            .filter(|keyword| seen.insert(keyword.to_lowercase()))
            .take(100)
            .collect();
        settings.validate()?;
        let saved = settings.clone();
        let db = Arc::clone(&self.state.db);
        blocking(move || db.save_settings(&saved)).await?;
        self.state.api.set_cache_size_mb(settings.cache_size_mb);
        if let Ok(mut current) = self.state.settings.write() {
            *current = settings.clone();
        }
        Ok(settings)
    }

    /// Write a portable backup and return the path that was written.
    ///
    /// Desktop callers pass the save-dialog path. Mobile callers pass `None`
    /// and get the app's downloads folder.
    pub(crate) async fn export_bundle(
        &self,
        settings: AppSettings,
        creator_filters: BTreeMap<String, CreatorFilterSnapshot>,
        include_creator_filters: Option<bool>,
        include_favorites: bool,
        schedules: Option<Vec<ScheduleBackup>>,
        path: Option<String>,
    ) -> AppResult<String> {
        let favorites = if include_favorites {
            let db = Arc::clone(&self.state.db);
            blocking(move || db.favorite_creator_snapshots()).await?
        } else {
            Vec::new()
        };
        let mut bundle = SettingsBundle::new(settings, creator_filters, favorites)?;
        bundle.creator_filters_included = include_creator_filters;
        bundle.favorites_included = Some(include_favorites);
        if let Some(rows) = schedules {
            let db = Arc::clone(&self.state.db);
            let root = self.state.download_dir();
            bundle.library = Some(blocking(move || db.library_backup(&root, rows)).await?);
        }
        let target = export_target(path)?.unwrap_or_else(|| {
            crate::infra::settings_bundle::default_export_path(&self.state.download_dir())
        });
        let written = target.clone();
        blocking(move || crate::infra::settings_bundle::write(&target, &bundle)).await?;
        Ok(written.to_string_lossy().into_owned())
    }

    /// Validate a backup without applying it. The current download folder is
    /// kept because it belongs to this device, not the machine that exported
    /// the file.
    pub(crate) async fn parse_bundle(&self, contents: String) -> AppResult<SettingsBundle> {
        let mut bundle = blocking(move || crate::infra::settings_bundle::parse(&contents)).await?;
        bundle.settings.download_dir = self.state.settings().download_dir;
        Ok(bundle)
    }

    pub(crate) async fn restore_library(
        &self,
        library: LibraryBackup,
    ) -> AppResult<LibraryRestored> {
        let db = Arc::clone(&self.state.db);
        let root = self.state.download_dir();
        blocking(move || db.restore_library(&root, library)).await
    }

    /// Replace local favorite creators with the backup's list. This is local
    /// only; it never pushes to the archive account.
    pub(crate) async fn restore_favorites(
        &self,
        favorites: Vec<FavoriteCreatorSnapshot>,
    ) -> AppResult<usize> {
        if favorites.len() > crate::shared::models::MAX_FAVORITES {
            return Err(AppError::Validation(format!(
                "too many favorite creators (max {})",
                crate::shared::models::MAX_FAVORITES
            )));
        }
        let favorites = favorites
            .into_iter()
            .map(FavoriteCreatorSnapshot::normalized)
            .collect::<AppResult<Vec<_>>>()?;
        let count = favorites.len();
        let db = Arc::clone(&self.state.db);
        blocking(move || db.replace_favorite_creators(&favorites)).await?;
        Ok(count)
    }
}

/// Desktop exports must use an absolute file path chosen by the save dialog.
/// Mobile save dialogs can return `content://` URIs that `std::fs` cannot
/// write, so mobile always ignores the supplied path and uses the app folder.
fn export_target(path: Option<String>) -> AppResult<Option<PathBuf>> {
    let Some(raw) = path
        .map(|path| path.trim().to_string())
        .filter(|path| !path.is_empty())
    else {
        return Ok(None);
    };
    if cfg!(any(target_os = "ios", target_os = "android")) {
        return Ok(None);
    }
    let path = PathBuf::from(raw);
    if !path.is_absolute() {
        return Err(AppError::Validation(
            "the backup path must be absolute".into(),
        ));
    }
    if path.file_name().is_none() {
        return Err(AppError::Validation(
            "the backup path must name a file".into(),
        ));
    }
    if path
        .components()
        .any(|component| matches!(component, Component::ParentDir))
    {
        return Err(AppError::Validation(
            "the backup path cannot contain '..'".into(),
        ));
    }
    Ok(Some(path))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::infra::local_http::LocalMediaServer;
    use crate::infra::pawchive_api::ApiClient;
    use crate::infra::sqlite::Db;
    use crate::shared::config::{NetworkSettings, PawchiveConfig};
    use crate::shared::models::AppSettings;
    use std::path::Path;
    use std::sync::{Mutex, RwLock};

    fn test_state(settings: AppSettings, download_dir: PathBuf) -> AppState {
        let cfg = PawchiveConfig::default();
        let api = ApiClient::new(cfg.clone(), NetworkSettings::default()).unwrap();
        AppState {
            db: Arc::new(Db::open_in_memory().unwrap()),
            api,
            cfg,
            settings: Arc::new(RwLock::new(settings)),
            cancellations: Arc::new(Mutex::new(Default::default())),
            downloads: Arc::new(Mutex::new(Default::default())),
            download_gate: Arc::new(crate::infra::downloads::DownloadGate::new(1)),
            http: reqwest::Client::new(),
            mega: crate::infra::providers::mega::MegaResolver::new(reqwest::Client::new()),
            proton: Arc::new(crate::infra::providers::proton::ProtonResolver::new()),
            passwords: Arc::new(crate::infra::provider_passwords::ProviderPasswords::in_memory()),
            remote: Arc::new(crate::infra::providers::remote::RemoteResolver::new(
                reqwest::Client::new(),
            )),
            app_data_dir: download_dir.clone(),
            default_download_dir: download_dir,
            media_server: LocalMediaServer::test_instance(),
            post_media_cache: Arc::new(Default::default()),
            account: Arc::new(RwLock::new(None)),
        }
    }

    fn state_with_download_dir(directory: &Path) -> AppState {
        let download_dir = directory.to_string_lossy().into_owned();
        test_state(
            AppSettings {
                download_dir,
                ..Default::default()
            },
            directory.to_path_buf(),
        )
    }

    #[tokio::test]
    async fn exports_to_an_explicit_path_and_keeps_the_local_download_folder() {
        let directory = tempfile::tempdir().unwrap();
        let state = state_with_download_dir(directory.path());
        let service = SettingsService::new(state.clone());
        let target = directory.path().join("backup.json");

        let written = service
            .export_bundle(
                state.settings(),
                BTreeMap::new(),
                Some(true),
                false,
                None,
                Some(target.to_string_lossy().into_owned()),
            )
            .await
            .unwrap();
        assert_eq!(PathBuf::from(written), target);

        let raw = std::fs::read_to_string(&target).unwrap();
        let parsed = service.parse_bundle(raw).await.unwrap();
        assert_eq!(parsed.settings.download_dir, state.settings().download_dir);
        assert_eq!(parsed.app_version, crate::shared::version::APP_VERSION);
    }

    #[tokio::test]
    async fn exports_into_the_download_folder_without_a_path() {
        let directory = tempfile::tempdir().unwrap();
        let state = state_with_download_dir(directory.path());
        let service = SettingsService::new(state.clone());

        let written = service
            .export_bundle(state.settings(), BTreeMap::new(), None, false, None, None)
            .await
            .unwrap();
        let path = PathBuf::from(&written);
        assert!(path.starts_with(directory.path()));
        assert!(path
            .file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with("pawchive-settings-"));
    }

    #[tokio::test]
    async fn rejects_relative_export_paths() {
        let directory = tempfile::tempdir().unwrap();
        let state = state_with_download_dir(directory.path());
        let service = SettingsService::new(state.clone());

        let error = service
            .export_bundle(
                state.settings(),
                BTreeMap::new(),
                Some(true),
                false,
                None,
                Some("backup.json".into()),
            )
            .await
            .unwrap_err();
        assert!(error.to_string().contains("absolute"), "{error}");
    }

    #[tokio::test]
    async fn rejects_parent_directory_export_paths() {
        let directory = tempfile::tempdir().unwrap();
        let state = state_with_download_dir(directory.path());
        let service = SettingsService::new(state.clone());
        let target = directory.path().join("..").join("backup.json");

        let error = service
            .export_bundle(
                state.settings(),
                BTreeMap::new(),
                Some(true),
                false,
                None,
                Some(target.to_string_lossy().into_owned()),
            )
            .await
            .unwrap_err();
        assert!(error.to_string().contains(".."), "{error}");
    }

    #[tokio::test]
    async fn exports_and_restores_favorite_creators() {
        let directory = tempfile::tempdir().unwrap();
        let state = state_with_download_dir(directory.path());
        state
            .db
            .set_favorite_creator("fanbox", "1", "Ada", Some("ada"), true)
            .unwrap();
        let service = SettingsService::new(state.clone());
        let target = directory.path().join("backup.json");

        service
            .export_bundle(
                state.settings(),
                BTreeMap::new(),
                Some(true),
                true,
                None,
                Some(target.to_string_lossy().into_owned()),
            )
            .await
            .unwrap();
        let parsed = service
            .parse_bundle(std::fs::read_to_string(&target).unwrap())
            .await
            .unwrap();
        assert_eq!(parsed.favorites.len(), 1);
        assert_eq!(parsed.favorites[0].creator_id, "1");

        state
            .db
            .set_favorite_creator("patreon", "2", "Bea", None, true)
            .unwrap();
        assert_eq!(state.db.list_favorite_creators().unwrap().len(), 2);

        let restored = service.restore_favorites(parsed.favorites).await.unwrap();
        assert_eq!(restored, 1);
        let favorites = state.db.list_favorite_creators().unwrap();
        assert_eq!(favorites.len(), 1);
        assert_eq!(favorites[0].id, "1");
        assert_eq!(favorites[0].name, "Ada");
    }

    #[tokio::test]
    async fn can_export_without_favorite_creators() {
        let directory = tempfile::tempdir().unwrap();
        let state = state_with_download_dir(directory.path());
        state
            .db
            .set_favorite_creator("fanbox", "1", "Ada", Some("ada"), true)
            .unwrap();
        let service = SettingsService::new(state.clone());
        let target = directory.path().join("backup.json");

        service
            .export_bundle(
                state.settings(),
                BTreeMap::new(),
                Some(true),
                false,
                None,
                Some(target.to_string_lossy().into_owned()),
            )
            .await
            .unwrap();
        let parsed = service
            .parse_bundle(std::fs::read_to_string(&target).unwrap())
            .await
            .unwrap();
        assert!(parsed.favorites.is_empty());
    }
}
