mod background;
#[cfg(target_os = "ios")]
pub(crate) use background::resume_background;
mod gate;
pub(crate) use gate::DownloadGate;
mod paths;
mod planner;
mod resume;
#[cfg(desktop)]
pub(crate) mod wake;
mod worker;

use paths::{download_folder, remove_if_inside, reserve_unique_path};
pub(crate) use paths::{local_media_file, locate_download, locate_nonempty_download};
use worker::{cancel_active, run};

use crate::app::state::AppState;
use crate::shared::error::{AppError, AppResult};
use crate::shared::models::{
    now_ts, CreatorDownloadRequest, CreatorDownloadResult, DownloadRecord, DownloadRequest,
};
#[cfg(test)]
use crate::shared::models::{Attachment, MediaKind, Post};
use crate::shared::security::safe_filename;
use crate::shared::task::blocking;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::AppHandle;
use tokio_util::sync::CancellationToken;

/// A provider lookup made while queueing. The worker may reuse it when it is
/// still fresh instead of resolving the same link again.
pub(super) struct ResolvedDownload {
    pub source: ResolvedSource,
    pub at: Instant,
}

pub(super) enum ResolvedSource {
    Mega(crate::infra::providers::mega::MegaFile),
    Proton(Box<crate::infra::providers::proton::ProtonFile>),
    Remote(crate::infra::providers::remote::RemoteMedia),
}

// Serialize destination reservation and queue mutations. Workers never
// acquire this lock, so cancellation can wait for their final writes.
static QUEUE_CHANGES: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

const RESOLVED_SOURCE_TTL: Duration = Duration::from_secs(60);

/// Drop a queued provider lookup when it may have expired before the worker
/// reaches it. The worker resolves again in that case.
fn fresh_resolved(resolved: Option<ResolvedDownload>) -> Option<ResolvedSource> {
    resolved
        .filter(|value| value.at.elapsed() < RESOLVED_SOURCE_TTL)
        .map(|value| value.source)
}

pub(crate) fn request_notification_permission(app: &AppHandle) {
    background::request_notification_permission(app);
}

pub(crate) fn refresh_background(state: &AppState, app: &AppHandle) {
    background::downloads_changed(state, app);
}

fn spawn_download(
    state: &AppState,
    app: &AppHandle,
    record: &DownloadRecord,
    root: PathBuf,
    resolved: Option<ResolvedDownload>,
) {
    let token = Arc::new(CancellationToken::new());
    if let Ok(mut map) = state.downloads.lock() {
        map.insert(record.id.clone(), Arc::clone(&token));
    }
    state.download_gate.register(&record.id);
    background::downloads_changed(state, app);
    let task_state = state.clone();
    let task_app = app.clone();
    let task_record = record.clone();
    tauri::async_runtime::spawn(async move {
        run(task_state, task_app, root, task_record, token, resolved).await;
    });
}

