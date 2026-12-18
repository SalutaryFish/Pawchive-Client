mod gofile;

pub(crate) mod nextcloud;

use gofile::{pick_gofile_file, GofileResolver};

use crate::infra::provider_passwords::ProviderPasswords;
use crate::infra::providers::{provider_for_url, MediaProvider};
use crate::shared::error::{AppError, AppResult};
use crate::shared::models::MediaKind;
use crate::shared::security::validate_media_remote_url;
use regex::Regex;
use serde::Deserialize;
use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};
use tokio::sync::Mutex;

const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const DROPBOX_LIST_URL: &str = "https://www.dropbox.com/list_shared_link_folder_entries";
const DROPBOX_USER_AGENT: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const DROPBOX_MAX_ENTRIES: usize = 1000;
const DROPBOX_MAX_PAGES: usize = 20;
const DRIVE_MAX_FOLDER_DEPTH: usize = 8;
const DRIVE_MAX_FOLDERS: usize = 200;
const DRIVE_MAX_FILES: usize = 2_000;
const RESOLVE_TTL: Duration = Duration::from_secs(10 * 60);
const RESOLVE_CACHE_MAX: usize = 512;
const GOFILE_ACCOUNT_TTL: Duration = Duration::from_secs(45 * 60);
const GOFILE_SECRET_TTL: Duration = Duration::from_secs(45 * 60);
const GOFILE_LANGUAGE: &str = "en-US";
/// GoFile fingerprints the browser that generated the website token, so every
/// request in a session must use the same user agent.
pub const GOFILE_USER_AGENT: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

/// Metadata for a file hosted outside Pawchive.
#[derive(Debug, Clone)]
pub struct RemoteMedia {
    pub provider: MediaProvider,
    /// Direct upstream URL. It may contain an expiring provider token.
    pub url: String,
    pub name: String,
    pub size: u64,
    pub content_type: String,
    pub kind: MediaKind,
    /// Extra headers the provider needs when the loopback server streams it.
    pub headers: Vec<(String, String)>,
    pub etag: String,
}

impl RemoteMedia {
    pub fn source(&self, client: reqwest::Client) -> crate::infra::local_http::RemoteSource {
        crate::infra::local_http::RemoteSource {
            client,
            url: self.url.clone(),
            headers: self.headers.clone(),
            size: self.size,
            content_type: self.content_type.clone(),
            etag: self.etag.clone(),
        }
    }

    pub fn apply_headers(&self, request: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
        let mut request = request;
        for (name, value) in &self.headers {
            request = request.header(name, value);
        }
        request
    }
}

#[derive(Debug, Clone)]
struct Timed<T> {
    value: T,
    at: Instant,
}

impl<T> Timed<T> {
    fn fresh(&self, ttl: Duration) -> bool {
        self.at.elapsed() < ttl
    }
}

/// Evict once per listing instead of scanning the cache for each child.
fn trim_resolved_media(cache: &mut HashMap<String, Timed<RemoteMedia>>) {
    cache.retain(|_, hit| hit.fresh(RESOLVE_TTL));
    let excess = cache.len().saturating_sub(RESOLVE_CACHE_MAX);
    if excess == 0 {
        return;
    }
    let mut entries: Vec<_> = cache.iter().map(|(key, hit)| (hit.at, key)).collect();
    let (oldest, _, _) = entries.select_nth_unstable(excess);
    let evict: Vec<_> = oldest.iter().map(|(_, key)| (*key).clone()).collect();
    for key in evict {
        cache.remove(&key);
    }
}

/// Shared resolver and short-lived cache for Google Drive, Dropbox, GoFile
/// and Nextcloud.
#[derive(Clone)]
pub struct RemoteResolver {
    inflight: Arc<super::inflight::Inflight<RemoteMedia>>,
    password_generation: Arc<std::sync::atomic::AtomicU64>,
    client: reqwest::Client,
    gofile: Arc<GofileResolver>,
    passwords: Arc<ProviderPasswords>,
    cache: Arc<Mutex<HashMap<String, Timed<RemoteMedia>>>>,
}

impl RemoteResolver {
    #[cfg(test)]
    pub fn new(client: reqwest::Client) -> Self {
        Self::with_passwords(client, Arc::new(ProviderPasswords::in_memory()))
    }

    pub fn with_passwords(client: reqwest::Client, passwords: Arc<ProviderPasswords>) -> Self {
        Self {
            inflight: Arc::default(),
            password_generation: Arc::default(),
            gofile: Arc::new(GofileResolver::new(client.clone())),
            client,
            passwords,
            cache: Arc::default(),
        }
    }

    pub fn client(&self) -> &reqwest::Client {
        &self.client
    }

    pub async fn resolve(&self, raw: &str) -> AppResult<RemoteMedia> {
        self.resolve_inner(raw, false).await
    }

    /// Re-resolve a provider link, bypassing the short-lived metadata cache.
    /// The player uses this when a cached URL or provider token has gone stale.
    pub async fn resolve_fresh(&self, raw: &str) -> AppResult<RemoteMedia> {
        self.resolve_inner(raw, true).await
    }

    async fn resolve_inner(&self, raw: &str, refresh: bool) -> AppResult<RemoteMedia> {
        let key = raw.trim().to_string();
        // Direct archive/external links can be short-lived signed URLs. Cache
        // provider metadata, but always re-probe direct links so a stale entry
        // cannot keep an expired URL alive in the player.
        let cacheable = !matches!(
            provider_for_url(&key),
            MediaProvider::Pawchive | MediaProvider::External
        );
        if !cacheable {
            return self.resolve_uncached(&key).await;
        }
        let generation = self
            .password_generation
            .load(std::sync::atomic::Ordering::Acquire);
        if refresh {
            return self.fetch_and_cache(key, generation).await;
        }
        {
            let cache = self.cache.lock().await;
            if let Some(hit) = cache.get(&key).filter(|hit| hit.fresh(RESOLVE_TTL)) {
                return Ok(hit.value.clone());
            }
        }
        let resolver = self.clone();
        self.inflight
            .run(format!("{generation}:{key}"), async move {
                resolver.fetch_and_cache(key, generation).await
            })
            .await
    }

    async fn fetch_and_cache(&self, key: String, generation: u64) -> AppResult<RemoteMedia> {
        let media = self.resolve_uncached(&key).await?;
        let mut cache = self.cache.lock().await;
        if self
            .password_generation
            .load(std::sync::atomic::Ordering::Acquire)
            == generation
        {
            cache.insert(
                key,
                Timed {
                    value: media.clone(),
                    at: Instant::now(),
                },
            );
            trim_resolved_media(&mut cache);
        }
        Ok(media)
    }

    /// Validate a password-protected Nextcloud share without starting
    /// playback. The frontend uses this before queueing a playlist.
    pub async fn unlock_nextcloud(&self, raw: &str) -> AppResult<()> {
        nextcloud::unlock(&self.client, &self.passwords, raw).await
    }

    /// Expand a Nextcloud share and seed the media cache with the metadata
    /// from the folder listing. Post detail and playback can then resolve each
    /// child without another PROPFIND.
    async fn expand_nextcloud(
        &self,
        share: &nextcloud::NextcloudShare,
    ) -> AppResult<nextcloud::NextcloudExpansion> {
        let expansion = nextcloud::expand(&self.client, &self.passwords, share).await?;
        self.cache_nextcloud_expansion(&expansion).await;
        Ok(expansion)
    }

    async fn cache_nextcloud_expansion(&self, expansion: &nextcloud::NextcloudExpansion) {
        let mut cache = self.cache.lock().await;
        let mut prime = |file: &nextcloud::NextcloudFile| {
            if let Some(media) = &file.media {
                cache.insert(
                    file.url.clone(),
                    Timed {
                        value: media.clone(),
                        at: Instant::now(),
                    },
                );
            }
        };
        match expansion {
            nextcloud::NextcloudExpansion::File(file) => prime(file),
            nextcloud::NextcloudExpansion::Folder(files) => {
                for file in files {
                    prime(file);
                }
            }
        }
        trim_resolved_media(&mut cache);
    }

