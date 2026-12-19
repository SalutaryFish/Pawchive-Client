use super::paths::remove_if_inside;
use super::resume;
use super::{fresh_resolved, ResolvedDownload, ResolvedSource};
use crate::app::state::AppState;
use crate::shared::error::{AppError, AppResult};
use crate::shared::models::{now_ts, DownloadRecord};
use crate::shared::task::blocking;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncWriteExt, BufWriter};
use tokio_util::sync::CancellationToken;

/// Remove a worker only when the map still points at its own token. A retry can
/// replace the token for the same download id while an older worker drains.
fn remove_worker_token(state: &AppState, id: &str, token: &Arc<CancellationToken>) {
    if let Ok(mut map) = state.downloads.lock() {
        if map
            .get(id)
            .is_some_and(|current| Arc::ptr_eq(current, token))
        {
            map.remove(id);
            state.download_gate.take_pause(id);
        }
    }
}

pub(super) async fn run(
    state: AppState,
    app: AppHandle,
    root: PathBuf,
    mut record: DownloadRecord,
    token: Arc<CancellationToken>,
    resolved: Option<ResolvedDownload>,
) {
    let slot = state.download_gate.acquire(&record.id, &token).await;
    let result = if slot.is_some() {
        tokio::select! {
            _ = token.cancelled() => Err(AppError::Cancelled),
            _ = tokio::time::sleep(Duration::from_millis(350)) =>
                download_file(&state, &app, &mut record, &token, resolved).await,
        }
    } else {
        Err(AppError::Cancelled)
    };
    let record_id = record.id.clone();
    use super::background::DownloadOutcome;
    let outcome = match result {
        Ok(()) if !token.is_cancelled() => {
            let db = Arc::clone(&state.db);
            let id = record.id.clone();
            let downloaded = record.downloaded_bytes;
            let total = record.total_bytes;
            match blocking(move || db.update_download(&id, downloaded, total, "completed", None))
                .await
            {
                Ok(()) => {
                    record.status = "completed".into();
                    record.updated_at = now_ts();
                    if crate::infra::archives::is_supported_archive(&record.file_name) {
                        crate::infra::archives::spawn_auto_extract(
                            Arc::clone(&state.db),
                            std::path::PathBuf::from(&record.file_path),
                        );
                    }
                    let _ = app.emit("download://complete", record);
                    DownloadOutcome::Completed
                }
                Err(AppError::Cancelled) => DownloadOutcome::Cancelled,
                Err(error) => {
                    // The bytes are complete. Do not destroy them on a DB error.
                    finish_error(
                        &state,
                        &app,
                        &record,
                        &format!("could not save the completed download: {error}"),
                    )
                    .await;
                    DownloadOutcome::Failed
                }
            }
        }
        Ok(()) | Err(AppError::Cancelled) => {
            remove_active_file(&state, &root, &record).await;
            let db = Arc::clone(&state.db);
            let id = record.id.clone();
            let total = record.total_bytes;
            let status = if state.download_gate.take_pause(&id) {
                "paused"
            } else {
                "cancelled"
            };
            if status == "cancelled" {
                resume::discard(&state.app_data_dir, &id).await;
            }
            let kept = resume::load(&state.app_data_dir, &id)
                .await
                .map_or(0, |p| p.offset as i64);
            if blocking(move || db.update_download(&id, kept, total, status, None))
                .await
                .is_ok()
            {
                record.status = status.into();
                record.downloaded_bytes = kept;
                record.updated_at = now_ts();
                let _ = app.emit("download://progress", record);
            }
            DownloadOutcome::Cancelled
        }
        Err(error) => {
            remove_active_file(&state, &root, &record).await;
            finish_error(&state, &app, &record, &error.to_string()).await;
            DownloadOutcome::Failed
        }
    };
    // Remove the worker only after its final file/DB work. Callers such as
    // `delete` and `clear_all` wait for this map entry, so removing it earlier
    // would let them race the worker's own cleanup.
    remove_worker_token(&state, &record_id, &token);
    super::background::download_finished(&state, &app, outcome);
}

/// Only clean up the reservation still owned by this queued or active attempt.
pub(super) async fn remove_active_file(state: &AppState, root: &Path, record: &DownloadRecord) {
    let db = Arc::clone(&state.db);
    let id = record.id.clone();
    let owned = blocking(move || db.get_download(&id))
        .await
        .ok()
        .flatten()
        .is_some_and(|row| {
            row.file_path == record.file_path
                && matches!(row.status.as_str(), "queued" | "downloading")
        });
    if owned {
        remove_if_inside(root, Path::new(&record.file_path)).await;
    }
}

