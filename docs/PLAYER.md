# Player Engine Evaluation

The player is a core feature. This note records why the implementation uses the
platform webview's media engine instead of bundling a native engine.

## Options considered

### Platform webview (selected)

- **How**: a single `<video>` element lives in the app shell and is reused for
  both audio and video. The Rust backend validates the media URL; the webview
  streams it with its native HTTP stack and Range support.
- **Packaging** — The client uses the platform webview. Linux AppImages
  bundle a GStreamer media framework. The Debian and RPM packages recommend
  system plugins. No build bundles FFmpeg or libmpv.
- **Compatibility**: strong for MP4/H.264, WebM, MP3, AAC, FLAC, WAV and, on
  most platforms, OGG/Opus. MKV/AVI support depends on the platform and is not
  advertised as guaranteed.
- **Trade-offs**: codec support is not fully under our control. The app reports
  unsupported containers clearly instead of silently failing.

### libmpv

- **Pros**: very broad container/codec support, hardware decoding, subtitles.
- **Cons**: large native binaries per platform, complex cross-platform
  packaging, GPU/context integration with Tauri, and additional licensing and
  distribution obligations. It would be disproportionate for a lightweight
  browser client.
- **Decision**: not bundled.

### GStreamer

- **Pros**: mature, LGPL, good Linux integration; the AppImage can bundle a
  media framework.
- **Cons**: cross-platform packaging is heavy, Windows/macOS integration needs
  extra plugins and runtime paths, and the webview already covers the common
  formats.
- **Decision**: not bundled as a separate engine. Linux builds still rely on
  the system GStreamer stack (and the AppImage's bundled media framework).

## Desktop conversion fallback

When the user enables **Convert unsupported media**, the backend uses an
installed FFmpeg executable. It uses ffprobe for stream and duration
metadata when available.

- Compatible streams are **remuxed** into MP4 first. H.264 with AAC/MP3 is
  copied without re-encoding; HEVC is copied on Apple platforms and tagged
  `hvc1`. H.264 with Opus/Vorbis/FLAC keeps the video and converts only the
  audio to AAC.
- Audio-only AAC/MP3 is copied; other audio is converted to AAC.
- Unsupported video codecs are converted to H.264/AAC. macOS uses
  VideoToolbox, Windows prefers NVENC/QSV/AMF and falls back to libx264.
  Linux uses libx264.
- A failed remux falls back to a full transcode. A failed hardware encode
  falls back to libx264.
- Outputs are cached as MP4 under the media cache and served through the
  loopback server.

Mobile builds do not ship ffmpeg. They continue to use the codecs provided by
the OS webview; adding codecs there would require bundling a decoder and is
intentionally out of scope for this no-bundle path.

## Open in VLC

On Android and iOS, **Settings → Player → Show VLC button** is on by default.
If the player cannot decode a file, **Open in VLC** replaces **Retry**.
Install VLC separately. Retry remains available for connection failures,
when the setting is off, or if the handoff fails. Progress stays in VLC.

For MKV files, iOS checks the system player's Matroska support before loading
the video. If neither MIME type is supported, it shows the format error
immediately after source resolution. Retry bypasses this check.

Cloud streams get one fresh provider lookup after a decode error. Protected
iOS streams keep Retry because VLC cannot use the background proxy.
Public Pawchive files open directly. Pawchive keeps signed links, provider
credentials and decryption keys private.

- Android can stream through Pawchive while it stays running. For downloads,
  Pawchive grants VLC temporary read access to the selected file.
- On iOS, download cloud files first because the system can suspend Pawchive
  when switching apps. Play the file from Downloads, tap **Open in VLC**,
  then select VLC in the share sheet.

## Provider links

MEGA, Proton Drive, Google Drive, Dropbox, GoFile and Nextcloud share links
are resolved in Rust. The webview receives a loopback URL for a resolved
stream. Playback still depends on provider access and codec support.
Nextcloud supports file and folder shares, `?path=`/`?dir=` subpaths, and
password-protected shares on both the modern
`/public.php/dav/files/<token>` and legacy `/public.php/webdav` endpoints.
Folder listings seed the provider cache, so opening a post and starting
playback do not make a second metadata request for every file in the folder.

## Source recovery

The player follows the ordered policy in
`src/features/player/model/sourceRecovery.ts` when the media element fails.

1. An HLS manifest retries its direct download.
2. If caching routed a direct file through loopback first, retry the validated
   HTTPS URL without returning to the failed proxy.
3. A downloaded loopback source mints a fresh local URL.
4. A provider-backed loopback source resolves again, bypassing the provider cache.
5. A direct HTTPS source tries the loopback proxy if it has not already run.
6. Codec failures trigger conversion when **Convert unsupported media** is enabled.
7. Otherwise the player reports the failure and offers Retry.

The player tries each fallback at most once per item and preserves the
playback position across the switch. While a provider refresh is pending,
duplicate errors from the failed URL are ignored. An explicit Retry skips
the viewed-media cache, requests fresh provider metadata for cloud streams
and starts playback once the replacement source is ready.

Apple players can request several overlapping ranges near the end of a
movie to read its index. The loopback server shares the last 256 KiB of
a remote stream for up to 15 seconds. It keeps one such window in memory
and falls back to the requested range if the larger read fails.

## Consequences

- Playback is streamed; the backend never downloads a whole media file into
  memory.
- Seeking in remote media depends on HTTP Range support. Check for
  `206 Partial Content` and the expected `Content-Range` when testing.
- The player exposes clear buffering and unsupported-codec errors, plus a
  retry action.
- Subtitles are limited to user-selected `.srt`/`.vtt` files, converted to
  WebVTT in Rust and attached as a local blob track.
- Source failures follow the ordered recovery policy above; each fallback is
  tried once per item and the playback position is preserved.
- Expand/collapse, speed, volume, mute, queue and previous/next attachment are
  implemented in the React player. The expanded view places the seek bar and
  controls along the bottom, like the site's Plyr player. Fullscreen uses the
  Tauri window's fullscreen state so it works consistently across webviews.

## Verification

Automated checks cover URL validation, subtitle conversion, player state and
resume-position behavior. Actual decode support is verified manually per
platform using the smoke-test checklist in
[PACKAGING.md](PACKAGING.md). Unsupported files should be opened in a dedicated
media player.

## Picture-in-picture

For supported videos, expand the player and choose Picture-in-picture.
The system controls the native window and its buttons.

Settings → Player → Skip interval sets how far the expanded player’s left
and right arrow keys seek. System seek commands also use this interval
when they supply no offset. The default is 10 seconds.
