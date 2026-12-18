# Performance Notes

Use the same hardware, network and dataset to compare releases.

## Built-in instrumentation

In development builds (`npm run tauri dev`) the frontend records lightweight
timings and prints them to the webview console:

- `[pawchive:perf] navigation <route> <ms>` — time between route changes.
- `[pawchive:perf] search results <ms>` — elapsed time from a debounced query or
  filter change until the post query is idle. Cached results can be immediate.

Open the webview inspector (right-click → Inspect, or the platform developer
tools) and filter the console for `pawchive:perf`. The instrumentation is
compiled out of release behavior and never sends data anywhere.

The Rust backend logs startup and network activity when run with:

```bash
PAWCHIVE_LOG=debug npm run tauri dev
```

Useful log lines include the application data directory, creator index count
and HTTP connection reuse. Do not leave verbose logging enabled in release.

## Metrics to record

Record the following on each platform before a release.

| Metric | Method | Target / notes |
| ------ | ------ | -------------- |
| Startup | Time from process launch to the first `frontend requested configuration` debug log | Should remain under ~2 s on an SSD; the creator index sync runs in the background and must not block the UI. |
| Navigation | Record input to the next painted frame in the Performance panel. | Aim for under 100 ms excluding network. Navigation logs include time spent on the previous screen. |
| Search | `[pawchive:perf] search results` marks | Debounce is 350 ms; measure the network + IPC portion after the debounce. |
| Scrolling | DevTools Performance panel while scrolling Discover/Creators | Cards stay in document flow. Compare frame times and heap growth with identical page counts. |
| Thumbnail rendering | DevTools Network + Performance | Check lazy loading and inspect cache headers on repeat visits. Caching depends on the host and source. |
| Memory | DevTools Memory → heap snapshot after browsing 20+ posts and playing media | Memory should plateau rather than grow with every page. Media is streamed, not buffered in the backend. |
| Media playback | Play an MP4 and an MP3, seek repeatedly, toggle fullscreen and expand | No long stalls; Range requests return `206`; unsupported containers show a clear error. |

## Large directory benchmark

Run `npm run build` and then `node scripts/benchmark-creators.mjs` with
Playwright and its Chromium browser available to Node. For an installation
outside the checkout, point `NODE_PATH` to that installation's `node_modules`.
The script starts a local preview on port 15443, supplies synthetic creator
data, substitutes external images and closes the preview after both runs.
Run on an idle machine for more consistent results.

On December 14, 2026 a production frontend build ran in headless Chromium on
macOS using synthetic IPC responses and placeholder images. Each run loaded
20 pages of 60 creators, collected the JavaScript heap after garbage collection
and scrolled from bottom to top in 100 animation frames.

| Viewport | First grid (ms) | Heap at 60 / 1,200 cards (MiB) | Median frame (ms) | 95th percentile (ms) |
| --- | ---: | ---: | ---: | ---: |
| Desktop 1280 × 800, baseline | 528 | 4.9 / 27.8 | 16.7 | 19.9 |
| Desktop 1280 × 800, final | 488 | 4.9 / 27.8 | 16.7 | 18.7 |
| Mobile 390 × 844, baseline | 858 | 4.7 / 24.8 | 104.8 | 118.2 |
| Mobile 390 × 844, final | 870 | 4.7 / 23.6 | 56.2 | 105.9 |

These single-run results measure the frontend. Native startup, real network
latency, device GPU memory and WebKit behavior require separate checks.
Using CSS content visibility for all large grids slowed the desktop median
to 110.2 ms during the experiment. The final version applies it on mobile
only after 120 items. Both sizes retained 1,200 card elements. Scrolling on
long mobile lists remains an area for improvement.

## Downloads list and image viewer

On December 18, 2026 three production frontend builds ran in headless
Chromium and WebKit from Playwright 1.64 on Linux. They used synthetic IPC
responses and served local files over HTTP with `Access-Control-Allow-Origin:
*`, like the loopback server. The Downloads page held 600 completed downloads,
480 of them 3000 × 2000 JPEG photos. Each run revealed every chunk, then
scrolled top to bottom in 240 animation frames. A second pass started after
15 seconds, once thumbnails had settled. Each cell is one run.