    /// Drop cached media for a Nextcloud share after its password changes.
    /// Cached entries carry the old Authorization header, so reusing them
    /// would keep failing until the cache expires.
    pub async fn clear_nextcloud_cache(&self, raw: &str) {
        let Some(key) = nextcloud::password_key(raw) else {
            return;
        };
        let mut cache = self.cache.lock().await;
        self.password_generation
            .fetch_add(1, std::sync::atomic::Ordering::Release);
        cache.retain(|url, _| nextcloud::password_key(url).as_deref() != Some(key.as_str()));
    }

    async fn resolve_uncached(&self, raw: &str) -> AppResult<RemoteMedia> {
        let provider = provider_for_url(raw);
        let (direct_url, fallback_name, fallback_size, headers) = match provider {
            MediaProvider::GoogleDrive => {
                let id = drive_file_id(raw).ok_or_else(|| {
                    AppError::Validation(
                        "only individual Google Drive file links can be played".into(),
                    )
                })?;
                (
                    format!(
                        "https://drive.usercontent.google.com/download?id={id}&export=download&confirm=t"
                    ),
                    format!("drive-{id}"),
                    None,
                    vec![(
                        "Referer".to_string(),
                        "https://drive.google.com/".to_string(),
                    )],
                )
            }
            MediaProvider::Dropbox => {
                let url = dropbox_direct_url(raw)?;
                let name = url::Url::parse(&url)
                    .ok()
                    .and_then(|url| {
                        url.path_segments()
                            .and_then(|mut segments| segments.next_back())
                            .map(str::to_string)
                    })
                    .filter(|name| !name.is_empty())
                    .unwrap_or_else(|| "dropbox-media".to_string());
                (
                    url,
                    percent_decode(&name),
                    None,
                    vec![(
                        "Referer".to_string(),
                        "https://www.dropbox.com/".to_string(),
                    )],
                )
            }
            MediaProvider::Gofile => {
                let id = gofile_content_id(raw)
                    .ok_or_else(|| AppError::Validation("not a GoFile share link".into()))?;
                let (contents, account) = self.gofile.contents(&id).await?;
                let file = pick_gofile_file(&contents)?;
                (
                    file.link,
                    file.name,
                    Some(file.size),
                    vec![
                        ("Referer".to_string(), "https://gofile.io/".to_string()),
                        ("User-Agent".to_string(), GOFILE_USER_AGENT.to_string()),
                        ("Cookie".to_string(), format!("accountToken={account}")),
                    ],
                )
            }
            MediaProvider::Pawchive | MediaProvider::External => {
                // Direct archive/external files use the same loopback proxy as
                // providers. This gives the webview stable Range handling,
                // Referer headers and a useful error instead of an opaque
                // media element failure.
                let url = validate_media_remote_url(raw)?.to_string();
                let fallback_name = url::Url::parse(raw)
                    .ok()
                    .and_then(|parsed| {
                        parsed
                            .path_segments()
                            .and_then(|mut segments| segments.next_back())
                            .filter(|name| !name.is_empty())
                            .map(percent_decode)
                    })
                    .unwrap_or_else(|| "media".to_string());
                (
                    url,
                    fallback_name,
                    None,
                    vec![("Referer".to_string(), "https://pawchive.pw/".to_string())],
                )
            }
            MediaProvider::Mega => {
                return Err(AppError::Validation(
                    "MEGA links are resolved by the MEGA resolver".into(),
                ))
            }
            MediaProvider::Proton => {
                return Err(AppError::Validation(
                    "Proton Drive links are resolved by the Proton resolver".into(),
                ))
            }
            MediaProvider::Nextcloud => {
                return nextcloud::resolve(&self.client, &self.passwords, raw).await
            }
        };

        let direct_url = validate_media_remote_url(&direct_url)?.to_string();
        let probed = probe(&self.client, &direct_url, &headers, provider).await?;
        let name = ensure_extension(probed.name.unwrap_or(fallback_name), &probed.content_type);
        let content_type = normalize_content_type(&name, &probed.content_type);
        let size = probed
            .size
            .or(fallback_size)
            .filter(|size| *size > 0 && *size <= MAX_DECLARED_MEDIA_SIZE)
            .unwrap_or_default();
        if size == 0 {
            return Err(AppError::Unavailable(
                "the media provider did not report a file size".into(),
            ));
        }
        let kind = media_kind_for(&name, &content_type);
        Ok(RemoteMedia {
            provider,
            url: probed.url.clone(),
            name,
            size,
            content_type,
            kind,
            headers,
            etag: format!(
                "\"{}-{}\"",
                provider.as_str(),
                probed.etag.unwrap_or_else(|| format!("{size:x}"))
            ),
        })
    }
}

/// Build an attachment for a file discovered inside a provider folder.
fn folder_file_attachment(
    url: String,
    name: String,
    provider: MediaProvider,
) -> crate::shared::models::Attachment {
    crate::shared::models::Attachment {
        name: name.clone(),
        path: url.clone(),
        url: url.clone(),
        download_url: url,
        thumbnail_url: None,
        kind: crate::shared::security::media_kind_for(&name),
        provider,
        ext: crate::shared::security::file_extension(&name),
        preview_only: false,
        locked: false,
        resolving: false,
        unavailable: false,
        local_path: None,
    }
}

struct FolderFile {
    url: String,
    name: String,
    provider: MediaProvider,
    kind: Option<MediaKind>,
}

impl FolderFile {
    fn new(url: String, name: String, provider: MediaProvider) -> Self {
        Self {
            url,
            name,
            provider,
            kind: None,
        }
    }

    fn with_kind(mut self, kind: MediaKind) -> Self {
        self.kind = Some(kind);
        self
    }
}

