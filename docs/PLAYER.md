# Player Engine Evaluation

The platform webview remains the default player. macOS, iOS and Android
also bundle an on-demand native player for additional codec support.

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

Mobile builds do not ship FFmpeg as a standalone conversion tool.

## Embedded VLC

On macOS, iOS and Android expand the player and choose **VLC**. If the
webview fails to decode the file, choose **Play with VLC** next to Retry.
No separate app is needed. VLC opens a native player with play, pause and
seek controls. **Done** returns to the paused Pawchive player and saves
the position. Reopen VLC to continue a file the webview cannot decode.

VLC plays one item at a time. Queue navigation, speed adjustment and
picture-in-picture remain in the web player. HLS manifests stay there too.
If a direct file is available after HLS recovery, VLC can play that file.
Windows and Linux retain the web player and optional FFmpeg conversion.

The Rust bridge accepts only tokens registered by the current local media
server. Direct HTTPS files first pass through the existing resolver. The
player keeps the token leased while the native view is open. VLC receives
a loopback URL, with provider credentials and decryption left in Rust.

### Builds and release checks

- macOS uses VLCKit 3.7.3. The Cargo build runs
  `scripts/prepare-vlc.sh` to fetch and verify the VideoLAN archive under
  `src-tauri/target/vlc`. The Tauri macOS bundle embeds the universal
  framework. Debug builds can load the verified local copy.
- CocoaPods installs MobileVLCKit 3.7.5 for iOS. Keep the Podfile entry
  when regenerating the project. Cargo compiles the native bridge against
  the matching device or simulator framework.
- Android uses libvlc-all 3.7.8 from Maven Central, split by target ABI.
- Check the [VLC license](../public/licenses/VLC.txt) and corresponding
  source and relinking arrangements for each distributed package before
  release. Review upstream security updates for each version separately.
- Test local and provider MKV files, audio-only files, seeking, Done,
  failure, rotation, backgrounding and switching queue items on devices.
  Confirm the packaged Mac app loads VLC without the development checkout.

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

A media-element error goes through one ordered policy in
`src/features/player/model/sourceRecovery.ts`:

1. an HLS manifest retries its direct download once;
2. a downloaded loopback source mints a fresh local URL once;
3. a provider-backed loopback source re-resolves with the provider cache
   bypassed once;
4. a direct HTTPS source goes through the loopback proxy once;
5. codec failures transcode when **Convert unsupported media** is enabled;
6. otherwise the player reports the failure and offers Retry.

Each fallback is tried at most once per item, and the current playback position
is preserved across the switch. The hook executes the action; it does not decide
the order.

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
