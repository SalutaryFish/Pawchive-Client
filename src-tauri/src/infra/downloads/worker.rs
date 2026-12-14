use super::paths::remove_if_inside;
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
        }
    }
}

pub(super) async fn run(
    state: AppState,
    app: AppHandle,
    mut record: DownloadRecord,
    token: Arc<CancellationToken>,
    resolved: Option<ResolvedDownload>,
) {
    let _permit = tokio::select! {
        _ = token.cancelled() => {
            remove_worker_token(&state, &record.id, &token);
            super::background::download_finished(
                &state,
                &app,
                super::background::DownloadOutcome::Cancelled,
            );
            return;
        }
        permit = state.download_gate.acquire() => match permit {
            Ok(permit) => permit,
            Err(_) => {
                finish_error(&state, &app, &record, "download queue is closed").await;
                return;
            }
        },
    };

    // Space queued downloads out; the file host rate-limits bursts.
    tokio::select! {
        _ = token.cancelled() => {
            remove_worker_token(&state, &record.id, &token);
            super::background::download_finished(
                &state,
                &app,
                super::background::DownloadOutcome::Cancelled,
            );
            return;
        }
        _ = tokio::time::sleep(Duration::from_millis(350)) => {}
    }
    let result = download_file(&state, &app, &mut record, &token, resolved).await;
    let mut succeeded = result.is_ok();
    let cancelled = matches!(result, Err(AppError::Cancelled));
    let record_id = record.id.clone();
    match result {
        Ok(()) => {
            // The record may have been cancelled, deleted or retried while
            // this worker was still running (for example during provider
            // metadata resolution). Only an active record may be marked
            // completed; otherwise the finished file would resurrect a
            // cancelled row or be orphaned on disk.
            let current = {
                let db = Arc::clone(&state.db);
                let id = record.id.clone();
                blocking(move || db.get_download(&id)).await
            };
            match current {
                Ok(Some(current))
                    if matches!(current.status.as_str(), "queued" | "downloading") =>
                {
                    let db = Arc::clone(&state.db);
                    let id = record.id.clone();
                    let downloaded = record.downloaded_bytes;
                    let total = record.total_bytes;
                    let persisted = blocking(move || {
                        db.update_download(&id, downloaded, total, "completed", None)
                    })
                    .await;
                    if let Err(error) = persisted {
                        succeeded = false;
                        remove_active_file(&state, &record).await;
                        finish_error(
                            &state,
                            &app,
                            &record,
                            &format!("could not save the completed download: {error}"),
                        )
                        .await;
                    } else {
                        let db = Arc::clone(&state.db);
                        let id = record.id.clone();
                        if let Ok(Some(updated)) = blocking(move || db.get_download(&id)).await {
                            record = updated;
                        }
                        let _ = app.emit("download://complete", record);
                    }
                }
                Ok(Some(_)) => {
                    succeeded = false;
                    // Cancelled while this worker ran. Discard the finished
                    // file so it cannot override the cancelled record.
                    remove_active_file(&state, &record).await;
                }
                Ok(None) => {
                    succeeded = false;
                    // Deleted while this worker ran. Do not leave an orphan.
                    remove_if_inside(&state.download_dir(), Path::new(&record.file_path)).await;
                }
                Err(error) => {
                    succeeded = false;
                    finish_error(
                        &state,
                        &app,
                        &record,
                        &format!("could not confirm the completed download: {error}"),
                    )
                    .await;
                }
            }
        }
        Err(AppError::Cancelled) => {
            remove_active_file(&state, &record).await;
            let db = Arc::clone(&state.db);
            let id = record.id.clone();
            let total = record.total_bytes;
            let _ = blocking(move || db.update_download(&id, 0, total, "cancelled", None)).await;
            let db = Arc::clone(&state.db);
            let id = record.id.clone();
            if let Ok(Some(updated)) = blocking(move || db.get_download(&id)).await {
                record = updated;
            }
            let _ = app.emit("download://progress", record);
        }
        Err(error) => {
            remove_active_file(&state, &record).await;
            finish_error(&state, &app, &record, &error.to_string()).await;
        }
    }
    // Remove the worker only after its final file/DB work. Callers such as
    // `delete` and `clear_all` wait for this map entry, so removing it earlier
    // would let them race the worker's own cleanup.
    remove_worker_token(&state, &record_id, &token);
    let outcome = if succeeded {
        super::background::DownloadOutcome::Completed
    } else if cancelled {
        // A user cancel is not a failure; do not count it in the failed total.
        super::background::DownloadOutcome::Cancelled
    } else {
        super::background::DownloadOutcome::Failed
    };
    super::background::download_finished(&state, &app, outcome);
}

