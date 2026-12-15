use crate::app::state::AppState;
use crate::infra::media_cache::MediaCacheProgress;
use crate::infra::streaming::{PlaybackPriority, BACKGROUND_YIELD_BYTES};
use crate::infra::transcode::TranscodeProgress;
use crate::shared::error::{AppError, AppResult};
use crate::shared::models::DownloadRecord;
use crate::shared::task::blocking;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncWriteExt, BufWriter};
use tokio_util::sync::CancellationToken;

pub(crate) const CHUNK_TIMEOUT: Duration = Duration::from_secs(60);

pub(crate) enum TransferOutcome {
    Complete(u64),
    Limit(u64),
}

/// Progress policy for the shared copy loop. Each caller keeps its own
/// throttling and event shape without owning the read/write loop.
pub(crate) enum TransferProgress<'a> {
    Download {
        state: &'a AppState,
        app: &'a AppHandle,
        record: &'a mut DownloadRecord,
        last_emit: Instant,
    },
    Cache {
        app: &'a AppHandle,
        request_id: Option<String>,
        url: String,
        last_emit: Instant,
    },
    Transcode {
        app: &'a AppHandle,
        request_id: Option<String>,
        last_emit: Instant,
    },
}

impl TransferProgress<'_> {
    async fn report(&mut self, downloaded: u64, total: Option<u64>) {
        match self {
            Self::Download {
                state,
                app,
                record,
                last_emit,
            } => {
                record.downloaded_bytes = downloaded as i64;
                if last_emit.elapsed() < Duration::from_millis(220) {
                    return;
                }
                *last_emit = Instant::now();
                let db = Arc::clone(&state.db);
                let id = record.id.clone();
                let total = total.map(|value| value as i64);
                let downloaded = downloaded as i64;
                if blocking(move || db.update_download(&id, downloaded, total, "downloading", None))
                    .await
                    .is_ok()
                {
                    let _ = app.emit("download://progress", record.clone());
                }
            }
            Self::Cache {
                app,
                request_id,
                url,
                last_emit,
            } => {
                if last_emit.elapsed() < Duration::from_millis(150) {
                    return;
                }
                *last_emit = Instant::now();
                let _ = app.emit(
                    "media-cache://progress",
                    MediaCacheProgress {
                        request_id: request_id.clone(),
                        url: url.clone(),
                        downloaded,
                        total,
                    },
                );
            }
            Self::Transcode {
                app,
                request_id,
                last_emit,
            } => {
                if last_emit.elapsed() < Duration::from_millis(150) {
                    return;
                }
                *last_emit = Instant::now();
                let _ = app.emit(
                    "transcode://progress",
                    TranscodeProgress {
                        request_id: request_id.clone(),
                        phase: "download".into(),
                        percent: total.map(|total| (downloaded as f64 / total as f64) * 100.0),
                        downloaded: Some(downloaded),
                        total,
                    },
                );
            }
        }
    }
}

