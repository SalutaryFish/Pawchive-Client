# Pawchive client contracts

Preserve these interfaces during refactors. Coordinate changes across Rust,
TypeScript, persisted data and tests.

## Tauri commands (83)

Settings/system: `get_settings`, `save_settings`, `get_config`,
`check_for_update`, `open_external`, `set_status_bar_hidden`,
`export_settings_bundle`, `parse_settings_bundle`,
`restore_favorite_creators`, `restore_library_backup`.

Creators: `sync_creators`, `get_creator_count`, `get_creator_index_status`,
`list_creators`, `get_creator`, `get_creator_profile`, `get_creator_links`,
`get_creator_announcements`, `get_creator_posts`,
`get_creator_download_posts`, `get_similar_creators`.

Posts/search: `get_recent_posts`, `get_popular_posts`, `get_post_summary`,
`get_post`, `resolve_post_attachments`, `get_post_comments`,
`get_post_revisions`, `search_all`, `cancel_request`.

Favorites: `list_favorite_creators`, `set_favorite_creator`.

Playlists: `list_playlists`, `get_playlist`, `create_playlist`, `rename_playlist`,
`delete_playlist`, `list_playlist_items`, `add_playlist_item`,
`remove_playlist_item`, `reorder_playlist_items`.

Downloads: `pause_download`, `prioritize_download`, `download_concurrency`,
`arm_download_wake`, `start_download`, `download_post`, `download_playlist`,
`download_creator_posts`, `cancel_download`, `delete_download`, `retry_download`,
`clear_completed_downloads`, `clear_all_downloads`, `list_downloads`,
`open_downloads_folder`, `request_notification_permission`, `list_archive`,
`extract_archive`, `auto_extract_archives`.

Account: `login`, `get_account_state`, `logout`, `sync_account_favorites`.

Playback/progress: `save_progress`, `get_progress`, `open_in_vlc`.

`open_in_vlc` takes `url`, nullable `localPath` and `audio`. On mobile it
validates the source and returns unit after launching VLC or presenting the
iOS share sheet. Pawchive pauses its own player and receives no progress
updates from VLC.

Media: `validate_media`, `resolve_media`, `get_media_size`,
`get_image_dimensions`, `get_cached_media_url`, `cache_media`,
`clear_media_cache`, `set_active_media`, `report_media_buffer`, `can_transcode`, `transcode_media`, `local_media_url`,
`read_subtitle`, `set_provider_password`, `forget_provider_password`,
`unlock_provider_link`.

`set_active_media` accepts a snapshot of the mounted player and image viewer
loopback `urls`. Pausing retains a lease. Closing or replacing the source
releases it. The server protects live HTTP file reads independently and
reserves new URLs for up to 30 seconds while the views mount. Automatic
pruning counts these bytes toward the limit and skips protected files.
When the previous pruning pass could not meet its target, releasing a file
triggers a delayed recheck using the current cache limit. Clear still
protects new links and active reads.

`report_media_buffer` accepts a loopback `url` and `seconds` of contiguous
playback ahead. The player reports changes between low, normal and full
buffer levels. Paused playback requests the full-buffer limit.

`get_media_size`, `get_image_dimensions` and `resolve_media` accept an optional
`requestId` for cancellation. `get_image_dimensions` accepts an optional
`localPath` restricted to Downloads. `resolve_media` accepts optional
`cachePlayback` to record eligible streams when Cache viewed media is enabled.
Only a complete set of byte ranges becomes a cache hit. MEGA and Proton
streams stay out of this cache.

`resolve_media` accepts an optional `refresh` boolean. When true it bypasses
the short-lived provider metadata cache for that request. The player uses it
once when a provider stream fails and a cached URL or token may be stale.

`resolve_post_attachments` accepts optional `service`, `creatorId` and `postId`.
When all three are present, a successful enrichment seeds the ten-minute post
media cache so a later `get_post` reuses the resolved attachments. Callers that
omit them keep the previous behavior. Both `resolve_post_attachments` and
`get_post_summary` accept an optional `requestId` for cancellation. Provider
image URLs in the post cache identify the file. The thumbnail component obtains
short-lived loopback URLs when the image approaches the viewport.

Online `list_downloads` accepts `activeOnly` (default false). When true it
returns only queued and downloading rows and skips filesystem checks and
artwork. Offline lists always use the completed-file path. Missing covers
can arrive after `list_downloads` or `list_playlist_items` returns.

