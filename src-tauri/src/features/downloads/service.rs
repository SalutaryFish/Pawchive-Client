use crate::app::state::AppState;
use crate::features::library::artwork::{self, Missing};
use crate::infra::archives::{self, ArchiveListing, AUTO_EXTRACT_KEY};
use crate::infra::downloads::locate_download;
use crate::shared::error::{AppError, AppResult};
use crate::shared::models::{
    CreatorDownloadRequest, CreatorDownloadResult, DownloadRecord, DownloadRequest,
};
use crate::shared::task::blocking;
use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::Arc;
use tauri::AppHandle;

/// Download queue commands and download-list thumbnail enrichment.
pub(crate) struct DownloadService {
    state: AppState,
}

impl DownloadService {
    pub(crate) fn new(state: AppState) -> Self {
        Self { state }
    }

    pub(crate) async fn start(
        &self,
        app: &AppHandle,
        request: DownloadRequest,
    ) -> AppResult<DownloadRecord> {
        crate::infra::downloads::enqueue(&self.state, app, request).await
    }

    pub(crate) async fn download_post(
        &self,
        app: &AppHandle,
        service: &str,
        creator_id: &str,
        post_id: &str,
    ) -> AppResult<u64> {
        crate::infra::downloads::download_post(&self.state, app, service, creator_id, post_id).await
    }

    pub(crate) async fn download_playlist(
        &self,
        app: &AppHandle,
        playlist_id: i64,
    ) -> AppResult<u64> {
        crate::infra::downloads::download_playlist(&self.state, app, playlist_id).await
    }

    pub(crate) async fn download_creator_posts(
        &self,
        app: &AppHandle,
        request: CreatorDownloadRequest,
    ) -> AppResult<CreatorDownloadResult> {
        crate::infra::downloads::download_creator_posts(&self.state, app, request).await
    }

    pub(crate) fn arm_wake(&self, at: Option<i64>) -> AppResult<()> {
        #[cfg(desktop)]
        return crate::infra::downloads::wake::arm(at);
        #[cfg(mobile)]
        {
            let _ = at;
            Err(AppError::Unavailable(
                "Scheduled launch requires desktop".into(),
            ))
        }
    }

    pub(crate) async fn pause(&self, id: &str) -> AppResult<()> {
        crate::infra::downloads::pause(&self.state, id).await
    }

    pub(crate) fn prioritize(&self, id: &str) -> AppResult<()> {
        if !self.state.download_gate.prioritize(id) {
            return Err(AppError::Validation(
                "Only queued downloads can be moved up".into(),
            ));
        }
        Ok(())
    }

    pub(crate) async fn concurrency(&self, limit: Option<usize>) -> AppResult<usize> {
        if let Some(limit) = limit {
            if !(1..=4).contains(&limit) {
                return Err(AppError::Validation(
                    "Choose between 1 and 4 simultaneous downloads".into(),
                ));
            }
            let db = Arc::clone(&self.state.db);
            let gate = Arc::clone(&self.state.download_gate);
            blocking(move || {
                db.set_raw_setting("parallel_downloads", &limit.to_string())?;
                gate.resize(limit);
                Ok(())
            })
            .await?;
        }
        Ok(self.state.download_gate.limit())
    }

    pub(crate) async fn cancel(&self, id: &str) -> AppResult<()> {
        crate::infra::downloads::cancel(&self.state, id).await
    }

    pub(crate) async fn delete(&self, id: &str) -> AppResult<()> {
        crate::infra::downloads::delete(&self.state, id).await
    }

    pub(crate) async fn retry(&self, app: &AppHandle, id: &str) -> AppResult<DownloadRecord> {
        crate::infra::downloads::retry(&self.state, app, id).await
    }

    pub(crate) async fn clear_completed(&self) -> AppResult<u64> {
        crate::infra::downloads::clear_completed(&self.state).await
    }

    pub(crate) async fn clear_all(&self) -> AppResult<u64> {
        crate::infra::downloads::clear_all(&self.state).await
    }