/// Start a single media download and return the queued record immediately.
pub async fn enqueue(
    state: &AppState,
    app: &AppHandle,
    mut request: DownloadRequest,
) -> AppResult<DownloadRecord> {
    if !request.service.trim().is_empty()
        && !request.creator_id.trim().is_empty()
        && crate::features::posts::filters::is_creator_blocked(
            &request.service,
            &request.creator_id,
            &state.settings(),
        )
    {
        return Err(AppError::Blocked);
    }
    let url = crate::infra::media::validate_media_url(&state.cfg, &request.url)?;
    // Provider links hide their real filename or media kind behind encrypted
    // attributes or a metadata lookup. Resolve them before reserving the
    // destination so the saved file has its real name and extension.
    let resolved = match crate::infra::providers::resolution_kind(url.as_str()) {
        crate::infra::providers::ResolutionKind::Mega => {
            let file = state.mega.resolve(url.as_str()).await?;
            request.file_name = file.name.clone();
            request.media_kind = file.kind().as_str().to_string();
            Some(ResolvedDownload {
                source: ResolvedSource::Mega(file),
                at: Instant::now(),
            })
        }
        crate::infra::providers::ResolutionKind::Proton => {
            let file = state.proton.resolve(url.as_str()).await?;
            request.file_name = file.name.clone();
            request.media_kind = file.kind.as_str().to_string();
            Some(ResolvedDownload {
                source: ResolvedSource::Proton(Box::new(file)),
                at: Instant::now(),
            })
        }
        crate::infra::providers::ResolutionKind::Remote => {
            let media = state.remote.resolve(url.as_str()).await?;
            request.file_name = media.name.clone();
            request.media_kind = media.kind.as_str().to_string();
            Some(ResolvedDownload {
                source: ResolvedSource::Remote(media),
                at: Instant::now(),
            })
        }
        crate::infra::providers::ResolutionKind::None => None,
    };
    let _change = QUEUE_CHANGES.lock().await;
    let root = state.download_dir();
    let dir = download_target_dir(&root, request.folder.as_deref());
    tokio::fs::create_dir_all(&dir)
        .await
        .map_err(|e| AppError::Io(format!("could not create download folder: {e}")))?;

    let proposed = if request.file_name.trim().is_empty() {
        url.path_segments()
            .and_then(|mut s| s.next_back())
            .unwrap_or("media")
            .to_string()
    } else {
        request.file_name.clone()
    };
    let file_name = safe_filename(&proposed);
    let (file_name, file_path) = reserve_unique_path(&dir, &file_name).await?;
    let id = uuid::Uuid::new_v4().to_string();
    let now = now_ts();
    let record = DownloadRecord {
        id: id.clone(),
        url: url.to_string(),
        file_path: file_path.to_string_lossy().to_string(),
        file_name,
        media_kind: request.media_kind,
        title: request.title,
        creator_name: request.creator_name,
        service: request.service,
        creator_id: request.creator_id,
        post_id: request.post_id,
        playlist_id: request.playlist_id,
        thumbnail_url: request.thumbnail_url,
        total_bytes: None,
        downloaded_bytes: 0,
        status: "queued".into(),
        error: None,
        created_at: now,
        updated_at: now,
    };
    let db = Arc::clone(&state.db);
    let inserted = record.clone();
    if let Err(error) = blocking(move || db.insert_download(&inserted)).await {
        let _ = tokio::fs::remove_file(&file_path).await;
        return Err(error);
    }

    spawn_download(state, app, &record, root, resolved);
    Ok(record)
}

/// Requeue a failed or cancelled download. The record keeps its id so the
/// Downloads list can update in place instead of showing a duplicate.
pub async fn retry(state: &AppState, app: &AppHandle, id: &str) -> AppResult<DownloadRecord> {
    let _change = QUEUE_CHANGES.lock().await;
    let db = Arc::clone(&state.db);
    let record_id = id.to_string();
    let mut record = blocking(move || db.get_download(&record_id))
        .await?
        .ok_or(AppError::NotFound)?;
    if record.status == "queued" || record.status == "downloading" {
        return Ok(record);
    }
    if !matches!(record.status.as_str(), "failed" | "cancelled" | "paused") {
        return Err(AppError::Validation(
            "only paused, failed or cancelled downloads can be retried".into(),
        ));
    }
    // A failed/cancelled row can become visible before its worker is done.
    // Do not reuse its id or path until that worker has fully drained.
    worker::wait_for_workers(state, Some(id)).await?;
    let url = crate::infra::media::validate_media_url(&state.cfg, &record.url)?;
    let root = state.download_dir();
    let dir = download_folder(&root, Path::new(&record.file_path));
    tokio::fs::create_dir_all(&dir)
        .await
        .map_err(|e| AppError::Io(format!("could not create download folder: {e}")))?;
    // The previous worker owns its partial file. A surviving path may now
    // belong to another download, so reserve a fresh name without unlinking.
    let (file_name, file_path) =
        reserve_unique_path(&dir, &safe_filename(&record.file_name)).await?;

    record.url = url.to_string();
    record.file_name = file_name;
    record.file_path = file_path.to_string_lossy().to_string();
    record.total_bytes = None;
    record.downloaded_bytes = 0;
    record.status = "queued".into();
    record.error = None;
    record.updated_at = now_ts();
    {
        let db = Arc::clone(&state.db);
        let reset = record.clone();
        if let Err(error) = blocking(move || db.reset_download(&reset)).await {
            let _ = tokio::fs::remove_file(&file_path).await;
            return Err(error);
        }
    }

    spawn_download(state, app, &record, root, None);
    Ok(record)
}

