# Security Policy

## Supported versions

Pawchive Client is a local-first desktop and mobile client. Security fixes
are provided for the latest released minor version.

| Version | Supported |
| ------- | --------- |
| 1.0.x   | Yes       |
| < 1.0   | No        |

## Reporting a vulnerability

Please do not open a public issue for a security problem. Report it privately
through the repository's **Security → Report a vulnerability** flow (GitHub
private vulnerability reporting). Include:

- the Pawchive Client version and operating system;
- a description of the issue and its impact;
- reproduction steps or a proof of concept;
- relevant logs with personal data removed.

You can expect an acknowledgement within 72 hours and a status update within
seven days. Please allow a reasonable disclosure window before publishing
details.

## Scope

In scope:

- the Rust/Tauri backend and its Tauri commands;
- the React frontend, desktop shell and mobile shell;
- URL validation, redirect handling, HTML sanitization and media URL checks;
- subtitle file handling and path validation;
- download handling, safe filenames and download-folder containment;
- optional account login, session storage and favorite syncing;
- the Tauri capability configuration, Android/iOS project and Content
  Security Policy;
- packaging and release configuration in this repository.

Out of scope:

- the availability, content or moderation of the Pawchive archive itself;
- vulnerabilities in webview engines, operating systems or upstream
  dependencies without an exploitable impact in this app;
- social engineering or physical access to an unlocked device;
- containers/codecs the system webview cannot decode.

## Security model

### Network access

- The Rust archive API client uses the configured Pawchive endpoints and
  disables automatic redirects. The separate login client checks redirects
  against the archive allowlist (`pawchive.pw`, `img.pawchive.pw` and
  `file.pawchive.pw`).
- The player can use a validated HTTPS media URL directly. Rust also
  resolves provider links and serves local files, cached media and remote
  streams over loopback. The Rust media client accepts public HTTPS
  destinations on port 443, rejects embedded URL credentials, filters DNS
  results and checks redirects. Direct webview loads use the webview's
  network stack.
- The Android release network configuration permits cleartext only for
  `127.0.0.1`, `localhost`, `tauri.localhost` and `ipc.localhost`. Debug
  builds allow LAN access to the development server.
- When **Automatically check for updates** is enabled in Settings, the app
  makes one request to `api.github.com` at startup for the latest Pawchive
  Client release metadata. It does not send account details or automatically
  download anything.
- The backend submits account credentials to Pawchive's HTTPS login
  endpoint. It keeps the session cookie in Rust for account and favorites
  requests. Public browsing does not require a login.
- Password-protected MEGA, Proton Drive and Nextcloud links can require a
  separate password. Remembering a provider password and remembering an
  archive session are independent choices.

### Remote content

- Post bodies, comments, revisions and announcements are sanitized in the Rust
  backend with an allowlist of tags, attributes and URL schemes before they
  reach React. Scripts, event handlers, iframes and `javascript:` URLs are
  removed.
- Sanitized HTML is parsed in an inert template. Inline images are attached
  without remote sources and loaded through the loopback media server after
  Rust validates the request. Unresolvable images keep their alternative text.
  Other API text is rendered as ordinary React text.
- External links are opened through a validated backend command, never by
  navigating the application webview.

### Files and downloads

- Downloads use sanitized names under the configured download folder.
  Transfers write incrementally. Cancellation cleans up partial files.
  Clearing the download list keeps completed media on disk.
- The subtitle picker accepts `.srt` and `.vtt`. Rust checks the extension
  and limits files to 5 MiB. It converts SRT to WebVTT.
