use super::{map_playlist_item, Db};
use crate::shared::error::AppResult;
use crate::shared::models::{
    portable_key, portable_url, DownloadBackup, LibraryBackup, LibraryRestored, PlaybackProgress,
    PlaylistBackup, ScheduleBackup,
};
use rusqlite::params;
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
};

const LISTS: &str =
    "SELECT id, name, description, created_at, updated_at FROM playlists ORDER BY id";

const ITEMS: &str = "SELECT id, playlist_id, service, creator_id, post_id, media_path, media_url,
    title, creator_name, thumbnail_url, media_kind, added_at, NULL FROM
    playlist_items ORDER BY playlist_id, position, added_at, id";

const PROGRESS: &str = "SELECT file_path, position, duration, updated_at FROM playback_progress";

const DOWNLOADS: &str = "SELECT file_path, url, downloaded_bytes, media_kind, title, creator_name,
    service, creator_id, post_id, created_at FROM downloads WHERE status='completed'";

const ADD_LIST: &str = "INSERT INTO playlists(name, description, created_at, updated_at)
    SELECT ?1, ?2, ?3, ?4 WHERE NOT EXISTS (SELECT 1 FROM playlists WHERE name=?1
    AND created_at=?3)";

const ADD_ITEM: &str = "INSERT INTO playlist_items(playlist_id, service, creator_id, post_id,
    media_path, media_url, title, creator_name, thumbnail_url, media_kind, added_at,
    position)
    VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)";

const ADD_PROGRESS: &str =
    "INSERT INTO playback_progress(file_path, position, duration, updated_at)
    VALUES(?1, ?2, ?3, ?4)
    ON CONFLICT(file_path) DO NOTHING";

const ADD_DOWNLOAD: &str = "INSERT INTO downloads(id, url, file_path, file_name, media_kind, title,
    creator_name, service, creator_id, post_id, total_bytes, downloaded_bytes,
    status, created_at, updated_at)
    SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?11, 'completed', ?12, ?12
    WHERE NOT EXISTS(SELECT 1 FROM downloads WHERE file_path=?3 OR url=?2)";

impl Db {
    pub(crate) fn library_backup(
        &self,
        root: &Path,
        schedules: Vec<ScheduleBackup>,
    ) -> AppResult<LibraryBackup> {
        let mut result = LibraryBackup {
            playlists: vec![],
            downloads: vec![],
            progress: vec![],
            schedules,
            skipped: 0,
        };
        self.with_conn(|conn| {
            let mut ids = HashMap::new();
            let mut stmt = conn.prepare(LISTS)?;
            let mut rows = stmt.query([])?;
            while let Some(row) = rows.next()? {
                ids.insert(row.get::<_, i64>(0)?, result.playlists.len());
                result.playlists.push(PlaylistBackup {
                    name: row.get(1)?,
                    description: row.get(2)?,
                    created_at: row.get(3)?,
                    updated_at: row.get(4)?,
                    items: vec![],
                });
            }
            let mut stmt = conn.prepare(ITEMS)?;
            for item in stmt.query_map([], map_playlist_item)? {
                let mut item = item?;
                item.thumbnail_url = item.thumbnail_url.filter(|url| portable_url(url));
                if let Some(index) = ids
                    .get(&item.playlist_id)
                    .filter(|_| PlaylistBackup::portable(&item))
                {
                    result.playlists[*index].items.push(item);
                } else {
                    result.skipped += 1;
                }
            }
            let mut stmt = conn.prepare(PROGRESS)?;
            let mut rows = stmt.query([])?;
            while let Some(row) = rows.next()? {
                let key: String = row.get(0)?;
                if portable_key(&key) {
                    result.progress.push(PlaybackProgress {
                        file_path: key,
                        position: row.get(1)?,
                        duration: row.get(2)?,
                        updated_at: row.get(3)?,
                    });
                } else {
                    result.skipped += 1;
                }
            }
            let mut stmt = conn.prepare(DOWNLOADS)?;
            let mut rows = stmt.query([])?;
            while let Some(row) = rows.next()? {
                let path: String = row.get(0)?;
                let url: String = row.get(1)?;
                let bytes: i64 = row.get(2)?;
                let relative = Path::new(&path)
                    .strip_prefix(root)
                    .ok()
                    .and_then(Path::to_str)
                    .map(|s| s.replace(std::path::MAIN_SEPARATOR, "/"));
                if let Some(relative_path) =
                    relative.filter(|p| portable_key(p) && portable_url(&url) && bytes > 0)
                {
                    result.downloads.push(DownloadBackup {
                        relative_path,
                        url,
                        bytes,
                        media_kind: row.get(3)?,
                        title: row.get(4)?,
                        creator_name: row.get(5)?,
                        service: row.get(6)?,
                        creator_id: row.get(7)?,
                        post_id: row.get(8)?,
                        created_at: row.get(9)?,
                    });
                } else {
                    result.skipped += 1;
                }
            }
            Ok(())
        })?;
        result.validate()?;
        Ok(result)
    }

