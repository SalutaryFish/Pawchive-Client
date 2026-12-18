pub(crate) mod direct;
mod inflight;
pub(crate) mod mega;
pub(crate) mod proton;
pub(crate) mod remote;
use serde::{Deserialize, Serialize};

fn check_download_size(size: u64) -> crate::shared::error::AppResult<()> {
    if size == 0 {
        return Err(crate::shared::error::AppError::Unavailable(
            "the provider returned an empty file".into(),
        ));
    }
    Ok(())
}

/// Where an attachment is actually served from.
///
/// Pawchive-hosted files are the default. Posts also embed links to external
/// file hosts, and the UI shows the host so a creator's alternate download
/// links are recognisable at a glance.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MediaProvider {
    #[default]
    Pawchive,
    Mega,
    Proton,
    GoogleDrive,
    Dropbox,
    Gofile,
    Nextcloud,
    External,
}

impl MediaProvider {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Pawchive => "pawchive",
            Self::Mega => "mega",
            Self::Proton => "proton",
            Self::GoogleDrive => "googleDrive",
            Self::Dropbox => "dropbox",
            Self::Gofile => "gofile",
            Self::Nextcloud => "nextcloud",
            Self::External => "external",
        }
    }

    /// True for providers that need a remote metadata lookup before their
    /// files can be listed or played. Archive and generic external URLs are
    /// already classified from their path.
    pub fn is_cloud_drive(self) -> bool {
        matches!(
            self,
            Self::Mega
                | Self::Proton
                | Self::GoogleDrive
                | Self::Dropbox
                | Self::Gofile
                | Self::Nextcloud
        )
    }
}

/// Classify a media URL by its host. Relative archive paths are Pawchive
/// files, and unknown HTTPS hosts are labelled as external. Nextcloud is
/// self-hosted, so its share-link path is the classifier.
pub fn provider_for_url(raw: &str) -> MediaProvider {
    let raw = raw.trim();
    if raw.is_empty() || (!raw.starts_with("https://") && !raw.starts_with("http://")) {
        return MediaProvider::Pawchive;
    }
    let Ok(url) = url::Url::parse(raw) else {
        return MediaProvider::External;
    };
    let provider = provider_for_host(url.host_str().unwrap_or_default());
    if provider != MediaProvider::External {
        return provider;
    }
    if remote::nextcloud::parse_share_link(raw).is_some() {
        MediaProvider::Nextcloud
    } else {
        MediaProvider::External
    }
}

/// Stable password-store key for a provider link, if that provider uses
/// passwords at all.
pub fn password_key(raw: &str) -> Option<String> {
    proton::password_key(raw)
        .or_else(|| mega::password_key(raw))
        .or_else(|| remote::nextcloud::password_key(raw))
}

/// Shared parser for provider links: trim archive punctuation, upgrade HTTP,
/// reject credentials/non-HTTPS hosts, and optionally require a path.
pub(crate) fn normalize_provider_url(
    raw: &str,
    strip_html_entities: bool,
    require_path: bool,
) -> Option<String> {
    let mut trimmed = raw
        .trim()
        .trim_end_matches(['.', ',', ';', ':', ')', ']', '}'])
        .to_string();
    if strip_html_entities {
        trimmed = trimmed.replace("&amp;", "&");
    }
    if trimmed.is_empty() {
        return None;
    }
    let candidate = if trimmed.starts_with("https://") {
        trimmed
    } else if trimmed.starts_with("http://") {
        trimmed.replacen("http://", "https://", 1)
    } else {
        format!("https://{trimmed}")
    };
    let url = url::Url::parse(&candidate).ok()?;
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.host_str().is_none()
        || (require_path && url.path().is_empty())
    {
        return None;
    }
    Some(url.to_string())
}

pub fn provider_for_host(host: &str) -> MediaProvider {
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    match host.as_str() {
        "mega.nz" | "www.mega.nz" | "mega.co.nz" | "www.mega.co.nz" | "mega.io" | "www.mega.io" => {
            MediaProvider::Mega
        }
        "drive.proton.me" | "www.drive.proton.me" => MediaProvider::Proton,
        "drive.google.com" | "drive.usercontent.google.com" | "docs.google.com" => {
            MediaProvider::GoogleDrive
        }
        _ if host == "pawchive.pw" || host.ends_with(".pawchive.pw") => MediaProvider::Pawchive,
        _ if host == "dropbox.com"
            || host.ends_with(".dropbox.com")
            || host.ends_with(".dropboxusercontent.com") =>
        {
            MediaProvider::Dropbox
        }
        _ if host == "gofile.io" || host.ends_with(".gofile.io") => MediaProvider::Gofile,
        _ => MediaProvider::External,
    }
}

/// Which backend path resolves a URL, if any. MEGA and Proton have dedicated
/// resolvers; the remaining providers share the remote resolver.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ResolutionKind {
    Mega,
    Proton,
    Remote,
    None,
}

