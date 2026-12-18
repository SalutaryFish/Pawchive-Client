mod backup;
mod creators;
mod downloads;
mod library;
mod progress;

use crate::shared::error::{AppError, AppResult};
use crate::shared::models::{
    now_ts, AppSettings, CreatorSummary, DownloadRecord, Playlist, PlaylistItem,
};
use rusqlite::types::Value as SqlValue;
use rusqlite::{params, Connection, OptionalExtension, Row};
use std::path::Path;
use std::sync::Mutex;

const MIGRATIONS: &[&str] = &[
    include_str!("../../../migrations/0001_init.sql"),
    include_str!("../../../migrations/0002_core_scope.sql"),
    include_str!("../../../migrations/0003_features.sql"),
    include_str!("../../../migrations/0004_download_thumbnails.sql"),
    include_str!("../../../migrations/0005_creator_imported.sql"),
    include_str!("../../../migrations/0006_playlist_position.sql"),
    include_str!("../../../migrations/0007_media_lookups.sql"),
    include_str!("../../../migrations/0008_download_indexes.sql"),
];

/// Preserve the raw corrupt settings row before the app falls back to defaults.
/// Keeping one backup avoids silently destroying user preferences while also
/// preventing unbounded growth from repeated failed startups.
fn backup_corrupt_settings(conn: &Connection, raw: &str) {
    let _ = conn.execute("DELETE FROM settings WHERE key LIKE 'app:corrupt:%'", []);
    let key = format!("app:corrupt:{}", now_ts());
    let _ = conn.execute(
        "INSERT OR REPLACE INTO settings(key, value) VALUES(?1, ?2)",
        params![key, raw],
    );
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Artwork {
    pub playlist_id: Option<i64>,
    pub ids: Vec<String>,
    pub service: String,
    pub creator_id: String,
    pub post_id: String,
    pub thumbnail_url: String,
}

/// SQLite persistence layer. A single connection guarded by a mutex is plenty
/// for a desktop app; all calls run on a blocking worker thread.
pub struct Db {
    conn: Mutex<Connection>,
}

impl Db {
    pub fn open(path: &Path) -> AppResult<Self> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let conn = Connection::open(path)?;
        Self::configure(&conn)?;
        let db = Self {
            conn: Mutex::new(conn),
        };
        db.migrate()?;
        Ok(db)
    }

    #[cfg(test)]
    pub fn open_in_memory() -> AppResult<Self> {
        let conn = Connection::open_in_memory()?;
        Self::configure(&conn)?;
        let db = Self {
            conn: Mutex::new(conn),
        };
        db.migrate()?;
        Ok(db)
    }

    fn configure(conn: &Connection) -> AppResult<()> {
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        conn.execute_batch(
            "PRAGMA foreign_keys = ON;
             PRAGMA synchronous = NORMAL;",
        )?;
        let _ = conn.execute_batch("PRAGMA journal_mode = WAL;");
        Ok(())
    }

    fn migrate(&self) -> AppResult<()> {
        let mut conn = self.conn.lock().unwrap_or_else(|e| e.into_inner());
        let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        let version = version.max(0) as usize;
        for (index, sql) in MIGRATIONS.iter().enumerate().skip(version) {
            let tx = conn.transaction()?;
            tx.execute_batch(sql)?;
            tx.pragma_update(None, "user_version", (index + 1) as i64)?;
            tx.commit()?;
            tracing::info!(migration = index + 1, "applied database migration");
        }
        Ok(())
    }

    fn with_conn<T>(&self, f: impl FnOnce(&Connection) -> AppResult<T>) -> AppResult<T> {
        let conn = self.conn.lock().unwrap_or_else(|e| e.into_inner());
        f(&conn)
    }

    pub(crate) fn save_artwork(&self, covers: &[Artwork]) -> AppResult<()> {
        self.with_conn(|conn| {
            let tx = conn.unchecked_transaction()?;
            for cover in covers {
                if cover.thumbnail_url.contains(['?', '#']) { continue; }
                let sql = if cover.playlist_id.is_some() {
                    "UPDATE playlist_items SET thumbnail_url=?1 WHERE id=?2 AND service=?3 AND creator_id=?4 AND post_id=?5 AND thumbnail_url IS NULL"
                } else {
                    "UPDATE downloads SET thumbnail_url=?1 WHERE id=?2 AND service=?3 AND creator_id=?4 AND post_id=?5 AND thumbnail_url IS NULL"
                };
                let mut update = tx.prepare_cached(sql)?;
                for id in &cover.ids {
                    update.execute(params![cover.thumbnail_url,id,cover.service,cover.creator_id,cover.post_id])?;
                }
            }
            tx.commit()?;
            Ok(())
        })
    }

    pub fn load_settings(&self) -> AppResult<AppSettings> {
        self.with_conn(|conn| {
            let raw: Option<String> = conn
                .query_row("SELECT value FROM settings WHERE key = 'app'", [], |r| {
                    r.get(0)
                })
                .optional()?;
            let Some(raw) = raw else {
                return Ok(AppSettings::default());
            };
            let parsed = match serde_json::from_str::<AppSettings>(&raw) {
                Ok(settings) => settings,
                Err(error) => {
                    tracing::warn!(%error, "stored settings were unreadable; using defaults");
                    backup_corrupt_settings(conn, &raw);
                    return Ok(AppSettings::default());
                }
            };
            if parsed.validate().is_err() {
                tracing::warn!("stored settings had invalid values; using defaults");
                backup_corrupt_settings(conn, &raw);
                return Ok(AppSettings::default());
            }
            Ok(parsed)
        })
    }

    pub fn save_settings(&self, settings: &AppSettings) -> AppResult<()> {
        settings.validate()?;
        let raw = serde_json::to_string(settings)
            .map_err(|e| AppError::Internal(format!("could not serialize settings: {e}")))?;
        self.with_conn(|conn| {
            conn.execute(
                "INSERT INTO settings(key, value) VALUES('app', ?1)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![raw],
            )?;
            Ok(())
        })
    }

    pub fn get_raw_setting(&self, key: &str) -> AppResult<Option<String>> {
        self.with_conn(|conn| {
            let value = conn
                .query_row(
                    "SELECT value FROM settings WHERE key = ?1",
                    params![key],
                    |r| r.get(0),
                )
                .optional()?;
            Ok(value)
        })
    }

    pub fn set_raw_setting(&self, key: &str, value: &str) -> AppResult<()> {
        self.with_conn(|conn| {
            conn.execute(
                "INSERT INTO settings(key, value) VALUES(?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![key, value],
            )?;
            Ok(())
        })
    }

    /* ------------------------------- creators ------------------------------ */
}