pub async fn pause(state: &AppState, id: &str) -> AppResult<()> {
    let _change = QUEUE_CHANGES.lock().await;
    {
        let map = state
            .downloads
            .lock()
            .map_err(|_| AppError::Internal("queue unavailable".into()))?;
        let token = map.get(id).ok_or(AppError::NotFound)?;
        state.download_gate.pause(id);
        token.cancel();
    }
    worker::wait_for_workers(state, Some(id)).await?;
    let db = Arc::clone(&state.db);
    let key = id.to_owned();
    if !blocking(move || db.get_download(&key))
        .await?
        .is_some_and(|r| r.status == "paused")
    {
        return Err(AppError::Validation("Download is no longer active".into()));
    }
    Ok(())
}

pub async fn cancel(state: &AppState, id: &str) -> AppResult<()> {
    let _change = QUEUE_CHANGES.lock().await;
    cancel_active(state, id).await?;
    let db = Arc::clone(&state.db);
    let record_id = id.to_string();
    if let Some(record) = blocking(move || db.get_download(&record_id)).await? {
        if record.status != "queued" && record.status != "downloading" {
            return Ok(());
        }
        remove_if_inside(&state.download_dir(), Path::new(&record.file_path)).await;
        let db = Arc::clone(&state.db);
        let record_id = id.to_string();
        let total = record.total_bytes;
        blocking(move || db.update_download(&record_id, 0, total, "cancelled", None)).await?;
    }
    Ok(())
}

pub async fn delete(state: &AppState, id: &str) -> AppResult<()> {
    let _change = QUEUE_CHANGES.lock().await;
    cancel_active(state, id).await?;
    let db = Arc::clone(&state.db);
    let record_id = id.to_string();
    if let Some(record) = blocking(move || db.get_download(&record_id)).await? {
        resume::discard(&state.app_data_dir, id).await;
        if record.status == "completed" {
            let root = state.download_dir();
            if crate::infra::archives::is_supported_archive(&record.file_name) {
                let archive_root = root.clone();
                let archive = PathBuf::from(&record.file_path);
                let _ = blocking(move || {
                    crate::infra::archives::remove_extracted(&archive_root, &archive);
                    Ok(())
                })
                .await;
            }
            remove_if_inside(&root, Path::new(&record.file_path)).await;
        }
        let db = Arc::clone(&state.db);
        let record_id = id.to_string();
        blocking(move || db.delete_download(&record_id)).await?;
    }
    Ok(())
}

pub async fn clear_completed(state: &AppState) -> AppResult<u64> {
    let _change = QUEUE_CHANGES.lock().await;
    // Clearing the download list must not remove media the user already kept
    // offline. Only the database records go away.
    let db = Arc::clone(&state.db);
    let records = blocking(move || db.clear_completed_downloads()).await?;
    Ok(records.len() as u64)
}

pub async fn clear_all(state: &AppState) -> AppResult<u64> {
    let _change = QUEUE_CHANGES.lock().await;
    // Cancel active transfers first so they cannot recreate files after the
    // cleanup below. Wait briefly for the workers to observe the tokens.
    {
        let map = state
            .downloads
            .lock()
            .map_err(|_| AppError::Internal("download queue is unavailable".into()))?;
        for token in map.values() {
            token.cancel();
        }
    }
    worker::wait_for_workers(state, None).await?;
    let db = Arc::clone(&state.db);
    let records = blocking(move || db.clear_all_downloads()).await?;
    // Completed media is the user's offline library and must survive a list
    // clear. Only incomplete leftovers are removed so they cannot be orphaned.
    for record in records.iter().filter(|record| record.status != "completed") {
        resume::discard(&state.app_data_dir, &record.id).await;
        if matches!(record.status.as_str(), "queued" | "downloading") {
            remove_if_inside(&state.download_dir(), Path::new(&record.file_path)).await;
        }
    }
    Ok(records.len() as u64)
}

