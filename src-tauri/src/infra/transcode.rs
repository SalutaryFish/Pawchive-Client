use crate::app::state::AppState;
use crate::shared::error::{AppError, AppResult};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, BufWriter};
use tokio::process::Command;
use tokio_util::sync::CancellationToken;

const MAX_TRANSCODE_SOURCE_BYTES: u64 = 16 * 1024 * 1024 * 1024;

async fn send_transcode_request(
    client: &reqwest::Client,
    url: &str,
    headers: &[(String, String)],
    token: Option<&CancellationToken>,
) -> AppResult<reqwest::Response> {
    let mut request = client
        .get(url)
        .header(reqwest::header::REFERER, "https://pawchive.pw/")
        .header(reqwest::header::RANGE, "bytes=0-");
    for (name, value) in headers {
        request = request.header(name, value);
    }
    let request = tokio::time::timeout(Duration::from_secs(120), request.send());
    if let Some(token) = token {
        tokio::select! {
            _ = token.cancelled() => Err(AppError::Cancelled),
            response = request => match response {
                Ok(response) => response.map_err(|error| {
                    AppError::Network(crate::shared::security::network_error_message(&error))
                }),
                Err(_) => Err(AppError::Timeout),
            },
        }
    } else {
        match request.await {
            Ok(response) => response.map_err(|error| {
                AppError::Network(crate::shared::security::network_error_message(&error))
            }),
            Err(_) => Err(AppError::Timeout),
        }
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscodeProgress {
    pub request_id: Option<String>,
    pub phase: String,
    pub percent: Option<f64>,
    pub downloaded: Option<u64>,
    pub total: Option<u64>,
}

fn executable_candidates(name: &str) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    let file_name = if cfg!(windows) && !name.to_ascii_lowercase().ends_with(".exe") {
        format!("{name}.exe")
    } else {
        name.to_string()
    };

    let mut push = |path: PathBuf| {
        if path.is_file() && !candidates.contains(&path) {
            candidates.push(path);
        }
    };

    if let Some(value) = std::env::var_os("PAWCHIVE_FFMPEG") {
        push(PathBuf::from(value));
    }

    if let Some(path) = std::env::var_os("PATH") {
        for directory in std::env::split_paths(&path) {
            push(directory.join(&file_name));
        }
    }

    let mut directories = vec!["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"];
    if cfg!(windows) {
        directories.push(r"C:\ffmpeg\bin");
    }
    for directory in directories {
        push(Path::new(directory).join(&file_name));
    }

    if cfg!(windows) {
        for variable in ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"] {
            if let Some(base) = std::env::var_os(variable) {
                push(
                    PathBuf::from(base)
                        .join("ffmpeg")
                        .join("bin")
                        .join(&file_name),
                );
            }
        }
    }

    candidates
}

pub fn ffmpeg_path() -> Option<PathBuf> {
    executable_candidates("ffmpeg").into_iter().next()
}

fn ffprobe_path(ffmpeg: &Path) -> Option<PathBuf> {
    let sibling = ffmpeg.with_file_name(if cfg!(windows) {
        "ffprobe.exe"
    } else {
        "ffprobe"
    });
    if sibling.is_file() {
        return Some(sibling);
    }
    executable_candidates("ffprobe").into_iter().next()
}

fn emit(
    app: &AppHandle,
    request_id: &Option<String>,
    phase: &str,
    percent: Option<f64>,
    downloaded: Option<u64>,
    total: Option<u64>,
) {
    let _ = app.emit(
        "transcode://progress",
        TranscodeProgress {
            request_id: request_id.clone(),
            phase: phase.to_string(),
            percent,
            downloaded,
            total,
        },
    );
}

fn output_path(state: &AppState, url: &str) -> PathBuf {
    let mut hasher = Sha256::new();
    hasher.update(url.as_bytes());
    let hash = format!("{:x}", hasher.finalize());
    crate::infra::media_cache::cache_dir(state).join(format!("transcoded-{hash}.mp4"))
}

async fn probe_output(
    command: &mut Command,
    token: Option<&CancellationToken>,
    limit: Duration,
) -> AppResult<Option<std::process::Output>> {
    command.kill_on_drop(true);
    let run = tokio::time::timeout(limit, command.output());
    let result = if let Some(token) = token {
        tokio::select! {
            biased;
            _ = token.cancelled() => return Err(AppError::Cancelled),
            result = run => result,
        }
    } else {
        run.await
    };
    Ok(result
        .ok()
        .and_then(Result::ok)
        .filter(|out| out.status.success()))
}