fn map_playlist(row: &Row<'_>) -> rusqlite::Result<Playlist> {
    Ok(Playlist {
        id: row.get(0)?,
        name: row.get(1)?,
        description: row.get(2)?,
        created_at: row.get(3)?,
        updated_at: row.get(4)?,
        item_count: row.get(5)?,
        cover_url: row.get(6)?,
    })
}

fn map_playlist_item(row: &Row<'_>) -> rusqlite::Result<PlaylistItem> {
    Ok(PlaylistItem {
        id: row.get(0)?,
        playlist_id: row.get(1)?,
        service: row.get(2)?,
        creator_id: row.get(3)?,
        post_id: row.get(4)?,
        media_path: row.get(5)?,
        media_url: row.get(6)?,
        title: row.get(7)?,
        creator_name: row.get(8)?,
        thumbnail_url: row.get(9)?,
        media_kind: row.get(10)?,
        added_at: row.get(11)?,
        local_path: row.get(12)?,
    })
}

fn map_download(row: &Row<'_>) -> rusqlite::Result<DownloadRecord> {
    Ok(DownloadRecord {
        id: row.get(0)?,
        url: row.get(1)?,
        file_path: row.get(2)?,
        file_name: row.get(3)?,
        media_kind: row.get(4)?,
        title: row.get(5)?,
        creator_name: row.get(6)?,
        service: row.get(7)?,
        creator_id: row.get(8)?,
        post_id: row.get(9)?,
        playlist_id: row.get(10)?,
        thumbnail_url: row.get(11)?,
        total_bytes: row.get(12)?,
        downloaded_bytes: row.get(13)?,
        status: row.get(14)?,
        error: row.get(15)?,
        created_at: row.get(16)?,
        updated_at: row.get(17)?,
    })
}