/// Copy a response body into an open file with cancellation, an idle read
/// timeout, a byte cap and throttled progress. The caller owns the file,
/// temporary-file cleanup and a fallback if the transfer fails.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn copy_response(
    response: &mut reqwest::Response,
    file: &mut BufWriter<tokio::fs::File>,
    token: Option<&CancellationToken>,
    max_bytes: Option<u64>,
    total: Option<u64>,
    write_error: &str,
    progress: Option<&mut TransferProgress<'_>>,
    priority: Option<&PlaybackPriority>,
) -> AppResult<TransferOutcome> {
    copy_suffix(
        response,
        file,
        token,
        (0, max_bytes),
        total,
        write_error,
        progress,
        priority,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn copy_suffix(
    response: &mut reqwest::Response,
    file: &mut BufWriter<tokio::fs::File>,
    token: Option<&CancellationToken>,
    (offset, max_bytes): (u64, Option<u64>),
    total: Option<u64>,
    write_error: &str,
    mut progress: Option<&mut TransferProgress<'_>>,
    priority: Option<&PlaybackPriority>,
) -> AppResult<TransferOutcome> {
    if offset > 0 && response.status() != reqwest::StatusCode::PARTIAL_CONTENT {
        return Err(AppError::Network("expected a partial response".into()));
    }
    // For a capped 206 the response's
    // Content-Length describes just the window, not the complete object.
    let total = if response.status() == reqwest::StatusCode::PARTIAL_CONTENT {
        let range = crate::infra::media::content_range(response.headers());
        match range {
            Some((start, end, size))
                if start == offset && end + 1 == size && total.is_none_or(|n| n == size) =>
            {
                Some(size)
            }
            _ => {
                return Err(AppError::Network(
                    "the file host returned a partial range".into(),
                ))
            }
        }
    } else {
        total
    };
    let mut downloaded = offset;
    // Background transfers yield to active playback once per bounded amount
    // of copied data so a thumbnail, cache fill or download cannot starve the
    // player's loopback stream.
    let mut since_yield = 0u64;
    loop {
        let chunk = if let Some(token) = token {
            tokio::select! {
                biased;
                _ = token.cancelled() => return Err(AppError::Cancelled),
                chunk = tokio::time::timeout(CHUNK_TIMEOUT, response.chunk()) => chunk,
            }
        } else {
            tokio::time::timeout(CHUNK_TIMEOUT, response.chunk()).await
        };
        let chunk = match chunk {
            Ok(Ok(chunk)) => chunk,
            Ok(Err(error)) => {
                return Err(AppError::Network(
                    crate::shared::security::network_error_message(&error),
                ))
            }
            Err(_) => return Err(AppError::Timeout),
        };
        let Some(chunk) = chunk else {
            break;
        };
        downloaded += chunk.len() as u64;
        if max_bytes.is_some_and(|max| downloaded > max) {
            return Ok(TransferOutcome::Limit(downloaded));
        }
        if total.is_some_and(|expected| downloaded > expected) {
            return Err(AppError::Network(
                "the file host exceeded the expected file size".into(),
            ));
        }
        file.write_all(&chunk)
            .await
            .map_err(|error| AppError::Io(format!("could not write {write_error}: {error}")))?;
        if let Some(progress) = progress.as_deref_mut() {
            progress.report(downloaded, total).await;
        }
        since_yield = since_yield.saturating_add(chunk.len() as u64);
        if since_yield >= BACKGROUND_YIELD_BYTES {
            since_yield = 0;
            if let Some(priority) = priority {
                priority.background_yield().await;
            }
        }
    }
    if downloaded == offset {
        return Err(AppError::Network(
            "the file host returned an empty response".into(),
        ));
    }
    if total.is_some_and(|expected| downloaded != expected) {
        return Err(AppError::Network(
            "the download ended before the full file was received".into(),
        ));
    }
    Ok(TransferOutcome::Complete(downloaded))
}

#[cfg(test)]
mod tests {
    use super::{copy_response, TransferOutcome};
    use std::time::Duration;
    use tokio::io::{AsyncWriteExt, BufWriter};
    use tokio_util::sync::CancellationToken;
    use wiremock::matchers::method;
    use wiremock::{Mock, MockServer, ResponseTemplate};

    async fn response(body: &str) -> (MockServer, reqwest::Response) {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(body.as_bytes().to_vec()))
            .mount(&server)
            .await;
        let response = reqwest::Client::new()
            .get(server.uri())
            .timeout(Duration::from_secs(5))
            .send()
            .await
            .unwrap();
        (server, response)
    }

    #[tokio::test]
    async fn copies_the_response_body_into_the_file() {
        let (_server, mut response) = response("abcdef").await;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("body.bin");
        let mut file = BufWriter::new(tokio::fs::File::create(&path).await.unwrap());

        let outcome = copy_response(
            &mut response,
            &mut file,
            None,
            None,
            Some(6),
            "test file",
            None,
            None,
        )
        .await
        .unwrap();
        file.flush().await.unwrap();
        drop(file);

        assert!(matches!(outcome, TransferOutcome::Complete(6)));
        assert_eq!(std::fs::read(&path).unwrap(), b"abcdef");
    }

    #[tokio::test]
    async fn stops_before_writing_past_the_byte_limit() {
        let (_server, mut response) = response("abcdef").await;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("body.bin");
        let mut file = BufWriter::new(tokio::fs::File::create(&path).await.unwrap());

        let outcome = copy_response(
            &mut response,
            &mut file,
            None,
            Some(4),
            Some(6),
            "test file",
            None,
            None,
        )
        .await
        .unwrap();
        file.flush().await.unwrap();
        drop(file);

        assert!(matches!(outcome, TransferOutcome::Limit(6)));
        assert_eq!(std::fs::read(&path).unwrap().len(), 0);
    }

    #[tokio::test]
    async fn refuses_incomplete_media_bodies() {
        for (status, range, body, expected, valid) in [
            (206, "bytes 0-2/6", "abc", Some(3), false),
            (206, "bytes 3-5/6", "def", None, false),
            (206, "bytes 0-5/6", "abc", None, false),
            (206, "bytes 0-5/6", "abcdef", Some(6), true),
            (200, "", "", None, false),
            (200, "", "abc", Some(6), false),
            (200, "", "abcdef", Some(3), false),
            (200, "", "abc", None, true),
        ] {
            let server = MockServer::start().await;
            let mut reply = ResponseTemplate::new(status).set_body_string(body);
            if !range.is_empty() {
                reply = reply.insert_header("Content-Range", range);
            }
            Mock::given(method("GET"))
                .respond_with(reply)
                .mount(&server)
                .await;
            let mut response = reqwest::get(server.uri()).await.unwrap();
            let file = tokio::fs::File::from_std(tempfile::tempfile().unwrap());
            let mut writer = BufWriter::new(file);
            let result = copy_response(
                &mut response,
                &mut writer,
                None,
                None,
                expected,
                "media",
                None,
                None,
            )
            .await;
            assert_eq!(
                matches!(result, Ok(TransferOutcome::Complete(_))),
                valid,
                "{status} {range} {body:?}"
            );
        }
    }

    #[tokio::test]
    async fn cancels_before_the_first_chunk() {
        let (_server, mut response) = response("abcdef").await;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("body.bin");
        let mut file = BufWriter::new(tokio::fs::File::create(&path).await.unwrap());
        let token = CancellationToken::new();
        token.cancel();

        let result = copy_response(
            &mut response,
            &mut file,
            Some(&token),
            None,
            Some(6),
            "test file",
            None,
            None,
        )
        .await;

        assert!(matches!(
            result,
            Err(crate::shared::error::AppError::Cancelled)
        ));
    }
}
