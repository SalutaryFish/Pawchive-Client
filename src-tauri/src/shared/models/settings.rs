use super::creator::BlockedCreator;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum MediaFilter {
    #[default]
    All,
    FilesAndPictures,
    FilesOnly,
}

/// How eagerly feed cards resolve cloud-drive metadata. `Off` keeps the
/// existing lazy behavior; `General` covers every post feed and `CreatorOnly`
/// limits provider lookups to creator profile pages.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum DriveInfoFetch {
    #[default]
    Off,
    General,
    CreatorOnly,
}

/// Where posts removed by content filters stay visible as grayed-out cards.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum FilteredPostDisplay {
    #[default]
    Off,
    General,
    CreatorOnly,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AppSettings {
    pub sidebar_visible: bool,
    pub volume: f64,
    pub playback_speed: f64,
    pub skip_seconds: u8,
    pub download_dir: String,
    /// Keep downloads running while the mobile app is backgrounded.
    pub background_downloads: bool,
    /// Post a system notification when the last queued download finishes.
    pub notify_downloads_complete: bool,
    pub hidden_keywords: Vec<String>,
    pub hide_ai_posts: bool,
    pub post_card_size: String,
    pub autoplay_next: bool,
    pub resume_playback: bool,
    pub reduce_motion: bool,
    pub accent_color: String,
    pub media_filter: MediaFilter,
    /// Legacy boolean from before the three-state media filter. Kept so old
    /// settings files still hide text-only posts.
    pub hide_no_media: bool,
    /// Hide posts the archive has not imported or that lost files to the
    /// archive size limit without a usable non-image attachment.
    pub hide_unavailable_posts: bool,
    /// Keep posts removed by content filters visible as grayed cards.
    pub show_filtered_posts: FilteredPostDisplay,
    /// Resolve cloud-drive metadata for feed cards instead of waiting for the
    /// post to open. Lazy by default.
    pub fetch_drive_info: DriveInfoFetch,
    pub auto_detect_asmr: bool,
    pub auto_sync_favorites: bool,
    pub cache_size_mb: u64,
    pub media_cache_size_mb: u64,
    pub cache_media: bool,
    pub show_vlc_button: bool,
    pub transcode_media: bool,
    pub load_ahead_pages: u64,
    pub show_new_post_tags: bool,
    pub show_creator_updated: bool,
    pub show_offline_library: bool,
    pub hide_file_tags: bool,
    pub hide_source_tags: bool,
    pub hide_post_play_button: bool,
    /// Comic mode loads only the first image when it moves to another post.
    /// Creator filters can override this.
    pub comic_first_image_only: bool,
    /// Number of upcoming images to preload while reading in comic mode.
    pub comic_prefetch_count: u64,
    /// Start comic mode automatically when opening an image from a feed.
    pub comic_auto_enable: bool,
    pub auto_check_updates: bool,
    /// Latest release the user dismissed, so the update prompt only appears
    /// once per version.
    pub dismissed_update_version: String,
    /// Creators the user has blocked. Their posts and profiles are hidden from
    /// browsing, search and direct links.
    pub blocked_creators: Vec<BlockedCreator>,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            sidebar_visible: true,
            volume: 1.0,
            playback_speed: 1.0,
            skip_seconds: 10,
            download_dir: String::new(),
            background_downloads: true,
            notify_downloads_complete: false,
            hidden_keywords: Vec::new(),
            hide_ai_posts: false,
            post_card_size: if cfg!(any(target_os = "ios", target_os = "android")) {
                "small"
            } else {
                "medium"
            }
            .into(),
            autoplay_next: true,
            resume_playback: true,
            reduce_motion: false,
            accent_color: "#d6aea8".into(),
            media_filter: MediaFilter::All,
            hide_no_media: false,
            hide_unavailable_posts: false,
            show_filtered_posts: FilteredPostDisplay::Off,
            fetch_drive_info: DriveInfoFetch::Off,
            auto_detect_asmr: true,
            auto_sync_favorites: false,
            cache_size_mb: 64,
            media_cache_size_mb: 512,
            cache_media: false,
            show_vlc_button: true,
            transcode_media: false,
            load_ahead_pages: 1,
            show_new_post_tags: true,
            show_creator_updated: false,
            show_offline_library: false,
            hide_file_tags: false,
            hide_source_tags: false,
            hide_post_play_button: false,
            comic_first_image_only: false,
            comic_prefetch_count: 0,
            comic_auto_enable: false,
            auto_check_updates: true,
            dismissed_update_version: String::new(),
            blocked_creators: Vec::new(),
        }
    }
}

