use crate::infra::streaming::PlaybackPriority;
use std::collections::{HashSet, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard};
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;

#[derive(Default)]
struct Queue {
    waiting: VecDeque<String>,
    pausing: HashSet<String>,
    running: usize,
    limit: usize,
}

/// Register before spawning so executor scheduling cannot reorder the queue.
pub(crate) struct DownloadGate {
    queue: Mutex<Queue>,
    changed: Notify,
    priority: Arc<PlaybackPriority>,
}

impl DownloadGate {
    #[cfg(test)]
    pub fn new(limit: usize) -> Self {
        Self::with_priority(limit, Arc::new(PlaybackPriority::new()))
    }

    /// Share the media server's playback gate so active playback caps
    /// downloads to one running job.
    pub fn with_priority(limit: usize, priority: Arc<PlaybackPriority>) -> Self {
        Self {
            queue: Mutex::new(Queue {
                limit: limit.clamp(1, 4),
                ..Default::default()
            }),
            changed: Notify::new(),
            priority,
        }
    }

    fn lock(&self) -> MutexGuard<'_, Queue> {
        self.queue.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn limit(&self) -> usize {
        self.lock().limit
    }
    pub fn resize(&self, limit: usize) {
        self.lock().limit = limit.clamp(1, 4);
        self.changed.notify_waiters();
    }
    pub fn register(&self, id: &str) {
        self.lock().waiting.push_back(id.to_owned());
    }
    pub fn prioritize(&self, id: &str) -> bool {
        let mut queue = self.lock();
        let Some(index) = queue.waiting.iter().position(|v| v == id) else {
            return false;
        };
        queue.waiting.remove(index);
        queue.waiting.push_front(id.to_owned());
        drop(queue);
        self.changed.notify_waiters();
        true
    }

    pub fn pause(&self, id: &str) {
        self.lock().pausing.insert(id.to_owned());
    }
    pub fn take_pause(&self, id: &str) -> bool {
        self.lock().pausing.remove(id)
    }

    pub async fn acquire(&self, id: &str, token: &CancellationToken) -> Option<Slot<'_>> {
        loop {
            let changed = self.changed.notified();
            {
                let mut queue = self.lock();
                if token.is_cancelled() {
                    queue.waiting.retain(|v| v != id);
                    self.changed.notify_waiters();
                    return None;
                }
                let limit = self.priority.effective_download_limit(queue.limit);
                if queue.running < limit && queue.waiting.front().is_some_and(|v| v == id) {
                    queue.waiting.pop_front();
                    queue.running += 1;
                    self.changed.notify_waiters();
                    return Some(Slot(self));
                }
            }
            tokio::select! { _ = token.cancelled() => {}, _ = changed => {} }
        }
    }
}

pub(crate) struct Slot<'a>(&'a DownloadGate);
impl Drop for Slot<'_> {
    fn drop(&mut self) {
        self.0.lock().running -= 1;
        self.0.changed.notify_waiters();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn prioritizes_and_resizes_without_preempting_running_jobs() {
        let gate = DownloadGate::new(1);
        let token = CancellationToken::new();
        for id in ["a", "b", "c", "d"] {
            gate.register(id);
        }
        let a = gate.acquire("a", &token).await.unwrap();
        assert!(gate.prioritize("c"));
        gate.resize(2);
        let c = gate.acquire("c", &token).await.unwrap();
        gate.resize(1);
        drop(a);
        let cancelled = CancellationToken::new();
        cancelled.cancel();
        assert!(gate.acquire("b", &cancelled).await.is_none());
        assert_eq!(gate.lock().running, 1);
        drop(c);
        assert!(gate.acquire("d", &token).await.is_some());
    }

    #[tokio::test]
    async fn playback_caps_concurrent_downloads_to_one() {
        let priority = Arc::new(PlaybackPriority::new());
        let gate = DownloadGate::with_priority(3, priority.clone());
        let token = CancellationToken::new();
        for id in ["a", "b", "c"] {
            gate.register(id);
        }
        let lease = priority.begin();
        let a = gate.acquire("a", &token).await.unwrap();
        // With playback active only one download runs: the second stays queued
        // until its token is cancelled (or playback ends).
        let cancelled = CancellationToken::new();
        let cancel_later = cancelled.clone();
        let cancel_task = tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            cancel_later.cancel();
        });
        assert!(gate.acquire("b", &cancelled).await.is_none());
        cancel_task.await.unwrap();
        assert_eq!(gate.lock().running, 1);
        drop(lease);
        // Ending playback restores the configured concurrency: the next queued
        // download ("c" is now at the front) starts alongside "a".
        let c = gate.acquire("c", &token).await.unwrap();
        assert_eq!(gate.lock().running, 2);
        drop(a);
        drop(c);
    }
}
