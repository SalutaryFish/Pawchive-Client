//! A single writer per playback token combines overlapping webview requests.
//! Never fetch missing bytes. Dropping the last sender discards a partial file.
use super::{local_http::LocalMediaServer, media_cache};
use crate::app::state::AppState;
use crate::infra::providers::{remote::RemoteMedia, resolution_kind, ResolutionKind};
use std::io::SeekFrom;
use std::path::{Path, PathBuf};
use tokio::io::{AsyncSeekExt, AsyncWriteExt};
use tokio::sync::mpsc;

struct Write {
    offset: u64,
    data: Vec<u8>,
    server: LocalMediaServer,
}

#[derive(Clone)]
pub(crate) struct PlaybackCache(mpsc::Sender<Write>);

impl PlaybackCache {
    pub fn for_media(state: &AppState, url: &str, media: &RemoteMedia) -> Option<Self> {
        let settings = state.settings();
        let limit = settings.media_cache_size_mb.saturating_mul(1024 * 1024);
        if !settings.cache_media || media.size == 0 || media.size > limit {
            return None;
        }
        let path = match resolution_kind(url) {
            ResolutionKind::Mega | ResolutionKind::Proton => return None,
            ResolutionKind::Remote => media_cache::remote_cache_path(state, url, media),
            ResolutionKind::None => media_cache::cache_path(state, url),
        }
        .ok()?;
        Some(Self::start(path, media.size, limit))
    }

    pub(super) fn start(path: PathBuf, size: u64, limit: u64) -> Self {
        // Bound queued data to 1 MiB independent of provider range sizes.
        let (tx, rx) = mpsc::channel(4);
        tokio::spawn(async move {
            let temp = path.with_file_name(format!(".part-{}", uuid::Uuid::new_v4()));
            if let Ok(Some(server)) = write_ranges(rx, &temp, size).await {
                let guard = media_cache::CACHE_FILES.lock().await;
                if matches!(tokio::fs::try_exists(&path).await, Ok(false))
                    && tokio::fs::rename(&temp, &path).await.is_ok()
                {
                    drop(guard);
                    if let Some(dir) = path.parent() {
                        media_cache::prune_cache(dir, limit, &server).await;
                    }
                    return;
                }
            }
            let _ = tokio::fs::remove_file(temp).await;
        });
        Self(tx)
    }

    pub async fn record(&self, server: &LocalMediaServer, mut offset: u64, bytes: &[u8]) {
        for data in bytes.chunks(256 * 1024) {
            let Ok(slot) = self.0.reserve().await else {
                break;
            };
            slot.send(Write {
                offset,
                data: data.to_vec(),
                server: server.clone(),
            });
            offset += data.len() as u64;
        }
    }
}

async fn write_ranges(
    mut rx: mpsc::Receiver<Write>,
    temp: &Path,
    size: u64,
) -> std::io::Result<Option<LocalMediaServer>> {
    let mut file = None;
    let mut ranges: Vec<(u64, u64)> = Vec::new();
    let mut cursor = 0;
    while let Some(write) = rx.recv().await {
        let mut start = write.offset;
        let mut end = start.saturating_add(write.data.len() as u64);
        if end > size {
            return Ok(None);
        }
        if file.is_none() {
            if let Some(dir) = temp.parent() {
                tokio::fs::create_dir_all(dir).await?;
            }
            file = Some(tokio::fs::File::create_new(temp).await?);
        }
        let Some(out) = file.as_mut() else {
            return Ok(None);
        };
        if cursor != start {
            out.seek(SeekFrom::Start(start)).await?;
        }
        out.write_all(&write.data).await?;
        cursor = end;
        // Intervals are half-open. Repeated reads must never count twice.
        ranges.retain(|&(a, b)| {
            if b < start || end < a {
                return true;
            }
            start = start.min(a);
            end = end.max(b);
            false
        });
        if start == 0 && end == size {
            out.flush().await?;
            return Ok(Some(write.server));
        }
        if ranges.len() >= 1024 {
            return Ok(None);
        }
        ranges.push((start, end));
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn duplicate_reads_cannot_publish_a_file_with_a_gap() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("partial");
        let server = LocalMediaServer::test_instance();
        let (sender, receiver) = mpsc::channel(4);
        let cache = PlaybackCache(sender);
        cache.record(&server, 6, b"6789").await;
        cache.record(&server, 0, b"0123").await;
        cache.record(&server, 0, b"0123").await;
        drop(cache);
        assert!(write_ranges(receiver, &path, 10).await.unwrap().is_none());
    }

    #[tokio::test]
    async fn publishes_only_when_overlapping_ranges_cover_the_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("test.mp4");
        let server = LocalMediaServer::test_instance();
        let cache = PlaybackCache::start(path.clone(), 10, 100);
        cache.record(&server, 6, b"6789").await;
        cache.record(&server, 0, b"0123").await;
        cache.record(&server, 0, b"0123").await;
        cache.record(&server, 3, b"3456").await;
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            while !path.exists() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        assert_eq!(tokio::fs::read(path).await.unwrap(), b"0123456789");
    }
}