| Engine, 1280 × 800 | Median frame (ms) | 95th percentile (ms) | Worst (ms) | Second pass, median / p95 (ms) |
| --- | ---: | ---: | ---: | ---: |
| WebKit, full-size thumbnails | 27 | 57 | 105 | 45 / 75 |
| WebKit, small thumbnails | 16 | 30 | 37 | 16 / 24 |
| Chromium, full-size thumbnails | 16.7 | 18.0 | 37.7 | 16.7 / 33.4 |
| Chromium, small thumbnails | 16.7 | 22.6 | 30.6 | 16.6 / 20.3 |

Downloaded images used to show the full file as a 56 px thumbnail. WebKit
kept every full-size decode and rescaled it on each repaint. A worker now
decodes each file once near the viewport and draws it at its displayed size.
Making the thumbnails doubles Chromium main-thread time during the first pass
(1.4 s to 2.8 s) while frames stay near 60 fps. Webviews without
`OffscreenCanvas` (iOS before 16.4) keep the full file. If the first four
thumbnails all fail, for example because the worker cannot reach the loopback
server, thumbnails stay off for the session. The worker path has not been
checked on an iOS device yet.

Coalescing download progress events cut Chromium main-thread time from 1.9 s
to 1.2 s over four seconds of four parallel transfers. The image viewer's
main-thread time during a zoom gesture fell from 324 ms to about 110 ms.
Headless runs use software compositing, so they do not show the GPU cost of
the removed blur effects.

Playwright request interception (`page.route`) breaks `fetch` from workers in
WebKit. Serve test files over HTTP without interception when measuring
thumbnails, or every thumbnail falls back to the full file.

## How to measure

### Frontend

1. Run `npm run tauri dev`.
2. Open the webview inspector.
3. In the console, watch the `[pawchive:perf]` logs.
4. For scrolling, start a Performance recording, scroll through several pages,
   then inspect long tasks and layout counts.
5. For memory, take a heap snapshot before and after loading several pages and
   starting playback.

### Backend

1. Run `PAWCHIVE_LOG=debug npm run tauri dev`.
2. Check the startup log for the data directory and version.
3. Watch for retries, 429 handling and request errors.
4. The API cache is bounded (512 entries, 64 MB by default) and uses short
   TTLs (45–300 seconds) depending on the endpoint.

### Cloud playback startup

The player streams the first bytes immediately. MEGA and HTTP range sources
start fetching later ranges after delivering 512 KiB. Proton Drive reads the
first encrypted block on its own, then groups the remaining requested blocks.
The server shares the first decrypted block between probes and playback
for the same pinned revision. It retains one block of up to 4 MiB for
15 seconds in memory. Failed reads can retry. The player skips plaintext
cache lookups for Proton and requests automatic buffering while playing.
Post details defer uncached video dimension checks during playback and
resume them on pause. Previously measured dimensions stay visible.

For a cold start, record time from Play to the first displayed frame, then
count stalls in the first minute. Repeat with an active download and after
seeking. Compare the same original file and bitrate on each device.

In a local simulation, five alternating runs of the HTTP proxy before and
after this change took a median 411 ms and 212 ms respectively to deliver
the first 512 KiB. The simulated origin served a 48 MiB file with a 50 ms
delay per request and shared one 32 KiB write every 8 ms across requests.
These timings exclude provider resolution, decryption and video decoding.

With the same network simulation and a generated 36 MiB 1080p H.264 MP4
with metadata at the front, the median time to run FFmpeg through one
decoded frame fell from 171 ms to 152 ms over five alternating runs per
version. This includes launching FFmpeg. The system webview and live cloud
providers can have different startup costs.

### Media fetching checks

- On a large post, inspect metadata requests while scrolling. Rows within
  240 CSS pixels of the viewport can probe metadata. Up to four rows run
  concurrently on desktop and two on mobile. Leaving the area cancels work.
  Downloaded media uses local metadata. The image viewer delegates uncached
  image loading to the webview and shows byte progress during cache fills.
