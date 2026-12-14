use crate::app::state::AppState;
use crate::features::posts::summary::{
    mark_thumbnail_attempted, post_thumbnail, thumbnail_attempted,
};
use crate::infra::downloads::locate_download;
use crate::shared::error::{AppError, AppResult};
use crate::shared::models::{
    CreatorDownloadRequest, CreatorDownloadResult, DownloadRecord, DownloadRequest,
};
use crate::shared::task::blocking;
use std::collections::HashSet;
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

    pub(crate) async fn list(&self, offline: bool) -> AppResult<Vec<DownloadRecord>> {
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
        let pending: Vec<DownloadRecord> = records
            .iter()
            .filter(|record| {
                record.thumbnail_url.is_none()
                    && (record.media_kind == "video" || record.media_kind == "audio")
                    && !thumbnail_attempted(&record.id)
            })
            .take(8)
            .cloned()
            .collect();
        for record in pending {
            let Ok(post) = self
                .state
                .api
                .post(&record.service, &record.creator_id, &record.post_id, None)
                .await
            else {
                // Leave the key unmarked so a transient outage can retry.
                continue;
            };
            let thumbnail = post_thumbnail(&self.state, &post);
            mark_thumbnail_attempted(&record.id);
            if let Some(thumbnail) = thumbnail {
                let db = Arc::clone(&self.state.db);
                let id = record.id.clone();
                let stored = thumbnail.clone();
                let _ = blocking(move || db.set_download_thumbnail(&id, &stored)).await;
                if let Some(target) = records.iter_mut().find(|entry| entry.id == record.id) {
                    target.thumbnail_url = Some(thumbnail);
                }
            }
        }
        Ok(records)
    }

    pub(crate) fn open_folder(&self) -> AppResult<()> {
        let dir = self.state.download_dir();
        std::fs::create_dir_all(&dir)?;
        tauri_plugin_opener::open_path(dir, None::<&str>)
            .map_err(|e| AppError::Io(format!("could not open downloads folder: {e}")))
    }
}
