//! Shared streaming tuning for the loopback media server and background
//! transfers: bounded read-ahead, adaptive fetch concurrency and playback
//! priority over background work.

use std::sync::atomic::{AtomicU8, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

pub const MIB: u64 = 1024 * 1024;

/// How much read-ahead a playback stream may hold, and how many upstream
/// fetches it may keep in flight. Mobile devices get a much smaller memory
/// budget because the OS can kill a backgrounded app that grows too large.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct StreamingTuning {
    pub chunk_bytes: u64,
    pub max_inflight: usize,
    pub max_buffer_bytes: u64,
}

impl StreamingTuning {
    pub fn for_platform(mobile: bool) -> Self {
        if mobile {
            Self {
                chunk_bytes: 4 * MIB,
                max_inflight: 2,
                max_buffer_bytes: 8 * MIB,
            }
        } else {
            Self {
                chunk_bytes: 16 * MIB,
                max_inflight: 4,
                max_buffer_bytes: 64 * MIB,
            }
        }
    }

    pub fn current() -> Self {
        Self::for_platform(cfg!(any(target_os = "ios", target_os = "android")))
    }
}

/// Bounded accounting for in-flight and buffered read-ahead chunks. A chunk is
/// reserved when its fetch starts and released after its bytes have been
/// written to the player, so completed-but-unconsumed chunks still count
/// against the memory budget.
#[derive(Debug)]
pub struct ReadaheadWindow {
    max_inflight: usize,
    max_buffer_bytes: u64,
    inflight: usize,
    reserved: u64,
}

impl ReadaheadWindow {
    pub fn new(tuning: StreamingTuning) -> Self {
        Self {
            max_inflight: tuning.max_inflight.max(1),
            max_buffer_bytes: tuning.max_buffer_bytes.max(tuning.chunk_bytes),
            inflight: 0,
            reserved: 0,
        }
    }

    /// Whether another chunk of `bytes` may be scheduled while the adaptive
    /// controller currently asks for `target` in-flight fetches. The first
    /// chunk always fits so a stream can never deadlock on a small budget.
    pub fn can_schedule(&self, bytes: u64, target: usize) -> bool {
        let target = target.max(1).min(self.max_inflight);
        self.inflight < target
            && (self.inflight == 0 || self.reserved.saturating_add(bytes) <= self.max_buffer_bytes)
    }

    pub fn scheduled(&mut self, bytes: u64) {
        self.inflight += 1;
        self.reserved = self.reserved.saturating_add(bytes);
    }

    pub fn completed(&mut self, bytes: u64) {
        self.inflight = self.inflight.saturating_sub(1);
        self.reserved = self.reserved.saturating_sub(bytes);
    }

    #[cfg(test)]
    pub fn inflight(&self) -> usize {
        self.inflight
    }

    #[cfg(test)]
    pub fn reserved(&self) -> u64 {
        self.reserved
    }
}

const RATE_ALPHA: f64 = 0.5;

/// Adaptive fetch concurrency. It compares the measured throughput of one
/// upstream connection with how fast the player drains the loopback socket
/// (which reflects the video's bitrate and the player's buffer). When one
/// connection already keeps up with a wide margin, fewer parallel ranges are
/// enough; when playback would outrun a connection, more are scheduled ahead.
#[derive(Debug, Default)]
pub struct BandwidthController {
    buffer: Option<Arc<AtomicU8>>,
    fetch_rate: Option<f64>,
    playback_rate: Option<f64>,
}

impl BandwidthController {
    #[cfg(test)]
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_buffer(buffer: Arc<AtomicU8>) -> Self {
        Self {
            buffer: Some(buffer),
            ..Self::default()
        }
    }

    pub fn observe_fetch(&mut self, bytes: u64, elapsed: Duration) {
        if bytes == 0 {
            return;
        }
        let sample = bytes as f64 / elapsed.max(Duration::from_millis(1)).as_secs_f64();
        self.fetch_rate = Some(match self.fetch_rate {
            Some(previous) => previous * (1.0 - RATE_ALPHA) + sample * RATE_ALPHA,
            None => sample,
        });
    }

    pub fn observe_playback(&mut self, bytes: u64, elapsed: Duration) {
        if bytes == 0 {
            return;
        }
        let sample = bytes as f64 / elapsed.max(Duration::from_millis(1)).as_secs_f64();
        self.playback_rate = Some(match self.playback_rate {
            Some(previous) => previous * (1.0 - RATE_ALPHA) + sample * RATE_ALPHA,
            None => sample,
        });
    }

    /// How many upstream fetches should be in flight. Before both rates are
    /// known, prefetch two chunks so parallelism starts immediately.
    pub fn target_inflight(&self, max_inflight: usize) -> usize {
        let max_inflight = max_inflight.max(1);
        // Zero means the player has not reported yet. Otherwise the
        // value is one plus seconds ahead in the current contiguous range.
        let level = self
            .buffer
            .as_ref()
            .map_or(0, |v| v.load(Ordering::Relaxed));
        if level >= 21 {
            return 1;
        }
        let target = match (self.fetch_rate, self.playback_rate) {
            (Some(fetch), Some(play)) if fetch > 0.0 => {
                // Two times headroom over the current playback rate so the
                // read-ahead buffer grows instead of only keeping up.
                let needed = (play * 2.0 / fetch).ceil();
                if !needed.is_finite() || needed < 1.0 {
                    1
                } else {
                    (needed as usize).clamp(1, max_inflight)
                }
            }
            _ => max_inflight.min(2),
        };
        match level {
            1..=4 => target.max(2).min(max_inflight),
            5..=20 => target.min(2),
            _ => target,
        }
    }
}