    pub(crate) fn restore_library(
        &self,
        root: &Path,
        backup: LibraryBackup,
    ) -> AppResult<LibraryRestored> {
        backup.validate()?;
        // Check disk outside the DB mutex. A record alone must never mark a
        // missing file complete or schedule a new transfer.
        let files: Vec<_> = backup
            .downloads
            .iter()
            .filter_map(|row| {
                let path = matching_file(root, row)?;
                Some((row, path))
            })
            .collect();
        self.with_conn(|conn| {
            let tx = conn.unchecked_transaction()?;
            let mut restored = LibraryRestored::default();
            for list in backup.playlists {
                if tx.execute(
                    ADD_LIST,
                    params![
                        list.name,
                        list.description,
                        list.created_at,
                        list.updated_at,
                    ],
                )? == 0
                {
                    continue;
                }
                let id = tx.last_insert_rowid();
                for (pos, item) in list.items.into_iter().enumerate() {
                    tx.execute(
                        ADD_ITEM,
                        params![
                            id,
                            item.service,
                            item.creator_id,
                            item.post_id,
                            item.media_path,
                            item.media_url,
                            item.title,
                            item.creator_name,
                            item.thumbnail_url,
                            item.media_kind,
                            item.added_at,
                            pos as i64,
                        ],
                    )?;
                }
                restored.playlists += 1;
            }
            for p in backup.progress {
                restored.progress += tx.execute(
                    ADD_PROGRESS,
                    params![p.file_path, p.position, p.duration, p.updated_at,],
                )?;
            }
            for (row, path) in files {
                restored.downloads += tx.execute(
                    ADD_DOWNLOAD,
                    params![
                        uuid::Uuid::new_v4().to_string(),
                        row.url,
                        path.to_string_lossy(),
                        path.file_name().and_then(|n| n.to_str()),
                        row.media_kind,
                        row.title,
                        row.creator_name,
                        row.service,
                        row.creator_id,
                        row.post_id,
                        row.bytes,
                        row.created_at,
                    ],
                )?;
            }
            tx.commit()?;
            Ok(restored)
        })
    }
}

fn matching_file(root: &Path, row: &DownloadBackup) -> Option<PathBuf> {
    let mut path = root.to_owned();
    for part in row.relative_path.split('/') {
        path.push(part);
        if path.symlink_metadata().ok()?.file_type().is_symlink() {
            return None;
        }
    }
    let meta = path.metadata().ok()?;
    (meta.is_file()
        && meta.len() == row.bytes as u64
        && path
            .canonicalize()
            .ok()?
            .starts_with(root.canonicalize().ok()?))
    .then_some(path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::shared::models::{DownloadRecord, PlaylistItem};
    #[test]
    fn library_backup_roundtrip_merges_without_overwriting_or_trusting_paths() {
        let src = Db::open_in_memory().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let url = "https://file.pawchive.pw/data/aa/clip.mp4";
        let playlist = src.create_playlist("Trip", "").unwrap();
        for name in ["b", "a", "secret?token=bad"] {
            src.add_playlist_item(
                playlist.id,
                &PlaylistItem {
                    media_path: format!("/aa/{name}"),
                    media_url: format!("{url}/{name}"),
                    ..Default::default()
                },
            )
            .unwrap();
        }
        src.save_progress(&PlaybackProgress {
            file_path: "aa/clip.mp4".into(),
            position: 30.,
            duration: 60.,
            updated_at: 7,
        })
        .unwrap();
        src.insert_download(&DownloadRecord {
            id: "d".into(),
            url: url.into(),
            file_path: dir.path().join("clip.mp4").to_string_lossy().into(),
            downloaded_bytes: 3,
            status: "completed".into(),
            ..Default::default()
        })
        .unwrap();
        let backup = src.library_backup(dir.path(), vec![]).unwrap();
        let json = serde_json::to_string(&backup).unwrap();
        assert!(!json.contains("token=bad") && !json.contains(dir.path().to_str().unwrap()));
        assert_eq!(backup.skipped, 1);
        let dst = Db::open_in_memory().unwrap();
        let result = dst
            .restore_library(dir.path(), serde_json::from_str(&json).unwrap())
            .unwrap();
        assert_eq!(
            (result.playlists, result.progress, result.downloads),
            (1, 1, 0)
        );
        let items = dst
            .list_playlist_items(dst.list_playlists().unwrap()[0].id)
            .unwrap();
        assert_eq!(
            items
                .iter()
                .map(|i| i.media_path.as_str())
                .collect::<Vec<_>>(),
            ["/aa/b", "/aa/a"]
        );
        std::fs::write(dir.path().join("clip.mp4"), b"abc").unwrap();
        let again = dst.restore_library(dir.path(), backup.clone()).unwrap();
        assert_eq!(
            (again.playlists, again.progress, again.downloads),
            (0, 0, 1)
        );
        assert_eq!(dst.list_downloads().unwrap()[0].status, "completed");
        let mut unsafe_backup = backup;
        unsafe_backup.downloads[0].relative_path = "../clip.mp4".into();
        assert!(dst.restore_library(dir.path(), unsafe_backup).is_err());
    }
}
