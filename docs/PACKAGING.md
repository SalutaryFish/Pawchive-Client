# Packaging

Pawchive Client uses Tauri 2's bundler. The configuration lives in
[`src-tauri/tauri.conf.json`](../src-tauri/tauri.conf.json).

## Build locally

```bash
npm ci
npm run tauri build
```

Desktop bundles for the host platform go to `src-tauri/target/release/bundle/`
by default. With `--target`, look under
`src-tauri/target/<target>/release/bundle/`.
If you set `CARGO_TARGET_DIR`, that directory replaces `src-tauri/target`.

| Platform | Bundles |
| -------- | ------- |
| macOS | `.app`, `.dmg` |
| Windows | NSIS `.exe` and `.msi` installers |
| Linux | `.deb`, `.rpm`, `.AppImage` |

Mobile builds use separate commands. See [Android](ANDROID.md#build) for
APKs and app bundles under `src-tauri/gen/android/app/build/outputs/` and
[iOS](IOS.md#production-build) for device and simulator builds under
`src-tauri/gen/apple/build/`.

The app identifier is `pw.pawchive.client`; the installed product name is
`Pawchive`. The project and repository are called Pawchive Client. The
identifier changed from `pw.pawchive.desktop` in 1.0.2, so older installs are
treated as a separate app and do not share local data.

## Platform prerequisites

### macOS

- Xcode command line tools.
- For distribution: a Developer ID Application certificate and notarisation
  credentials. macOS builds are unsigned by default; add
  `APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD`,
  `APPLE_SIGNING_IDENTITY`, `APPLE_ID`, `APPLE_PASSWORD` and `APPLE_TEAM_ID`
  as repository secrets, then uncomment the matching `APPLE_*` environment
  block in `.github/workflows/release.yml`.
- Universal builds require both Rust targets:

  ```bash
  rustup target add aarch64-apple-darwin x86_64-apple-darwin
  npm run tauri build -- --target universal-apple-darwin
  ```

### Windows

- WebView2 runtime (included with Windows 10/11; the installer can bootstrap it
  on older systems).
- Microsoft C++ Build Tools and the Windows SDK.
- NSIS is downloaded by the Tauri bundler. The configured install mode is
  `both` (the user can choose per-user or per-machine); change it in
  `tauri.conf.json` if a single mode is preferred.
- The current workflow does not configure Windows installer signing.
  Updater signatures are separate from Windows code signing. Pawchive
  checks for release metadata and leaves installation to the user.

### Linux

Install the Tauri build dependencies and runtime media plugins:

```bash
sudo apt-get update
sudo apt-get install -y \
  libwebkit2gtk-4.1-dev librsvg2-dev patchelf \
  build-essential curl wget file libssl-dev libgtk-3-dev libayatana-appindicator3-dev \
  gstreamer1.0-plugins-base gstreamer1.0-plugins-good \
  gstreamer1.0-plugins-bad gstreamer1.0-plugins-ugly \
  gstreamer1.0-libav
```

The AppImage configuration enables `bundleMediaFramework` so playback has a
bundled GStreamer framework. The `.deb` and `.rpm` packages declare the
GStreamer plugin sets as recommended dependencies; install them for full codec
support.

### Android

- JDK 17.
- Android SDK Platform 36, Build-Tools 36.0.0 and NDK `27.0.12077973`.
- Rust Android targets (`aarch64-linux-android`, `armv7-linux-androideabi`,
  `i686-linux-android`, `x86_64-linux-android`).

Build release APKs and an app bundle:

```bash
npm run android:build
npm run android:bundle
```

The generated Gradle project is tracked at `src-tauri/gen/android`. Its build
output, `local.properties`, keystores and signing properties are ignored.
Local release APKs are unsigned. Use a [debug APK](ANDROID.md#build) for
local tests and the [signing workflow](ANDROID.md#signing) for releases.

Android release builds currently set `isMinifyEnabled = false`. The minified
build rendered a blank WebView; re-enable R8 only after verifying a release
build on a device. A release network security config permits cleartext only
for the Tauri asset host and the loopback media server; remote media uses
HTTPS. Debug builds allow LAN cleartext for the Vite dev server.

## Release automation

[`.github/workflows/release.yml`](../.github/workflows/release.yml) builds on a
`v*` tag for macOS (universal), Linux and Windows and attaches the bundles to a
draft GitHub release. The workflow installs platform dependencies, builds the
frontend and invokes `tauri-apps/tauri-action`.

Android builds are checked by
[`.github/workflows/android.yml`](../.github/workflows/android.yml), which
builds unsigned ARM64 and ARMv7 release APKs for relevant pushes to `dev`
and `main`, pull requests and manual runs. It keeps them as CI artifacts.

[`.github/workflows/ios.yml`](../.github/workflows/ios.yml) builds an
unsigned IPA on macOS for the same events and keeps it as the
`pawchive-ios-ipa` artifact for 14 days. Sign it like a release IPA to test a
branch on a device.

[Mobile Release](../.github/workflows/mobile-release.yml) resolves the tag
to a single commit. Its Android job signs both APKs with the persistent key
from the `android-signing` environment and verifies their fingerprints.
Its iOS job builds an unsigned IPA. Both jobs upload to the draft release.
Check [Android signing](ANDROID.md#signing) before tagging.

Required repository permissions: `contents: write`.

Optional secrets for signed macOS builds (then uncomment the `APPLE_*` block
in `.github/workflows/release.yml`):

- `APPLE_CERTIFICATE`
- `APPLE_CERTIFICATE_PASSWORD`
- `APPLE_SIGNING_IDENTITY`
- `APPLE_ID`
- `APPLE_PASSWORD`
- `APPLE_TEAM_ID`

For Windows signing, configure the certificate in the workflow's environment
according to the Tauri code-signing documentation.

## Homebrew cask

The macOS DMG is published through the
[`tplw/homebrew-pawchive`](https://github.com/tplw/homebrew-pawchive) tap.
The source-of-truth cask is kept at
[`packaging/homebrew/Casks/pawchive.rb`](../packaging/homebrew/Casks/pawchive.rb)
and copied to the tap's `Casks/pawchive.rb`.

After each macOS release, update both files:

```ruby
version "X.Y.Z"
sha256 "SHA256_OF_THE_UNIVERSAL_DMG"
```

The download URL uses the version automatically. Validate with:

```bash
brew audit --cask tplw/pawchive/pawchive
brew fetch --cask pawchive
```

## KSign source

The KSign/ESign/AltStore-compatible iOS source is
[`docs/ksign-source.json`](ksign-source.json). It is served from:

```text
https://raw.githubusercontent.com/tplw/Pawchive-Client/main/docs/ksign-source.json
```

After each iOS release, update the app's `versions` entry with:

- `version` and `buildVersion`
- `date` in ISO 8601 UTC
- `downloadURL` pointing at the release's `Pawchive_<version>_ios-unsigned.ipa`
- the exact IPA `size` in bytes
- `minOSVersion`

Add new versions at the top of the `versions` array so existing clients see the
latest build first.

## Versioning

Tags use `vX.Y.Z` or `vX.Y.Z.W` and must match `package.json`. Check the
[release checklist](../AGENTS.md#release-checklist) before tagging.

- Keep the full version in `package.json`, both root entries in
  `package-lock.json`, Rust's `APP_VERSION`, Tauri's `bundle.iOS.bundleVersion`,
  both iOS plists and the generated iOS `project.yml`.
- Use a three-part version in `Cargo.toml`, the app entry in `Cargo.lock`
  and Tauri's top-level `version`. For a fourth segment, the release helper
  adds it to the patch number. For example, `1.0.6.1` maps to `1.0.7`.
- Verify generated iOS metadata separately. Check that desktop asset names
  use the public version before publishing a four-part release.

## Smoke test before publishing

1. Install the generated bundle on a clean machine/account.
2. Launch the app and confirm the first-run creator index completes.
3. Open Home, Discover, Creators, Search, a creator profile and a post.
4. Create a playlist, add an audio/video attachment, queue it and play it.
5. Download a single attachment, a post and a playlist; cancel one and confirm
   the partial file is removed.
6. Play an MP3/MP4, seek, change speed, toggle fullscreen and open the queue.
7. Close and reopen the app; confirm volume/speed, playlists, downloads and
   resume position persist.
8. If testing account login, sign in, sync favorite creators and sign out.
9. Verify unsupported codecs show a clear player error.
10. Confirm no terminal window, updater or unexpected network host appears.
11. On Android, verify the bottom tabs, hardware back, rotation/safe areas and
    downloaded-media playback. Confirm the release APK is signed with the
    production key before publishing.

## Manual release builds

Select a version tag for desktop dispatch. Mobile dispatch accepts an existing
tag such as `v1.0.9` and resolves its commit once for both builds. The tag must
match the package version. Mobile uploads stop if the tag moves or the release
is already published. Publish fixes under a new version.