fn map_creator(row: &Row<'_>) -> rusqlite::Result<CreatorSummary> {
    Ok(CreatorSummary {
        service: row.get(0)?,
        id: row.get(1)?,
        name: row.get(2)?,
        public_id: row.get(3)?,
        indexed: row.get(4)?,
        updated: row.get(5)?,
        favorited: row.get(6)?,
        ever_imported: Some(row.get::<_, i64>(7)? != 0),
        is_favorite: row.get::<_, i64>(8)? != 0,
    })
}

fn escape_like(value: &str) -> String {
    value
        .replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::shared::models::{MediaFilter, PlaybackProgress};

    fn sample_creator(id: &str, name: &str, updated: i64, favorited: i64) -> CreatorSummary {
        CreatorSummary {
            id: id.into(),
            service: "fanbox".into(),
            name: name.into(),
            public_id: Some(name.into()),
            indexed: Some(updated),
            updated: Some(updated),
            favorited: Some(favorited),
            is_favorite: false,
            ever_imported: Some(true),
        }
    }

    #[test]
    fn migrations_and_settings_round_trip() {
        let db = Db::open_in_memory().unwrap();
        let settings = db.load_settings().unwrap();
        assert!(settings.sidebar_visible);
        assert!(settings.show_vlc_button);
        assert!(settings.show_new_post_tags);
        assert_eq!(settings.volume, 1.0);
        assert!(!settings.hide_file_tags);
        assert!(!settings.hide_source_tags);
        assert!(!settings.hide_post_play_button);
        assert_eq!(settings.media_filter, MediaFilter::All);

        let changed = AppSettings {
            sidebar_visible: false,
            show_vlc_button: false,
            show_new_post_tags: false,
            volume: 0.4,
            playback_speed: 1.25,
            download_dir: String::new(),
            hide_file_tags: true,
            hide_source_tags: true,
            hide_post_play_button: true,
            media_filter: MediaFilter::FilesOnly,
            ..Default::default()
        };
        db.save_settings(&changed).unwrap();
        let loaded = db.load_settings().unwrap();
        assert!(!loaded.sidebar_visible);
        assert!(!loaded.show_vlc_button);
        assert!(!loaded.show_new_post_tags);
        assert_eq!(loaded.volume, 0.4);
        assert_eq!(loaded.playback_speed, 1.25);
        assert!(loaded.hide_file_tags);
        assert!(loaded.hide_source_tags);
        assert!(loaded.hide_post_play_button);
        assert_eq!(loaded.media_filter, MediaFilter::FilesOnly);
    }

    #[test]
    fn rejects_invalid_settings() {
        let db = Db::open_in_memory().unwrap();
        let too_loud = AppSettings {
            volume: 1.5,
            ..Default::default()
        };
        assert!(db.save_settings(&too_loud).is_err());
        let too_fast = AppSettings {
            volume: 0.5,
            playback_speed: 10.0,
            ..Default::default()
        };
        assert!(db.save_settings(&too_fast).is_err());
    }

    #[test]
    fn creator_queries_paginate_filter_and_sort() {
        let db = Db::open_in_memory().unwrap();
        db.sync_creators(&[
            sample_creator("1", "Alpha", 10, 5),
            sample_creator("2", "Beta", 30, 50),
            sample_creator("3", "Gamma", 20, 10),
        ])
        .unwrap();
        assert_eq!(db.creator_count().unwrap(), 3);

        let (page, total) = db.query_creators("", None, "updated", 0, 2, &[]).unwrap();
        assert_eq!(total, 3);
        assert_eq!(page.len(), 2);
        assert_eq!(page[0].id, "2");

        let (popular, _) = db.query_creators("", None, "popular", 0, 3, &[]).unwrap();
        assert_eq!(popular[0].id, "2");
        assert_eq!(popular[1].id, "3");

        let (search, _) = db.query_creators("amm", None, "name", 0, 10, &[]).unwrap();
        assert_eq!(search.len(), 1);
        assert_eq!(search[0].name, "Gamma");

        // Blocked creators are excluded in SQL, case-insensitively, and the
        // total drops with them.
        let blocked = vec![("FANBOX".to_string(), "2".to_string())];
        let (page, total) = db
            .query_creators("", None, "updated", 0, 10, &blocked)
            .unwrap();
        assert_eq!(total, 2);
        let ids: Vec<&str> = page.iter().map(|creator| creator.id.as_str()).collect();
        assert_eq!(ids, vec!["3", "1"]);

        let (service, _) = db
            .query_creators("", Some("patreon"), "name", 0, 10, &[])
            .unwrap();
        assert!(service.is_empty());
    }

    #[test]
    fn creator_profile_refresh_keeps_the_newest_update_time() {
        let db = Db::open_in_memory().unwrap();
        db.sync_creators(&[sample_creator("1", "Alpha", 10, 5)])
            .unwrap();

        db.refresh_creator_updated("fanbox", "1", 30).unwrap();
        assert_eq!(
            db.get_creator("fanbox", "1").unwrap().unwrap().updated,
            Some(30)
        );

        db.refresh_creator_updated("fanbox", "1", 20).unwrap();
        assert_eq!(
            db.get_creator("fanbox", "1").unwrap().unwrap().updated,
            Some(30)
        );

        db.refresh_creator_updated("fanbox", "missing", 40).unwrap();
        assert!(db.get_creator("fanbox", "missing").unwrap().is_none());
    }

    #[test]
    fn creator_sync_updates_existing_rows() {
        let db = Db::open_in_memory().unwrap();
        db.sync_creators(&[sample_creator("1", "Old", 10, 1)])
            .unwrap();
        db.sync_creators(&[sample_creator("1", "New", 20, 2)])
            .unwrap();
        let creator = db.get_creator("fanbox", "1").unwrap().unwrap();
        assert_eq!(creator.name, "New");
        assert_eq!(creator.updated, Some(20));
        assert_eq!(creator.favorited, Some(2));
        assert_eq!(db.creator_count().unwrap(), 1);
    }

    #[test]
    fn creator_sync_preserves_import_state() {
        let db = Db::open_in_memory().unwrap();
        let mut unimported = sample_creator("1", "Indexed only", 10, 1);
        unimported.ever_imported = Some(false);
        db.sync_creators(&[unimported]).unwrap();

        let creator = db.get_creator("fanbox", "1").unwrap().unwrap();
        assert_eq!(creator.ever_imported, Some(false));

        db.set_favorite_creator("fanbox", "1", "Indexed only", Some("indexed"), true)
            .unwrap();
        let favorites = db.list_favorite_creators().unwrap();
        assert_eq!(favorites[0].ever_imported, Some(false));
    }

    #[test]
    fn playback_progress_round_trip_and_prune() {
        let db = Db::open_in_memory().unwrap();
        let progress = PlaybackProgress {
            file_path: "/aa/bb/clip.mp4".into(),
            position: 42.5,
            duration: 120.0,
            updated_at: now_ts() - 10,
        };
        db.save_progress(&progress).unwrap();
        let loaded = db.get_progress(&progress.file_path).unwrap().unwrap();
        assert_eq!(loaded.position, 42.5);
        assert_eq!(loaded.duration, 120.0);

        db.prune_progress(0).unwrap();
        assert!(db.get_progress(&progress.file_path).unwrap().is_none());
    }

    #[test]
    fn favorites_round_trip_and_creator_queries_reflect_them() {
        let db = Db::open_in_memory().unwrap();
        db.sync_creators(&[sample_creator("1", "Ada", 10, 3)])
            .unwrap();
        assert!(!db.get_creator("fanbox", "1").unwrap().unwrap().is_favorite);
        db.set_favorite_creator("fanbox", "1", "Ada", Some("ada"), true)
            .unwrap();
        assert!(db.get_creator("fanbox", "1").unwrap().unwrap().is_favorite);
        let favorites = db.list_favorite_creators().unwrap();
        assert_eq!(favorites.len(), 1);
        assert!(favorites[0].is_favorite);
        db.set_favorite_creator("fanbox", "1", "Ada", Some("ada"), false)
            .unwrap();
        assert!(db.list_favorite_creators().unwrap().is_empty());
    }

    #[test]
    fn favorite_snapshots_round_trip_in_order() {
        let db = Db::open_in_memory().unwrap();
        db.set_favorite_creator("fanbox", "1", "Ada", Some("ada"), true)
            .unwrap();
        db.set_favorite_creator("patreon", "2", "Bea", None, true)
            .unwrap();

        let snapshots = db.favorite_creator_snapshots().unwrap();
        assert_eq!(snapshots.len(), 2);
        assert_eq!(snapshots[0].creator_id, "2");

        // A local favorite added later must disappear after a full restore.
        db.set_favorite_creator("fanbox", "9", "Other", None, true)
            .unwrap();
        db.replace_favorite_creators(&snapshots).unwrap();

        let restored = db.favorite_creator_snapshots().unwrap();
        assert_eq!(restored.len(), 2);
        assert_eq!(restored[0].creator_id, "2");
        assert_eq!(restored[1].creator_id, "1");
        assert_eq!(restored[1].public_id.as_deref(), Some("ada"));
        assert_eq!(db.list_favorite_creators().unwrap().len(), 2);
    }

    #[test]
    fn playlists_keep_items_and_metadata() {
        let db = Db::open_in_memory().unwrap();
        let playlist = db.create_playlist("Watch later", "A few clips").unwrap();
        assert_eq!(playlist.item_count, 0);
        let item = PlaylistItem {
            id: 0,
            playlist_id: playlist.id,
            service: "patreon".into(),
            creator_id: "1".into(),
            post_id: "2".into(),
            media_path: "/aa/bb/clip.mp4".into(),
            media_url: "https://file.pawchive.pw/data/aa/bb/clip.mp4".into(),
            title: "Clip".into(),
            creator_name: "Ada".into(),
            thumbnail_url: Some("https://img.pawchive.pw/thumbnail/data/aa/bb/clip.jpg".into()),
            media_kind: "video".into(),
            added_at: 0,
            local_path: None,
        };
        let saved = db.add_playlist_item(playlist.id, &item).unwrap();
        assert!(saved.id > 0);
        assert_eq!(db.list_playlist_items(playlist.id).unwrap().len(), 1);
        db.insert_download(&DownloadRecord {
            id: "offline-download".into(),
            url: item.media_url.clone(),
            file_path: "/tmp/offline-clip.mp4".into(),
            file_name: "clip.mp4".into(),
            media_kind: "video".into(),
            title: "Clip".into(),
            creator_name: "Ada".into(),
            service: "patreon".into(),
            creator_id: "1".into(),
            post_id: "2".into(),
            playlist_id: Some(playlist.id),
            thumbnail_url: None,
            total_bytes: Some(100),
            downloaded_bytes: 100,
            status: "completed".into(),
            error: None,
            created_at: 1,
            updated_at: 1,
        })
        .unwrap();
        let downloaded = db.list_playlist_items(playlist.id).unwrap();
        assert_eq!(
            downloaded[0].local_path.as_deref(),
            Some("/tmp/offline-clip.mp4")
        );
        let list = db.list_playlists().unwrap();
        assert_eq!(list[0].item_count, 1);
        assert!(list[0].cover_url.is_some());
        db.rename_playlist(playlist.id, "Later", "").unwrap();
        assert_eq!(db.get_playlist(playlist.id).unwrap().unwrap().name, "Later");
        db.delete_playlist(playlist.id).unwrap();
        assert!(db.list_playlist_items(playlist.id).unwrap().is_empty());
    }

    #[test]
    fn download_indexes_upgrade_preserves_history() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("old.sqlite3");
        {
            let conn = Connection::open(&path).unwrap();
            for sql in &MIGRATIONS[..7] {
                conn.execute_batch(sql).unwrap();
            }
            conn.execute_batch("PRAGMA user_version=7;
              INSERT INTO downloads(id,url,file_name,file_path,status,created_at,updated_at,service,creator_id,post_id)
              VALUES ('a','url','file','path','completed',1,1,'patreon','42','3'),
                     ('b','url','file','path','queued',2,2,'patreon','42','3');").unwrap();
        }
        let db = Db::open(&path).unwrap();
        assert_eq!(
            db.active_downloads()
                .unwrap()
                .iter()
                .map(|r| r.id.as_str())
                .collect::<Vec<_>>(),
            ["b"]
        );
        assert_eq!(
            db.downloads_for_post("patreon", "42", "3").unwrap()[0].id,
            "a"
        );
        db.with_conn(|conn| {
            for (query,index) in [
                ("SELECT * FROM downloads WHERE service='patreon' AND creator_id='42' AND post_id='3' AND status='completed' ORDER BY created_at DESC","idx_completed_download_post"),
                ("SELECT * FROM downloads WHERE status IN ('queued','downloading') ORDER BY created_at DESC","idx_active_downloads")
            ] {
                let plan:String = conn.query_row(&format!("EXPLAIN QUERY PLAN {query}"),[],|row| row.get(3))?;
                assert!(plan.contains(index),"{plan}");
            }
            Ok(())
        }).unwrap();
    }

    #[test]
    fn media_lookup_migration_preserves_existing_items_and_indexes_urls() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("upgrade.sqlite3");
        {
            let conn = Connection::open(&path).unwrap();
            for sql in &MIGRATIONS[..6] {
                conn.execute_batch(sql).unwrap();
            }
            conn.execute_batch(
                "PRAGMA user_version = 6;
                 INSERT INTO playlists(id, name, created_at, updated_at) VALUES(1, 'Mix', 1, 1);
                 INSERT INTO playlist_items(playlist_id, media_path, media_url, added_at)
                 VALUES(1, '/clip', 'https://example.com/clip', 1);",
            )
            .unwrap();
        }
        let db = Db::open(&path).unwrap();
        assert_eq!(db.list_playlist_items(1).unwrap()[0].media_path, "/clip");
        db.with_conn(|conn| {
            for (sql, index) in [
                (
                    "SELECT thumbnail_url FROM playlist_items WHERE media_url = ?1
                  AND thumbnail_url IS NOT NULL LIMIT 1",
                    "idx_playlist_thumbnail_url",
                ),
                (
                    "SELECT file_path FROM downloads WHERE url = ?1 AND status = 'completed'
                  ORDER BY created_at DESC LIMIT 1",
                    "idx_completed_download_url",
                ),
            ] {
                let plan: String = conn.query_row(
                    &format!("EXPLAIN QUERY PLAN {sql}"),
                    ["https://example.com/clip"],
                    |row| row.get(3),
                )?;
                assert!(plan.contains(index), "{plan}");
            }
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn playlist_position_migration_keeps_existing_order() {
        let conn = Connection::open_in_memory().unwrap();
        for sql in &MIGRATIONS[..5] {
            conn.execute_batch(sql).unwrap();
        }
        conn.execute(
            "INSERT INTO playlists(id, name, description, created_at, updated_at)
             VALUES(1, 'Old', '', 1, 1)",
            [],
        )
        .unwrap();
        for (title, added_at) in [("First", 1), ("Second", 2), ("Third", 3)] {
            conn.execute(
                "INSERT INTO playlist_items(playlist_id, media_path, media_url, title, added_at)
                 VALUES(1, ?1, ?2, ?3, ?4)",
                params![
                    format!("/aa/{title}.mp4"),
                    format!("https://file.pawchive.pw/data/aa/{title}.mp4"),
                    title,
                    added_at
                ],
            )
            .unwrap();
        }
        conn.execute_batch(MIGRATIONS[5]).unwrap();
        let ordered: Vec<String> = conn
            .prepare("SELECT title FROM playlist_items ORDER BY position ASC, id ASC")
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(ordered, ["First", "Second", "Third"]);
    }

    #[test]
    fn playlist_items_keep_their_saved_order() {
        let db = Db::open_in_memory().unwrap();
        let playlist = db.create_playlist("Order test", "").unwrap();
        let item = |name: &str, added_at: i64| PlaylistItem {
            id: 0,
            playlist_id: playlist.id,
            service: "patreon".into(),
            creator_id: "1".into(),
            post_id: "2".into(),
            media_path: format!("/aa/{name}.mp4"),
            media_url: format!("https://file.pawchive.pw/data/aa/{name}.mp4"),
            title: name.into(),
            creator_name: "Ada".into(),
            thumbnail_url: None,
            media_kind: "video".into(),
            added_at,
            local_path: None,
        };
        let first = db
            .add_playlist_item(playlist.id, &item("First", 1))
            .unwrap();
        let second = db
            .add_playlist_item(playlist.id, &item("Second", 2))
            .unwrap();
        let third = db
            .add_playlist_item(playlist.id, &item("Third", 3))
            .unwrap();

        db.reorder_playlist_items(playlist.id, &[third.id, first.id, second.id])
            .unwrap();
        assert_eq!(
            db.list_playlist_items(playlist.id)
                .unwrap()
                .into_iter()
                .map(|entry| entry.title)
                .collect::<Vec<_>>(),
            ["Third", "First", "Second"]
        );

        assert!(db.reorder_playlist_items(playlist.id, &[first.id]).is_err());
        assert!(db
            .reorder_playlist_items(playlist.id, &[first.id, first.id, second.id])
            .is_err());

        let fourth = db
            .add_playlist_item(playlist.id, &item("Fourth", 4))
            .unwrap();
        db.reorder_playlist_items(playlist.id, &[third.id, first.id, second.id, fourth.id])
            .unwrap();
        assert_eq!(
            db.list_playlist_items(playlist.id)
                .unwrap()
                .last()
                .map(|entry| entry.title.as_str()),
            Some("Fourth")
        );
    }

    #[test]
    fn playlist_cover_uses_first_usable_item_and_falls_back() {
        let db = Db::open_in_memory().unwrap();
        let playlist = db.create_playlist("Cover test", "").unwrap();
        let first_thumbnail = "https://img.pawchive.pw/thumbnail/data/aa/first.jpg";
        let first = PlaylistItem {
            id: 0,
            playlist_id: playlist.id,
            service: "patreon".into(),
            creator_id: "1".into(),
            post_id: "2".into(),
            media_path: "/aa/first.mp4".into(),
            media_url: "https://file.pawchive.pw/data/aa/first.mp4".into(),
            title: "First".into(),
            creator_name: "Ada".into(),
            thumbnail_url: Some(first_thumbnail.into()),
            media_kind: "video".into(),
            added_at: 0,
            local_path: None,
        };
        let saved_first = db.add_playlist_item(playlist.id, &first).unwrap();
        let image = PlaylistItem {
            id: 0,
            playlist_id: playlist.id,
            service: "patreon".into(),
            creator_id: "1".into(),
            post_id: "2".into(),
            media_path: "/bb/second.png".into(),
            media_url: "https://file.pawchive.pw/data/bb/second.png".into(),
            title: "Second".into(),
            creator_name: "Ada".into(),
            thumbnail_url: None,
            media_kind: "image".into(),
            added_at: 1,
            local_path: None,
        };
        let saved_image = db.add_playlist_item(playlist.id, &image).unwrap();

        assert_eq!(
            db.get_playlist(playlist.id)
                .unwrap()
                .unwrap()
                .cover_url
                .as_deref(),
            Some(first_thumbnail)
        );
        let mut re_added = first.clone();
        re_added.thumbnail_url = None;
        re_added.service = "fanbox".into();
        re_added.creator_id = "7".into();
        re_added.post_id = "8".into();
        let updated = db.add_playlist_item(playlist.id, &re_added).unwrap();
        assert_eq!(updated.id, saved_first.id);
        assert_eq!(updated.service, "fanbox");
        assert_eq!(updated.creator_id, "7");
        assert_eq!(updated.post_id, "8");
        assert_eq!(
            db.get_playlist(playlist.id)
                .unwrap()
                .unwrap()
                .cover_url
                .as_deref(),
            Some(first_thumbnail)
        );
        db.remove_playlist_item(saved_first.id).unwrap();
        assert_eq!(
            db.get_playlist(playlist.id)
                .unwrap()
                .unwrap()
                .cover_url
                .as_deref(),
            Some(image.media_url.as_str())
        );
        db.remove_playlist_item(saved_image.id).unwrap();
        assert!(db
            .get_playlist(playlist.id)
            .unwrap()
            .unwrap()
            .cover_url
            .is_none());
    }

    #[test]
    fn downloads_round_trip_and_clear() {
        let db = Db::open_in_memory().unwrap();
        let record = DownloadRecord {
            id: "dl-1".into(),
            url: "https://file.pawchive.pw/data/aa/bb/clip.mp4".into(),
            file_path: "/tmp/clip.mp4".into(),
            file_name: "clip.mp4".into(),
            media_kind: "video".into(),
            title: "Clip".into(),
            creator_name: "Ada".into(),
            service: "patreon".into(),
            creator_id: "1".into(),
            post_id: "2".into(),
            playlist_id: None,
            thumbnail_url: None,
            total_bytes: Some(100),
            downloaded_bytes: 0,
            status: "queued".into(),
            error: None,
            created_at: 1,
            updated_at: 1,
        };
        db.insert_download(&record).unwrap();
        db.update_download("dl-1", 100, Some(100), "completed", None)
            .unwrap();
        // Late progress, failure or another retry must not overwrite a completed attempt.
        assert!(db
            .update_download("dl-1", 4, Some(100), "downloading", None)
            .is_err());
        assert!(db.reset_download(&record).is_err());
        assert_eq!(
            db.get_download("dl-1").unwrap().unwrap().status,
            "completed"
        );
        assert_eq!(db.list_downloads().unwrap()[0].downloaded_bytes, 100);
        assert!(db.download_urls().unwrap().contains(&record.url));
        db.set_download_path("dl-1", "/tmp/moved/clip.mp4").unwrap();
        assert_eq!(
            db.get_download("dl-1").unwrap().unwrap().file_path,
            "/tmp/moved/clip.mp4"
        );
        let post_downloads = db.downloads_for_post("patreon", "1", "2").unwrap();
        assert_eq!(post_downloads.len(), 1);
        assert_eq!(post_downloads[0].file_path, "/tmp/moved/clip.mp4");
        assert!(db
            .downloads_for_post("patreon", "1", "other")
            .unwrap()
            .is_empty());
        let cleared = db.clear_completed_downloads().unwrap();
        assert_eq!(cleared.len(), 1);
        assert!(db
            .update_download("dl-1", 100, Some(100), "completed", None)
            .is_err());
        assert!(db.reset_download(&record).is_err());
        assert!(db.list_downloads().unwrap().is_empty());
    }

    #[test]
    fn raw_settings_are_upserted() {
        let db = Db::open_in_memory().unwrap();
        db.set_raw_setting("creators_synced_at", "123").unwrap();
        db.set_raw_setting("creators_synced_at", "456").unwrap();
        let stored: String = db
            .with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT value FROM settings WHERE key = 'creators_synced_at'",
                    [],
                    |r| r.get(0),
                )?)
            })
            .unwrap();
        assert_eq!(stored, "456");
    }

    #[test]
    fn corrupt_settings_are_backed_up_before_defaults() {
        let db = Db::open_in_memory().unwrap();
        db.set_raw_setting("app", "{not-json").unwrap();
        let settings = db.load_settings().unwrap();
        assert_eq!(settings.media_cache_size_mb, 512);
        let backup: String = db
            .with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT value FROM settings WHERE key LIKE 'app:corrupt:%' LIMIT 1",
                    [],
                    |r| r.get(0),
                )?)
            })
            .unwrap();
        assert_eq!(backup, "{not-json");
    }
}
