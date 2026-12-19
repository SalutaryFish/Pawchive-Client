# Changelog

All notable changes to Pawchive Client are documented here. The format is
based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the
project follows [Semantic Versioning](https://semver.org/).

## Unreleased

### Fixed

- Load thumbnails of downloaded images shown in a sheet or dialog. Their
  visibility was measured against the page's scroll area, so they never
  loaded.
- Keep image viewer zoom, pan and pinch smooth. Transforms are applied once
  per frame outside React, and the blurred backdrop and blurred buttons no
  longer repaint while the image moves.
- Browse every completed downloaded image from the Downloads list in the
  viewer, in the current filter and sort order, instead of only the image
  that was opened.

- Keep the Downloads page responsive during parallel downloads. Progress
  events are applied together about four times a second instead of
  re-sorting the whole list on every event, and list rows no longer look up
  a local file URL for every image as they render.
- Scroll smoothly through downloaded photos. Downloaded images now show a
  small copy made in a background worker at the size they are displayed,
  instead of decoding the full file for every thumbnail. Webviews without
  OffscreenCanvas (iOS before 16.4) keep the previous behavior, and the app
  stops making small copies if the first few attempts all fail.
- Keep offline library search typing responsive and stop its rows from
  re-rendering on every library update.

### Added

- Downloads opens to a Library grouped by creator. Each creator shows storage
  used and a preview, then their downloads grouped by post with thumbnail
  grids, an All media grid, filters for images, videos, audio, zips and
  files, Play all for a post's video and audio, and deleting a whole post or
  creator. The image viewer continues from one post into the next and shows
  the post title. Active, failed and queued items move to the Transfers tab.
- Open downloaded zip and cbz files. Extract them into a folder beside the
  archive and browse their images, videos and files in Pawchive, or turn on
  Extract zip files after download in Settings. Deleting the download also
  removes the extracted folder.
- Keep the image viewer's name, counter, comic mode and close controls at
  the bottom of the screen on phones, within reach of a thumb, with larger
  touch targets.
- Swipe between images in the viewer with the image following the finger,
  drag with the mouse, or use a two-finger horizontal trackpad swipe. Pinch
  zoom stays anchored under the fingers, and the mouse can drag a zoomed
  image.

- Ignore duplicate errors while refreshing cloud playback, restart playback
  with a fresh source on Retry and reuse overlapping video index reads on iOS.

### Changed

- Browse all matching images in sort order without leaving the offline
  image viewer when No grouping is selected.

- Start playlist playback while missing covers load in the background. Load
  provider images near the viewport and cancel unused post lookups.
- Speed up post lookups in large download libraries, check active transfers
  separately and skip queue serialization during playback updates.

- Load attachment details near the viewport, use downloaded files for metadata,
  and let the webview stream uncached images directly.
- Stop abandoned media requests on seek, adapt read-ahead to the player buffer,
  and reuse recent bytes from providers that ignore range requests.
- When Cache viewed media is on, save complete audio and video from playback
  without downloading the file again when playback ends.

## 1.1.0 - 2026-12-17

### Added

- Show or hide the New posts and Updated badges on favorite creator cards in Settings → Layout.

- On mobile, offer Open in VLC instead of Retry for unsupported media. Disable it in Settings → Player → Show VLC button.
- Prefetch the next media ranges while the current one plays, with a bounded
  read-ahead buffer that uses smaller limits on mobile.
- Decrypt Proton Drive blocks concurrently by grouping block reads, and tune
  remote stream concurrency to the measured bandwidth and playback bitrate.
- Prioritize active playback over background downloads, cache fills and
  thumbnails.
- Optionally reopen the desktop app for the next scheduled download after a normal quit.
- Check visible favorites for new posts when the archive update time changes.
- Group offline files by post or creator, show a flat list, filter by media type and sort downloads.
- Pause transfers, prioritize queued files and choose one to four simultaneous downloads in Settings.
- Resume verified HTTP prefixes after pauses, connection failures and restarts.
- Set the keyboard and default media seek interval in Settings → Player.
- Export version 2 settings backups and import version 1 with a 10-second skip interval.
- Sort search results across loaded pages and scan beyond empty filtered pages.
- Opt into library backups in Settings. Merge playlists, resume positions,
  paused schedules and completed download records without replacing local
  library entries. Copy media files separately.

### Fixed

- Request media data when playback starts and reuse the first Proton Drive
  block across overlapping player requests to avoid duplicate downloads.

- Refresh cloud streams after a mobile decode error before offering an external player. Keep Retry available for protected iOS streams.

- Detect unsupported MKV files on iOS before starting a long playback attempt.

- Stop the Android download service on timeout and return expired iOS background tasks. Resume background support for pending transfers when the app reopens.
- Update the OpenPGP dependencies used by Proton Drive to address three RustSec advisories.
- Give cloud playback priority over background video dimension checks and
  later parts of the file while the first bytes arrive.
- Keep playback and conversion aligned when a cloud provider returns a
  wider byte range than requested.
- Limit Google Drive download confirmation forms to Drive hosts and respect
  cookie scope on subsequent requests.
- Remove the “loaded results” suffix from the post sort options.
- Stream and transcode large Google Drive files in bounded ranges so the
  provider's quota page no longer replaces the media or drops playback into a
  whole-file request.
- Report when Google Drive has temporarily exceeded a file's download quota
  instead of showing that the media source returned HTML.
- Load profiles, linked creators and posts with numeric archive identifiers.
- Keep cancelled downloads out of Retry failed.

- Show fully archived Kemono posts as imported and keep their media available
  in feeds and post details.
- Retry cache pruning automatically after closing protected media.
- Check overdue schedules immediately when returning to Pawchive.
- Use the correct local time in backup filenames with long timezone names.
- Retry a temporary scheduled scan failure once after 15 minutes. Never
  automatically repeat a possibly partial download queue.
- Use the added date for search ordering when a post has no publication date.
- Recognize GoFile files that only expose a direct link.
- Load inline images through the media server so DNS and redirect checks
  apply. Unavailable images retain their alternative text.
- Keep long Unicode download filenames within filesystem limits.
- Read MEGA image dimensions from a limited decrypted range.
- Explain how to retry a failed scheduled download and check for partially
  queued files.
- Distinguish omitted and empty backup collections. Clearing a local
  collection from an empty backup requires explicit opt-in.
- Load secondary screens on demand to reduce the initial JavaScript bundle.
- Refresh the creator and post link when adding the same file from a
  different post.
- Stop stalled FFmpeg discovery and metadata probes on timeout or
  cancellation.
- Show an informational message when a playlist queues no downloads.
- Show an active filter when ASMR is explicitly turned off for a creator.
- Announce notifications and errors to screen readers.
- Clean up partial files in the original download folder after a settings
  change.
- Restart a single track when pressing Previous near the beginning.
- Reject invalid playlist links that could open a different playlist.
- Reject empty MEGA and Proton files before reporting a successful download.
- Allow pinch zoom on mobile webviews that support it.
- Release video metadata probes when leaving a post and skip unavailable
  media.
- Reveal image and queue actions when keyboard focus enters the row.
- Adjust future scheduled downloads to local time after a timezone change
  while preserving overdue runs.
- Keep Google Drive, Dropbox and MEGA folder links when a listing request
  fails.
- Clear unused cached media without restarting. Paused playback, open
  images and active reads stay protected and count toward the cache limit.
- Keep cache cleanup from removing a newly registered playback or transcode
  file.
- Restore keyboard focus to the opener after closing a dialog with an auto-
  focused field.
- Let keyboard users activate playlist controls without opening the playlist.
- Keep a slow-loading post from interrupting a newer Play selection.
- Fall back to the remote preview when a local image can no longer be opened.
- Share playback progress between Android downloads and the corresponding
  posts.
- Return to Play after a browser denies autoplay and ignore obsolete playback
  failures.
- Prevent delayed resume reads from undoing a seek or a newer saved position.
- Apply seeks during a track change to the incoming track.
- Resume from the playback position when switching from HLS to a direct file.
- Show when filtered search results need a manual next-page request.
- Clarify that archive search sorts posts within each page.
- Verify Android release APKs against the configured signing certificate
  before upload.
- Wait for active downloads to finish cleanup before retrying, clearing or
  reusing a destination.
- Show a retryable error when the update page cannot open.
- Select exactly 30 or 90 local calendar days in creator download presets.
- Time out stalled update checks after 30 seconds so a new check can start.
- Let focused controls use Space without toggling playback.
- Keep Escape, Android Back and keyboard focus in the top dialog, including
  prompts over the image viewer.
- Keep schedules running in memory when saving fails, warn about unsaved
  changes and isolate malformed schedule times.
- Keep daily and weekly downloads at the selected local time after a daylight
  saving gap.
- Count duplicate feed entries toward the scan limit so repeated pages cannot
  keep a creator download running indefinitely.
- Check embedded images for private hosts, embedded credentials and unsafe
  ports.
- Reject partial and empty media before caching or converting it, and ignore
  empty cache entries.
- Pause the old track during queue switches and ignore its late media events.
- Reject settings exports over 5 MiB before replacing a usable backup.
- Report failed password saves and removals so they can be retried.
- Keep the previous backup, account or password file if replacing it fails.
- Downloads no longer emit completion events or count as completed when the
  final database update fails or the record is no longer active.

- Account login and logout now keep the in-memory session consistent when the
  saved session cannot be written or removed, preventing an old account from
  returning after a failed logout.

- Updated the JSON parser to address denial-of-service and raw-value validation
  advisories when processing untrusted responses.

### Performance

- Speed up thumbnail and completed download lookups in large libraries.
- Enforce the 512-entry provider cache limit after loading Nextcloud folders.
- Resolved post attachments are reused after starting playback from a card, so
  opening the same post no longer resolves its provider links a second time.
- Provider downloads reuse the metadata resolved while queueing when it is
  still fresh, so the initial transfer does not resolve the same link twice.

## 1.0.9 - 2026-12-05

### Added

- Settings can be exported to a JSON backup and restored from one. The backup
  can include every saved per-creator filter and every locally starred
  creator, so both survive a reinstall or move to another device. Backups
  never contain provider passwords, account sessions or the download folder.
  Importing keeps the current device's download folder, and turning off an
  import option leaves that part of the device untouched.
- Playlists can be renamed directly from the playlist page's edit mode.
- Settings now includes **Fetch cloud drive info**. It can resolve provider
  file types for every feed (General) or only on creator pages, so post cards
  show the real audio/video type without opening each post.
- Creator filters can override **Cloud drive info** for one creator with Use
  main setting, On or Off.
- **Post media** in Creator filters now defaults to **Use main setting**.
  Choosing a media filter stores an explicit per-creator override.
- **Hide unavailable posts** follows the main Settings toggle in Creator
  filters until it is changed for that creator.
- Settings now includes **Show filtered posts**. It can keep posts removed by
  content filters visible as grayed-out cards for every feed (General) or only
  on creator pages. Creator filters can override it with Use main setting, On
  or Off.

### Changed

- **Fetch cloud drive info** now sits directly under **Post media** in the main
  Settings.

- The per-creator ASMR toggle was removed from Creator filters. ASMR
  auto-detection remains in the main Settings.
- Cloud-drive metadata now resolves per visible card instead of holding the
  whole feed. Known posts render immediately and pending posts update as their
  provider metadata arrives.
- When Show filtered posts is enabled, general feeds, Popular and Search keep
  matching posts in the page with a grayed card instead of removing them.
  Blocked creators are always removed.

### Fixed

- Audio only now requires a confirmed audio attachment. Unresolved cloud-drive
  links are no longer treated as audio posts, and pending posts appear as soon
  as their resolved metadata confirms audio.
- Opening a post whose cloud metadata was already resolved reuses the cached
  attachment list instead of resolving the provider links again.
- Creator feeds no longer apply the global media or unavailable filter before
  the creator filter runs, so an explicit per-creator override can restore
  posts the main setting would hide.
- Unimported posts keep cloud-drive, direct and Pawchive image attachments
  usable. Only Pawchive non-image files are dimmed and disabled.

- A startup settings read failure can no longer be followed by a save that
  overwrites the real settings with defaults, and a failed settings save now
  restores the per-creator filters it briefly rewrote.
- Downloads now reject truncated `206` ranges, empty bodies and provider HTML
  error pages instead of marking them completed. Cancelling a queued download
  no longer removes the retry's cancellation token, and re-adding a downloaded
  playlist no longer creates duplicate files.
- Download path repair only relocates completed records and never repoints a
  record at a file already owned by another download.
- Transcodes write to a unique temporary file and are only published after
  ffmpeg succeeds; cache pruning and clearing skip active media and temp files.
- The loopback media server now tells the frontend when it rebinds, so cached
  local thumbnail URLs are refreshed after a mobile resume.
- Provider folder walks respect size, depth, file and request limits; GoFile no
  longer drops pending sibling folders at the depth limit, and MEGA retries a
  busy folder request.
- Loopback response headers reject control characters from provider metadata,
  and API body reads are cancellable and size-capped.
- The service filter now lists every known service instead of only Patreon and
  Fanbox, and creator media filters handle pending cloud media consistently.
- The player retry button is no longer covered by the controls overlay, late
  media events cannot advance the new item, and unmuting from zero restores an
  audible volume.
- Blocked creators no longer leave scheduled downloads retrying forever, and
  downloading an already-downloaded playlist skips existing files.
- The account session file is created with owner-only permissions from the
  start.

- Downloaded and provider media no longer fail after the app sits in the
  background for a while on mobile. iOS can invalidate the app's sockets
  during a long suspension while keeping the process alive, which left the
  loopback media server dead until Pawchive was restarted. On resume the app
  now checks the media server and rebinds it on a fresh port automatically.

- Local, cached and provider media could fail with "This media could not be
  played" right after reopening or resuming the app, and kept failing until a
  second restart. The loopback media server stopped accepting new connections
  for the rest of the process after one transient accept error (a connection
  aborted during a suspend, a short file-descriptor burst). It now backs off
  briefly and keeps listening, and clients that connect without finishing a
  request are closed after 20 seconds instead of pinning a connection slot.
- A downloaded file that fails to start once after reopening or resuming now
  reloads automatically from a freshly minted local URL before any error is
  shown, and media errors that arrive while an item is still loading are
  ignored instead of failing it.
- Saved media paths recorded under a previous app-container location resolve
  through the download-root relocation fallback again, so downloaded files
  keep playing after the container moves.

- Cancelling a download now stops it even while provider metadata is still
  resolving. Previously the worker finished as a zombie, re-created the file
  and flipped the record back to "completed" (or corrupted a retried download
  writing to the same path).
- A download interrupted by quitting the app no longer leaves a truncated file
  under the real name. Startup now removes the partial files of interrupted
  downloads so "skip existing" cannot treat them as finished.
- A download whose connection ends before the full file arrives now fails and
  removes the partial instead of marking a truncated file "completed".
- Cancelling a download no longer counts as a failure in the completion
  notification.
- GoFile and Google Drive folder metadata requests no longer hang forever when
  the provider accepts the connection but stalls while sending the response
  body. A stalled read now times out after 30 seconds and trips GoFile's
  temporary back-off, instead of blocking every GoFile attachment behind the
  shared resolver.
- Playing the item that is already playing no longer reloads and restarts it;
  the queue keeps its position and playback continues seamlessly.
- When transcoded media also fails to play, the player now shows an error with
  a retry instead of an endless loading spinner, and the transcode fallback
  keeps the playback position like the other fallbacks.
- The player store no longer writes its persisted queue to localStorage on
  every playback tick; identical snapshots are skipped.
- The Popular feed now applies "Hide unavailable posts" consistently with the
  Recent feed: previews with a playable direct link stay visible and imported
  over-limit posts are hidden.
- Creator search suggestions now respect the selected service, and blocked
  creators are excluded from the creators page count and pagination.
- Search and directory pages no longer count blocked creators in their result
  totals.
- Media error logs from the loopback server no longer contain the full
  provider URL, which can include an expiring signature.
- Remembered provider passwords are written through a temp file created with
  owner-only permissions instead of being chmodded after the fact.
- A provider-declared absurd file size no longer breaks loopback range
  responses; declared sizes above 1 TiB are rejected at resolve time.
- The media cache no longer deletes a running transcode's source file when
  pruning its size budget, and mid-stream cache errors clean their temp files
  immediately instead of waiting for the next startup.
- After an iOS app container move, download records repair to the creator
  subfolder file instead of an unrelated flat file with the same name.
- `#/playlist/0` now opens the playlist page instead of silently falling back
  to the home page.
- Account sign-in accepts the same multibyte username and password lengths the
  input fields allow, instead of rejecting them with a misleading error.
- Long browsing sessions no longer accumulate every registered media stream in
  the loopback server; the registry is capped and evicts oldest entries first.
- GoFile link resolution no longer holds the shared resolver state while
  fetching credentials or folder contents, so one slow response cannot queue
  every other GoFile attachment in the app.
- Post cards now mark posts that contain Dropbox, MEGA or other cloud-drive
  links with a cloud-drive badge. Provider metadata is fetched only when the
  post is opened, so browsing cards no longer contacts cloud providers.
- MEGA folder links whose node keys are stored under more than one share
  handle now expand into their files. Previously folders such as the Belle x
  Remielle post returned an empty "MEGA folder" attachment.
- The app now starts on Linux after the Tauri 2.13 upgrade. A startup resume
  event can no longer run before the application state is registered, which
  previously closed Pawchive immediately on launch.

## 1.0.8 - 2026-11-29

This release adds Nextcloud public-share playback and downloads, Dropbox
folder expansion, playlist editing, and a complete creator download flow with
daily or weekly schedules. Downloads can keep running in the background on
mobile, and creator pages can sort oldest first with full 50-post windows. It
also adds system-ffmpeg remuxing and hardware transcoding, and fixes provider
media detection, transient playback failures, oversized blank gaps in post
text, and several creator download and mobile layout problems.

### Added

- Nextcloud public share links now play and download. File and folder shares,
  password-protected shares and installations under a subdirectory are
  supported through the public WebDAV endpoints, with folders walked
  recursively. The existing password prompt remembers Nextcloud share
  passwords.
- Playlists have an Edit mode for reordering items with up/down controls and
  removing media without leaving the playlist. Order is saved in SQLite and
  survives restarts.
- Dropbox shared folder links (`/scl/fo/...`) are detected in post text and
  expanded into their individual file attachments, so folder media appears in
  the post viewer, player, downloads and creator scans.
- A **Download from creator** flow on Downloads and the creator profile. It
  scans a creator's posts with a date range, maximum post count, blacklist
  words, media-type filters and a preview list, then queues the selected posts.
- Downloads now shows active, completed, failed and library totals, with
  search, status, media-type and sort filters.
- Creator batch downloads skip existing files and locked or preview-only
  attachments by default, and report skipped, locked and failed counts.
- Batch downloads from a creator are saved in a folder named after the
  creator. Retries and mobile path repair keep the same folder.
- Favorite creators appear first in the creator download picker.
- Creator downloads can be scheduled daily or weekly. Schedules check for new
  files while Pawchive is open and are managed from a compact Schedules button
  beside Choose creator.
- Each schedule has a settings button for its time, day, media types, maximum
  posts, blacklist words, unavailable posts and skip-existing behavior.
- Downloads no longer uses the large creator banner or colored stat cards.
  Choose creator sits next to Open folder, with a compact status line and
  search/status/media/sort filters.
- Posts with completed downloads use the local files for their images and
  playback, and skip provider metadata resolution for downloaded attachments.
  Download post also skips files that are already saved.
- The creator download scan has a Rescan button beside the Matching posts
  heading.
- Creator pages can sort posts Newest first or Oldest first. Oldest loads full
  50-post windows from the end of the feed and pages backwards, so the order
  covers the whole feed.
- Mobile downloads keep running while the app is backgrounded. Android uses a
  foreground service; iOS uses the background execution window that the system
  grants.
- Mobile settings can turn background downloading off and enable a system
  notification when the last queued download finishes.

### Fixed

- The Oldest creator sort no longer opens on an empty tab when the oldest
  posts are hidden by the unavailable-post filter. The first page skips fully
  filtered windows, and Load next page stays available when another page can
  be loaded.
- Post cards no longer show a play button or video badge for a cloud-provider
  link until its real media type is resolved. A Proton Drive image, for
  example, stays an image instead of looking playable.
- Posts with runs of empty paragraphs or spacer `<div><br></div>` blocks no
  longer render a large blank area before their text and attachments.
- The Discover Popular feed now applies the post media filter. Files and
  pictures ignores cover images and hides text-only posts; Files only uses the
  real attachment kinds instead of hiding the whole feed.
- Playing a direct or cloud-hosted file now retries the source once through
  the loopback proxy or a fresh provider resolve before reporting a codec
  error. The message no longer claims a codec problem when the file may simply
  be temporarily unavailable.
- Nextcloud folder posts now expand with one WebDAV listing instead of a
  separate metadata request per file, and playback uses that listing instead
  of a one-byte probe. Large share folders open and start faster.
- Desktop playback conversion now remuxes compatible MKV/AVI streams into MP4
  before re-encoding, keeps HEVC copyable on Apple platforms, preserves H.264
  video while converting only incompatible audio, and prefers VideoToolbox,
  NVENC, QSV or AMF for H.264 transcodes. It uses the existing system ffmpeg;
  no decoder or codec library is bundled. The setting is now labelled
  **Convert unsupported media**.
- GoFile shares with nested folders or more than 100 entries now walk every
  subfolder and page, so their media appears as individual attachments instead
  of one unavailable `gofile-...` row. Google Drive folder walks also go eight
  levels deep instead of three.
- Playlist items use the same green completed check as Downloads. The check
  only appears when the recorded file still exists, is a regular file, and is
  not empty, so deleted or stale downloads no longer look offline.
- The playlist header no longer has a separate Queue all button. Play all is
  the single action that queues the playlist and starts playback.
- Creator pages keep the selected Newest/Oldest post sort after opening a post
  and going back, or after leaving and reopening the creator.
- Hide source tags now also hides service badges in the creator download
  picker, schedules and download rows, and the Service row on creator and
  post details.
- Creator batches resolve provider metadata before the media-type filter, so
  MEGA, Proton and cloud-drive files with unknown extensions are no longer
  skipped as other files.
- Oldest creator sorting now returns full 50-post windows, so a filtered tail
  page no longer leaves the tab on No visible posts and older posts continue
  to load.
- Creator download scans resolve MEGA, Proton and cloud-drive metadata before
  applying media-type filters, so folder and provider-only links match the
  selected types.
- Mobile Downloads places Choose creator and Schedules first and right
  aligned, with the stats below them. Button labels no longer wrap or overlap
  in the creator download footer, and the download button swaps its icon in
  place so its width stays stable while queueing.
- The creator download dialog keeps the selected count in the Matching posts
  header and no longer shows footer status text or picker check marks.
- Creator avatars show initials while loading and no longer stay blank when a
  cached image finishes before its load handler.
- The Downloads header no longer shows the active/completed/failed/saved
  stats strip. Creator date fields sit side by side again, matching the
  maximum-posts and queue-order fields.
- Downloads now has a Retry failed action that requeues every failed or
  cancelled download. The Clear completed button and row status badges were
  removed.
- The creator dialog date fields have extra horizontal room on mobile so the
  bars no longer touch the edges.
- The creator dialog date fields use clipped, shrinkable wrappers on mobile,
  keeping both boxes side by side with a clear gap. Date values are centered
  inside each field.
- The creator download dialog keeps a stable height when the picker is short,
  stacks date inputs on mobile, and no longer allows horizontal dragging.
- The creator download picker defaults to the most popular creators.
- Changing maximum posts is covered by a regression test that keeps the
  selected media types intact.
- Unavailable posts can no longer be selected in the creator download picker,
  avoiding avoidable archive 404 failures. They remain visible and disabled
  unless Skip unavailable posts is enabled.
- Links in post content now open in the system browser on mobile as well as
  desktop.
- Creator download date presets now fill both ends of the range, and All time
  clears both date fields.
- Comic mode now shows a loading spinner and page progress until the next
  prefetched image decodes, instead of a plain black screen.
- Clearing completed or all downloads now removes the list records instead of
  deleting the downloaded media. Partial files from cancelled transfers are
  still cleaned up.
- Reopening Pawchive no longer restores queue items that were already played
  before the current item.
- Creator downloads now skip files that already exist in the creator folder,
  even after the download list was cleared.
- The creator download scan now reads the unfiltered creator feed, so global
  feed filters and the default hide-unavailable setting cannot hide every post.
  Only the dialog's own filters apply.

## 1.0.7 - 2026-11-22

This release adds adaptive Comic mode prefetching and previous-post navigation,
media-cache-aware prefetching, automatic creator-index refresh, wheel and
trackpad image navigation, and player keyboard shortcuts. It also fixes
duplicate attachments, blocked-creator navigation, creator update times, macOS
window dragging and several playback and media-cache edge cases.

### Fixed

- Comic mode prefetching now works with **Cache viewed media** enabled. Upcoming
  images are downloaded into the media cache and open without the thumbnail
  animation.
- Comic mode now has a previous-post action at the first image. Starting from
  an old post can move toward newer posts in the loaded feed instead of only
  going older.
- Comic mode prefetch no longer appends the same post twice when the adjacent
  posts have one image, so the same page cannot appear twice in the viewer.
- Comic mode prefetch now follows the reading direction. It loads older posts
  by default and switches to newer posts after moving backward. Newer posts
  are prepended without resetting the current image or zoom.
- Space and K now toggle playback, M toggles mute and F toggles the player
  between minimized and expanded. Typing and open dialogs still keep their
  keys.
- Post pages no longer open with a large blank area when the stored content
  starts with empty paragraphs.
- The image viewer now retries the full image URL before falling back to the
  thumbnail, so a failed blob decode no longer leaves the low-resolution image
  on screen.
- Opening an image from a download or playlist no longer resets to the
  thumbnail when the row re-renders while the full image is loading.
- The image viewer no longer falls back to the thumbnail when the full-image
  request is rejected, and a late thumbnail error can no longer overwrite a
  loaded full image.
- Opening a downloaded image no longer uses its thumbnail as the viewer source
  while the local file URL is still loading.
- Prefetched comic images now open directly at full resolution instead of
  showing the thumbnail and running the fetch animation again.
- Blocking a creator now asks for confirmation in a small dialog and returns
  to the surrounding feed instead of a post from that creator. Direct links to
  blocked creators return to the feed with a toast instead of a full-page
  blocked notice.
- Creator profile actions now place the filter button after Block and keep the
  action row below the cover art, with the updated time and profile-details
  warning on a right-aligned line underneath.
- Creator cards now show the same last-updated time as the profile. Loading a
  profile refreshes its cached creator-index row and the creator lists, and the
  full creator index refreshes automatically when it is more than a day old.
- The whole top bar is now draggable on macOS, including the top edge and the
  space around the navigation buttons, so the window no longer ignores some
  grabs near the title bar.
- Posts that list the same file in both `file` and `attachments` no longer show
  duplicate attachment cards or count the file twice.
- The image viewer now supports scroll wheel and trackpad navigation. Ctrl/Cmd
  plus wheel or pinch zooms, and a plain wheel pans once the image is zoomed.

## 1.0.6.1 - 2026-11-19

This release makes removed cloud media clear: playback failures explain what
happened, affected attachments show an Unavailable badge and disabled actions,
and file sizes appear again. It also adds per-creator keyword overrides, tag
visibility controls, a post media filter and a hide-play-button option, plus
queue preservation, navigation and playback fixes.

### Added

- Settings options to hide file tags (media type and file count badges),
  source tags (service and ASMR badges), and post preview play buttons.
- A post media filter with `All posts`, `Files and pictures` and `Files only`
  options. The old hide-posts-without-media setting is treated as
  `Files and pictures` for existing installs.
- A per-creator **Override global keywords** option. When enabled, the global
  hidden keywords no longer apply to that creator's posts.
- An image viewer **Comic mode** toggle. When enabled, Next at the last image
  continues into the next visible post's images using the active Discover,
  Search or creator feed order and filters. The mode stays on for the session
  and stops at the end of the loaded feed.
- A dedicated **Comic mode** section in Settings with **Images per post** and
  a **Prefetch images** count from Off to 5. Each creator filter can override
  the image mode.
- **Prefetch images** preloads the chosen number of upcoming images and loads
  the next visible post ahead near the end of a post, so Next is ready. Higher
  values use more network and memory.
- **Auto-enable Comic mode** in Settings and in each creator filter, so comic
  mode can start automatically when opening an image from a feed.
- Creator filters are grouped under **Creator**, **Posts**, **Comic mode** and
  **Keywords** headings.
- Settings now shows **Blocked creators** and **Updates** as full-width
  collapsible cards at the bottom, matching the account and About sections.

### Fixed

- The queue trash button now removes other items but keeps the currently
  playing media and leaves the player and queue panel open.
- Cloud-drive playback failures now explain when a file was removed, expired
  or is no longer available instead of showing a raw provider or API error.
- Removed or expired cloud attachments now show an **Unavailable** badge, are
  grayed out, and disable play, queue, playlist and download actions.
- Attachment file sizes now appear again. The size probe read the empty HEAD
  response body as zero instead of the declared `Content-Length`.
- `Hide source tags` now hides ASMR creator badges as well as service badges.
- Previous/Next post navigation now keeps the original creator, discover,
  search or playlist return target instead of changing the label to
  `Back to post`.
- **Hide unavailable posts** now hides unimported Kemono previews whose only
  media is an archive-relative file path that was never stored and returns
  404. Previews with a direct provider link or a temporary signed URL stay
  visible.
- Playing a single attachment or download now keeps the existing player queue
  instead of replacing it with just that media.
- Replaying the already-playing media no longer restarts it from the beginning.
- Searching a creator's posts no longer marks the creator as ASMR from the
  filtered results, and clearing creator filters returns ASMR to
  auto-detection instead of saving a permanent rejection.
- Hidden keyword and volume edits are saved when leaving Settings before the
  debounce finishes, and a save response no longer overwrites newer typing.
- MEGA media no longer stops after 60 seconds; the idle timeout now applies to
  each read instead of the whole response body.
- The **Play media** button and the post-card quick play control now keep the
  existing player queue instead of replacing it.
- Creator profile tabs are remembered per creator, so returning from the
  Similar Creators tab restores that tab.
- MEGA folder-file links now resolve and stream through the folder-aware MEGA
  resolver, so folder children play instead of failing with `not a MEGA file
  link`. Expired child links refresh through the folder API.
- Switching to a media source that fails now pauses the previous item instead
  of leaving it playing behind the error overlay.
- Provider password prompts now appear above the image viewer instead of
  behind it.
- Active downloads keep the Downloading status instead of briefly flipping
  back to Queued on every progress event.
- Deleting or clearing completed downloads now refreshes playlist Offline
  badges immediately.
- Synced the generated iOS project version with the release version so
  regenerating the Xcode project cannot downgrade the bundle version.
- Android release APKs are now debug-signed and verified in CI before upload,
  so they install instead of failing with a missing certificate.

## 1.0.6 - 2026-11-13

This release adds Proton Drive playback and downloads, password prompts for
protected MEGA and Proton Drive links, faster post loading with per-attachment
progress, and lock badges on protected attachments. It also brings Media
Session controls, browser-style navigation, a post-card play button and player
reliability fixes.

### Added

- Media Session transport controls so lock-screen and headphone play/pause,
  previous/next, stop and 10-second seek actions work with the built-in player.
- Desktop browser-style navigation: mouse back/forward buttons, horizontal
  trackpad swipes and Alt/Cmd back/forward shortcuts.
- A mobile top-bar back button and native touch feedback on tabs and cards.
- A play button on post cards that starts the post's audio/video queue without
  opening the post first.
- Post-detail Previous/Next navigation now follows the active creator filters.
- Auto-detected ASMR creators are remembered so their ASMR tag appears on
  creator cards after the profile has been viewed.
- Proton Drive public-link playback, downloads and transcoding, including
  encrypted range streaming and folder-link expansion into individual files.
- Password prompts for protected MEGA and Proton Drive links, including custom
  passwords. The prompt can remember a password on this device; a rejected
  saved password is cleared and the prompt asks for the new one.
- Android target with the shared mobile shell, bottom tabs, safe-area layout,
  hardware back navigation and ARM64/ARMv7/x86/x86_64 builds.
- Android build helper (`scripts/android.sh`), npm scripts, documentation and
  CI workflow.
- GitHub contribution, code-of-conduct, issue/PR templates, Dependabot and
  release-note configuration.
- Settings toggles are fully clickable and saves are serialized to prevent
  stale responses from overwriting newer changes.

### Changed

- Added `proton-drive-rs` for Proton's SRP/OpenPGP public-link handshake and
  range reads. This raises the Rust minimum to 1.96.
- Added `hmac` and `pbkdf2` for MEGA's local password-protected link
  decryption.
- Post pages now render immediately and resolve external cloud-drive
  attachment metadata in a second pass, with a loading indicator on each
  resolving attachment.
- The launch and loading screens now show only the Pawchive paw mark, with no
  text or spinner; Android also uses the paw for its launcher icon.
- Linux `.deb` and `.rpm` packages now recommend the GStreamer plugin sets used
  for media playback; the AppImage continues to bundle them.
- The Search page no longer repeats the archive search heading and description.
- Mobile defaults use small square cards on both iOS and Android.
- Downloads and folder controls adapt to mobile app-private storage.
- Release artifacts are ignored by Git; the Android Gradle project is tracked.
- Android release builds restrict cleartext traffic to the Tauri asset host and
  the loopback media server.

### Fixed

- Player retries now re-run media resolution instead of only reloading an
  already-empty video element.
- Direct archive and external files fall back through the loopback media proxy
  after network or decode errors, adding Range handling and provider headers.
- Remote media proxying rejects expired login pages, mismatched Content-Range
  windows and truncated upstream responses instead of decoding corrupt bytes.
- Media caching refuses partial provider windows and HTML error responses, so a
  broken cache entry cannot cause repeated playback failures.
- Decode failures now show an actionable message instead of the generic
  "media could not be played" text.
- Retrying after a failed transcode attempt resets the transcode guard so the
  fallback can be tried again.
- Android release builds no longer render a blank WebView by disabling R8
  minification until the keep rules are verified.
- Rapid settings changes no longer roll back or flicker because of out-of-order
  persistence responses.
- Windows finds ffmpeg from `PATH`, Program Files and common install folders,
  and downloaded files avoid reserved DOS device names and trailing dots.

## 1.0.5.1 - 2026-11-09

Internal rebuild release. The app keeps its existing commands, events, routes,
storage keys, UI and user-facing behavior; release artifacts are rebuilt from
the refactored codebase.

### Changed

- Reorganized the frontend into `app/`, `shared/` and vertical feature slices
  for posts, creators, search, media, player, downloads, playlists, settings,
  account and updates.
- Split the backend Tauri command surface from feature services and moved
  infrastructure into SQLite, API, provider, local HTTP, download and transcode
  modules.
- Broke the largest backend modules into focused submodules for models,
  security, MEGA, GoFile, media serving, downloads, SQLite and API endpoints.
- Added characterization and regression tests around query keys, download
  events, media conversions, pagination, search ranking, playback progress,
  transcoding and image-viewer helpers.
- Removed the temporary page/component compatibility shims and wired router
  navigation explicitly during bootstrap.

### Compatibility

- Existing installations keep their settings, playlists, downloads, playback
  progress, blocked creators, account session and update preferences.
- Bundle metadata uses `1.0.6` internally while the release tag is `v1.0.5.1`.

## 1.0.5 - 2026-11-08

This release adds MEGA playback and Google Drive, Dropbox and GoFile media
support, provider folder imports, creator blocking and archive availability
indicators, plus a set of content-filter, thumbnail and media-resolution fixes.

### Added

- MEGA playback, downloads and transcoding through the built-in player, with
  decrypted range streaming and provider labels on attachment cards.
- Google Drive, Dropbox and GoFile link support. Provider files are resolved to
  a loopback stream so playback, downloads and transcoding get normal HTTP
  range support.
- Google Drive and MEGA folder links now expand into their individual files.
  MEGA folder support decrypts child node keys and uses the folder-scoped
  download API.
- Provider labels on attachments: Pawchive, MEGA, Google Drive, Dropbox,
  GoFile and External.
- Creator blocking. Profiles have a Block action, Settings shows every blocked
  creator with an Unblock button, and blocked creators are filtered from
  feeds, search, creator lists, linked accounts, playlists, downloads and the
  player queue.
- Archive import and size-limit indicators on creator and post cards, plus a
  **Hide unavailable posts** content filter.
- Per-creator filter controls can now be reset to the global defaults.

### Changed

- **Hide posts without media** now applies to Recent, Popular and Search as
  well as creator feeds. Empty embeds and arbitrary links no longer count as
  media.
- **Hide unavailable posts** keeps posts that still have playable or
  downloadable non-image media. Deferred files, primary media files and cloud
  links count; images do not.
- The main **Hide posts without media** toggle now updates every creator filter
  and is the default for creators without an override.
- Discover Popular now honors all content filters, not only unavailable posts.

### Fixed

- Archive thumbnail URLs now strip the legacy one-character storage prefix, so
  post cards and attachment grids load the correct thumbnail instead of a
  placeholder.
- Attachment previews fall back to the full image when the archive thumbnail is
  missing.
- GoFile resolution handles guest accounts and its rotating website token.
- MEGA folder files download through the correct folder-scoped API, and MEGA
  child keys and attributes are decrypted correctly.
- Existing downloads and playlists hide content from blocked creators without
  deleting any files.
- Rebuilt the 1.0.5 installers with the unavailable-post fix: a bare `deferred`
  attachment with no stored path or signed URL no longer counts as playable or
  downloadable media. Over-limit posts whose only remaining file is an image
  are now hidden by **Hide unavailable posts**.

## 1.0.4 - 2026-11-04

This release adds creator post search, similar-creator discovery and download
retries, plus a broad reliability and security pass across playback, downloads,
media caching, settings and navigation.

### Added

- Per-creator post search on creator profiles, with a 300 ms debounce and a
  three-character minimum. Searches use the archive's `q` parameter and keep
  pagination intact.
- A **Similar Creators** tab that reads the archive's recommendation page and
  enriches the results with locally indexed creator details.
- Retry for failed or cancelled downloads. Retrying reuses the existing record,
  revalidates the media URL and replaces the partially written file.
- Creator names in both player layouts now open the creator profile and collapse
  the expanded player.
- Delete confirmation for individual downloads.
- Focus trapping, background scroll locking and Escape handling for modals and
  the image viewer.

### Changed

- The creator profile Posts tab now uses a compact uppercase `POSTS` heading
  without the redundant title and description.
- Search and creator-directory filters persist when navigating into a post or
  creator and back.
- Download progress events patch the cached download list instead of refetching
  the whole list several times per second.
- Settings autosaves stay serialized and no longer retry indefinitely after a
  failed save.
- Media requests use a public-only DNS resolver, and cache/transcode jobs are
  cancellable with idle timeouts and size limits.
- Download workers finish their file and database cleanup before delete or
  clear-all operations proceed, and filenames are reserved atomically.
- Download counts now report only attachments that were actually queued.

### Fixed

- Resume position could be applied to the previously loaded item when switching
  tracks quickly; progress is now saved and restored against the item the media
  element actually holds.
- Download cancellation, deletion and clear-all could race a running worker or
  remove files outside the download folder.
- Retried downloads could reuse a partially written or already-taken filename.
- Start-up no longer fails when the configured download folder is unavailable.
- Corrupt settings are backed up before falling back to defaults instead of
  being silently discarded.
- Corrupt persisted player queues no longer crash or restore invalid entries.
- Playlist links with id `0` now resolve instead of falling back to Home.
- Retrying a partial playlist add no longer duplicates items or creates the
  same playlist twice.
- Document entries in playlists now open their post (or start a download)
  instead of doing nothing.
- Changing settings no longer restarts the current media source and loses the
  playback position.
- Player keyboard shortcuts only capture keys while the player is expanded.
- Fullscreen state stays in sync when the window is resized, and the image
  viewer cancels abandoned cache requests.
- Future timestamps are no longer shown as "just now", and `shortNumber` no
  longer renders `1000k`.
- Account and favorite-creator failures now show an inline error with a retry
  action.
- SSRF checks now cover IPv4-mapped and IPv4-compatible IPv6, NAT64, legacy
  numeric IPv4, `localhost` subdomains, metadata hosts, CGNAT and reserved
  ranges; DNS rebinding is blocked by the public-only resolver.
- Network errors no longer leak signed media URLs into toasts or download
  records.
- Abandoned cache and transcode temporary files are removed at start-up and the
  cache size limit is enforced.

## 1.0.3.1 - 2026-11-03

### Added

- Streamed/deferred Patreon video attachments now appear in post lists, search
  results and media filters instead of being counted as thumbnails only.
- The mini player shows the live video frame once playback starts, rather than
  keeping the post artwork over it.
- Clicking the mini player thumbnail expands the player.

### Changed

- Clicking the title in the maximized player now minimizes the player and opens
  the original post, matching the minimized player.

### Fixed

- Deferred video attachments now play and download using the archive's signed
  download URL.
- HLS playback falls back to the direct MP4 URL when the webview cannot play
  `.m3u8` streams.
- Playlist entries keep the real downloadable URL instead of storing the HLS
  playlist.
- Transcoding and caching use the direct media URL and skip `.m3u8` playlists.
- Update checks understand four-part release tags such as `v1.0.3.1`.

## 1.0.3 - 2026-11-02

### Added

- Offline playlist playback with local media serving and range support.
- ASMR auto-detection, creator badges, manual ASMR tagging and automatic
  audio-only filtering.
- Fullscreen buffering indicator for audio and video.
- Per-creator audio-only, hidden-keyword and no-media filters.

### Changed

- Media caching no longer runs during streaming, so playback does not compete
  with a background cache download.
- Downloads and cache/transcode transfers use range requests, HTTP/2 adaptive
  windows, TCP no-delay and buffered disk writes for better throughput.
- Transcoding now starts only for unsupported/decode errors.
- Discover combines Recent, Popular and Creators in one control row.
- Search no longer focuses its input automatically.
- The post header stacks actions below the title on phones.
- The minimized player title opens the original post.

### Fixed

- Pressing play after a pause now force-starts playback even if the UI and
  media element state drifted apart.
- Playback retries automatically when the media reaches `canplay`.
- AI post detection uses context-aware markers to reduce false positives.
- Improved creator filter persistence and clearing.

## 1.0.2 - 2026-11-02

### Changed

- Changed the bundle/application identifier to `pw.pawchive.client`. This is a
  separate app identity from the previous `pw.pawchive.desktop` builds, so
  local data does not carry over.
- The installed application is now named **Pawchive**. The project and
  repository remain Pawchive Client.
- Added an **Automatically check for updates** toggle in Settings. When
  enabled, the app checks the latest GitHub release at startup and links to it;
  downloads and installation stay manual.

## 1.0.1 - 2026-11-02

### Changed

- Renamed the product from Pawchive Desktop to Pawchive Client across the UI,
  documentation, installers and mobile builds. The `pw.pawchive.desktop`
  bundle identifier is unchanged so existing installs keep their data and
  update path.
- GitHub releases now include Android APKs and an unsigned iOS IPA alongside
  the desktop installers.

## 1.0.0 - 2026-11-01

### Added

- Native desktop client for the Pawchive archive with Home, Discover, Search,
  creator profiles, posts, playlists, downloads, settings and optional account
  favorites.
- Built-in audio/video player with queue, resume position, speed, subtitles,
  fullscreen and optional desktop ffmpeg transcoding.
- Image viewer with swipe navigation, pinch-to-zoom and fetch progress.
- Per-tab navigation stacks, scroll restoration, local media caching and
  direct media URL support.
- iOS target with the mobile shell and app-private downloads.