impl AppSettings {
    pub fn effective_media_filter(&self) -> MediaFilter {
        if self.media_filter == MediaFilter::All && self.hide_no_media {
            MediaFilter::FilesAndPictures
        } else {
            self.media_filter
        }
    }

    pub fn shows_filtered_posts_general(&self) -> bool {
        self.show_filtered_posts == FilteredPostDisplay::General
    }

    pub fn validate(&self) -> Result<(), crate::shared::error::AppError> {
        use crate::shared::error::AppError;
        if !self.volume.is_finite() || !(0.0..=1.0).contains(&self.volume) {
            return Err(AppError::Validation(
                "volume must be between 0 and 1".into(),
            ));
        }
        if !self.playback_speed.is_finite() || !(0.25..=4.0).contains(&self.playback_speed) {
            return Err(AppError::Validation(
                "playback speed is out of range".into(),
            ));
        }
        if !matches!(self.skip_seconds, 5 | 10 | 15 | 20 | 30 | 45 | 60) {
            return Err(AppError::Validation("invalid skip interval".into()));
        }
        if !matches!(self.post_card_size.as_str(), "small" | "medium" | "large") {
            return Err(AppError::Validation("invalid post card size".into()));
        }
        if !(8..=2048).contains(&self.cache_size_mb) {
            return Err(AppError::Validation(
                "cache size must be between 8 and 2048 MB".into(),
            ));
        }
        if !(64..=8192).contains(&self.media_cache_size_mb) {
            return Err(AppError::Validation(
                "media cache size must be between 64 and 8192 MB".into(),
            ));
        }
        if !(1..=5).contains(&self.load_ahead_pages) {
            return Err(AppError::Validation(
                "load-ahead pages must be between 1 and 5".into(),
            ));
        }
        if self.comic_prefetch_count > 5 {
            return Err(AppError::Validation(
                "comic image prefetch must be between 0 and 5".into(),
            ));
        }
        if self.hidden_keywords.len() > 100 {
            return Err(AppError::Validation(
                "too many hidden keywords (max 100)".into(),
            ));
        }
        if self
            .hidden_keywords
            .iter()
            .any(|keyword| keyword.chars().count() > 80)
        {
            return Err(AppError::Validation(
                "each hidden keyword must be 80 characters or fewer".into(),
            ));
        }
        if self.blocked_creators.len() > 5000 {
            return Err(AppError::Validation(
                "too many blocked creators (max 5000)".into(),
            ));
        }
        if self.blocked_creators.iter().any(|creator| {
            creator.service.chars().count() > 40
                || creator.id.chars().count() > 200
                || creator.name.chars().count() > 300
        }) {
            return Err(AppError::Validation(
                "blocked creator details are too long".into(),
            ));
        }
        let accent = self.accent_color.as_bytes();
        if accent.len() != 7
            || accent[0] != b'#'
            || !accent[1..].iter().all(|byte| byte.is_ascii_hexdigit())
        {
            return Err(AppError::Validation(
                "accent color must be a hex color like #d6aea8".into(),
            ));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn drive_info_fetch_defaults_off_and_round_trips_camel_case() {
        let settings = AppSettings::default();
        assert_eq!(settings.fetch_drive_info, DriveInfoFetch::Off);
        assert_eq!(settings.show_filtered_posts, FilteredPostDisplay::Off);
        assert!(!settings.shows_filtered_posts_general());

        let value = serde_json::to_value(&settings).unwrap();
        assert_eq!(value["fetchDriveInfo"], "off");
        assert_eq!(value["showFilteredPosts"], "off");

        let parsed: AppSettings = serde_json::from_str(
            r#"{"fetchDriveInfo":"creatorOnly","showFilteredPosts":"general"}"#,
        )
        .unwrap();
        assert_eq!(parsed.fetch_drive_info, DriveInfoFetch::CreatorOnly);
        assert_eq!(parsed.show_filtered_posts, FilteredPostDisplay::General);
        assert!(parsed.shows_filtered_posts_general());

        let legacy: AppSettings = serde_json::from_str("{}").unwrap();
        assert_eq!(legacy.fetch_drive_info, DriveInfoFetch::Off);
        assert_eq!(legacy.show_filtered_posts, FilteredPostDisplay::Off);
    }
}