pub(crate) fn resolution_kind(raw: &str) -> ResolutionKind {
    if mega::is_media_url(raw) {
        ResolutionKind::Mega
    } else if proton::is_proton_url(raw) {
        ResolutionKind::Proton
    } else if remote::needs_resolution(raw) {
        ResolutionKind::Remote
    } else {
        ResolutionKind::None
    }
}

/// Resolve a provider link far enough to know its real media type. Folder
/// links must be expanded first; callers ignore errors so a broken provider
/// link keeps its original classification instead of aborting the batch.
pub(crate) async fn resolve_attachment_kind(
    mega: &mega::MegaResolver,
    proton: &proton::ProtonResolver,
    remote: &remote::RemoteResolver,
    attachment: &mut crate::shared::models::Attachment,
) -> crate::shared::error::AppResult<()> {
    if !attachment.needs_kind_resolution() {
        return Ok(());
    }
    resolve_attachment_metadata(mega, proton, remote, attachment).await
}

/// Post detail also needs provider names and extensions for files whose
/// media kind was already identified by a folder listing.
pub(crate) async fn resolve_attachment_metadata(
    mega: &mega::MegaResolver,
    proton: &proton::ProtonResolver,
    remote: &remote::RemoteResolver,
    attachment: &mut crate::shared::models::Attachment,
) -> crate::shared::error::AppResult<()> {
    let url = attachment.url.clone();
    match resolution_kind(&url) {
        ResolutionKind::Mega => {
            let file = mega.resolve(&url).await?;
            attachment.name = file.name.clone();
            attachment.ext = crate::shared::security::file_extension(&file.name);
            attachment.kind = file.kind();
        }
        ResolutionKind::Proton => {
            let file = proton.resolve(&url).await?;
            attachment.name = file.name.clone();
            attachment.ext = crate::shared::security::file_extension(&file.name);
            attachment.kind = file.kind;
        }
        ResolutionKind::Remote => {
            let media = remote.resolve(&url).await?;
            attachment.name = media.name.clone();
            attachment.ext = crate::shared::security::file_extension(&media.name);
            attachment.kind = media.kind;
            attachment.provider = media.provider;
        }
        ResolutionKind::None => {}
    }
    attachment.resolving = false;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requires_nonempty_encrypted_downloads() {
        assert!(check_download_size(0).is_err());
        assert!(check_download_size(1).is_ok());
    }

    #[test]
    fn classifies_archive_and_provider_hosts() {
        assert_eq!(
            provider_for_url("https://file.pawchive.pw/data/aa/clip.mp4"),
            MediaProvider::Pawchive
        );
        assert_eq!(provider_for_url("aa/bb/clip.mp4"), MediaProvider::Pawchive);
        assert_eq!(
            provider_for_url("https://mega.nz/file/abc#def"),
            MediaProvider::Mega
        );
        assert_eq!(
            provider_for_url("https://drive.proton.me/urls/abc#password"),
            MediaProvider::Proton
        );
        assert_eq!(
            provider_for_url("https://drive.proton.me/urls/abc?pawchive_node=vol~link#password"),
            MediaProvider::Proton
        );
        assert_eq!(
            provider_for_url("https://drive.google.com/file/d/abc/view"),
            MediaProvider::GoogleDrive
        );
        assert_eq!(
            provider_for_url("https://www.dropbox.com/s/abc/clip.mp4?dl=0"),
            MediaProvider::Dropbox
        );
        assert_eq!(
            provider_for_url("https://gofile.io/d/abc"),
            MediaProvider::Gofile
        );
        assert_eq!(
            provider_for_url("https://cloud.example.com/s/abcdef123456"),
            MediaProvider::Nextcloud
        );
        assert_eq!(
            provider_for_url("https://cloud.example.com/index.php/s/abcdef123456?path=%2Fclip.mp4"),
            MediaProvider::Nextcloud
        );
        assert_eq!(
            provider_for_url("https://cloud.example.com/public.php?service=files&t=abcdef123456"),
            MediaProvider::Nextcloud
        );
        assert_eq!(
            provider_for_url("https://cdn.example.com/clip.mp4"),
            MediaProvider::External
        );
        assert_eq!(
            provider_for_url("https://cdn.example.com/photos/abcdef123456"),
            MediaProvider::External
        );
    }

    #[test]
    fn classifies_cloud_drive_providers() {
        for provider in [
            MediaProvider::Mega,
            MediaProvider::Proton,
            MediaProvider::GoogleDrive,
            MediaProvider::Dropbox,
            MediaProvider::Gofile,
            MediaProvider::Nextcloud,
        ] {
            assert!(provider.is_cloud_drive(), "{provider:?}");
        }
        assert!(!MediaProvider::Pawchive.is_cloud_drive());
        assert!(!MediaProvider::External.is_cloud_drive());
    }
}