Command function names, parameter names, camelCase DTO fields and `AppError`
codes/messages/retryability stay unchanged.

### Settings backup

`export_settings_bundle` accepts `settings`, `creatorFilters`,
and `includeFavorites`. Optional arguments are `includeCreatorFilters`,
`librarySchedules` and `path`. The command returns the written path.
Without a `path` it writes to the current downloads folder, which is how mobile
exports work. Desktop paths must be absolute and cannot contain `..`. Mobile
ignores a supplied path and always uses the app folder. `parse_settings_bundle`
accepts the raw file `contents`, validates them and returns the bundle with the
current device's `downloadDir`. `restore_favorite_creators` replaces the local
`favorite_creators` rows from the bundle and never pushes to the archive
account. Importing still goes through `save_settings` and the frontend filter
helpers.

The JSON envelope is `format: "pawchive-settings"`, `version: 2`, `exportedAt`,
`appVersion`, `settings`, `creatorFilters` keyed by `<service>:<creatorId>`,
and `favorites` as a newest-first list of
`{ service, creatorId, name, publicId, addedAt }`. Backups never contain
provider passwords, the account session, media cache entries or the download
folder path. Reject unknown formats, newer versions and files over 5 MB. The
default limits are 5,000 creator filters, 5,000 favorite creators and 100
keywords per filter. Duplicate favorite creators are rejected. Version 2 adds
`skipSeconds`. The importer fills in 10 seconds for a missing interval in
version 1. After migration, every `AppSettings` field is required. Adding a field to
`AppSettings` requires a bundle version bump and a migration. The optional
`favorites` list keeps older v1 backups compatible.

Exports may include Boolean flags `creatorFiltersIncluded` and
`favoritesIncluded`. An included collection must be present. A false flag
requires an empty collection. For legacy files without flags, restore only
nonempty collections. An explicitly included empty collection may clear local
data only when the user enables its separate, initially off switch.

The optional `library` section is exported only when `librarySchedules`
is supplied, including an empty array. Omission preserves legacy behavior.
The section contains playlist metadata and ordered items, resume positions,
completed download metadata relative to the download root, and schedule
definitions. It excludes actual media, device paths, active transfers,
links with queries or fragments and schedule run state. Review the omitted
entry count before moving devices. The 5 MB cap still applies.

`restore_library_backup` validates the section again. It inserts missing
SQLite entries in one transaction. Existing playlist identities (name and
creation time), progress keys, download URLs and paths win. Copy offline
files first. Only regular files matching relative path and size inside
Downloads are relinked. This is not a content hash check. Schedules merge
separately in localStorage by id and start paused. Use a trusted backup.
Legacy backups and empty library lists never clear local library data.

## Tauri events

- `library://artwork` carries an array of covers for one playlist or downloads.
  Each entry has `playlistId` (null for downloads), string row `ids`, `service`,
  `creatorId`, `postId` and `thumbnailUrl`. Only fill matching rows without covers.
- `download://progress`
- `download://complete`
- `download://error`
- `transcode://progress`
- `media-cache://progress`
- `media-server://rebound`
- `creators://synced`

Event names and payload field names stay unchanged.

## Routes and navigation

- `#/home`
- `#/discover`
- `#/creators` (optional `q`)
- `#/creator/:service/:creatorId`
- `#/post/:service/:creatorId/:postId`
- `#/search` (optional query state)
- `#/playlist/:playlistId`
- `#/downloads` and `#/downloads/:service/:creatorId` (a creator inside the
  Library; `-` stands for downloads without a creator). The creator route
  belongs to the Downloads tab and is pushed onto its stack.
- `#/settings`

Preserve hash parsing/serialization, tab stacks, `previousRoute`, keyed post
remounts, the fixed search route key and scroll restoration.

## Browser storage

- `pawchive-offline-grouping` remembers the last Offline Library grouping on this device (`post`, `creator` or `none`).

- `pawchive-favorite-update:<service>:<id>` stores an archive update timestamp
  for a favorite. A newer timestamp prompts a visible card to check the
  newest page. A newer post earns the New posts badge. Opening the posts tab
  without a search acknowledges the update.
- `pawchive-desktop-download-wake` stores the local opt-in for scheduled
  reopening. It defaults to off and stays out of exported settings.
