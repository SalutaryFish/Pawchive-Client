use crate::app::state::AppState;
use crate::shared::error::{AppError, AppResult};
use crate::shared::models::MediaKind;
use reqwest::StatusCode;
use std::time::Duration;

const MAX_HEADER_BYTES: usize = 512 * 1024;

/// Read the declared body length from the headers.
///
/// `reqwest::Response::content_length()` reports the length of the response
/// body that is actually present, so a HEAD response always looks empty even
/// when the server declared the file size in `Content-Length`.
fn declared_content_length(response: &reqwest::Response) -> Option<u64> {
    response
        .headers()
        .get(reqwest::header::CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.trim().parse::<u64>().ok())
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ResolvedMediaInfo {
    /// Loopback URL that streams the file with Range support.
    pub url: String,
    pub name: String,
    pub size: u64,
    pub kind: MediaKind,
    pub provider: crate::infra::providers::MediaProvider,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MediaDimensions {
    pub width: usize,
    pub height: usize,
}

/// Media resolution, size and dimension probing behind one feature seam.
/// Tauri commands stay thin wrappers around this service.
pub(crate) struct MediaService {
    state: AppState,
}

impl MediaService {
    pub(crate) fn new(state: AppState) -> Self {
        Self { state }
    }

    pub(crate) fn set_active_media(&self, urls: &[String]) -> AppResult<()> {
        if urls.len() > 8 {
            return Err(AppError::Validation("too many active media views".into()));
        }
        if self.state.media_server.set_active_media(urls)? {
            crate::infra::media_cache::prune_after_release(self.state.clone());
        }
        Ok(())
    }

    #[cfg(mobile)]
    pub(crate) async fn open_in_vlc(
        &self,
        url: String,
        local_path: Option<String>,
        audio: bool,
    ) -> AppResult<()> {
        let root = self.state.download_dir();
        let registered = self.state.media_server.owns_url(&url);
        crate::shared::task::blocking(move || {
            let target = if let Some(path) = local_path {
                let root = root.canonicalize().map_err(|_| AppError::NotFound)?;
                let file =
                    crate::infra::downloads::local_media_file(&root, std::path::Path::new(&path))?;
                let path = file.to_str().ok_or(AppError::NotFound)?;
                if !matches!(
                    crate::shared::media_kind::media_kind_for(path),
                    MediaKind::Audio | MediaKind::Video
                ) {
                    return Err(AppError::Validation("expected a media file".into()));
                }
                crate::infra::vlc::Target::File(path.to_owned())
            } else {
                crate::infra::vlc::stream(&url, registered)?
            };
            crate::infra::vlc::open(target, audio)
        })
        .await
    }

    pub(crate) async fn cancellable<T>(
        &self,
        id: Option<String>,
        task: impl std::future::Future<Output = AppResult<T>>,
    ) -> AppResult<T> {
        let Some(id) = id else { return task.await };
        let token = self.state.register_cancel(&id);
        let result = tokio::select! {
            _ = token.cancelled() => Err(AppError::Cancelled),
            result = task => result,
        };
        self.state.finish_cancel(&id);
        result
    }

    pub(crate) async fn local_dimensions(
        &self,
        path: String,
    ) -> AppResult<Option<MediaDimensions>> {
        let root = self.state.download_dir();
        crate::shared::task::blocking(move || {
            let root = root.canonicalize().map_err(|_| AppError::NotFound)?;
            let file =
                crate::infra::downloads::local_media_file(&root, std::path::Path::new(&path))?;
            Ok(imagesize::size(file).ok().map(|size| MediaDimensions {
                width: size.width,
                height: size.height,
            }))
        })
        .await
    }

    async fn mega_stream(
        &self,
        url: &str,
        refresh: bool,
    ) -> AppResult<crate::infra::providers::mega::MegaStream> {
        let decrypted = self.state.mega.decrypt_link(url).await?;
        let source = decrypted.as_deref().unwrap_or(url);
        let file = if refresh {
            self.state.mega.resolve_fresh(url).await?
        } else {
            self.state.mega.resolve(url).await?
        };
        let stream = if crate::infra::providers::mega::parse_folder_file_link(source).is_some() {
            crate::infra::providers::mega::MegaStream::new_folder(
                self.state.mega.clone(),
                source.to_string(),
                file,
            )?
        } else {
            let link = crate::infra::providers::mega::parse_file_link(source)
                .ok_or_else(|| AppError::Validation("not a MEGA file link".into()))?;
            crate::infra::providers::mega::MegaStream::new(
                self.state.mega.client_clone(),
                link,
                file,
            )
        };
        Ok(stream)
    }

    pub(crate) async fn resolve(
        &self,
        url: &str,
        refresh: bool,
        cache_playback: bool,
    ) -> AppResult<ResolvedMediaInfo> {
        match crate::infra::providers::resolution_kind(url) {
            crate::infra::providers::ResolutionKind::Mega => {
                let stream = self.mega_stream(url, refresh).await?;
                let file = stream.file.clone();
                let local_url = self.state.media_server.register_mega(stream);
                return Ok(ResolvedMediaInfo {
                    url: local_url,
                    name: file.name.clone(),
                    size: file.size,
                    kind: file.kind(),
                    provider: crate::infra::providers::MediaProvider::Mega,
                });
            }
            crate::infra::providers::ResolutionKind::Proton => {
                let file = if refresh {
                    self.state.proton.resolve_fresh(url).await?
                } else {
                    self.state.proton.resolve(url).await?
                };
                let stream = crate::infra::providers::proton::ProtonStream::new(file.clone());
                let local_url = self.state.media_server.register_proton(stream);
                return Ok(ResolvedMediaInfo {
                    url: local_url,
                    name: file.name.clone(),
                    size: file.size,
                    kind: file.kind,
                    provider: crate::infra::providers::MediaProvider::Proton,
                });
            }
            crate::infra::providers::ResolutionKind::Remote
            | crate::infra::providers::ResolutionKind::None => {}
        }
        let media = if refresh {
            self.state.remote.resolve_fresh(url).await?
        } else {
            self.state.remote.resolve(url).await?
        };
        let source = media.source(self.state.remote.client().clone());
        let cache = if cache_playback && matches!(media.kind, MediaKind::Video | MediaKind::Audio) {
            crate::infra::playback_cache::PlaybackCache::for_media(&self.state, url, &media)
        } else {
            None
        };
        let local_url = self.state.media_server.register_playback(source, cache);
        Ok(ResolvedMediaInfo {
            url: local_url,
            name: media.name,
            size: media.size,
            kind: media.kind,
            provider: media.provider,
        })
    }

    /// Best-effort media size, first from provider metadata and then a HEAD or
    /// one-byte range request for direct URLs.
    pub(crate) async fn size(&self, url: &str) -> AppResult<Option<u64>> {
        match crate::infra::providers::resolution_kind(url) {
            crate::infra::providers::ResolutionKind::Mega => {
                return Ok(self
                    .state
                    .mega
                    .resolve(url)
                    .await
                    .ok()
                    .map(|file| file.size))
            }
            crate::infra::providers::ResolutionKind::Proton => {
                return Ok(self
                    .state
                    .proton
                    .resolve(url)
                    .await
                    .ok()
                    .map(|file| file.size))
            }
            crate::infra::providers::ResolutionKind::Remote => {
                return Ok(self
                    .state
                    .remote
                    .resolve(url)
                    .await
                    .ok()
                    .map(|media| media.size))
            }
            crate::infra::providers::ResolutionKind::None => {}
        }
        let url = crate::infra::media::validate_media_url(&self.state.cfg, url)?;
        if let Ok(Ok(response)) = tokio::time::timeout(
            Duration::from_secs(12),
            self.state
                .http
                .head(url.clone())
                .header(reqwest::header::REFERER, "https://pawchive.pw/")
                .send(),
        )
        .await
        {
            if response.status().is_success() {
                if let Some(length) = declared_content_length(&response) {
                    if length > 0 {
                        return Ok(Some(length));
                    }
                }
            }
        }

        let response = tokio::time::timeout(
            Duration::from_secs(12),
            self.state
                .http
                .get(url)
                .header(reqwest::header::RANGE, "bytes=0-0")
                .header(reqwest::header::REFERER, "https://pawchive.pw/")
                .send(),
        )
        .await
        .map_err(|_| AppError::Network("media size request timed out".into()))?
        .map_err(|error| {
            AppError::Network(crate::shared::security::network_error_message(&error))
        })?;
        if !response.status().is_success() && response.status() != StatusCode::PARTIAL_CONTENT {
            return Ok(None);
        }
        let total = response
            .headers()
            .get(reqwest::header::CONTENT_RANGE)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.rsplit('/').next())
            .and_then(|value| value.parse::<u64>().ok());
        if total.is_some() {
            return Ok(total);
        }
        // A 206 body only contains the requested byte, so its length is not
        // the file size. Only a full 200 response can supply the total.
        if response.status() == StatusCode::OK {
            return Ok(declared_content_length(&response));
        }
        Ok(None)
    }

    /// Read just enough of an image to detect its dimensions.
    pub(crate) async fn image_dimensions(&self, url: &str) -> AppResult<Option<MediaDimensions>> {
        let resolution = crate::infra::providers::resolution_kind(url);
        if resolution == crate::infra::providers::ResolutionKind::Mega {
            let stream = self.mega_stream(url, false).await?;
            let bytes = tokio::time::timeout(
                Duration::from_secs(12),
                stream.read_prefix(MAX_HEADER_BYTES),
            )
            .await
            .map_err(|_| AppError::Timeout)??;
            return Ok(imagesize::blob_size(&bytes)
                .ok()
                .map(|size| MediaDimensions {
                    width: size.width,
                    height: size.height,
                }));
        }
        if resolution == crate::infra::providers::ResolutionKind::Proton {
            let file = self.state.proton.resolve(url).await?;
            let bytes = self
                .state
                .proton
                .read_range(&file, 0, MAX_HEADER_BYTES as u64)
                .await?;
            return Ok(imagesize::blob_size(&bytes)
                .ok()
                .map(|size| MediaDimensions {
                    width: size.width,
                    height: size.height,
                }));
        }
        let (url, extra_headers) = if resolution == crate::infra::providers::ResolutionKind::Remote
        {
            let media = self.state.remote.resolve(url).await?;
            (media.url, media.headers)
        } else {
            (
                crate::infra::media::validate_media_url(&self.state.cfg, url)?.to_string(),
                Vec::new(),
            )
        };
        let mut request = self
            .state
            .http
            .get(url)
            .header(reqwest::header::RANGE, "bytes=0-524287")
            .header(reqwest::header::REFERER, "https://pawchive.pw/");
        for (name, value) in extra_headers {
            request = request.header(name, value);
        }
        let response = tokio::time::timeout(Duration::from_secs(12), request.send())
            .await
            .map_err(|_| AppError::Network("image dimensions request timed out".into()))?
            .map_err(|error| {
                AppError::Network(crate::shared::security::network_error_message(&error))
            })?;
        if !response.status().is_success() && response.status() != StatusCode::PARTIAL_CONTENT {
            return Ok(None);
        }
        let mut bytes = Vec::with_capacity(MAX_HEADER_BYTES);
        let mut response = response;
        while bytes.len() < MAX_HEADER_BYTES {
            let chunk = tokio::time::timeout(Duration::from_secs(12), response.chunk())
                .await
                .map_err(|_| AppError::Timeout)?
                .map_err(|error| {
                    AppError::Network(crate::shared::security::network_error_message(&error))
                })?;
            let Some(chunk) = chunk else {
                break;
            };
            let remaining = MAX_HEADER_BYTES.saturating_sub(bytes.len());
            bytes.extend_from_slice(&chunk[..chunk.len().min(remaining)]);
        }
        let Ok(size) = imagesize::blob_size(&bytes) else {
            return Ok(None);
        };
        Ok(Some(MediaDimensions {
            width: size.width,
            height: size.height,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolved_media_info_keeps_the_ipc_shape() {
        let info = ResolvedMediaInfo {
            url: "http://127.0.0.1:1/media/token".into(),
            name: "clip.mp4".into(),
            size: 42,
            kind: MediaKind::Video,
            provider: crate::infra::providers::MediaProvider::Mega,
        };
        let json = serde_json::to_value(info).unwrap();
        assert_eq!(
            json,
            serde_json::json!({
                "url": "http://127.0.0.1:1/media/token",
                "name": "clip.mp4",
                "size": 42,
                "kind": "video",
                "provider": "mega"
            })
        );
    }

    #[test]
    fn media_dimensions_keep_the_ipc_shape() {
        let json = serde_json::to_value(MediaDimensions {
            width: 640,
            height: 480,
        })
        .unwrap();
        assert_eq!(json, serde_json::json!({ "width": 640, "height": 480 }));
    }

    #[tokio::test]
    async fn reads_the_declared_size_from_a_head_response() {
        use wiremock::{matchers::method, Mock, MockServer, ResponseTemplate};

        let server = MockServer::start().await;
        Mock::given(method("HEAD"))
            .respond_with(ResponseTemplate::new(200).insert_header("Content-Length", "42685440"))
            .mount(&server)
            .await;

        let response = reqwest::Client::new()
            .head(server.uri())
            .send()
            .await
            .unwrap();

        // Reqwest reports the length of the empty HEAD body, not the size the
        // server declared in the header.
        assert_eq!(response.content_length(), Some(0));
        assert_eq!(declared_content_length(&response), Some(42_685_440));
    }

    #[tokio::test]
    async fn ignores_a_head_response_without_a_declared_size() {
        use wiremock::{matchers::method, Mock, MockServer, ResponseTemplate};

        let server = MockServer::start().await;
        Mock::given(method("HEAD"))
            .respond_with(ResponseTemplate::new(200))
            .mount(&server)
            .await;

        let response = reqwest::Client::new()
            .head(server.uri())
            .send()
            .await
            .unwrap();
        assert_eq!(declared_content_length(&response), None);
    }
}