async fn download_file(
    state: &AppState,
    app: &AppHandle,
    record: &mut DownloadRecord,
    token: &CancellationToken,
    resolved: Option<ResolvedDownload>,
) -> AppResult<()> {
    // Progress events carry the whole record, so keep the in-memory status in
    // sync with the DB row before the first event is emitted.
    record.status = "downloading".into();
    record.updated_at = now_ts();
    let resolved = fresh_resolved(resolved);
    let mut prior = resume::load(&state.app_data_dir, &record.id).await;
    match crate::infra::providers::resolution_kind(&record.url) {
        crate::infra::providers::ResolutionKind::Mega => {
            let file = match resolved {
                Some(ResolvedSource::Mega(file)) => file,
                _ => tokio::select! {
                    _ = token.cancelled() => return Err(AppError::Cancelled),
                    file = state.mega.resolve(&record.url) => file?,
                },
            };
            return download_mega_file(state, app, record, token, file).await;
        }
        crate::infra::providers::ResolutionKind::Proton => {
            let file = match resolved {
                Some(ResolvedSource::Proton(file)) => *file,
                _ => tokio::select! {
                    _ = token.cancelled() => return Err(AppError::Cancelled),
                    file = state.proton.resolve(&record.url) => file?,
                },
            };
            return download_proton_file(state, app, record, token, file).await;
        }
        crate::infra::providers::ResolutionKind::Remote => {
            // Provider metadata resolution can take seconds. Let a cancel
            // abort it instead of letting the worker finish the resolve as a
            // zombie that resurrects the record afterwards.
            let media = match resolved {
                Some(ResolvedSource::Remote(media)) => media,
                _ => tokio::select! {
                    _ = token.cancelled() => return Err(AppError::Cancelled),
                    media = state.remote.resolve(&record.url) => media?,
                },
            };
            loop {
                let request = resume::request(
                    media
                        .apply_headers(state.http.get(&media.url))
                        .header(reqwest::header::ACCEPT, "*/*"),
                    prior.as_ref(),
                );
                let response = tokio::select! {
                    _ = token.cancelled() => return Err(AppError::Cancelled),
                    response = tokio::time::timeout(Duration::from_secs(120), request.send()) => {
                        match response {
                            Ok(response) => response.map_err(|error| {
                                AppError::Network(crate::shared::security::network_error_message(&error))
                            })?,
                            Err(_) => return Err(AppError::Timeout),
                        }
                    }
                };
                if prior.as_ref().is_some_and(|p| !p.matches(&response)) {
                    prior = None;
                    if response.status() != reqwest::StatusCode::OK {
                        continue;
                    }
                }
                if !response.status().is_success()
                    && response.status() != reqwest::StatusCode::PARTIAL_CONTENT
                {
                    return Err(AppError::Unavailable(format!(
                        "{} answered HTTP {}",
                        media.provider.as_str(),
                        response.status().as_u16()
                    )));
                }
                return save_download_response(
                    state,
                    app,
                    record,
                    response,
                    Some(media.size as i64),
                    prior,
                    token,
                )
                .await;
            }
        }
        crate::infra::providers::ResolutionKind::None => {}
    }
    let mut response = fetch_with_retry(state, record, token, prior.as_ref()).await?;
    if prior.as_ref().is_some_and(|p| !p.matches(&response)) {
        prior = None;
        if response.status() != reqwest::StatusCode::OK {
            response = fetch_with_retry(state, record, token, None).await?;
        }
    }
    save_download_response(state, app, record, response, None, prior, token).await
}