/// How long a background transfer pauses after one throttled chunk while
/// playback is active. At the 512 KiB yield granularity this caps background
/// traffic far below a typical video bitrate without stalling downloads.
pub const BACKGROUND_YIELD: Duration = Duration::from_millis(40);

/// Bytes a background transfer may copy between yields to playback.
pub const BACKGROUND_YIELD_BYTES: u64 = 512 * 1024;

/// Tracks active playback streams. Playback never waits on this gate; static
/// thumbnails, media cache fills, transcodes and downloads yield while a
/// player stream is open, and the download gate drops to one running job.
#[derive(Debug, Default)]
pub struct PlaybackPriority {
    active: AtomicUsize,
}

/// Keeps playback marked active until the stream (or its last write) ends.
pub struct PlaybackLease<'a> {
    priority: &'a PlaybackPriority,
}

impl Drop for PlaybackLease<'_> {
    fn drop(&mut self) {
        self.priority.active.fetch_sub(1, Ordering::SeqCst);
    }
}

impl PlaybackPriority {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn is_active(&self) -> bool {
        self.active.load(Ordering::SeqCst) > 0
    }

    pub fn begin(&self) -> PlaybackLease<'_> {
        self.active.fetch_add(1, Ordering::SeqCst);
        PlaybackLease { priority: self }
    }

    pub fn effective_download_limit(&self, configured: usize) -> usize {
        if self.is_active() {
            1
        } else {
            configured.max(1)
        }
    }

    /// Called by background transfers between chunks. While playback is
    /// active this yields briefly so the player keeps the link.
    pub async fn background_yield(&self) {
        if self.is_active() {
            tokio::time::sleep(BACKGROUND_YIELD).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mobile_tuning_uses_smaller_budgets() {
        let desktop = StreamingTuning::for_platform(false);
        let mobile = StreamingTuning::for_platform(true);
        assert!(mobile.chunk_bytes < desktop.chunk_bytes);
        assert!(mobile.max_buffer_bytes < desktop.max_buffer_bytes);
        assert!(mobile.max_inflight <= desktop.max_inflight);
    }

    #[test]
    fn readahead_window_bounds_inflight_and_buffered_bytes() {
        let tuning = StreamingTuning {
            chunk_bytes: 4,
            max_inflight: 3,
            max_buffer_bytes: 8,
        };
        let mut window = ReadaheadWindow::new(tuning);
        assert!(window.can_schedule(4, 3));
        window.scheduled(4);
        assert!(window.can_schedule(4, 3));
        window.scheduled(4);
        assert_eq!(window.reserved(), 8);
        // Buffer budget is full even though the in-flight limit is not.
        assert!(!window.can_schedule(4, 3));
        window.completed(4);
        assert_eq!(window.inflight(), 1);
        assert_eq!(window.reserved(), 4);
        assert!(window.can_schedule(4, 3));
        // The adaptive target can also cap concurrency below the ceiling.
        assert!(!window.can_schedule(4, 1));
        window.completed(4);
        assert_eq!(window.reserved(), 0);
        // A single oversized chunk still fits so a stream cannot deadlock.
        assert!(window.can_schedule(16, 1));
    }

    #[test]
    fn player_buffer_limits_socket_bursts() {
        let level = Arc::new(AtomicU8::new(1));
        let mut controller = BandwidthController::with_buffer(level.clone());
        controller.observe_fetch(MIB, Duration::from_secs(1));
        controller.observe_playback(MIB, Duration::from_millis(2));
        assert_eq!(controller.target_inflight(4), 4);
        level.store(10, Ordering::Relaxed);
        assert_eq!(controller.target_inflight(4), 2);
        level.store(21, Ordering::Relaxed);
        assert_eq!(controller.target_inflight(4), 1);
    }

    #[test]
    fn controller_scales_concurrency_with_playback_rate() {
        let mut controller = BandwidthController::new();
        assert_eq!(controller.target_inflight(4), 2);

        // One connection delivers 10 MB/s and the player drains 4 MB/s:
        // two times headroom needs one fetch.
        controller.observe_fetch(10_000_000, Duration::from_secs(1));
        controller.observe_playback(4_000_000, Duration::from_secs(1));
        assert_eq!(controller.target_inflight(4), 1);

        // Playback needs 8 MB/s while a single connection only gives 2 MB/s:
        // 2 * 8 / 2 = 8, clamped to the configured ceiling.
        let mut slow = BandwidthController::new();
        slow.observe_fetch(2_000_000, Duration::from_secs(1));
        slow.observe_playback(8_000_000, Duration::from_secs(1));
        assert_eq!(slow.target_inflight(4), 4);

        // Moderate case picks an intermediate concurrency.
        let mut mid = BandwidthController::new();
        mid.observe_fetch(4_000_000, Duration::from_secs(1));
        mid.observe_playback(4_000_000, Duration::from_secs(1));
        assert_eq!(mid.target_inflight(4), 2);
        assert_eq!(mid.target_inflight(1), 1);
    }

    #[tokio::test]
    async fn playback_priority_throttles_background_work() {
        let priority = PlaybackPriority::new();
        assert!(!priority.is_active());
        assert_eq!(priority.effective_download_limit(3), 3);

        let started = std::time::Instant::now();
        priority.background_yield().await;
        assert!(started.elapsed() < BACKGROUND_YIELD);

        let lease = priority.begin();
        assert!(priority.is_active());
        assert_eq!(priority.effective_download_limit(3), 1);
        priority.background_yield().await;
        assert!(started.elapsed() >= BACKGROUND_YIELD);
        drop(lease);
        assert!(!priority.is_active());
        assert_eq!(priority.effective_download_limit(3), 3);
    }
}