fn download_target_dir(root: &Path, folder: Option<&str>) -> PathBuf {
    folder
        .map(safe_filename)
        .filter(|name| !name.trim().is_empty())
        .map(|name| root.join(name))
        .unwrap_or_else(|| root.to_path_buf())
}

/// Remove the partial files of downloads that were interrupted by an app
/// restart. `reset_stale_downloads` flipped those rows to failed; their files
/// were mid-write, so they are incomplete and must not be mistaken for
/// finished downloads (creator batches with skip-existing would otherwise
/// treat them as already downloaded).
pub async fn remove_interrupted_partials(state: &AppState, file_paths: Vec<String>) {
    let root = state.download_dir();
    for path in file_paths {
        remove_if_inside(&root, Path::new(&path)).await;
    }
}

/// Queue the selected posts from one creator, filtered by media kind and
/// optionally skipping URLs that already have a download record.
pub async fn download_creator_posts(
    state: &AppState,
    app: &AppHandle,
    request: CreatorDownloadRequest,
) -> AppResult<CreatorDownloadResult> {
    let plan = planner::plan_creator(state, request).await?;
    let folder = plan.folder.clone().unwrap_or_default();
    let posts = plan.posts;
    let skipped = plan.skipped;
    let locked = plan.locked;
    let failed = plan.failed;
    let outcome = planner::execute_plan(state, app, plan).await?;
    Ok(CreatorDownloadResult {
        posts,
        queued: outcome.queued,
        skipped,
        locked: locked + outcome.locked,
        failed: failed + outcome.failed,
        folder,
    })
}

pub async fn download_post(
    state: &AppState,
    app: &AppHandle,
    service: &str,
    creator_id: &str,
    post_id: &str,
) -> AppResult<u64> {
    let plan = planner::plan_post(state, service, creator_id, post_id).await?;
    Ok(planner::execute_plan(state, app, plan).await?.queued)
}

pub async fn download_playlist(
    state: &AppState,
    app: &AppHandle,
    playlist_id: i64,
) -> AppResult<u64> {
    let plan = planner::plan_playlist(state, playlist_id).await?;
    Ok(planner::execute_plan(state, app, plan).await?.queued)
}