async fn save_download_response(
    state: &AppState,
    app: &AppHandle,
    record: &mut DownloadRecord,
    response: reqwest::Response,
    known_total: Option<i64>,
    prior: Option<resume::Partial>,
    token: &CancellationToken,
) -> AppResult<()> {
    let offset = prior.as_ref().map_or(0, |p| p.offset);
    let status = response.status();
    if crate::infra::media::is_html_content_type(response.headers()) {
        return Err(AppError::Unavailable(
            "the file host returned a web page instead of media".into(),
        ));
    }
    let range = crate::infra::media::content_range(response.headers());
    if status == reqwest::StatusCode::PARTIAL_CONTENT {
        let Some((start, end, total)) = range else {
            return Err(AppError::Network(
                "the file host returned a partial response without a valid range".into(),
            ));
        };
        if start != offset || end.saturating_add(1) != total {
            return Err(AppError::Network(format!(
                "the file host returned a partial range ({start}-{end}/{total})"
            )));
        }
        if let Some(expected) = known_total {
            if expected < 0 || expected as u64 != total {
                return Err(AppError::Network(
                    "the file host returned a range that does not match the file size".into(),
                ));
            }
        }
    }
    record.total_bytes = known_total
        .or_else(|| range.map(|(_, _, total)| total as i64))
        .or_else(|| response.content_length().map(|v| v as i64));
    if record.total_bytes == Some(0) {
        return Err(AppError::Network(
            "the file host returned an empty file".into(),
        ));
    }
    {
        let db = Arc::clone(&state.db);
        let id = record.id.clone();
        let total = record.total_bytes;
        blocking(move || db.update_download(&id, offset as i64, total, "downloading", None))
            .await?;
    }
    let staged = resume::open(
        &state.app_data_dir,
        &record.id,
        &response,
        record.total_bytes,
        prior,
    )
    .await?;
    let (file, part) = match staged {
        Some((file, path)) => (file, Some(path)),
        None => (tokio::fs::File::create(&record.file_path).await?, None),
    };
    let mut file = BufWriter::with_capacity(1024 * 1024, file);
    let downloaded = {
        let total = record.total_bytes.map(|value| value as u64);
        let mut progress = crate::infra::transfer::TransferProgress::Download {
            state,
            app,
            record: &mut *record,
            last_emit: Instant::now(),
        };
        let mut response = response;
        let priority = state.media_server.priority();
        let result = crate::infra::transfer::copy_suffix(
            &mut response,
            &mut file,
            Some(token),
            (offset, None),
            total,
            "file",
            Some(&mut progress),
            Some(priority.as_ref()),
        )
        .await;
        if result.is_err() && part.is_some() {
            let _ = file.flush().await;
        }
        match result? {
            crate::infra::transfer::TransferOutcome::Complete(downloaded)
            | crate::infra::transfer::TransferOutcome::Limit(downloaded) => downloaded,
        }
    };
    record.downloaded_bytes = downloaded as i64;
    file.flush()
        .await
        .map_err(|e| AppError::Io(format!("could not flush file: {e}")))?;
    // A connection can drop mid-body without surfacing an error. Treat a short
    // body as a failure so a truncated file is never marked completed.
    if record.downloaded_bytes == 0 {
        return Err(AppError::Network(
            "the file host returned an empty response".into(),
        ));
    }
    if let Some(total) = record.total_bytes {
        if total > 0 && record.downloaded_bytes != total {
            return Err(AppError::Network(
                "the download ended before the full file was received".into(),
            ));
        }
    }
    drop(file);
    if let Some(part) = part {
        let mut source = tokio::fs::File::open(&part).await?;
        let mut target = tokio::fs::OpenOptions::new()
            .write(true)
            .open(&record.file_path)
            .await?;
        if target.metadata().await?.len() != 0 {
            return Err(AppError::Io("Reserved download path changed".into()));
        }
        let copied = tokio::select! {
            _=token.cancelled()=>return Err(AppError::Cancelled),
            result=tokio::io::copy(&mut source,&mut target)=>result?,
        };
        target.flush().await?;
        if copied != downloaded {
            return Err(AppError::Io("Incomplete local download copy".into()));
        }
        drop(source);
        resume::discard(&state.app_data_dir, &record.id).await;
    }
    Ok(())
}

async fn download_mega_file(
    state: &AppState,
    app: &AppHandle,
    record: &mut DownloadRecord,
    token: &CancellationToken,
    file: crate::infra::providers::mega::MegaFile,
) -> AppResult<()> {
    record.total_bytes = Some(file.size as i64);
    {
        let db = Arc::clone(&state.db);
        let id = record.id.clone();
        let total = record.total_bytes;
        blocking(move || db.update_download(&id, 0, total, "downloading", None)).await?;
    }
    let path = PathBuf::from(&record.file_path);
    let mut last_emit = Instant::now();
    let (_, downloaded) = crate::infra::providers::mega::download_resolved_to_path(
        &state.mega,
        file,
        &path,
        u64::MAX,
        Some(token),
        |downloaded, _total| {
            record.downloaded_bytes = downloaded as i64;
            if last_emit.elapsed() >= Duration::from_millis(220) {
                last_emit = Instant::now();
                // Keep progress events on the UI path. The final completion
                // write persists the authoritative byte count; doing a
                // synchronous SQLite write here would block the async worker.
                let _ = app.emit("download://progress", record.clone());
            }
        },
    )
    .await?;
    record.downloaded_bytes = downloaded as i64;
    Ok(())
}