    pub(crate) async fn list(
        &self,
        offline: bool,
        active_only: bool,
        app: AppHandle,
    ) -> AppResult<Vec<DownloadRecord>> {
        if active_only && !offline {
            let db = Arc::clone(&self.state.db);
            return blocking(move || db.active_downloads()).await;
        }
        let download_dir = self.state.download_dir();
        let db = Arc::clone(&self.state.db);
        let mut records = blocking(move || {
            let mut records = db.list_downloads()?;
            // Only completed files may be relocated. A failed/partial record
            // can point at a missing file that was intentionally deleted; it
            // must never be repointed at another creator's same-named file.
            let mut referenced: HashSet<String> = records
                .iter()
                .map(|record| record.file_path.clone())
                .collect();
            for record in &mut records {
                if record.status != "completed" {
                    continue;
                }
                let original = std::path::Path::new(&record.file_path);
                if let Some(found) = locate_download(&download_dir, original) {
                    if !found.relocated {
                        continue;
                    }
                    let path = found.path.to_string_lossy().to_string();
                    // The candidate already belongs to another record. Keep
                    // the original path so a later delete/retry cannot unlink
                    // a different download.
                    if !referenced.insert(path.clone()) {
                        continue;
                    }
                    let _ = db.set_download_path(&record.id, &path);
                    record.file_path = path;
                }
            }
            Ok(records)
        })
        .await?;

        if offline {
            records.retain(|row| row.status == "completed");
            return Ok(records);
        }
        artwork::schedule(
            &self.state,
            Some(app),
            None,
            records
                .iter()
                .filter(|row| {
                    row.thumbnail_url.is_none()
                        && matches!(row.media_kind.as_str(), "audio" | "video")
                })
                .map(|row| Missing {
                    id: row.id.clone(),
                    service: &row.service,
                    creator: &row.creator_id,
                    post: &row.post_id,
                }),
        );
        Ok(records)
    }

    /// The archive file of a completed zip download, inside the download root.
    async fn archive_file(&self, id: &str) -> AppResult<PathBuf> {
        let db = Arc::clone(&self.state.db);
        let record_id = id.to_string();
        let record = blocking(move || db.get_download(&record_id))
            .await?
            .ok_or(AppError::NotFound)?;
        if record.status != "completed" {
            return Err(AppError::Validation(
                "the zip file has not finished downloading".into(),
            ));
        }
        if !archives::is_supported_archive(&record.file_name) {
            return Err(AppError::Validation(
                "only zip and cbz files can be opened".into(),
            ));
        }
        let root = self.state.download_dir();
        crate::infra::downloads::local_media_file(
            &root.canonicalize().map_err(|error| {
                AppError::Io(format!("could not read download folder: {error}"))
            })?,
            std::path::Path::new(&record.file_path),
        )
    }

    pub(crate) async fn list_archive(&self, id: &str) -> AppResult<ArchiveListing> {
        let file = self.archive_file(id).await?;
        blocking(move || archives::list(&file)).await
    }

    pub(crate) async fn extract_archive(&self, id: &str) -> AppResult<ArchiveListing> {
        let file = self.archive_file(id).await?;
        blocking(move || archives::extract(&file)).await
    }

    /// Read or set the device-local "extract zip files after download" choice.
    pub(crate) async fn auto_extract_archives(&self, enabled: Option<bool>) -> AppResult<bool> {
        let db = Arc::clone(&self.state.db);
        blocking(move || {
            if let Some(enabled) = enabled {
                db.set_raw_setting(AUTO_EXTRACT_KEY, if enabled { "1" } else { "0" })?;
                return Ok(enabled);
            }
            Ok(db.get_raw_setting(AUTO_EXTRACT_KEY)?.as_deref() == Some("1"))
        })
        .await
    }

    pub(crate) fn open_folder(&self) -> AppResult<()> {
        let dir = self.state.download_dir();
        std::fs::create_dir_all(&dir)?;
        tauri_plugin_opener::open_path(dir, None::<&str>)
            .map_err(|e| AppError::Io(format!("could not open downloads folder: {e}")))
    }
}