/// Only remove the partial file while the download record still exists. If the
/// user deleted the record, its filename may already have been reused.
async fn remove_active_file(state: &AppState, record: &DownloadRecord) {
    let db = Arc::clone(&state.db);
    let id = record.id.clone();
    let exists = blocking(move || db.get_download(&id))
        .await
        .ok()
        .flatten()
        .is_some();
    if exists {
        remove_if_inside(&state.download_dir(), Path::new(&record.file_path)).await;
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
            let request = media
                .apply_headers(state.http.get(&media.url))
                .header(reqwest::header::ACCEPT, "*/*")
                .header(reqwest::header::RANGE, "bytes=0-");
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
                token,
            )
            .await;
        }
        crate::infra::providers::ResolutionKind::None => {}
    }
    let response = fetch_with_retry(state, record, token).await?;
    save_download_response(state, app, record, response, None, token).await
}

async fn save_download_response(
    state: &AppState,
    app: &AppHandle,
    record: &mut DownloadRecord,
    response: reqwest::Response,
    known_total: Option<i64>,
    token: &CancellationToken,
) -> AppResult<()> {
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
        if start != 0 || end.saturating_add(1) != total {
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
        blocking(move || db.update_download(&id, 0, total, "downloading", None)).await?;
    }
    let file = tokio::fs::File::create(&record.file_path)
        .await
        .map_err(|e| AppError::Io(format!("could not create file: {e}")))?;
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
        match crate::infra::transfer::copy_response(
            &mut response,
            &mut file,
            Some(token),
            None,
            total,
            "file",
            Some(&mut progress),
        )
        .await?
        {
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
                state
                    .http
                    .get(&record.url)
                    .header(reqwest::header::REFERER, "https://pawchive.pw/")
                    .header(reqwest::header::ACCEPT, "*/*")
                    // Mirror a normal media player's streaming request. Some CDNs
                    // serve range requests from a faster/streaming path.
                    .header(reqwest::header::RANGE, "bytes=0-")
                    .send(),
            ) => match response {
                Ok(response) => response.map_err(|e| {
                    AppError::Network(crate::shared::security::network_error_message(&e))
                })?,
                Err(_) => return Err(AppError::Timeout),
            },
        };
        let status = response.status();
        if status.is_success() {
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
    {
        let db = Arc::clone(&state.db);
        let id = record.id.clone();
        let total = record.total_bytes;
        let message = message.to_string();
        let _ =
            blocking(move || db.update_download(&id, 0, total, "failed", Some(message.as_str())))
                .await;
    }
    let db = Arc::clone(&state.db);
    let id = record.id.clone();
    if let Ok(Some(updated)) = blocking(move || db.get_download(&id)).await {
        let _ = app.emit("download://error", updated);
    }
}

/// Signal a running download to stop and give it a moment to release its file
/// handle before callers delete or replace the destination.
pub(super) async fn cancel_active(state: &AppState, id: &str) {
    if let Ok(map) = state.downloads.lock() {
        if let Some(token) = map.get(id) {
            token.cancel();
        }
    }
    for _ in 0..40 {
        let active = state
            .downloads
            .lock()
            .map(|map| map.contains_key(id))
            .unwrap_or(false);
        if !active {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}