async fn download_proton_file(
    state: &AppState,
    app: &AppHandle,
    record: &mut DownloadRecord,
    token: &CancellationToken,
    file: crate::infra::providers::proton::ProtonFile,
) -> AppResult<()> {
    record.total_bytes = Some(file.size as i64);
    {
        let db = Arc::clone(&state.db);
        let id = record.id.clone();
        let total = record.total_bytes;
        blocking(move || db.update_download(&id, 0, total, "downloading", None)).await?;
    }
    let path = PathBuf::from(&record.file_path);
    let mut last_emit = Instant::now();
    let (_, downloaded) = crate::infra::providers::proton::download_resolved_to_path(
        file,
        &path,
        u64::MAX,
        Some(token),
        |downloaded, _total| {
            record.downloaded_bytes = downloaded as i64;
            if last_emit.elapsed() >= Duration::from_millis(220) {
                last_emit = Instant::now();
                let _ = app.emit("download://progress", record.clone());
            }
        },
    )
    .await?;
    record.downloaded_bytes = downloaded as i64;
    Ok(())
}

pub(super) async fn fetch_with_retry(
    state: &AppState,
    record: &DownloadRecord,
    token: &CancellationToken,
    prior: Option<&resume::Partial>,
) -> AppResult<reqwest::Response> {
    let mut attempt = 0u32;
    loop {
        // DDoS Guard on the file host rate-limits bursts. Space requests out and
        // retry 429/5xx responses instead of surfacing a failed download.
        if attempt > 0 {
            let wait = Duration::from_secs(2u64.pow(attempt.min(4)));
            tokio::select! {
                _ = token.cancelled() => return Err(AppError::Cancelled),
                _ = tokio::time::sleep(wait) => {}
            }
        }
        let response = tokio::select! {
            _ = token.cancelled() => return Err(AppError::Cancelled),
            response = tokio::time::timeout(
                Duration::from_secs(120),
                resume::request(state
                    .http
                    .get(&record.url)
                    .header(reqwest::header::REFERER, "https://pawchive.pw/")
                    .header(reqwest::header::ACCEPT, "*/*")
                    // Mirror a normal media player's streaming request. Some CDNs
                    // serve range requests from a faster/streaming path.
                    ,prior)
                    .send(),
            ) => match response {
                Ok(response) => response.map_err(|e| {
                    AppError::Network(crate::shared::security::network_error_message(&e))
                })?,
                Err(_) => return Err(AppError::Timeout),
            },
        };
        let status = response.status();
        if status.is_success()
            || (prior.is_some() && status == reqwest::StatusCode::RANGE_NOT_SATISFIABLE)
        {
            return Ok(response);
        }
        if status == reqwest::StatusCode::TOO_MANY_REQUESTS || status.is_server_error() {
            if attempt >= 5 {
                return Err(AppError::Unavailable(format!(
                    "file host is rate limiting downloads (HTTP {}); try again shortly",
                    status.as_u16()
                )));
            }
            tracing::warn!(
                attempt,
                status = status.as_u16(),
                "file host rate limited a download; retrying"
            );
            attempt += 1;
            continue;
        }
        return Err(AppError::Unavailable(format!(
            "file host answered HTTP {}",
            status.as_u16()
        )));
    }
}

async fn finish_error(state: &AppState, app: &AppHandle, record: &DownloadRecord, message: &str) {
    let kept = resume::load(&state.app_data_dir, &record.id)
        .await
        .map_or(0, |p| p.offset as i64);
    {
        let db = Arc::clone(&state.db);
        let id = record.id.clone();
        let total = record.total_bytes;
        let message = message.to_string();
        if blocking(move || db.update_download(&id, kept, total, "failed", Some(message.as_str())))
            .await
            .is_err()
        {
            return;
        }
    }
    let mut failed = record.clone();
    failed.status = "failed".into();
    failed.error = Some(message.to_owned());
    failed.downloaded_bytes = kept;
    failed.updated_at = now_ts();
    let _ = app.emit("download://error", failed);
}

/// Signal a running download to stop and give it a moment to release its file
/// handle before callers delete or replace the destination.
pub(super) async fn cancel_active(state: &AppState, id: &str) -> AppResult<()> {
    if let Ok(map) = state.downloads.lock() {
        if let Some(token) = map.get(id) {
            token.cancel();
        }
    }
    wait_for_workers(state, Some(id)).await
}

/// A timeout is retryable. Proceeding anyway can let the old worker write
/// to the next attempt or unlink a file whose name has just been reused.
pub(super) async fn wait_for_workers(state: &AppState, id: Option<&str>) -> AppResult<()> {
    tokio::time::timeout(Duration::from_secs(1), async {
        loop {
            let active = {
                let map = state
                    .downloads
                    .lock()
                    .map_err(|_| AppError::Internal("download queue is unavailable".into()))?;
                id.map_or_else(|| !map.is_empty(), |id| map.contains_key(id))
            };
            if !active {
                return Ok(());
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .map_err(|_| AppError::Timeout)?
}
