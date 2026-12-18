//! Best-effort cover backfill. Never put remote artwork on the list or play path.
use crate::app::state::AppState;
use crate::features::posts::summary::{
    mark_thumbnail_attempted, post_thumbnail, thumbnail_attempted,
};
use crate::infra::sqlite::Artwork;
use crate::shared::task::blocking;
use std::sync::Arc;
use tauri::{AppHandle, Emitter};

static SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);

pub(crate) struct Missing<'a> {
    pub id: String,
    pub service: &'a str,
    pub creator: &'a str,
    pub post: &'a str,
}

pub(crate) fn schedule<'a>(
    state: &AppState,
    app: Option<AppHandle>,
    playlist: Option<i64>,
    missing: impl Iterator<Item = Missing<'a>>,
) {
    let mut posts: Vec<(String, Artwork)> = Vec::new();
    for item in missing {
        let key = format!("cover:{}:{}:{}", item.service, item.creator, item.post);
        if let Some((_, cover)) = posts.iter_mut().find(|(k, _)| *k == key) {
            cover.ids.push(item.id);
        } else if posts.len() < 8 && !thumbnail_attempted(&key) {
            posts.push((
                key,
                Artwork {
                    ids: vec![item.id],
                    service: item.service.to_owned(),
                    creator_id: item.creator.to_owned(),
                    post_id: item.post.to_owned(),
                    playlist_id: playlist,
                    thumbnail_url: String::new(),
                },
            ));
        }
    }
    if posts.is_empty() {
        return;
    }
    let state = state.clone();
    tokio::spawn(async move {
        let mut jobs = tokio::task::JoinSet::new();
        for (key, mut cover) in posts {
            let state = state.clone();
            jobs.spawn(async move {
                let _permit = SLOTS.acquire().await.ok()?;
                let post = state
                    .api
                    .post(&cover.service, &cover.creator_id, &cover.post_id, None)
                    .await
                    .ok()?;
                let Some(url) = post_thumbnail(&state, &post) else {
                    mark_thumbnail_attempted(&key);
                    return None;
                };
                // Persist only durable artwork. Temporary signed links stay in memory.
                cover.thumbnail_url = url;
                Some(cover)
            });
        }
        let mut covers = Vec::new();
        while let Some(job) = jobs.join_next().await {
            if let Ok(Some(cover)) = job {
                covers.push(cover);
            }
        }
        if covers.is_empty() {
            return;
        }
        let db = Arc::clone(&state.db);
        let result = blocking(move || {
            db.save_artwork(&covers)?;
            Ok(covers)
        })
        .await;
        if let (Ok(covers), Some(app)) = (result, app) {
            let _ = app.emit("library://artwork", covers);
        }
    });
}