- The Settings screen can import and export JSON backups up to 5 MiB.
  Desktop users can select an export path. Mobile exports go to the app's
  Downloads folder. See the [backup contract](docs/architecture/CONTRACTS.md#settings-backup)
  for validation and restore behavior.

### App permissions

The [main window capability](src-tauri/capabilities/default.json) grants
Tauri core defaults, fullscreen controls, window dragging, app exit,
opening URLs and paths, and open and save dialogs. It grants no general
shell or filesystem plugin access. The desktop backend can invoke installed
FFmpeg tools for optional media conversion. Update checks display release
information and leave installation to the user.

## Data stored on disk

The app stores its SQLite database under the operating system's application
data directory:

- macOS: `~/Library/Application Support/pw.pawchive.client`
- Windows: `%APPDATA%\pw.pawchive.client`
- Linux: `~/.local/share/pw.pawchive.client`
- iOS/Android: the app's private application-data directory

The database contains:

- sidebar state, volume, playback speed and download folder (`settings`);
- a local copy of the public creator directory (`creators`);
- locally starred creators (`favorite_creators`);
- local playlists and their media references (`playlists`, `playlist_items`);
- download records and progress (`downloads`);
- last playback position and duration per media file (`playback_progress`).

The webview also stores queue state, per-creator filters and recurring
download schedules locally. The disk media cache is separate from completed
downloads. Desktop downloads use the configured folder. Mobile downloads
use the app's Documents/Downloads folder. See [Android](docs/ANDROID.md#android-behavior)
and [iOS](docs/IOS.md#what-works-on-ios) for access and removal behavior.

Remembered sessions use `account.json`. Remembered provider passwords use
`provider-passwords.json`. Both files are created with owner-only permissions
on Unix. Pawchive does not encrypt these files, its SQLite database or
exported JSON. Use OS account protection and disk encryption. Keep backups
private. They can contain viewing history, creator preferences and media
references. They exclude remembered passwords, account sessions and media
files.

In addition to archive traffic, media requests can contact external providers
and their content servers. Update checks contact GitHub. Exporting a backup
writes a local file.

## Known limitations

- Playback uses the platform webview's media engine. Container and codec
  support varies by platform. Unsupported files are reported in the player.
- The app displays content hosted by a third party. It sanitizes HTML and
  validates URLs, but cannot guarantee that third-party media is safe for every
  codec implementation. Keep the operating system and webview updated.
- The creator index is a public snapshot downloaded from the archive; it is not
  user data and contains no credentials.
- Downloaded files are written with the permissions of the current user. The
  app does not preserve remote permissions or metadata.
- Android release builds currently disable R8/minification because the minified
  build rendered a blank WebView. Re-enable it only after device testing.
- Local Android debug APKs use a debug key. Local release APKs are unsigned.
  See [Android signing](docs/ANDROID.md#signing) before distribution.

## Dependency and release hygiene

- Dependencies are pinned in `package-lock.json` and `src-tauri/Cargo.lock`.
- CI runs formatting, Clippy with warnings denied, Rust tests, TypeScript
  type-checking, ESLint, frontend tests, and a production frontend build. The
  separate Android workflow checks ARM64 and ARMv7 release builds on
  relevant changes.
- Release builds are produced from tagged commits by GitHub Actions. Code
  signing and notarisation credentials, when configured, are supplied through
  GitHub Actions secrets. Android signing uses the `android-signing`
  environment. Never commit signing material.

## Recurring dependency review

Once present on the default branch, the read-only **Dependency audit**
workflow runs on Mondays at 09:23 UTC and supports manual runs. It checks the npm
and Rust lockfiles independently. Moderate or higher npm advisories and
known Rust vulnerabilities fail their respective jobs. Review the full log
for maintenance notices as well. This job is separate from build and release
workflows and never publishes changes.

Run `npm audit --package-lock-only --audit-level=moderate` at the repository
root and `cargo audit` in `src-tauri` with cargo-audit 0.23.0. For a Rust
finding, check `cargo tree --locked --target all -i <crate>@<version>`
and verify compatible fixes through the parent SDK. Keep unresolved
advisories visible. Track changes to Proton Drive, pgp and the Tauri opener
before distributing new builds.

The [temporary Proton SDK patch](src-tauri/vendor/README.md) uses local
SDK sources and an unreleased rPGP revision. Review those upstream projects
manually during dependency checks. A clean lockfile audit only covers known
advisories and cannot verify the changes in the pinned source.