- Queue entries may include `offlineOnly`. Legacy entries omit it and keep
  their existing recovery policy. Offline entries may refresh the local
  loopback URL but cannot switch to a remote source.

- `localStorage["pawchive-player"]` — persisted queue and current id only.
  Items before the current item are dropped when saving and hydrating.
- `localStorage["pawchive-creator-filter:<service>:<creatorId>"]` — per-creator
  filter overrides. Media and unavailable filters follow the main Settings
  unless `mediaFilterOverride` or `hideUnavailableOverride` is true.
  `showFilteredPosts` overrides the main Show filtered posts mode. Creator
  feeds apply the effective values client-side; the backend skips the global
  media, unavailable and keyword filters for creator pages.
- `localStorage["pawchive-creator-download-schedules"]` — recurring creator
  download schedules. Rows without `scanRetryAt` have no pending retry. An
  enabled schedule can retry a transient scan once, 15 minutes after its
  `scheduledFrom` anchor, before the next regular occurrence. Editing or
  pausing drops the retry. Manual runs and queue failures never add one.
- `sessionStorage["pawchive-creator-tab:<service>:<creatorId>"]` — selected
  creator profile tab.
- `sessionStorage["pawchive-creator-sort:<service>:<creatorId>"]` — selected
  creator post sort (`newest` or `oldest`).
- `sessionStorage["pawchive-scroll-positions"]` — per-route scroll offsets.
- `sessionStorage["pawchive-downloads-view"]` — `library` (default) or
  `transfers` on the Downloads page.

Changing any shape requires an explicit migration.

## DOM and CSS contracts

- `#main-scroll`
- `[data-modal-open="true"]`
- `pawchive:save-progress`, `pawchive:seek`, `pawchive:scroll-top`,
  `pawchive:close-queue`, `pawchive:focus-search` window events.
- `.app-shell`, `.main-scroll`, `.content-row`, `.player-bar`,
  `data-card-size`, `data-tauri-drag-region`.

## Media and persistence contracts

- Provider order: MEGA, Proton Drive, then Google Drive, Dropbox, GoFile and
  Nextcloud, then direct Pawchive URLs.
- Deferred attachments without a path or signed URL are not real media.
- Provider folders expand into individual file attachments. Post detail,
  downloads and creator scans expand folders. Card summaries stay lazy and
  show a cloud-drive marker by default; `fetchDriveInfo` (`general` or
  `creatorOnly`), a per-creator override, or Audio only resolves provider
  metadata for feed cards. General feeds resolve visible cards in the
  background, and creator pages resolve pending posts off the render path, so
  known posts never wait for a provider. `get_post_summary` with
  `resolveDriveInfo` and `resolve_post_attachments` with the post key cache the
  resolved attachment list for ten minutes and `get_post` reuses it instead of
  resolving the same links again. Opening a post or pressing Play resolves the
  real kinds when no cache exists. Dropbox
  expands public `/scl/fo/` folder roots; nested Dropbox folders are skipped.
  GoFile folders are walked recursively with pagination. Nextcloud public
  shares use the modern `/public.php/dav/files/<token>` endpoint and fall back
  to `/public.php/webdav`; folders are walked recursively up to eight levels.
- `has_full: true` marks a post as imported even when its origin is Kemono
  and its preview state is still pending. Kemono posts with a false or
  missing full flag retain preview behavior.
- Unimported posts only disable Pawchive-hosted non-image attachments. Their
  cloud-drive, direct and Pawchive image attachments stay visible and usable.
- When Show filtered posts applies, general feeds, Popular and Search keep
  content-filtered posts in the page with `filteredOut: true`; the card is
  dimmed but still opens. Creator pages apply the same flag from their
  effective creator filter. Blocked creators are removed in every mode.
- Popular feed cards are server-rendered and carry only an attachment count
  and a cover image. When the media filter is not `all`, the backend enriches
  the page with real post summaries before filtering. Files and pictures only
  enriches cards with no attachments; Files only enriches every card.
- Loopback media URLs support HTTP Range, HEAD, ETag and provider headers.
- Cache directory: `app_data/media-cache`; hashed filenames, atomic `.part-*`
  writes, size pruning.