#[cfg(test)]
fn post_files(
    cfg: &crate::shared::config::PawchiveConfig,
    post: &Post,
) -> Vec<(Attachment, MediaKind)> {
    post.all_files_including_direct()
        .into_iter()
        .filter_map(|file| Attachment::new(cfg, &file))
        // Preview-only files are rendered by the archive's image host and do
        // not exist on the file host. Queueing them only produces 404 failures.
        .filter(|attachment| !attachment.preview_only)
        .map(|attachment| {
            let kind = attachment.kind;
            (attachment, kind)
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::paths::split_name;
    use super::worker::fetch_with_retry;
    use super::*;
    use crate::app::state::AppState;
    use crate::infra::pawchive_api::ApiClient;
    use crate::infra::sqlite::Db;
    use crate::shared::config::{NetworkSettings, PawchiveConfig};
    use std::sync::{Arc, Mutex, RwLock};
    use wiremock::matchers::method;
    use wiremock::{Mock, MockServer, ResponseTemplate};

    #[test]
    fn resolved_sources_expire_before_the_worker_reads_them() {
        let media = || crate::infra::providers::remote::RemoteMedia {
            provider: crate::infra::providers::MediaProvider::GoogleDrive,
            url: "https://drive.example/file".into(),
            name: "clip.mp4".into(),
            size: 1,
            content_type: "video/mp4".into(),
            kind: MediaKind::Video,
            headers: Vec::new(),
            etag: "\"x\"".into(),
        };
        let fresh = ResolvedDownload {
            source: ResolvedSource::Remote(media()),
            at: std::time::Instant::now(),
        };
        assert!(matches!(
            fresh_resolved(Some(fresh)),
            Some(ResolvedSource::Remote(_))
        ));

        let stale = ResolvedDownload {
            source: ResolvedSource::Remote(media()),
            at: std::time::Instant::now() - std::time::Duration::from_secs(61),
        };
        assert!(fresh_resolved(Some(stale)).is_none());
    }

    #[tokio::test]
    async fn retries_rate_limited_downloads() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .respond_with(ResponseTemplate::new(429))
            .up_to_n_times(1)
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(b"ok"))
            .mount(&server)
            .await;
        let cfg = PawchiveConfig::default();
        let state = AppState {
            db: Arc::new(Db::open_in_memory().unwrap()),
            api: ApiClient::new(cfg.clone(), NetworkSettings::default()).unwrap(),
            cfg,
            settings: Arc::new(RwLock::new(Default::default())),
            cancellations: Arc::new(Mutex::new(Default::default())),
            downloads: Arc::new(Mutex::new(Default::default())),
            download_gate: Arc::new(crate::infra::downloads::DownloadGate::new(1)),
            http: reqwest::Client::new(),
            mega: crate::infra::providers::mega::MegaResolver::new(reqwest::Client::new()),
            proton: std::sync::Arc::new(crate::infra::providers::proton::ProtonResolver::new()),
            passwords: std::sync::Arc::new(
                crate::infra::provider_passwords::ProviderPasswords::in_memory(),
            ),
            remote: std::sync::Arc::new(crate::infra::providers::remote::RemoteResolver::new(
                reqwest::Client::new(),
            )),
            app_data_dir: std::env::temp_dir(),
            default_download_dir: std::env::temp_dir(),
            media_server: crate::infra::local_http::LocalMediaServer::test_instance(),
            post_media_cache: Arc::new(Default::default()),
            account: Arc::new(RwLock::new(None)),
        };
        let record = DownloadRecord {
            id: "test".into(),
            url: server.uri(),
            file_path: String::new(),
            file_name: String::new(),
            media_kind: String::new(),
            title: String::new(),
            creator_name: String::new(),
            service: String::new(),
            creator_id: String::new(),
            post_id: String::new(),
            playlist_id: None,
            thumbnail_url: None,
            total_bytes: None,
            downloaded_bytes: 0,
            status: "downloading".into(),
            error: None,
            created_at: 0,
            updated_at: 0,
        };
        let token = CancellationToken::new();
        let response = fetch_with_retry(&state, &record, &token, None)
            .await
            .unwrap();
        assert_eq!(response.status(), reqwest::StatusCode::OK);
    }

    #[tokio::test]
    async fn startup_cleanup_removes_interrupted_partials() {
        let dir = tempfile::tempdir().unwrap();
        let partial = dir.path().join("clip.mp4");
        std::fs::write(&partial, b"half a file").unwrap();
        let db = crate::infra::sqlite::Db::open_in_memory().unwrap();
        let record = DownloadRecord {
            id: "interrupted".into(),
            url: "https://example.com/clip.mp4".into(),
            file_path: partial.to_string_lossy().to_string(),
            file_name: "clip.mp4".into(),
            media_kind: "video".into(),
            title: "Clip".into(),
            creator_name: String::new(),
            service: String::new(),
            creator_id: String::new(),
            post_id: String::new(),
            playlist_id: None,
            thumbnail_url: None,
            total_bytes: Some(100),
            downloaded_bytes: 12,
            status: "downloading".into(),
            error: None,
            created_at: 0,
            updated_at: 0,
        };
        db.insert_download(&record).unwrap();
        let state = AppState {
            db: std::sync::Arc::new(db),
            api: ApiClient::new(PawchiveConfig::default(), NetworkSettings::default()).unwrap(),
            cfg: PawchiveConfig::default(),
            settings: Arc::new(RwLock::new(Default::default())),
            cancellations: Arc::new(Mutex::new(Default::default())),
            downloads: Arc::new(Mutex::new(Default::default())),
            download_gate: Arc::new(crate::infra::downloads::DownloadGate::new(1)),
            http: reqwest::Client::new(),
            mega: crate::infra::providers::mega::MegaResolver::new(reqwest::Client::new()),
            proton: std::sync::Arc::new(crate::infra::providers::proton::ProtonResolver::new()),
            passwords: std::sync::Arc::new(
                crate::infra::provider_passwords::ProviderPasswords::in_memory(),
            ),
            remote: std::sync::Arc::new(crate::infra::providers::remote::RemoteResolver::new(
                reqwest::Client::new(),
            )),
            app_data_dir: std::env::temp_dir(),
            default_download_dir: dir.path().to_path_buf(),
            media_server: crate::infra::local_http::LocalMediaServer::test_instance(),
            post_media_cache: Arc::new(Default::default()),
            account: Arc::new(RwLock::new(None)),
        };

        let moved = tempfile::tempdir().unwrap();
        state.settings.write().unwrap().download_dir = moved.path().to_string_lossy().into();
        // A stale task must leave a different reservation alone.
        let other = dir.path().join("other.mp4");
        std::fs::write(&other, b"unrelated").unwrap();
        let mut stale = record.clone();
        stale.file_path = other.to_string_lossy().into_owned();
        super::worker::remove_active_file(&state, dir.path(), &stale).await;
        assert!(other.exists());
        super::worker::remove_active_file(&state, dir.path(), &record).await;
        assert!(!partial.exists());
        state.settings.write().unwrap().download_dir.clear();
        std::fs::write(&partial, b"half a file").unwrap();

        let paths = state.db.reset_stale_downloads().unwrap();
        assert_eq!(paths, vec![partial.to_string_lossy().to_string()]);
        let flipped = state.db.get_download("interrupted").unwrap().unwrap();
        assert_eq!(flipped.status, "failed");
        // The file was mid-write, so it must not survive as a fake completed
        // download that skip-existing would treat as already downloaded.
        remove_interrupted_partials(&state, paths).await;
        assert!(!partial.exists());
    }

    #[test]
    fn skips_preview_only_files() {
        let cfg = PawchiveConfig::default();
        let post: Post = serde_json::from_value(serde_json::json!({
            "id": "1",
            "user": "creator",
            "service": "patreon",
            "title": "Preview post",
            "file": {
                "name": "preview.png",
                "path": "/aa/bb/preview.png",
                "preview_only": true
            },
            "attachments": [{
                "name": "full.png",
                "path": "/cc/dd/full.png",
                "preview_only": false
            }]
        }))
        .unwrap();
        let files = post_files(&cfg, &post);
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].0.name, "full.png");
    }

    #[tokio::test]
    async fn reserved_names_do_not_overwrite() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("clip.mp4"), b"x").unwrap();
        let (name, path) = reserve_unique_path(dir.path(), "clip.mp4").await.unwrap();
        assert_eq!(name, "clip-1.mp4");
        assert!(path.exists());
        let (second, _) = reserve_unique_path(dir.path(), "clip.mp4").await.unwrap();
        assert_eq!(second, "clip-2.mp4");
    }

    #[test]
    fn split_names_handles_extensions() {
        assert_eq!(split_name("clip.mp4"), ("clip".into(), "mp4".into()));
        assert_eq!(split_name("clip"), ("clip".into(), String::new()));
    }

    #[test]
    fn creator_downloads_use_name_folders_and_retry_there() {
        let root = Path::new("/tmp/Downloads");
        assert_eq!(download_target_dir(root, None), root.to_path_buf());
        assert_eq!(download_target_dir(root, Some("Ada")), root.join("Ada"));

        let nested = root.join("Ada").join("clip.mp4");
        assert_eq!(download_folder(root, &nested), root.join("Ada"));
        assert_eq!(
            download_folder(root, &root.join("clip.mp4")),
            root.to_path_buf()
        );
        assert_eq!(
            download_folder(root, Path::new("/tmp/elsewhere/clip.mp4")),
            root.to_path_buf()
        );

        let moved = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(moved.path().join("Ada")).unwrap();
        assert_eq!(
            download_folder(moved.path(), Path::new("/old/Downloads/Ada/clip.mp4"),),
            moved.path().join("Ada")
        );
    }

    #[tokio::test]
    async fn clearing_downloads_keeps_completed_files() {
        let dir = tempfile::tempdir().unwrap();
        let cfg = PawchiveConfig::default();
        let state = AppState {
            db: Arc::new(Db::open_in_memory().unwrap()),
            api: ApiClient::new(cfg.clone(), NetworkSettings::default()).unwrap(),
            cfg,
            settings: Arc::new(RwLock::new(Default::default())),
            cancellations: Arc::new(Mutex::new(Default::default())),
            downloads: Arc::new(Mutex::new(Default::default())),
            download_gate: Arc::new(crate::infra::downloads::DownloadGate::new(1)),
            http: reqwest::Client::new(),
            mega: crate::infra::providers::mega::MegaResolver::new(reqwest::Client::new()),
            proton: std::sync::Arc::new(crate::infra::providers::proton::ProtonResolver::new()),
            passwords: std::sync::Arc::new(
                crate::infra::provider_passwords::ProviderPasswords::in_memory(),
            ),
            remote: std::sync::Arc::new(crate::infra::providers::remote::RemoteResolver::new(
                reqwest::Client::new(),
            )),
            app_data_dir: dir.path().to_path_buf(),
            default_download_dir: dir.path().to_path_buf(),
            media_server: crate::infra::local_http::LocalMediaServer::test_instance(),
            post_media_cache: Arc::new(Default::default()),
            account: Arc::new(RwLock::new(None)),
        };
        let record = |id: &str, path: &Path, status: &str| DownloadRecord {
            id: id.into(),
            url: format!("https://example.test/{id}.mp4"),
            file_path: path.to_string_lossy().to_string(),
            file_name: path
                .file_name()
                .map(|name| name.to_string_lossy().to_string())
                .unwrap_or_default(),
            media_kind: "video".into(),
            title: id.into(),
            creator_name: "Ada".into(),
            service: "patreon".into(),
            creator_id: "1".into(),
            post_id: "2".into(),
            playlist_id: None,
            thumbnail_url: None,
            total_bytes: Some(4),
            downloaded_bytes: 4,
            status: status.into(),
            error: None,
            created_at: 0,
            updated_at: 0,
        };

        let completed_path = dir.path().join("keep.mp4");
        std::fs::write(&completed_path, b"media").unwrap();
        state
            .db
            .insert_download(&record("keep", &completed_path, "completed"))
            .unwrap();

        assert_eq!(clear_completed(&state).await.unwrap(), 1);
        assert!(completed_path.exists());
        assert!(state.db.list_downloads().unwrap().is_empty());

        let second_path = dir.path().join("keep-two.mp4");
        let partial_path = dir.path().join("partial.mp4.part");
        std::fs::write(&second_path, b"media").unwrap();
        std::fs::write(&partial_path, b"partial").unwrap();
        state
            .db
            .insert_download(&record("keep-two", &second_path, "completed"))
            .unwrap();
        state
            .db
            .insert_download(&record("partial", &partial_path, "downloading"))
            .unwrap();

        let token = Arc::new(CancellationToken::new());
        state
            .downloads
            .lock()
            .unwrap()
            .insert("partial".into(), token.clone());
        assert!(matches!(clear_all(&state).await, Err(AppError::Timeout)));
        assert!(token.is_cancelled());
        assert!(partial_path.exists());
        assert_eq!(state.db.list_downloads().unwrap().len(), 2);
        state.downloads.lock().unwrap().remove("partial");
        assert_eq!(clear_all(&state).await.unwrap(), 2);
        assert!(second_path.exists());
        assert!(!partial_path.exists());
        assert!(state.db.list_downloads().unwrap().is_empty());
    }
}
