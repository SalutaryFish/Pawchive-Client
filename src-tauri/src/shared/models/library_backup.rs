use super::{PlaybackProgress, PlaylistItem};
use crate::shared::error::{AppError, AppResult};
use crate::shared::security::{validate_id, validate_media_remote_url, validate_service};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LibraryBackup {
    pub playlists: Vec<PlaylistBackup>,
    pub progress: Vec<PlaybackProgress>,
    pub downloads: Vec<DownloadBackup>,
    pub schedules: Vec<ScheduleBackup>,
    pub skipped: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlaylistBackup {
    pub name: String,
    pub description: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub items: Vec<PlaylistItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DownloadBackup {
    pub relative_path: String,
    pub url: String,
    pub bytes: i64,
    pub media_kind: String,
    pub title: String,
    pub creator_name: String,
    pub service: String,
    pub creator_id: String,
    pub post_id: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ScheduleBackup {
    pub id: String,
    pub creator: ScheduledCreator,
    pub filters: ScheduledFilters,
    pub frequency: String,
    pub weekday: u8,
    pub time: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ScheduledCreator {
    service: String,
    id: String,
    name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ScheduledFilters {
    from_date: String,
    to_date: String,
    media_kinds: Vec<String>,
    keywords: Vec<String>,
    skip_unavailable: bool,
    skip_existing: bool,
    order: String,
    max_posts: u16,
}

#[derive(Debug, Default, Serialize)]
pub struct LibraryRestored {
    pub playlists: usize,
    pub downloads: usize,
    pub progress: usize,
}

pub(crate) fn portable_url(value: &str) -> bool {
    value.len() <= 4096 && !value.contains(['?', '#']) && validate_media_remote_url(value).is_ok()
}

pub(crate) fn portable_key(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 2048
        && !value.contains(['?', '#', ':', '\\'])
        && !value.chars().any(char::is_control)
        && value
            .split('/')
            .all(|part| !matches!(part, "" | "." | ".."))
}

impl PlaylistBackup {
    pub(crate) fn portable(item: &PlaylistItem) -> bool {
        let path = &item.media_path;
        item.local_path.is_none()
            && portable_url(&item.media_url)
            && item.thumbnail_url.as_deref().is_none_or(portable_url)
            && (path == &item.media_url
                || (portable_key(path.trim_start_matches('/'))
                    && !matches!(
                        path.split('/').nth(1),
                        Some(
                            "Users"
                                | "private"
                                | "home"
                                | "storage"
                                | "var"
                                | "Volumes"
                                | "tmp"
                                | "sdcard"
                        )
                    )))
    }
}

impl LibraryBackup {
    pub fn validate(&self) -> AppResult<()> {
        let invalid = || AppError::Validation("invalid or unsafe library backup".into());
        if self.playlists.len() > 5000
            || self.schedules.len() > 500
            || self.progress.len() > 50000
            || self.downloads.len() > 10000
        {
            return Err(invalid());
        }
        for list in &self.playlists {
            let mut paths = HashSet::new();
            if list.name.trim().is_empty()
                || list.name.len() > 1024
                || list.description.len() > 16384
                || list
                    .items
                    .iter()
                    .any(|i| !PlaylistBackup::portable(i) || !paths.insert(&i.media_path))
            {
                return Err(invalid());
            }
        }
        for row in &self.progress {
            if !portable_key(&row.file_path)
                || !row.position.is_finite()
                || row.position < 0.0
                || !row.duration.is_finite()
                || row.duration < 0.0
                || row.updated_at < 0
            {
                return Err(invalid());
            }
        }
        for row in &self.downloads {
            if !portable_url(&row.url)
                || !portable_key(&row.relative_path)
                || row
                    .relative_path
                    .split('/')
                    .any(|part| part.starts_with('.') || part.ends_with([' ', '.']))
                || row.bytes <= 0
            {
                return Err(invalid());
            }
        }
        let mut ids = HashSet::new();
        for row in &self.schedules {
            validate_service(&row.creator.service)?;
            validate_id(&row.creator.id, "creator id")?;
            let f = &row.filters;
            if row.id.is_empty()
                || row.id.len() > 256
                || !ids.insert(&row.id)
                || !matches!(row.frequency.as_str(), "daily" | "weekly")
                || row.weekday > 6
                || !row.time.split_once(':').is_some_and(|(h, m)| {
                    h.len() == 2
                        && m.len() == 2
                        && h.parse::<u8>().is_ok_and(|v| v < 24)
                        && m.parse::<u8>().is_ok_and(|v| v < 60)
                })
                || !f.from_date.is_empty()
                || !f.to_date.is_empty()
                || f.keywords.len() > 100
                || !(1..=500).contains(&f.max_posts)
                || !matches!(f.order.as_str(), "newest" | "oldest")
                || f.media_kinds.is_empty()
                || f.media_kinds.iter().any(|v| {
                    !matches!(
                        v.as_str(),
                        "image" | "audio" | "video" | "document" | "other"
                    )
                })
            {
                return Err(invalid());
            }
        }
        Ok(())
    }
}
