//! Providers returning 200 to a Range request only support sequential reads.
//! Retain one short-lived cursor across nearby probes and seeks. No lock
//! spans a provider read, and disconnected clients stop consuming the body.
use super::{LocalMediaServer, RemoteSource, MIB};
use crate::infra::playback_cache::PlaybackCache;
use std::collections::VecDeque;
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};
use tokio::io::AsyncWriteExt;
use tokio::net::tcp::OwnedWriteHalf;

const WINDOW: usize = (2 * MIB) as usize;
const TTL: Duration = Duration::from_secs(15);

pub(super) type Slot = Arc<Mutex<Option<Sequential>>>;

pub(super) struct Sequential {
    source: Weak<RemoteSource>,
    response: Option<reqwest::Response>,
    bytes: VecDeque<u8>,
    cursor: u64,
    at: Instant,
}

impl Sequential {
    pub fn new(source: &Arc<RemoteSource>, response: reqwest::Response) -> Self {
        Self {
            source: Arc::downgrade(source),
            response: Some(response),
            bytes: VecDeque::new(),
            cursor: 0,
            at: Instant::now(),
        }
    }

    pub fn take(slot: &Slot, source: &Arc<RemoteSource>, start: u64, end: u64) -> Option<Self> {
        let mut saved = slot.lock().ok()?;
        let previous = saved.as_ref()?;
        if previous.at.elapsed() >= TTL
            || !previous.source.ptr_eq(&Arc::downgrade(source))
            || start < previous.cursor - previous.bytes.len() as u64
            || (previous.response.is_none() && end >= previous.cursor)
        {
            return None;
        }
        saved.take()
    }

    pub async fn serve(
        mut self,
        socket: &mut OwnedWriteHalf,
        server: &LocalMediaServer,
        cache: Option<&PlaybackCache>,
        start: u64,
        end: u64,
    ) -> std::io::Result<()> {
        let mut next = start;
        if next < self.cursor {
            let base = self.cursor - self.bytes.len() as u64;
            let to = (end + 1).min(self.cursor);
            let data = self.bytes.make_contiguous();
            socket
                .write_all(&data[(next - base) as usize..(to - base) as usize])
                .await?;
            next = to;
        }
        while next <= end {
            let Some(response) = self.response.as_mut() else {
                break;
            };
            let Ok(Ok(Some(chunk))) =
                tokio::time::timeout(Duration::from_secs(60), response.chunk()).await
            else {
                return Ok(());
            };
            let offset = self.cursor;
            self.cursor += chunk.len() as u64;
            if let Some(writer) = cache {
                writer.record(server, offset, &chunk).await;
            }
            let tail = &chunk[chunk.len().saturating_sub(WINDOW)..];
            self.bytes
                .drain(..(self.bytes.len() + tail.len()).saturating_sub(WINDOW));
            self.bytes.extend(tail);
            if next < self.cursor {
                let to = (end + 1).min(self.cursor);
                socket
                    .write_all(&chunk[(next - offset) as usize..(to - offset) as usize])
                    .await?;
                next = to;
            }
        }
        if self
            .source
            .upgrade()
            .is_some_and(|source| self.cursor >= source.size)
        {
            self.response = None;
        }
        self.at = Instant::now();
        let slot = Arc::downgrade(&server.sequential);
        if let Ok(mut saved) = server.sequential.lock() {
            *saved = Some(self);
        }
        tokio::spawn(async move {
            tokio::time::sleep(TTL).await;
            if let Some(slot) = slot.upgrade() {
                if let Ok(mut saved) = slot.lock() {
                    if saved
                        .as_ref()
                        .is_some_and(|entry| entry.at.elapsed() >= TTL)
                    {
                        *saved = None;
                    }
                }
            }
        });
        Ok(())
    }
}