- With Cache viewed media enabled, play an eligible file smaller than the
  cache limit. Verify playback produces a complete cache entry and ending
  playback sends no extra GET. Seeking over a gap should leave no cache
  entry unless the missing bytes arrive during the same session.
- Seek while a provider is slow. Disconnecting drops the old request and
  aborts outstanding prefetch tasks. HTTP and MEGA requests starting at a
  nonzero offset use 2 MiB chunks. At 4 seconds of contiguous playback
  ahead, the controller caps parallel fetches at two. At 20 seconds or
  while paused it uses one. These limits apply to new work.
- For servers ignoring Range, the loopback server keeps one sequential
  response and up to 2 MiB of recent data for 15 seconds between reads.
  Check that nearby probes reuse it. A large backwards seek outside that
  window can still require another full response from the beginning.

### Media Range support

The file host supports byte ranges. Verify a media URL with:

```bash
curl -s -D - -o /dev/null -H "Range: bytes=0-1023" \
  "https://file.pawchive.pw/data/<path>"
```

A `206 Partial Content` response with `Content-Range` confirms seeking support.
The player relies on the system webview's media engine for the actual request.

## Release checklist

- [ ] Startup does not wait for the creator index.
- [ ] Scrolling Discover/Creators keeps the DOM bounded.
- [ ] Search debounce works and stale requests are cancelled.
- [ ] Thumbnails are lazy and cached across navigation.
- [ ] Loading 20+ posts does not grow memory without bound.
- [ ] Audio keeps playing while navigating between pages.
- [ ] Video expands/fullscreen without restarting playback.
- [ ] Resume position is restored after reopening a media file.
- [ ] Unsupported codecs show a useful error, not a silent failure.
- [ ] `cargo clippy --workspace --all-targets -- -D warnings` and the frontend
      quality suite pass.

## Caching and reuse

- Post detail keeps the fast pass: `get_post` returns immediately, then
  `resolve_post_attachments` enriches attachment metadata. Resolved attachments
  seed the ten-minute `PostMediaCache`; `get_post_summary` with
  `resolveDriveInfo` and `resolve_post_attachments` with the post key both use
  the same cache. Playing from a card therefore does not resolve the same post
  again when detail opens.
- Queueing a download keeps the provider metadata it just resolved. The worker
  reuses it when it is under 60 seconds old; a queued item that waits longer, or
  a retry, resolves again so an expiring provider token is not reused.
- Downloads, media cache and transcode share `src-tauri/src/infra/transfer.rs`:
  one copy loop owns cancellation, the 60-second idle read timeout, write
  errors, the byte cap and progress throttling. Callers only own file naming,
  temporary-file cleanup and short-body policy.

## Known trade-offs

- Virtualized grids use fixed row heights so the scrollbar is stable. Cards use
  line clamps; unusually long titles are truncated rather than expanding a row.
- The creator directory uses a SQLite index. Startup refreshes an empty or
  undated index, or one at least 24 hours old. Users can also refresh it
  manually. Post search still queries the archive.
- The in-memory API cache can expire or evict entries during a session.
  A restart clears it. The SQLite index and disk media cache persist.
- The disk media cache defaults to 512 MB. Active views, live file reads
  and newly issued links can temporarily keep it over budget. After an
  overrun, releasing a view triggers a delayed check of the current limit.

## Library and gallery checks

- Delay artwork responses and start a playlist. Local path validation still
  runs before playback. Cover backfill groups up to eight posts per list,
  runs two lookups at a time across lists and batches durable URLs in SQLite.
- Open a 300-image provider folder and scroll to the end. Known images skip
  per-file probes during enrichment. Preview failures fall back to a loopback
  URL and a failed loopback image gets one refresh. Leave the post during
  enrichment and verify that a concurrent player request can finish.
- Keep Downloads visible for a minute. Progress events update rows and a
  15-second timer checks active rows only. Check full history after a missed
  completion, a folder change and returning to the app. Migration 0008 adds
  partial indexes for active transfers and completed downloads by post.
- With a long player queue, position changes should cause zero queue encodings.
  Move to the next track and verify that saved history starts at that track.
