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
| Scrolling | DevTools Performance panel while scrolling Discover/Creators | Virtualized grids should keep DOM node counts roughly constant as the list grows. |
| Thumbnail rendering | DevTools Network + Performance | Check lazy loading and inspect cache headers on repeat visits. Caching depends on the host and source. |
| Memory | DevTools Memory → heap snapshot after browsing 20+ posts and playing media | Memory should plateau rather than grow with every page. Media is streamed, not buffered in the backend. |
| Media playback | Play an MP4 and an MP3, seek repeatedly, toggle fullscreen and expand | No long stalls; Range requests return `206`; unsupported containers show a clear error. |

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