async fn probe_duration(
    ffprobe: &Path,
    input: &Path,
    token: Option<&CancellationToken>,
) -> AppResult<Option<f64>> {
    let Some(output) = probe_output(
        Command::new(ffprobe)
            .args([
                "-v",
                "error",
                "-show_entries",
                "format=duration",
                "-of",
                "default=noprint_wrappers=1:nokey=1",
            ])
            .arg(input),
        token,
        Duration::from_secs(15),
    )
    .await?
    else {
        return Ok(None);
    };
    Ok(String::from_utf8_lossy(&output.stdout)
        .trim()
        .parse::<f64>()
        .ok()
        .filter(|value| value.is_finite() && *value > 0.0))
}

fn parse_timecode(value: &str) -> Option<f64> {
    let mut parts = value.trim().split(':');
    let hours = parts.next()?.parse::<f64>().ok()?;
    let minutes = parts.next()?.parse::<f64>().ok()?;
    let seconds = parts.next()?.parse::<f64>().ok()?;
    Some(hours * 3600.0 + minutes * 60.0 + seconds)
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct MediaProbe {
    video: Option<String>,
    audio: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MediaPlan {
    Copy,
    CopyVideoTranscodeAudio,
    CopyAudio,
    Transcode,
    TranscodeAudio,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum H264Encoder {
    VideoToolbox,
    Nvenc,
    Qsv,
    Amf,
    Libx264,
}

fn parse_media_probe(raw: &[u8]) -> Option<MediaProbe> {
    let value: serde_json::Value = serde_json::from_slice(raw).ok()?;
    let streams = value.get("streams")?.as_array()?;
    let mut probe = MediaProbe::default();
    for stream in streams {
        let kind = stream
            .get("codec_type")
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default();
        let codec = stream
            .get("codec_name")
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default();
        if kind == "video"
            && probe.video.is_none()
            && !matches!(codec, "mjpeg" | "png" | "bmp" | "gif")
        {
            probe.video = Some(codec.to_string());
        } else if kind == "audio" && probe.audio.is_none() {
            probe.audio = Some(codec.to_string());
        }
    }
    Some(probe)
}

async fn probe_media(
    ffprobe: &Path,
    input: &Path,
    token: Option<&CancellationToken>,
) -> AppResult<Option<MediaProbe>> {
    let Some(output) = probe_output(
        Command::new(ffprobe)
            .args([
                "-v",
                "error",
                "-show_entries",
                "stream=codec_type,codec_name",
                "-of",
                "json",
            ])
            .arg(input),
        token,
        Duration::from_secs(15),
    )
    .await?
    else {
        return Ok(None);
    };
    Ok(parse_media_probe(&output.stdout))
}

fn media_plan(probe: &MediaProbe, apple: bool) -> MediaPlan {
    let video_copyable = match probe.video.as_deref() {
        Some("h264") => true,
        Some("hevc") => apple,
        Some(_) => false,
        None => false,
    };
    let audio_copyable = matches!(probe.audio.as_deref(), None | Some("aac") | Some("mp3"));
    match (probe.video.as_deref(), probe.audio.as_deref()) {
        (Some(_), _) if !video_copyable => MediaPlan::Transcode,
        (Some(_), _) if audio_copyable => MediaPlan::Copy,
        (Some(_), _) => MediaPlan::CopyVideoTranscodeAudio,
        (None, Some(_)) if audio_copyable => MediaPlan::CopyAudio,
        (None, Some(_)) => MediaPlan::TranscodeAudio,
        (None, None) => MediaPlan::Transcode,
    }
}

fn select_h264_encoder(encoders: &str, apple: bool, windows: bool) -> H264Encoder {
    if apple && encoders.contains("h264_videotoolbox") {
        return H264Encoder::VideoToolbox;
    }
    if windows {
        for (name, encoder) in [
            ("h264_nvenc", H264Encoder::Nvenc),
            ("h264_qsv", H264Encoder::Qsv),
            ("h264_amf", H264Encoder::Amf),
        ] {
            if encoders.contains(name) {
                return encoder;
            }
        }
    }
    H264Encoder::Libx264
}

fn h264_encoder_args(encoder: H264Encoder) -> &'static [&'static str] {
    match encoder {
        H264Encoder::VideoToolbox => &["-c:v", "h264_videotoolbox", "-b:v", "6M"],
        H264Encoder::Nvenc => &["-c:v", "h264_nvenc", "-b:v", "6M"],
        H264Encoder::Qsv => &["-c:v", "h264_qsv", "-b:v", "6M"],
        H264Encoder::Amf => &["-c:v", "h264_amf", "-b:v", "6M"],
        H264Encoder::Libx264 => &[
            "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p",
        ],
    }
}

fn plan_args(plan: MediaPlan, hevc: bool, encoder: H264Encoder) -> Vec<&'static str> {
    let mut args = Vec::new();
    match plan {
        MediaPlan::Copy => args.extend(["-c", "copy"]),
        MediaPlan::CopyVideoTranscodeAudio => {
            args.extend(["-c:v", "copy", "-c:a", "aac", "-b:a", "192k"])
        }
        MediaPlan::CopyAudio => args.extend(["-vn", "-c:a", "copy"]),
        MediaPlan::TranscodeAudio => args.extend(["-vn", "-c:a", "aac", "-b:a", "192k"]),
        MediaPlan::Transcode => {
            args.extend(h264_encoder_args(encoder));
            args.extend(["-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k"]);
        }
    }
    if hevc && matches!(plan, MediaPlan::Copy | MediaPlan::CopyVideoTranscodeAudio) {
        args.extend(["-tag:v", "hvc1"]);
    }
    args.extend(["-movflags", "+faststart"]);
    args
}

#[allow(clippy::too_many_arguments)]
async fn run_ffmpeg(
    app: &AppHandle,
    request_id: &Option<String>,
    ffmpeg: &Path,
    source: &Path,
    output: &Path,
    args: &[&str],
    duration: Option<f64>,
    token: Option<&CancellationToken>,
) -> AppResult<()> {
    let _ = tokio::fs::remove_file(output).await;
    let mut command = Command::new(ffmpeg);
    command
        .args(["-y", "-loglevel", "error", "-i"])
        .arg(source)
        .args(args)
        .args(["-progress", "pipe:1", "-nostats"])
        .arg(output)
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let mut child = command
        .spawn()
        .map_err(|error| AppError::Io(format!("could not start ffmpeg: {error}")))?;
    let mut was_cancelled = false;
    if let Some(stdout) = child.stdout.take() {
        let mut lines = BufReader::new(stdout).lines();
        let mut last_emit = Instant::now();
        loop {
            let next = if let Some(token) = token {
                tokio::select! {
                    _ = token.cancelled() => {
                        was_cancelled = true;
                        break;
                    }
                    line = lines.next_line() => line,
                }
            } else {
                lines.next_line().await
            };
            let Ok(Some(line)) = next else {
                break;
            };
            if let Some(value) = line.strip_prefix("out_time=") {
                if let (Some(duration), Some(seconds)) = (duration, parse_timecode(value)) {
                    if last_emit.elapsed() >= Duration::from_millis(150) {
                        emit(
                            app,
                            request_id,
                            "transcode",
                            Some(((seconds / duration) * 100.0).min(99.0)),
                            None,
                            None,
                        );
                        last_emit = Instant::now();
                    }
                }
            } else if line == "progress=end" {
                emit(app, request_id, "transcode", Some(100.0), None, None);
            }
        }
    }
    if was_cancelled {
        let _ = child.kill().await;
        return Err(AppError::Cancelled);
    }
    let mut wait = Box::pin(child.wait());
    let mut wait_cancelled = false;
    let status = if let Some(token) = token {
        tokio::select! {
            _ = token.cancelled() => {
                wait_cancelled = true;
                None
            }
            status = &mut wait => Some(status),
        }
    } else {
        Some(wait.as_mut().await)
    };
    drop(wait);
    if wait_cancelled {
        let _ = child.kill().await;
        return Err(AppError::Cancelled);
    }
    let status = status
        .expect("wait status is set unless the request was cancelled")
        .map_err(|error| AppError::Io(format!("could not wait for ffmpeg: {error}")))?;
    if !status.success() {
        return Err(AppError::Unavailable(
            "ffmpeg could not remux or transcode this media file".into(),
        ));
    }
    Ok(())
}

async fn ffmpeg_h264_encoder(
    ffmpeg: &Path,
    token: Option<&CancellationToken>,
) -> AppResult<H264Encoder> {
    let output = probe_output(
        Command::new(ffmpeg).args(["-hide_banner", "-encoders"]),
        token,
        Duration::from_secs(15),
    )
    .await?;
    let encoders = output
        .map(|output| String::from_utf8_lossy(&output.stdout).to_string())
        .unwrap_or_default();
    Ok(select_h264_encoder(
        &encoders,
        cfg!(any(target_os = "macos", target_os = "ios")),
        cfg!(target_os = "windows"),
    ))
}

fn transcode_source_error(error: crate::infra::local_http::RemoteChunkError) -> AppError {
    use crate::infra::local_http::{RemoteChunkError, RemoteOpenError};
    match error {
        RemoteChunkError::Open(RemoteOpenError::Timeout) => AppError::Timeout,
        RemoteChunkError::Open(RemoteOpenError::Unavailable) => {
            AppError::Network("the media provider is unavailable".into())
        }
        RemoteChunkError::Status(status) => {
            AppError::Unavailable(format!("media source answered HTTP {}", status.as_u16()))
        }
        RemoteChunkError::Html => AppError::Unavailable(
            "media source returned a web page instead of the file; the link may be private, expired or over quota"
                .into(),
        ),
        RemoteChunkError::Quota => AppError::Unavailable(
            "the media provider has exceeded its download quota for this file; try again later"
                .into(),
        ),
        RemoteChunkError::Mismatch => {
            AppError::Unavailable("media source returned a mismatched range".into())
        }
        RemoteChunkError::Body => AppError::Network("media source stream ended early".into()),
    }
}

/// Download a remote provider file into the transcode staging directory using
/// bounded HTTP ranges. Google Drive answers a request that spans the whole
/// file with an HTML quota page even when bounded ranges still return media,
/// so the transcoder must never ask for the whole file in one range.
async fn download_remote_ranges(
    source: std::sync::Arc<crate::infra::local_http::RemoteSource>,
    destination: &Path,
    max_bytes: u64,
    chunk_bytes: u64,
    token: Option<&CancellationToken>,
    priority: Option<&crate::infra::streaming::PlaybackPriority>,
    mut on_progress: impl FnMut(u64, u64),
) -> AppResult<()> {
    let size = source.size;
    if size == 0 || size > max_bytes {
        return Err(AppError::Validation(
            "media source exceeds the transcode limit".into(),
        ));
    }
    let chunk_bytes = chunk_bytes.max(1);
    let file = tokio::fs::File::create(destination)
        .await
        .map_err(|error| AppError::Io(format!("could not create transcode source: {error}")))?;
    let mut file = BufWriter::with_capacity(1024 * 1024, file);
    let mut downloaded = 0u64;
    while downloaded < size {
        if token.is_some_and(|token| token.is_cancelled()) {
            return Err(AppError::Cancelled);
        }
        let end = downloaded
            .saturating_add(chunk_bytes)
            .saturating_sub(1)
            .min(size - 1);
        let (bytes, _) =
            crate::infra::local_http::read_remote_range(source.clone(), downloaded, end)
                .await
                .map_err(transcode_source_error)?;
        if bytes.len() as u64 != end - downloaded + 1 {
            return Err(AppError::Network(
                "media source returned a short range".into(),
            ));
        }
        file.write_all(&bytes)
            .await
            .map_err(|error| AppError::Io(format!("could not write transcode source: {error}")))?;
        downloaded += bytes.len() as u64;
        on_progress(downloaded, size);
        if let Some(priority) = priority {
            priority.background_yield().await;
        }
    }
    file.flush()
        .await
        .map_err(|error| AppError::Io(format!("could not flush transcode source: {error}")))?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn download_remote_source(
    app: &AppHandle,
    request_id: &Option<String>,
    state: &AppState,
    media: crate::infra::providers::remote::RemoteMedia,
    destination: &Path,
    max_bytes: u64,
    token: Option<&CancellationToken>,
) -> AppResult<()> {
    let source = std::sync::Arc::new(media.source(state.remote.client().clone()));
    let priority = state.media_server.priority();
    let mut last_emit = Instant::now();
    download_remote_ranges(
        source,
        destination,
        max_bytes,
        crate::infra::local_http::REMOTE_CHUNK_BYTES,
        token,
        Some(priority.as_ref()),
        |downloaded, total| {
            if last_emit.elapsed() >= Duration::from_millis(150) || downloaded == total {
                last_emit = Instant::now();
                emit(
                    app,
                    request_id,
                    "download",
                    Some((downloaded as f64 / total as f64) * 100.0),
                    Some(downloaded),
                    Some(total),
                );
            }
        },
    )
    .await
}

pub async fn transcode_media(
    app: &AppHandle,
    state: &AppState,
    raw_url: &str,
    request_id: Option<String>,
    token: Option<&CancellationToken>,
) -> AppResult<String> {
    let url = crate::infra::media::validate_media_url(&state.cfg, raw_url)?;
    let ffmpeg = ffmpeg_path().ok_or_else(|| {
        AppError::Validation(
            "ffmpeg is not installed. Install ffmpeg to enable transcoding.".into(),
        )
    })?;
    let output = output_path(state, url.as_str());
    if let Some(hit) = crate::infra::media_cache::register_hit(&state.media_server, &output).await {
        return Ok(hit);
    }

    let cache_dir = crate::infra::media_cache::cache_dir(state);
    tokio::fs::create_dir_all(&cache_dir)
        .await
        .map_err(|error| AppError::Io(format!("could not create transcode cache: {error}")))?;
    let max_bytes = state
        .settings()
        .media_cache_size_mb
        .saturating_mul(1024 * 1024)
        .max(64 * 1024 * 1024);
    // Source staging has its own safety ceiling. The media cache setting limits
    // the finished output and must not reject large but playable input files.
    let source_max_bytes = MAX_TRANSCODE_SOURCE_BYTES;
    let source_path = cache_dir.join(format!(".transcode-source-{}.bin", uuid::Uuid::new_v4()));
    // A killed ffmpeg must never leave a file that the next request mistakes
    // for a finished transcode. Encode to a temp path and rename on success.
    let temp_output = cache_dir.join(format!(".part-transcode-{}.mp4", uuid::Uuid::new_v4()));
    let resolution = crate::infra::providers::resolution_kind(raw_url);
    let is_mega = resolution == crate::infra::providers::ResolutionKind::Mega;
    let is_proton = resolution == crate::infra::providers::ResolutionKind::Proton;
    let is_remote = resolution == crate::infra::providers::ResolutionKind::Remote;
    let result = async {
        if is_mega {
            let mut last_emit = Instant::now();
            crate::infra::providers::mega::download_to_path(
                &state.mega,
                raw_url,
                &source_path,
                source_max_bytes,
                token,
                |downloaded, total| {
                    if last_emit.elapsed() >= Duration::from_millis(150) {
                        last_emit = Instant::now();
                        emit(
                            app,
                            &request_id,
                            "download",
                            total.map(|total| (downloaded as f64 / total as f64) * 100.0),
                            Some(downloaded),
                            total,
                        );
                    }
                },
            )
            .await?;
        } else if is_proton {
            let mut last_emit = Instant::now();
            crate::infra::providers::proton::download_to_path(
                &state.proton,
                raw_url,
                &source_path,
                source_max_bytes,
                token,
                |downloaded, total| {
                    if last_emit.elapsed() >= Duration::from_millis(150) {
                        last_emit = Instant::now();
                        emit(
                            app,
                            &request_id,
                            "download",
                            total.map(|total| (downloaded as f64 / total as f64) * 100.0),
                            Some(downloaded),
                            total,
                        );
                    }
                },
            )
            .await?;
        } else if is_remote {
            let media = state.remote.resolve(raw_url).await?;
            download_remote_source(
                app,
                &request_id,
                state,
                media,
                &source_path,
                source_max_bytes,
                token,
            )
            .await?;
        } else {
            let fetch_url = url.to_string();
            let extra_headers: Vec<(String, String)> = Vec::new();
            let known_size: Option<u64> = None;
            if known_size.is_some_and(|length| length > source_max_bytes) {
                return Err(AppError::Validation(
                    "media source exceeds the transcode limit".into(),
                ));
            }
            let response =
                send_transcode_request(&state.http, &fetch_url, &extra_headers, token).await?;
            let response = if crate::infra::providers::provider_for_url(raw_url)
                == crate::infra::providers::MediaProvider::GoogleDrive
                && crate::infra::media::is_html_content_type(response.headers())
            {
                let cookies = response
                    .headers()
                    .get_all(reqwest::header::SET_COOKIE)
                    .iter()
                    .filter_map(|value| value.to_str().ok())
                    .filter_map(|value| value.split(';').next())
                    .collect::<Vec<_>>()
                    .join("; ");
                let response_url = response.url().to_string();
                let html = response.text().await.map_err(|error| {
                    AppError::Network(crate::shared::security::network_error_message(&error))
                })?;
                let Some(confirmed_url) =
                    crate::infra::providers::remote::google_drive_confirmation_url(
                        &html,
                        &response_url,
                    )?
                else {
                    return Err(AppError::Unavailable("media source returned HTML".into()));
                };
                let mut retry_headers = extra_headers;
                if !cookies.is_empty() {
                    retry_headers.push((reqwest::header::COOKIE.to_string(), cookies));
                }
                send_transcode_request(&state.http, &confirmed_url, &retry_headers, token).await?
            } else {
                response
            };
            if !response.status().is_success() {
                return Err(AppError::Unavailable(format!(
                    "media source answered HTTP {}",
                    response.status().as_u16()
                )));
            }
            if crate::infra::media::is_html_content_type(response.headers()) {
                return Err(AppError::Unavailable("media source returned HTML".into()));
            }
            let total = known_size.or_else(|| response.content_length());
            if total.is_some_and(|length| length > source_max_bytes) {
                return Err(AppError::Validation(
                    "media source exceeds the transcode limit".into(),
                ));
            }
            let file = tokio::fs::File::create(&source_path)
                .await
                .map_err(|error| {
                    AppError::Io(format!("could not create transcode source: {error}"))
                })?;
            let mut file = BufWriter::with_capacity(1024 * 1024, file);
            {
                let mut progress = crate::infra::transfer::TransferProgress::Transcode {
                    app,
                    request_id: request_id.clone(),
                    last_emit: Instant::now(),
                };
                let mut response = response;
                let priority = state.media_server.priority();
                match crate::infra::transfer::copy_response(
                    &mut response,
                    &mut file,
                    token,
                    Some(source_max_bytes),
                    total,
                    "transcode source",
                    Some(&mut progress),
                    Some(priority.as_ref()),
                )
                .await?
                {
                    crate::infra::transfer::TransferOutcome::Complete(_) => {}
                    crate::infra::transfer::TransferOutcome::Limit(_) => {
                        return Err(AppError::Validation(
                            "media source exceeds the transcode limit".into(),
                        ))
                    }
                }
            }
            file.flush().await.map_err(|error| {
                AppError::Io(format!("could not flush transcode source: {error}"))
            })?;
            drop(file);
        }
        emit(app, &request_id, "transcode", Some(0.0), None, None);

        let ffprobe = ffprobe_path(&ffmpeg);
        let duration = if let Some(ffprobe) = &ffprobe {
            probe_duration(ffprobe, &source_path, token).await?
        } else {
            None
        };
        let probe = if let Some(ffprobe) = &ffprobe {
            probe_media(ffprobe, &source_path, token).await?
        } else {
            None
        };
        let apple = cfg!(any(target_os = "macos", target_os = "ios"));
        let plan = probe
            .as_ref()
            .map(|probe| media_plan(probe, apple))
            .unwrap_or(MediaPlan::Transcode);
        let hevc = probe.as_ref().and_then(|probe| probe.video.as_deref()) == Some("hevc");
        let hardware = ffmpeg_h264_encoder(&ffmpeg, token).await?;
        let attempts: Vec<MediaPlan> = match plan {
            MediaPlan::Copy => vec![MediaPlan::Copy, MediaPlan::Transcode],
            MediaPlan::CopyVideoTranscodeAudio => {
                vec![MediaPlan::CopyVideoTranscodeAudio, MediaPlan::Transcode]
            }
            MediaPlan::CopyAudio => vec![MediaPlan::CopyAudio, MediaPlan::TranscodeAudio],
            MediaPlan::TranscodeAudio => vec![MediaPlan::TranscodeAudio],
            MediaPlan::Transcode => vec![MediaPlan::Transcode],
        };
        let mut last_error: Option<AppError> = None;
        let mut succeeded = false;
        for attempt in attempts {
            let encoders: Vec<H264Encoder> = if attempt == MediaPlan::Transcode {
                if hardware == H264Encoder::Libx264 {
                    vec![H264Encoder::Libx264]
                } else {
                    vec![hardware, H264Encoder::Libx264]
                }
            } else {
                vec![H264Encoder::Libx264]
            };
            for encoder in encoders {
                emit(app, &request_id, "transcode", Some(0.0), None, None);
                let args = plan_args(attempt, hevc, encoder);
                match run_ffmpeg(
                    app,
                    &request_id,
                    &ffmpeg,
                    &source_path,
                    &temp_output,
                    &args,
                    duration,
                    token,
                )
                .await
                {
                    Ok(()) => {
                        succeeded = true;
                        break;
                    }
                    Err(AppError::Cancelled) => return Err(AppError::Cancelled),
                    Err(error) => last_error = Some(error),
                }
            }
            if succeeded {
                break;
            }
        }
        if !succeeded {
            return Err(last_error.unwrap_or_else(|| {
                AppError::Unavailable("ffmpeg could not remux or transcode this media file".into())
            }));
        }
        let output_size = tokio::fs::metadata(&temp_output)
            .await
            .map(|metadata| metadata.len())
            .unwrap_or(0);
        if output_size == 0 || output_size > max_bytes {
            let _ = tokio::fs::remove_file(&temp_output).await;
            return Err(AppError::Validation(if output_size == 0 {
                "the transcoded file is empty".into()
            } else {
                "transcoded file exceeds the media cache limit".into()
            }));
        }
        let guard = crate::infra::media_cache::CACHE_FILES.lock().await;
        if let Err(error) = tokio::fs::rename(&temp_output, &output).await {
            // A concurrent request may have completed the same output first.
            if output.is_file() {
                let _ = tokio::fs::remove_file(&temp_output).await;
            } else {
                let _ = tokio::fs::remove_file(&temp_output).await;
                return Err(AppError::Io(format!(
                    "could not publish the transcoded file: {error}"
                )));
            }
        }
        let published = state.media_server.url_for(&output);
        drop(guard);
        crate::infra::media_cache::prune_cache(&cache_dir, max_bytes, &state.media_server).await;
        Ok(published)
    }
    .await;

    let _ = tokio::fs::remove_file(&source_path).await;
    if result.is_err() {
        let _ = tokio::fs::remove_file(&temp_output).await;
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[tokio::test]
    async fn bounds_probe_lifetime_and_observes_cancellation() {
        let mut cmd = Command::new("sleep");
        cmd.arg("10");
        let token = CancellationToken::new();
        token.cancel();
        assert!(matches!(
            probe_output(&mut cmd, Some(&token), Duration::from_secs(15)).await,
            Err(AppError::Cancelled)
        ));
        let timed = tokio::time::timeout(
            Duration::from_secs(2),
            probe_output(&mut cmd, None, Duration::from_millis(30)),
        )
        .await;
        assert!(timed.unwrap().unwrap().is_none());
    }

    #[test]
    fn parses_ffmpeg_timecodes() {
        assert_eq!(parse_timecode("00:00:01.500000"), Some(1.5));
        assert_eq!(parse_timecode("01:02:03.000000"), Some(3723.0));
        assert_eq!(parse_timecode("bad"), None);
    }

    #[test]
    fn parses_codec_probe_json() {
        let probe = parse_media_probe(
            br#"{
                "streams": [
                    {"codec_type": "video", "codec_name": "mjpeg"},
                    {"codec_type": "video", "codec_name": "h264"},
                    {"codec_type": "audio", "codec_name": "aac"}
                ]
            }"#,
        )
        .unwrap();
        assert_eq!(probe.video.as_deref(), Some("h264"));
        assert_eq!(probe.audio.as_deref(), Some("aac"));
    }

    #[test]
    fn remuxes_copyable_codecs_before_transcoding() {
        let test = |video: &str, audio: &str, apple: bool| {
            media_plan(
                &MediaProbe {
                    video: Some(video.into()),
                    audio: Some(audio.into()),
                },
                apple,
            )
        };
        assert_eq!(test("h264", "aac", false), MediaPlan::Copy);
        assert_eq!(
            test("h264", "opus", false),
            MediaPlan::CopyVideoTranscodeAudio
        );
        assert_eq!(test("hevc", "aac", true), MediaPlan::Copy);
        assert_eq!(test("hevc", "aac", false), MediaPlan::Transcode);
        assert_eq!(test("vp9", "opus", false), MediaPlan::Transcode);
        assert_eq!(test("av1", "aac", true), MediaPlan::Transcode);
    }

    #[test]
    fn audio_only_files_copy_or_transcode_audio() {
        let test = |audio: &str| {
            media_plan(
                &MediaProbe {
                    video: None,
                    audio: Some(audio.into()),
                },
                false,
            )
        };
        assert_eq!(test("aac"), MediaPlan::CopyAudio);
        assert_eq!(test("flac"), MediaPlan::TranscodeAudio);
    }

    #[test]
    fn builds_remux_and_transcode_arguments() {
        let copy = plan_args(MediaPlan::Copy, false, H264Encoder::Libx264);
        assert!(copy.windows(2).any(|pair| pair == ["-c", "copy"]));
        assert!(!copy.contains(&"hvc1"));

        let hevc = plan_args(MediaPlan::Copy, true, H264Encoder::Libx264);
        assert!(hevc.windows(2).any(|pair| pair == ["-tag:v", "hvc1"]));

        let audio = plan_args(
            MediaPlan::CopyVideoTranscodeAudio,
            false,
            H264Encoder::Libx264,
        );
        assert!(audio.windows(2).any(|pair| pair == ["-c:v", "copy"]));
        assert!(audio.windows(2).any(|pair| pair == ["-c:a", "aac"]));

        let hardware = plan_args(MediaPlan::Transcode, false, H264Encoder::VideoToolbox);
        assert!(hardware
            .windows(2)
            .any(|pair| pair == ["-c:v", "h264_videotoolbox"]));
    }

    #[test]
    fn selects_available_hardware_encoders() {
        assert_eq!(
            select_h264_encoder("h264_videotoolbox\nh264_nvenc", true, false),
            H264Encoder::VideoToolbox
        );
        assert_eq!(
            select_h264_encoder("h264_nvenc\nh264_qsv", false, true),
            H264Encoder::Nvenc
        );
        assert_eq!(
            select_h264_encoder("libx264", false, true),
            H264Encoder::Libx264
        );
    }

    struct DriveRangeResponder {
        body: std::sync::Arc<Vec<u8>>,
    }

    impl wiremock::Respond for DriveRangeResponder {
        fn respond(&self, request: &wiremock::Request) -> wiremock::ResponseTemplate {
            use wiremock::ResponseTemplate;
            let total = self.body.len() as u64;
            let spec = request
                .headers
                .get("range")
                .and_then(|value| value.to_str().ok())
                .and_then(|value| value.strip_prefix("bytes="))
                .unwrap_or_default();
            let (start, end) = spec.split_once('-').unwrap_or(("", ""));
            if spec.is_empty() || end.is_empty() {
                return ResponseTemplate::new(200)
                    .insert_header("Content-Type", "text/html; charset=utf-8")
                    .set_body_bytes(b"Google Drive - Quota exceeded".to_vec());
            }
            let start = start.parse::<u64>().unwrap_or(0);
            let end = end.parse::<u64>().unwrap_or(total - 1).min(total - 1);
            ResponseTemplate::new(206)
                .insert_header("Content-Type", "video/mp4")
                .insert_header("Content-Range", format!("bytes {start}-{end}/{total}"))
                .set_body_bytes(self.body[start as usize..=end as usize].to_vec())
        }
    }

    #[tokio::test]
    async fn remote_transcode_reports_a_quota_page_clearly() {
        use wiremock::matchers::{method, path};
        use wiremock::{Mock, MockServer, ResponseTemplate};

        let mock = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/file"))
            .respond_with(
                ResponseTemplate::new(200)
                    .insert_header("Content-Type", "text/html; charset=utf-8")
                    .set_body_bytes(
                        b"<html><title>Google Drive - Quota exceeded</title>Too many users have viewed or downloaded this file recently.</html>".to_vec(),
                    ),
            )
            .mount(&mock)
            .await;
        let source = std::sync::Arc::new(crate::infra::local_http::RemoteSource {
            client: reqwest::Client::new(),
            url: format!("{}/file", mock.uri()),
            headers: Vec::new(),
            size: 4096,
            content_type: "video/mp4".into(),
            etag: "\"quota-test\"".into(),
        });
        let dir = tempfile::tempdir().unwrap();
        let error = download_remote_ranges(
            source,
            &dir.path().join("source.bin"),
            1024 * 1024,
            1024,
            None,
            None,
            |_, _| {},
        )
        .await
        .unwrap_err();
        let message = error.to_string();
        assert!(matches!(error, AppError::Unavailable(_)), "{message}");
        assert!(message.contains("download quota"), "{message}");
    }

    #[tokio::test]
    async fn downloads_remote_transcode_source_in_bounded_ranges() {
        use wiremock::matchers::{method, path};
        use wiremock::{Mock, MockServer};

        let data: Vec<u8> = (0..10u8).map(|index| index * 7).collect();
        let mock = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/file"))
            .respond_with(DriveRangeResponder {
                body: std::sync::Arc::new(data.clone()),
            })
            .mount(&mock)
            .await;
        let source = std::sync::Arc::new(crate::infra::local_http::RemoteSource {
            client: reqwest::Client::new(),
            url: format!("{}/file", mock.uri()),
            headers: vec![("Referer".into(), "https://drive.google.com/".into())],
            size: data.len() as u64,
            content_type: "video/mp4".into(),
            etag: "\"drive-test\"".into(),
        });
        let dir = tempfile::tempdir().unwrap();
        let destination = dir.path().join("source.bin");
        download_remote_ranges(source, &destination, 1024, 4, None, None, |_, _| {})
            .await
            .unwrap();
        assert_eq!(tokio::fs::read(&destination).await.unwrap(), data);
        let requests = mock.received_requests().await.unwrap();
        let ranges: Vec<String> = requests
            .iter()
            .filter_map(|request| {
                request
                    .headers
                    .get("range")
                    .and_then(|value| value.to_str().ok())
                    .map(str::to_string)
            })
            .collect();
        assert_eq!(ranges, vec!["bytes=0-3", "bytes=4-7", "bytes=8-9"]);
        assert!(ranges.iter().all(|range| range != "bytes=0-"));
    }
}