- `list_downloads(offline: true)` returns completed records without remote
  thumbnail lookups. The offline view groups creator and post identifiers,
  looks up creator details in SQLite and uses local images and video frames.
  The offline viewer navigates within the selected group. With no grouping
  it follows all filtered images in sort order, including rows beyond Show more.
  The main Downloads list viewer follows every completed image in the current
  filter and sort order, including rows not yet revealed by scrolling.
- The download gate defaults to one slot. `download_concurrency` reads or
  sets the device-local SQLite key `parallel_downloads` from 1 to 4. Lowering
  it lets existing transfers finish. Priority moves a waiting item to the front.
- `list_archive(id)` and `extract_archive(id)` take a completed `.zip` or
  `.cbz` download and return `{ extracted, folder, entries, totalBytes,
  skipped }`. Each entry has `relativePath`, `name`, `size`, `mediaKind` and
  a nullable extracted `path`. Extraction writes into a hidden staging folder
  and renames it to `<archive name>` (or `<name> (zip)` when a folder of that
  name exists) beside the archive, with a `.pawchive-archive` marker naming
  the archive. Unsafe names, links, encrypted entries, `__MACOSX` and more
  than 20,000 entries or 20 times the archive size (at least 512 MiB, at most
  16 GiB) are refused or skipped. `delete_download` removes the marked folder.
  `auto_extract_archives(enabled?)` reads or sets the device-local SQLite key
  `auto_extract_archives`; when on, finished zip downloads extract in the
  background.
- `pause_download` drains the worker and sets `paused`. Use `retry_download`
  to resume. Bulk retry includes failed items only. For HTTP responses with
  a strong ETag and known length, private `download-parts` files survive a
  pause, interruption or failure. Resume requires an exact suffix and the
  original validator and size. Other transfers restart. Staging and publishing
  can temporarily require space for two copies. Cancel, delete and clear
  discard the relevant staged bytes. Completed files survive a list clear.
- Mobile background downloads: while the download map is non-empty, Android
  runs a `dataSync` foreground service with a quiet notification and iOS holds
  a `UIApplication` background task. Both release their resources on timeout
  and wait for foreground resume before requesting a new window for active
  transfers. See [background downloads](../BACKGROUND_DOWNLOADS.md).
  `backgroundDownloads` and `notifyDownloadsComplete` control this behavior.
  Completion notifications require system notification permission on mobile.
- `open_external` routes through the opener plugin, which uses the system
  browser on mobile and the default URL handler on desktop.
- `Attachment.localPath` is an optional completed local download. Post detail
  fills it from the downloads table; matching attachments skip provider
  resolution and use the local file for images and playback. Post downloads
  skip files that already have a completed record.
- Creator batch downloads scan the unfiltered creator feed so global feed
  filters cannot hide posts, then apply the dialog's own filters and
  media-kind selection.
- Creator batches skip locked, unavailable and preview-only files and
  deduplicate URLs within the batch. When `skipExisting` is enabled, they
  also skip URLs in the downloads table and matching sanitized filenames in
  the creator folder. Blocked creators cannot be queued.
- `get_creator_posts` accepts `sort: "newest" | "oldest"`. Oldest uses offset
  `-1` for the first request, probes the newest-first feed for its last page,
  and returns 50-post pages backwards. The frontend keeps the order and stops at
  offset 0.
- Creator batch downloads save under a sanitized creator-name subfolder.
  Retries keep that folder, and list repair checks the same folder name when
  the mobile app container moves.
- Creator download schedules are stored in localStorage, run while the app is
  open, and are managed from the Schedules button beside Choose creator.
  Each schedule's settings can change its time, media types, limits, keywords
  and skip-existing behavior. The foreground scheduler checks on startup,
  focus, page restoration and visibility changes as well as once a minute.
  Already queued transfers use the native download service. With scheduled
  reopening enabled, `arm_download_wake` receives the earliest enabled due
  time in Unix seconds or null. A normal desktop quit starts a lightweight
  waiting process for that login session. It reopens the app at the due time
  or after the machine resumes. A manual start invalidates the previous timer.
  No startup service is installed. After logout, restart or force quit, open
  Pawchive to catch up. Mobile schedules continue to check on resume.
- Clearing completed or all downloads removes database records; completed
  media files stay on disk. Only partial files from non-completed records are
  removed.
- DB writes stay on `spawn_blocking`; migrations are append-only.
- Pagination remains 50 posts / 60 creators until a deliberate behavior change.