/// The uniform outcome of one provider folder lookup.
enum FolderExpansion {
    Files(Vec<FolderFile>),
    Single(FolderFile),
    Empty(&'static str),
    Locked(&'static str, Option<MediaProvider>),
    Keep,
}

async fn expand_one(
    mega: &crate::infra::providers::mega::MegaResolver,
    proton: &crate::infra::providers::proton::ProtonResolver,
    remote: &RemoteResolver,
    raw: &str,
) -> FolderExpansion {
    if let Some(folder_id) = drive_folder_id(raw) {
        return match list_drive_folder(remote.client(), &folder_id).await {
            Ok(files) if !files.is_empty() => FolderExpansion::Files(
                files
                    .into_iter()
                    .map(|file| {
                        FolderFile::new(
                            format!("https://drive.google.com/file/d/{}/view", file.id),
                            file.name,
                            MediaProvider::GoogleDrive,
                        )
                    })
                    .collect(),
            ),
            Ok(_) => FolderExpansion::Empty("Google Drive folder"),
            Err(_) => FolderExpansion::Keep,
        };
    }
    if let Some(folder) = dropbox_folder_link(raw) {
        return match list_dropbox_folder(remote.client(), &folder).await {
            Ok(files) if !files.is_empty() => FolderExpansion::Files(
                files
                    .into_iter()
                    .map(|file| FolderFile::new(file.url, file.name, MediaProvider::Dropbox))
                    .collect(),
            ),
            Ok(_) => FolderExpansion::Empty("Dropbox folder"),
            Err(_) => FolderExpansion::Keep,
        };
    }
    if let Some(id) = gofile_content_id(raw) {
        return match remote.gofile.files(&id).await {
            Ok(listing) if listing.is_folder => {
                if listing.files.is_empty() {
                    FolderExpansion::Empty("GoFile folder")
                } else {
                    FolderExpansion::Files(
                        listing
                            .files
                            .into_iter()
                            .filter_map(|file| {
                                let name = crate::shared::security::safe_filename(&file.name);
                                if name.is_empty() {
                                    return None;
                                }
                                Some(FolderFile::new(
                                    format!("https://gofile.io/d/{}", file.id),
                                    name,
                                    MediaProvider::Gofile,
                                ))
                            })
                            .collect(),
                    )
                }
            }
            Ok(_) | Err(_) => FolderExpansion::Keep,
        };
    }
    if let Some(share) = nextcloud::parse_share_link(raw) {
        return match remote.expand_nextcloud(&share).await {
            Ok(nextcloud::NextcloudExpansion::File(file)) => FolderExpansion::Single(
                FolderFile::new(
                    file.url,
                    crate::shared::security::safe_filename(&file.name),
                    MediaProvider::Nextcloud,
                )
                .with_kind(file.kind),
            ),
            Ok(nextcloud::NextcloudExpansion::Folder(files)) if !files.is_empty() => {
                FolderExpansion::Files(
                    files
                        .into_iter()
                        .filter_map(|file| {
                            let name = crate::shared::security::safe_filename(&file.name);
                            if name.is_empty() {
                                return None;
                            }
                            Some(
                                FolderFile::new(file.url, name, MediaProvider::Nextcloud)
                                    .with_kind(file.kind),
                            )
                        })
                        .collect(),
                )
            }
            Ok(nextcloud::NextcloudExpansion::Folder(_)) => {
                FolderExpansion::Empty("Nextcloud folder")
            }
            Err(AppError::PasswordRequired { .. }) => FolderExpansion::Locked(
                "Nextcloud password-protected link",
                Some(MediaProvider::Nextcloud),
            ),
            Err(_) => FolderExpansion::Keep,
        };
    }
    let mega_url = match mega.decrypt_link(raw).await {
        Ok(url) => url.unwrap_or_else(|| raw.to_string()),
        Err(AppError::PasswordRequired { .. }) => {
            return FolderExpansion::Locked(
                "MEGA password-protected link",
                Some(MediaProvider::Mega),
            )
        }
        Err(_) => raw.to_string(),
    };
    if let Some(folder) = crate::infra::providers::mega::parse_folder_link(&mega_url) {
        return match mega.list_folder(&folder).await {
            Ok(files) if !files.is_empty() => FolderExpansion::Files(
                files
                    .into_iter()
                    .map(|file| {
                        FolderFile::new(
                            format!(
                                "https://mega.nz/folder/{}#{}/file/{}",
                                folder.handle, folder.key, file.handle
                            ),
                            file.name,
                            MediaProvider::Mega,
                        )
                    })
                    .collect(),
            ),
            Ok(_) => FolderExpansion::Empty("MEGA folder"),
            Err(_) => FolderExpansion::Keep,
        };
    }
    if let Some(link) = crate::infra::providers::proton::parse_link(raw) {
        return match proton.expand(&link).await {
            Ok(crate::infra::providers::proton::ProtonExpansion::File(file)) => {
                FolderExpansion::Single(
                    FolderFile::new(file.url(), file.name.clone(), MediaProvider::Proton)
                        .with_kind(file.kind),
                )
            }
            Ok(crate::infra::providers::proton::ProtonExpansion::Folder(files))
                if !files.is_empty() =>
            {
                FolderExpansion::Files(
                    files
                        .into_iter()
                        .map(|file| FolderFile::new(file.url(), file.name, MediaProvider::Proton))
                        .collect(),
                )
            }
            Ok(crate::infra::providers::proton::ProtonExpansion::Folder(_)) => {
                FolderExpansion::Empty("Proton Drive folder")
            }
            Err(AppError::PasswordRequired { .. }) => FolderExpansion::Locked(
                "Proton Drive password-protected link",
                Some(MediaProvider::Proton),
            ),
            Err(_) => FolderExpansion::Keep,
        };
    }
    FolderExpansion::Keep
}

fn apply_single(attachment: &mut crate::shared::models::Attachment, file: FolderFile) {
    attachment.name = file.name;
    attachment.ext = crate::shared::security::file_extension(&attachment.name);
    if let Some(kind) = file.kind {
        attachment.kind = kind;
    }
    attachment.provider = file.provider;
    if file.provider == MediaProvider::Proton {
        attachment.path = file.url.clone();
        attachment.url = file.url.clone();
        attachment.download_url = file.url;
    }
}

/// Expand public Google Drive, Dropbox, GoFile, Nextcloud, MEGA and Proton
/// Drive folder links into individual file attachments. Failures keep the
/// folder link visible (and marked preview-only so the UI does not offer a
/// download that cannot work).
pub async fn expand_folders(
    mega: &crate::infra::providers::mega::MegaResolver,
    proton: &crate::infra::providers::proton::ProtonResolver,
    remote: &RemoteResolver,
    attachments: Vec<crate::shared::models::Attachment>,
) -> Vec<crate::shared::models::Attachment> {
    let mut expanded = Vec::with_capacity(attachments.len());
    let mut seen_urls: std::collections::HashSet<String> =
        attachments.iter().map(|file| file.url.clone()).collect();
    for mut attachment in attachments {
        if attachment.local_path.is_some() {
            expanded.push(attachment);
            continue;
        }
        match expand_one(mega, proton, remote, &attachment.url).await {
            FolderExpansion::Keep => expanded.push(attachment),
            FolderExpansion::Files(files) => {
                for file in files {
                    if !seen_urls.insert(file.url.clone()) {
                        continue;
                    }
                    let mut child = folder_file_attachment(file.url, file.name, file.provider);
                    if let Some(kind) = file.kind {
                        child.kind = kind;
                    }
                    expanded.push(child);
                }
            }
            FolderExpansion::Single(file) => {
                apply_single(&mut attachment, file);
                expanded.push(attachment);
            }
            FolderExpansion::Empty(name) => {
                attachment.name = name.into();
                attachment.kind = MediaKind::Other;
                attachment.preview_only = true;
                expanded.push(attachment);
            }
            FolderExpansion::Locked(name, provider) => {
                attachment.name = name.into();
                attachment.kind = MediaKind::Other;
                attachment.locked = true;
                if let Some(provider) = provider {
                    attachment.provider = provider;
                }
                expanded.push(attachment);
            }
        }
    }
    expanded
}

/// Providers that need a resolution pass before the webview can play them.
pub fn needs_resolution(raw: &str) -> bool {
    matches!(
        provider_for_url(raw),
        MediaProvider::GoogleDrive
            | MediaProvider::Dropbox
            | MediaProvider::Gofile
            | MediaProvider::Nextcloud
            | MediaProvider::Proton
    )
}

struct Probed {
    url: String,
    size: Option<u64>,
    content_type: String,
    name: Option<String>,
    etag: Option<String>,
}

async fn probe(
    client: &reqwest::Client,
    url: &str,
    headers: &[(String, String)],
    provider: MediaProvider,
) -> AppResult<Probed> {
    let mut current_url = url.to_string();
    let mut retried_confirmation = false;
    let response = loop {
        let mut request = client
            .get(&current_url)
            .header(reqwest::header::RANGE, "bytes=0-0")
            .header(reqwest::header::ACCEPT_ENCODING, "identity");
        for (name, value) in headers {
            request = request.header(name, value);
        }
        let response = tokio::time::timeout(REQUEST_TIMEOUT, request.send())
            .await
            .map_err(|_| AppError::Timeout)?
            .map_err(|error| {
                AppError::Network(crate::shared::security::network_error_message(&error))
            })?;
        let content_type = response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .unwrap_or_default()
            .to_ascii_lowercase();
        if provider == MediaProvider::GoogleDrive
            && content_type.starts_with("text/html")
            && !retried_confirmation
        {
            // The shared media client scopes cookies to the matching domain and path.
            let response_url = response.url().to_string();
            let html = response.text().await.map_err(|e| {
                AppError::Network(crate::shared::security::network_error_message(&e))
            })?;
            if let Some(next) = google_drive_confirmation_url(&html, &response_url)? {
                current_url = next;
                retried_confirmation = true;
                continue;
            }
            if is_quota_page(&html) {
                return Err(AppError::Unavailable(
                    "Google Drive has exceeded its download quota for this file; try again later"
                        .into(),
                ));
            }
            return Err(AppError::Unavailable(
                "Google Drive returned a download page instead of the file; the link may be private, expired or over quota".into()
            ));
        }
        break response;
    };
    let status = response.status();
    if status == reqwest::StatusCode::RANGE_NOT_SATISFIABLE {
        return Err(AppError::Unavailable(
            "the media provider rejected the file range".into(),
        ));
    }
    if !status.is_success() && status != reqwest::StatusCode::PARTIAL_CONTENT {
        return Err(AppError::Unavailable(format!(
            "{} answered HTTP {}",
            provider_label(provider),
            status.as_u16()
        )));
    }
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .map(|value| {
            value
                .split(';')
                .next()
                .unwrap_or_default()
                .trim()
                .to_ascii_lowercase()
        })
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "application/octet-stream".to_string());
    if content_type == "text/html" || content_type == "application/xhtml+xml" {
        return Err(AppError::Unavailable(format!(
            "{} returned a web page instead of a file; the link may be private, expired or over quota",
            provider_label(provider)
        )));
    }
    let range_total = crate::infra::media::content_range_total(response.headers());
    if range_total.is_some_and(|size| size > MAX_DECLARED_MEDIA_SIZE) {
        return Err(AppError::Unavailable(
            "the provider declared an unsupported file size".into(),
        ));
    }
    let size = if status == reqwest::StatusCode::PARTIAL_CONTENT {
        // A partial response's Content-Length is only the requested byte
        // count, so the total must come from Content-Range.
        range_total
    } else {
        range_total
            .or_else(|| response.content_length())
            .filter(|size| *size <= MAX_DECLARED_MEDIA_SIZE)
    }
    .filter(|size| *size > 0);
    if size.is_none()
        && response
            .content_length()
            .is_some_and(|length| length > MAX_DECLARED_MEDIA_SIZE)
    {
        return Err(AppError::Unavailable(
            "the provider declared an unsupported file size".into(),
        ));
    }
    let name = response
        .headers()
        .get(reqwest::header::CONTENT_DISPOSITION)
        .and_then(|value| value.to_str().ok())
        .and_then(filename_from_disposition);
    let etag = response
        .headers()
        .get(reqwest::header::ETAG)
        .and_then(|value| value.to_str().ok())
        .map(str::to_string);
    Ok(Probed {
        url: response.url().to_string(),
        size,
        content_type,
        name,
        etag,
    })
}

/// Google Drive answers downloads of a file that has hit its daily download
/// quota with a 200 HTML page. The UI should show that reason instead of a
/// generic provider failure or an HTML decoding error.
pub(crate) fn is_quota_page(html: &str) -> bool {
    let lower = html.to_ascii_lowercase();
    lower.contains("quota exceeded") || lower.contains("too many users have viewed or downloaded")
}

fn google_drive_confirmation_url(html: &str, original: &str) -> AppResult<Option<String>> {
    if provider_for_url(original) != MediaProvider::GoogleDrive
        || !html.to_ascii_lowercase().contains("google drive")
        || !html.to_ascii_lowercase().contains("download")
    {
        return Ok(None);
    }
    let input = Regex::new(r#"(?is)<input\b[^>]*>"#).expect("valid input regex");
    let attr = |tag: &str, key: &str| -> Option<String> {
        let regex = Regex::new(&format!(r#"(?is)\b{key}\s*=\s*["']([^"']*)["']"#)).ok()?;
        regex
            .captures(tag)
            .and_then(|c| c.get(1))
            .map(|m| m.as_str().to_string())
    };
    let form = Regex::new(r#"(?is)<form\b[^>]*>"#).expect("valid form regex");
    let action = form
        .captures(html)
        .and_then(|c| c.get(0))
        .and_then(|m| attr(m.as_str(), "action"));
    let Some(action) = action else {
        return Ok(None);
    };
    let mut values = Vec::new();
    for found in input.find_iter(html) {
        let tag = found.as_str();
        if let (Some(name), Some(value)) = (attr(tag, "name"), attr(tag, "value")) {
            values.push((name, value));
        }
    }
    if !values.iter().any(|(name, _)| name == "confirm") {
        return Ok(None);
    }
    let base = url::Url::parse(original).map_err(|e| AppError::Validation(e.to_string()))?;
    let mut target = base
        .join(&action)
        .map_err(|e| AppError::Validation(e.to_string()))?;
    if provider_for_url(target.as_str()) != MediaProvider::GoogleDrive {
        return Ok(None);
    }
    target.query_pairs_mut().extend_pairs(values);
    Ok(Some(
        validate_media_remote_url(target.as_str())?.to_string(),
    ))
}

fn provider_label(provider: MediaProvider) -> &'static str {
    match provider {
        MediaProvider::GoogleDrive => "Google Drive",
        MediaProvider::Dropbox => "Dropbox",
        MediaProvider::Gofile => "GoFile",
        MediaProvider::Nextcloud => "Nextcloud",
        MediaProvider::Mega => "MEGA",
        MediaProvider::Proton => "Proton Drive",
        MediaProvider::Pawchive => "Pawchive",
        MediaProvider::External => "the media provider",
    }
}

pub fn drive_file_id(raw: &str) -> Option<String> {
    let url = url::Url::parse(raw).ok()?;
    let host = url.host_str()?.to_ascii_lowercase();
    if !matches!(
        host.as_str(),
        "drive.google.com" | "docs.google.com" | "drive.usercontent.google.com"
    ) {
        return None;
    }
    let segments: Vec<_> = url
        .path_segments()
        .map(|segments| segments.filter(|segment| !segment.is_empty()).collect())
        .unwrap_or_default();
    if let Some(position) = segments.iter().position(|segment| *segment == "d") {
        return valid_drive_id(segments.get(position + 1).copied());
    }
    let query_id = url
        .query_pairs()
        .find(|(name, _)| name == "id")
        .map(|(_, value)| value.into_owned());
    valid_drive_id(query_id.as_deref())
}

/// Extract the folder id from a `drive.google.com/drive/folders/<id>` link.
pub fn drive_folder_id(raw: &str) -> Option<String> {
    let url = url::Url::parse(raw).ok()?;
    let host = url.host_str()?.to_ascii_lowercase();
    if !matches!(host.as_str(), "drive.google.com" | "docs.google.com") {
        return None;
    }
    let segments: Vec<_> = url
        .path_segments()?
        .filter(|segment| !segment.is_empty())
        .collect();
    let position = segments.iter().position(|segment| *segment == "folders")?;
    valid_drive_id(segments.get(position + 1).copied())
}

/// A public Dropbox shared-folder link in the `/scl/fo/` form.
#[derive(Debug, Clone)]
pub struct DropboxFolderLink {
    pub link_key: String,
    pub secure_hash: String,
    pub rlkey: Option<String>,
    pub url: String,
}

/// A file listed inside a public Dropbox shared folder.
#[derive(Debug, Clone)]
pub struct DropboxFolderFile {
    pub name: String,
    pub url: String,
}

/// Parse a `dropbox.com/scl/fo/<key>/<hash>?rlkey=...` folder root.
pub fn dropbox_folder_link(raw: &str) -> Option<DropboxFolderLink> {
    let mut url = url::Url::parse(raw).ok()?;
    if url.scheme() == "http" {
        let _ = url.set_scheme("https");
    }
    if url.scheme() != "https" {
        return None;
    }
    let host = url.host_str()?.to_ascii_lowercase();
    if !(host == "dropbox.com" || host.ends_with(".dropbox.com")) {
        return None;
    }
    if !url.username().is_empty() || url.password().is_some() {
        return None;
    }
    let segments: Vec<_> = url
        .path_segments()?
        .filter(|segment| !segment.is_empty())
        .collect();
    // Only the shared-folder root is a folder. Dropbox also uses
    // `/scl/fo/<key>/<hash>/<filename>` for individual files inside a folder,
    // and those must keep flowing through the normal file resolver.
    if segments.len() != 4
        || !segments[0].eq_ignore_ascii_case("scl")
        || !segments[1].eq_ignore_ascii_case("fo")
    {
        return None;
    }
    let link_key = segments[2].trim();
    let secure_hash = segments[3].trim();
    if link_key.is_empty()
        || secure_hash.is_empty()
        || !link_key
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
        || !secure_hash
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
    {
        return None;
    }
    let rlkey = url
        .query_pairs()
        .find(|(name, _)| name == "rlkey")
        .map(|(_, value)| value.into_owned());
    let url = validate_media_remote_url(url.as_str()).ok()?.to_string();
    Some(DropboxFolderLink {
        link_key: link_key.to_string(),
        secure_hash: secure_hash.to_string(),
        rlkey,
        url,
    })
}

#[derive(Debug, Deserialize)]
struct DropboxFolderListing {
    #[serde(default)]
    entries: Vec<DropboxFolderEntry>,
    #[serde(default)]
    has_more_entries: bool,
    #[serde(default)]
    next_request_voucher: Option<String>,
}

#[derive(Debug, Deserialize)]
struct DropboxFolderEntry {
    #[serde(default)]
    filename: String,
    #[serde(default)]
    href: String,
    #[serde(default)]
    is_dir: bool,
}

fn dropbox_cookies(headers: &reqwest::header::HeaderMap) -> Vec<String> {
    headers
        .get_all(reqwest::header::SET_COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .filter_map(|value| value.split(';').next())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .collect()
}

fn dropbox_cookie_value(cookies: &[String], name: &str) -> Option<String> {
    cookies.iter().find_map(|cookie| {
        cookie
            .strip_prefix(name)?
            .strip_prefix('=')
            .map(str::to_string)
    })
}

fn parse_dropbox_folder_listing(
    body: &str,
) -> AppResult<(Vec<DropboxFolderFile>, bool, Option<String>)> {
    let DropboxFolderListing {
        entries,
        has_more_entries,
        next_request_voucher,
    } = serde_json::from_str(body).map_err(|error| {
        AppError::Network(format!(
            "could not read the Dropbox folder listing: {error}"
        ))
    })?;
    let mut files = Vec::new();
    for entry in entries {
        if entry.is_dir || entry.filename.trim().is_empty() || entry.href.trim().is_empty() {
            continue;
        }
        let Ok(href) = validate_media_remote_url(&entry.href) else {
            continue;
        };
        if provider_for_url(href.as_str()) != MediaProvider::Dropbox {
            continue;
        }
        let name = crate::shared::security::safe_filename(entry.filename.trim());
        if name.is_empty() {
            continue;
        }
        files.push(DropboxFolderFile {
            name,
            url: href.to_string(),
        });
        if files.len() >= DROPBOX_MAX_ENTRIES {
            break;
        }
    }
    Ok((files, has_more_entries, next_request_voucher))
}

/// List the files in a public Dropbox shared folder. Dropbox serves folder
/// contents through a CSRF-protected web endpoint, so the folder page is read
/// once to establish the anonymous session before the listing request.
pub async fn list_dropbox_folder(
    client: &reqwest::Client,
    folder: &DropboxFolderLink,
) -> AppResult<Vec<DropboxFolderFile>> {
    let page = tokio::time::timeout(
        REQUEST_TIMEOUT,
        client
            .get(&folder.url)
            .header(reqwest::header::USER_AGENT, DROPBOX_USER_AGENT)
            .header(reqwest::header::ACCEPT, "text/html,application/xhtml+xml")
            .send(),
    )
    .await
    .map_err(|_| AppError::Timeout)?
    .map_err(|error| AppError::Network(crate::shared::security::network_error_message(&error)))?;
    if !page.status().is_success() {
        return Err(AppError::Unavailable(format!(
            "Dropbox folder page answered HTTP {}",
            page.status().as_u16()
        )));
    }
    let cookies = dropbox_cookies(page.headers());
    let csrf = dropbox_cookie_value(&cookies, "__Host-js_csrf")
        .ok_or_else(|| AppError::Unavailable("Dropbox did not return a folder session".into()))?;
    let cookie_header = cookies.join("; ");
    drop(page);

    let mut files = Vec::new();
    let mut voucher: Option<String> = None;
    for _ in 0..DROPBOX_MAX_PAGES {
        let mut form = vec![
            ("link_key", folder.link_key.as_str()),
            ("link_type", "c"),
            ("secure_hash", folder.secure_hash.as_str()),
            ("sub_path", ""),
        ];
        if let Some(rlkey) = folder.rlkey.as_deref() {
            form.push(("rlkey", rlkey));
        }
        if let Some(voucher) = voucher.as_deref() {
            form.push(("voucher", voucher));
        }
        let response = tokio::time::timeout(
            REQUEST_TIMEOUT,
            client
                .post(DROPBOX_LIST_URL)
                .header(reqwest::header::USER_AGENT, DROPBOX_USER_AGENT)
                .header(reqwest::header::REFERER, folder.url.as_str())
                .header(reqwest::header::ORIGIN, "https://www.dropbox.com")
                .header("X-Requested-With", "XMLHttpRequest")
                .header("X-CSRF-Token", csrf.as_str())
                .header(reqwest::header::COOKIE, cookie_header.as_str())
                .form(&form)
                .send(),
        )
        .await
        .map_err(|_| AppError::Timeout)?
        .map_err(|error| {
            AppError::Network(crate::shared::security::network_error_message(&error))
        })?;
        let status = response.status();
        let body = tokio::time::timeout(REQUEST_TIMEOUT, response.text())
            .await
            .map_err(|_| AppError::Timeout)?
            .map_err(|error| {
                AppError::Network(crate::shared::security::network_error_message(&error))
            })?;
        if !status.is_success() {
            return Err(AppError::Unavailable(format!(
                "Dropbox folder listing answered HTTP {}",
                status.as_u16()
            )));
        }
        let (page_files, has_more, next_voucher) = parse_dropbox_folder_listing(&body)?;
        files.extend(page_files);
        if files.len() >= DROPBOX_MAX_ENTRIES || !has_more {
            break;
        }
        voucher = next_voucher;
        if voucher.is_none() {
            break;
        }
    }
    Ok(files)
}

/// A file (or subfolder) listed inside a public Google Drive folder.
#[derive(Debug, Clone)]
pub struct DriveFolderFile {
    pub id: String,
    pub name: String,
    pub is_folder: bool,
}

/// List the files in a public Google Drive folder using the lightweight
/// `embeddedfolderview` page. Subfolders are walked up to a small depth.
pub async fn list_drive_folder(
    client: &reqwest::Client,
    folder_id: &str,
) -> AppResult<Vec<DriveFolderFile>> {
    let mut pending = vec![(folder_id.to_string(), 0usize)];
    let mut files = Vec::new();
    let mut folders = 0usize;
    let mut first = true;
    while let Some((id, depth)) = pending.pop() {
        if folders >= DRIVE_MAX_FOLDERS || files.len() >= DRIVE_MAX_FILES {
            break;
        }
        folders += 1;
        let entries = match fetch_drive_folder_page(client, &id).await {
            Ok(entries) => entries,
            Err(error) => {
                if first {
                    return Err(error);
                }
                continue;
            }
        };
        first = false;
        for entry in entries {
            if entry.is_folder {
                if depth < DRIVE_MAX_FOLDER_DEPTH {
                    pending.push((entry.id, depth + 1));
                }
            } else {
                files.push(entry);
                if files.len() >= DRIVE_MAX_FILES {
                    break;
                }
            }
        }
    }
    Ok(files)
}

async fn fetch_drive_folder_page(
    client: &reqwest::Client,
    folder_id: &str,
) -> AppResult<Vec<DriveFolderFile>> {
    let request = client
        .get(format!(
            "https://drive.google.com/embeddedfolderview?id={folder_id}"
        ))
        .header(reqwest::header::REFERER, "https://drive.google.com/");
    let response = tokio::time::timeout(REQUEST_TIMEOUT, request.send())
        .await
        .map_err(|_| AppError::Timeout)?
        .map_err(|error| {
            AppError::Network(crate::shared::security::network_error_message(&error))
        })?;
    if !response.status().is_success() {
        return Err(AppError::Unavailable(format!(
            "Google Drive folder answered HTTP {}",
            response.status().as_u16()
        )));
    }
    let html = tokio::time::timeout(REQUEST_TIMEOUT, response.text())
        .await
        .map_err(|_| AppError::Timeout)?
        .map_err(|error| {
            AppError::Network(crate::shared::security::network_error_message(&error))
        })?;
    let entries = parse_drive_folder_html(&html);
    if entries.is_empty()
        && !html.contains("flip-entry")
        && html.to_ascii_lowercase().contains("<title>")
    {
        // A valid but empty folder still has an entries container; a 404-like
        // or sign-in page does not. Treat the latter as unavailable.
        return Err(AppError::Unavailable(
            "Google Drive did not return a public folder listing".into(),
        ));
    }
    Ok(entries)
}

fn parse_drive_folder_html(html: &str) -> Vec<DriveFolderFile> {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        Regex::new(
            r#"(?s)<div class="flip-entry"[^>]*id="entry-([A-Za-z0-9_-]+)".*?<a href="([^"]+)"[^>]*>.*?<div class="flip-entry-title">([^<]*)</div>"#,
        )
        .expect("valid Drive folder regex")
    });
    let mut entries = Vec::new();
    for captures in re.captures_iter(html) {
        let id = captures[1].to_string();
        let href = &captures[2];
        let name = html_unescape(captures[3].trim());
        entries.push(DriveFolderFile {
            id,
            name: if name.is_empty() {
                "drive-file".to_string()
            } else {
                name
            },
            is_folder: href.contains("/folders/"),
        });
    }
    entries
}

fn html_unescape(raw: &str) -> String {
    raw.replace("&amp;", "&")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&apos;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
}

fn valid_drive_id(value: Option<&str>) -> Option<String> {
    value
        .filter(|value| {
            value.len() >= 10
                && value.len() <= 128
                && value
                    .chars()
                    .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
        })
        .map(str::to_string)
}

pub fn dropbox_direct_url(raw: &str) -> AppResult<String> {
    if dropbox_folder_link(raw).is_some() {
        return Err(AppError::Validation(
            "Dropbox folder links are expanded before playback".into(),
        ));
    }
    let mut parsed = url::Url::parse(raw)?;
    if parsed.scheme() == "http" {
        let _ = parsed.set_scheme("https");
    }
    let mut url = validate_media_remote_url(parsed.as_str())?;
    let host = url.host_str().unwrap_or_default().to_ascii_lowercase();
    if host.ends_with(".dropboxusercontent.com") {
        return Ok(url.to_string());
    }
    if !(host == "dropbox.com" || host.ends_with(".dropbox.com") || host == "www.dropbox.com") {
        return Err(AppError::Validation("not a Dropbox link".into()));
    }
    {
        let mut pairs: Vec<(String, String)> = url
            .query_pairs()
            .filter(|(name, _)| name != "dl" && name != "raw")
            .map(|(name, value)| (name.into_owned(), value.into_owned()))
            .collect();
        pairs.push(("raw".to_string(), "1".to_string()));
        url.set_query(None);
        {
            let mut query = url.query_pairs_mut();
            for (name, value) in pairs {
                query.append_pair(&name, &value);
            }
        }
    }
    Ok(url.to_string())
}

pub fn gofile_content_id(raw: &str) -> Option<String> {
    let url = url::Url::parse(raw).ok()?;
    let host = url.host_str()?.to_ascii_lowercase();
    if host != "gofile.io" && !host.ends_with(".gofile.io") {
        return None;
    }
    let segments: Vec<_> = url
        .path_segments()?
        .filter(|segment| !segment.is_empty())
        .collect();
    if segments.first() != Some(&"d") {
        return None;
    }
    segments
        .get(1)
        .filter(|value| {
            value.len() >= 6
                && value.len() <= 64
                && value
                    .chars()
                    .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
        })
        .map(|value| value.to_string())
}

fn media_kind_for(name: &str, content_type: &str) -> MediaKind {
    if content_type.starts_with("video/") {
        return MediaKind::Video;
    }
    if content_type.starts_with("audio/") {
        return MediaKind::Audio;
    }
    if content_type.starts_with("image/") {
        return MediaKind::Image;
    }
    crate::shared::security::media_kind_for(name)
}

fn ensure_extension(name: String, content_type: &str) -> String {
    if Path::new(&name).extension().is_some() {
        return name;
    }
    let extension = match content_type {
        "video/mp4" => "mp4",
        "video/webm" => "webm",
        "video/quicktime" => "mov",
        "audio/mpeg" => "mp3",
        "audio/mp4" => "m4a",
        "audio/ogg" => "ogg",
        "audio/flac" => "flac",
        "image/jpeg" => "jpg",
        "image/png" => "png",
        "image/gif" => "gif",
        "image/webp" => "webp",
        _ => return name,
    };
    format!("{name}.{extension}")
}

/// Providers sometimes label every file as `application/octet-stream`. The
/// webview's media elements need a real MIME type, so fall back to the
/// filename for the loopback server.
fn normalize_content_type(name: &str, content_type: &str) -> String {
    if content_type == "application/octet-stream" || content_type == "binary/octet-stream" {
        let mapped = crate::infra::local_http::content_type_for_name(name);
        if mapped != "application/octet-stream" {
            return mapped.to_string();
        }
    }
    content_type.to_string()
}

/// A provider can declare any `u64` size (a self-hosted Nextcloud share
/// controls its own `<d:getcontentlength>`). Sizes beyond this bound are
/// rejected at resolve time so the loopback range math can never wrap.
const MAX_DECLARED_MEDIA_SIZE: u64 = 1 << 40;

pub fn filename_from_disposition(raw: &str) -> Option<String> {
    // RFC 5987 form takes precedence; Dropbox and Google Drive both use it
    // for non-ASCII names.
    if let Some(index) = raw.to_ascii_lowercase().find("filename*=") {
        let value = raw[index + "filename*=".len()..].trim();
        let value = value.split(';').next().unwrap_or(value).trim();
        if let Some((encoding, value)) = value.split_once("''") {
            if encoding.eq_ignore_ascii_case("utf-8") {
                return Some(percent_decode(value.trim_matches('"')));
            }
        }
    }
    let lower = raw.to_ascii_lowercase();
    let index = lower.find("filename=")?;
    let value = raw[index + "filename=".len()..].trim();
    let value = value.split(';').next().unwrap_or(value).trim();
    let value = value.trim_matches('"').trim();
    if value.is_empty() {
        None
    } else {
        Some(percent_decode(value))
    }
}

fn percent_decode(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' && index + 2 < bytes.len() {
            let hex = std::str::from_utf8(&bytes[index + 1..index + 3]).ok();
            if let Some(value) = hex.and_then(|hex| u8::from_str_radix(hex, 16).ok()) {
                out.push(value);
                index += 3;
                continue;
            }
        }
        out.push(bytes[index]);
        index += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/* ------------------------------------------------------------------------- */
/* GoFile website-token extraction                                            */
/* ------------------------------------------------------------------------- */

/// Decode the rotating 14-hex secret baked into `wt.obf.js`.
///
#[cfg(test)]
mod tests {
    use super::gofile::{extract_website_secret, pick_gofile_file};
    use super::*;

    #[test]
    fn extracts_google_drive_large_file_confirmation_fields() {
        let html = r#"<html><title>Google Drive - Virus scan warning</title><form action="https://drive.usercontent.google.com/download"><input type="hidden" name="id" value="abc123"><input type="hidden" name="export" value="download"><input type="hidden" name="confirm" value="t"><input type="hidden" name="uuid" value="one-time"></form></html>"#;
        let resolved = google_drive_confirmation_url(
            html,
            "https://drive.usercontent.google.com/download?id=abc123&export=download&confirm=t",
        )
        .unwrap()
        .unwrap();
        let url = url::Url::parse(&resolved).unwrap();
        let values: std::collections::HashMap<_, _> = url.query_pairs().into_owned().collect();
        assert_eq!(values.get("uuid").map(String::as_str), Some("one-time"));
        assert_eq!(values.get("confirm").map(String::as_str), Some("t"));
    }

    #[test]
    fn only_accepts_drive_confirmation_forms_on_drive_hosts() {
        let original = "https://drive.usercontent.google.com/download?id=abc";
        for (origin, action) in [
            (original, "https://example.org/download"),
            ("https://example.org/file", original),
        ] {
            let html = format!(
                r#"<title>Google Drive download</title><form action="{action}"><input name="confirm" value="yes"></form>"#
            );
            assert!(google_drive_confirmation_url(&html, origin)
                .unwrap()
                .is_none());
        }
    }

    #[test]
    fn ignores_unrelated_google_drive_html() {
        assert!(google_drive_confirmation_url(
            "<html><title>Google Drive</title>sign in</html>",
            "https://drive.usercontent.google.com/download?id=abc",
        )
        .unwrap()
        .is_none());
    }

    #[tokio::test]
    async fn primes_nextcloud_children_from_a_folder_listing() {
        let remote = RemoteResolver::new(reqwest::Client::new());
        let url = "https://cloud.example.com/s/abcdef123456?path=%2Fclip.mp4";
        let media = RemoteMedia {
            provider: MediaProvider::Nextcloud,
            url: "https://cloud.example.com/public.php/dav/files/abcdef123456/clip.mp4".into(),
            name: "clip.mp4".into(),
            size: 42,
            content_type: "video/mp4".into(),
            kind: MediaKind::Video,
            headers: Vec::new(),
            etag: "\"x\"".into(),
        };
        let expansion = nextcloud::NextcloudExpansion::Folder(vec![nextcloud::NextcloudFile {
            name: "clip.mp4".into(),
            url: url.into(),
            kind: MediaKind::Video,
            media: Some(media.clone()),
        }]);
        remote.cache_nextcloud_expansion(&expansion).await;

        let resolved = remote.resolve(url).await.unwrap();
        assert_eq!(resolved.name, "clip.mp4");
        assert_eq!(resolved.size, 42);
        assert_eq!(resolved.url, media.url);

        let files = (0..=RESOLVE_CACHE_MAX)
            .map(|index| nextcloud::NextcloudFile {
                name: format!("{index}.mp4"),
                url: format!("{url}&id={index}"),
                kind: MediaKind::Video,
                media: Some(media.clone()),
            })
            .collect();
        remote
            .cache_nextcloud_expansion(&nextcloud::NextcloudExpansion::Folder(files))
            .await;
        let cache = remote.cache.lock().await;
        assert_eq!(cache.len(), RESOLVE_CACHE_MAX);
        assert!(cache.contains_key(&format!("{url}&id={RESOLVE_CACHE_MAX}")));
    }

    #[tokio::test]
    async fn clears_only_the_changed_nextcloud_share_cache() {
        let remote = RemoteResolver::new(reqwest::Client::new());
        let media = |url: &str| RemoteMedia {
            provider: MediaProvider::Nextcloud,
            url: url.to_string(),
            name: "clip.mp4".into(),
            size: 1,
            content_type: "video/mp4".into(),
            kind: MediaKind::Video,
            headers: Vec::new(),
            etag: "\"x\"".into(),
        };
        {
            let mut cache = remote.cache.lock().await;
            for url in [
                "https://cloud.example.com/s/abcdef123456",
                "https://cloud.example.com/s/abcdef123456?path=%2Fone.mp4",
                "https://cloud.example.com/s/fedcba654321",
            ] {
                cache.insert(
                    url.to_string(),
                    Timed {
                        value: media(url),
                        at: Instant::now(),
                    },
                );
            }
        }

        remote
            .clear_nextcloud_cache("https://cloud.example.com/index.php/s/abcdef123456/download")
            .await;

        let cache = remote.cache.lock().await;
        assert_eq!(cache.len(), 1);
        assert!(cache.contains_key("https://cloud.example.com/s/fedcba654321"));
    }

    #[tokio::test]
    async fn marks_password_protected_mega_links_locked() {
        let client = reqwest::Client::new();
        let mega = crate::infra::providers::mega::MegaResolver::new(client.clone());
        let proton = crate::infra::providers::proton::ProtonResolver::new();
        let remote = RemoteResolver::new(client);
        let url = "https://mega.nz/#P!AgFwfnUNgNEAAQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHxl3piJ-PeFLGsobpGcNPS6_rloUMHED4ClY_g0gDN1ZfY90DKw9YKl41vVccTZHgttETN3dBBIR1eL7qS_qXhg";
        let attachment = crate::shared::models::Attachment {
            name: "mega-link".into(),
            path: url.into(),
            url: url.into(),
            download_url: url.into(),
            thumbnail_url: None,
            kind: crate::shared::models::MediaKind::Video,
            provider: MediaProvider::Mega,
            ext: String::new(),
            preview_only: false,
            locked: false,
            resolving: false,
            unavailable: false,
            local_path: None,
        };
        let expanded = expand_folders(&mega, &proton, &remote, vec![attachment]).await;
        assert_eq!(expanded.len(), 1);
        assert!(expanded[0].locked);
        assert_eq!(expanded[0].provider, MediaProvider::Mega);
    }

    #[test]
    fn single_provider_files_update_the_attachment_fields() {
        let mut nextcloud = crate::shared::models::Attachment {
            name: "share".into(),
            path: "https://cloud.example.com/s/token".into(),
            url: "https://cloud.example.com/s/token".into(),
            download_url: "https://cloud.example.com/s/token".into(),
            thumbnail_url: None,
            kind: MediaKind::Other,
            provider: MediaProvider::Nextcloud,
            ext: String::new(),
            preview_only: false,
            locked: false,
            resolving: true,
            unavailable: false,
            local_path: None,
        };
        apply_single(
            &mut nextcloud,
            FolderFile::new(
                "https://cloud.example.com/s/token/download".into(),
                "clip.mp4".into(),
                MediaProvider::Nextcloud,
            )
            .with_kind(MediaKind::Video),
        );
        assert_eq!(nextcloud.name, "clip.mp4");
        assert_eq!(nextcloud.kind, MediaKind::Video);
        assert_eq!(nextcloud.url, "https://cloud.example.com/s/token");

        let mut proton = crate::shared::models::Attachment {
            name: "share".into(),
            path: "https://drive.proton.me/urls/token".into(),
            url: "https://drive.proton.me/urls/token".into(),
            download_url: "https://drive.proton.me/urls/token".into(),
            thumbnail_url: None,
            kind: MediaKind::Other,
            provider: MediaProvider::Proton,
            ext: String::new(),
            preview_only: false,
            locked: false,
            resolving: true,
            unavailable: false,
            local_path: None,
        };
        let child = "https://drive.proton.me/urls/token?pawchive_node=1~2";
        apply_single(
            &mut proton,
            FolderFile::new(child.into(), "clip.mp4".into(), MediaProvider::Proton)
                .with_kind(MediaKind::Video),
        );
        assert_eq!(proton.name, "clip.mp4");
        assert_eq!(proton.url, child);
        assert_eq!(proton.path, child);
        assert_eq!(proton.download_url, child);
    }

    #[test]
    fn extracts_drive_file_ids() {
        assert_eq!(
            drive_file_id("https://drive.google.com/file/d/13Ln54rOyA7C98ACx-k6KASb4OVYSF9iv/view?usp=sharing")
                .as_deref(),
            Some("13Ln54rOyA7C98ACx-k6KASb4OVYSF9iv")
        );
        assert_eq!(
            drive_file_id("https://drive.google.com/open?id=1rRXLabcdefghijklmnop").as_deref(),
            Some("1rRXLabcdefghijklmnop")
        );
        assert_eq!(
            drive_file_id("https://drive.google.com/drive/folders/abc"),
            None
        );
    }

    #[test]
    fn extracts_drive_folder_ids() {
        assert_eq!(
            drive_folder_id(
                "https://drive.google.com/drive/folders/1megyDZ_AK9oFl-OzFzIz7NcZ_s1l9wz-?usp=sharing"
            )
            .as_deref(),
            Some("1megyDZ_AK9oFl-OzFzIz7NcZ_s1l9wz-")
        );
        assert_eq!(
            drive_folder_id(
                "https://drive.google.com/file/d/13Ln54rOyA7C98ACx-k6KASb4OVYSF9iv/view"
            ),
            None
        );
    }

    #[test]
    fn parses_drive_folder_listing_entries() {
        let html = r#"
            <div class="flip-entry" id="entry-1Q511Gx2k6T7B6TNVZnZjwjulr2N-yEP4" tabindex="0">
              <div class="flip-entry-info"><a href="https://drive.google.com/file/d/1Q511Gx2k6T7B6TNVZnZjwjulr2N-yEP4/view?usp=drive_web">
                <div class="flip-entry-title">1080 Nude.zip</div></a></div>
            </div>
            <div class="flip-entry" id="entry-1wBv63qrlEP0jXi5533jYqdpuTzwRDN38" tabindex="0">
              <div class="flip-entry-info"><a href="https://drive.google.com/drive/folders/1wBv63qrlEP0jXi5533jYqdpuTzwRDN38">
                <div class="flip-entry-title">More files</div></a></div>
            </div>
        "#;
        let entries = parse_drive_folder_html(html);
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].name, "1080 Nude.zip");
        assert!(!entries[0].is_folder);
        assert_eq!(entries[1].name, "More files");
        assert!(entries[1].is_folder);
    }

    #[test]
    fn parses_dropbox_folder_links() {
        let link = dropbox_folder_link(
            "https://www.dropbox.com/scl/fo/v3teqrul0cdj39h4qx0qi/AAdv5rFTPe_stegmWciLKAU?rlkey=l44stxjfakh693kmgu2ei6je9&st=5667umju&dl=0",
        )
        .unwrap();
        assert_eq!(link.link_key, "v3teqrul0cdj39h4qx0qi");
        assert_eq!(link.secure_hash, "AAdv5rFTPe_stegmWciLKAU");
        assert_eq!(link.rlkey.as_deref(), Some("l44stxjfakh693kmgu2ei6je9"));
        assert!(dropbox_folder_link(
            "https://www.dropbox.com/scl/fo/key/hash/Normal.mp4?rlkey=key&dl=0"
        )
        .is_none());
        assert!(
            dropbox_folder_link("https://www.dropbox.com/scl/fi/abc/clip.mp4?rlkey=key&dl=0")
                .is_none()
        );
        assert!(dropbox_folder_link("https://www.dropbox.com/scl/fo/../x?rlkey=key").is_none());
        assert!(dropbox_direct_url(
            "https://www.dropbox.com/scl/fo/v3teqrul0cdj39h4qx0qi/AAdv5rFTPe_stegmWciLKAU?rlkey=l44stxjfakh693kmgu2ei6je9"
        )
        .is_err());
    }

    #[test]
    fn parses_dropbox_folder_entries() {
        let body = r#"{
            "entries": [
                {
                    "filename": "Normal.mp4",
                    "href": "https://www.dropbox.com/scl/fo/key/hash/Normal.mp4?rlkey=key&dl=0",
                    "is_dir": false
                },
                {
                    "filename": "Subfolder",
                    "href": "https://www.dropbox.com/scl/fo/key/hash/Subfolder?rlkey=key&dl=0",
                    "is_dir": true
                }
            ],
            "has_more_entries": true,
            "next_request_voucher": "voucher"
        }"#;
        let (files, has_more, voucher) = parse_dropbox_folder_listing(body).unwrap();
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].name, "Normal.mp4");
        assert!(files[0].url.contains("Normal.mp4"));
        assert!(has_more);
        assert_eq!(voucher.as_deref(), Some("voucher"));
    }

    #[test]
    fn normalizes_dropbox_links() {
        let url =
            dropbox_direct_url("http://dropbox.com/scl/fi/abc/clip.mp4?rlkey=key&dl=0").unwrap();
        assert!(url.starts_with("https://dropbox.com/scl/fi/abc/clip.mp4?"));
        assert!(url.contains("raw=1"));
        assert!(!url.contains("dl=0"));

        let child =
            dropbox_direct_url("https://www.dropbox.com/scl/fo/key/hash/Normal.mp4?rlkey=key&dl=0")
                .unwrap();
        assert!(child.contains("raw=1"));
    }

    #[test]
    fn recognises_google_drive_quota_pages() {
        assert!(is_quota_page(
            "<html><title>Google Drive - Quota exceeded</title>Too many users have viewed or downloaded this file recently.</html>"
        ));
        assert!(!is_quota_page(
            "<html><title>Google Drive - Virus scan warning</title>Download anyway</html>"
        ));
    }

    #[test]
    fn extracts_gofile_ids() {
        assert_eq!(
            gofile_content_id("https://gofile.io/d/41qLzaRk").as_deref(),
            Some("41qLzaRk")
        );
        assert_eq!(gofile_content_id("https://gofile.io/d/"), None);
    }

    #[test]
    fn maps_generic_provider_content_types_from_the_filename() {
        assert_eq!(
            normalize_content_type("clip.mp4", "application/octet-stream"),
            "video/mp4"
        );
        assert_eq!(
            normalize_content_type("cover.jpg", "binary/octet-stream"),
            "image/jpeg"
        );
        assert_eq!(
            normalize_content_type("archive.rar", "application/octet-stream"),
            "application/octet-stream"
        );
    }

    #[test]
    fn parses_content_disposition_names() {
        assert_eq!(
            filename_from_disposition("attachment; filename=\"fanbox80.mp4\"").as_deref(),
            Some("fanbox80.mp4")
        );
        assert_eq!(
            filename_from_disposition("attachment; filename*=UTF-8''cl%20ip.mp4").as_deref(),
            Some("cl ip.mp4")
        );
    }

    #[test]
    fn picks_the_largest_playable_gofile_child() {
        let data = serde_json::json!({
            "type": "folder",
            "canAccess": true,
            "children": {
                "a": {"type": "file", "name": "readme.txt", "size": 10, "link": "https://store1.gofile.io/download/web/a/readme.txt"},
                "b": {"type": "file", "name": "clip.mp4", "size": 500, "link": "https://store1.gofile.io/download/web/b/clip.mp4"},
                "c": {"type": "file", "name": "cover.jpg", "size": 900, "link": "https://store1.gofile.io/download/web/c/cover.jpg"}
            }
        });
        let file = pick_gofile_file(&data).unwrap();
        assert_eq!(file.name, "clip.mp4");
        assert_eq!(file.size, 500);
    }

    #[test]
    fn rejects_protected_gofile_content() {
        let data = serde_json::json!({"canAccess": false, "type": "folder"});
        assert!(pick_gofile_file(&data).is_err());
    }

    #[test]
    fn extracts_the_website_secret_from_obfuscated_javascript() {
        // Trimmed from the real wt.obf.js: the secret entry decodes with the
        // `zpTj` key, and another entry with a different key must be ignored.
        let source = r#"(function(){})(a0_0x2977,0x1);
function a0_0x2977(){var _0x1e7f51=['\x57\x51\x52\x63\x4a\x78\x6c\x63\x55\x38\x6f\x2b\x6c\x6d\x6f\x79\x57\x36\x4f\x45\x75\x6d\x6b\x58\x6e\x6d\x6f\x48\x57\x4f\x61','\x57\x50\x6c\x63\x49\x76\x64\x64\x55\x71'];a0_0x2977=function(){return _0x1e7f51;};return a0_0x2977();}
var x=a0_0x3ca6(0x227,'\x7a\x70\x54\x6a');"#;
        assert_eq!(
            extract_website_secret(source).as_deref(),
            Some("12af056dacea0b")
        );
    }
}
