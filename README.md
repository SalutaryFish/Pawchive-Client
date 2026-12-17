# Pawchive Client

[![CI](https://github.com/tplw/Pawchive-Client/actions/workflows/ci.yml/badge.svg)](https://github.com/tplw/Pawchive-Client/actions/workflows/ci.yml)
[![Android](https://github.com/tplw/Pawchive-Client/actions/workflows/android.yml/badge.svg)](https://github.com/tplw/Pawchive-Client/actions/workflows/android.yml)

A fast, local-first client for [Pawchive](https://pawchive.pw),
built with Rust, Tauri 2, React and TypeScript. Runs on macOS, Windows, Linux,
iOS and Android.

Browse and search creators and posts, play audio and video, organize local
playlists, download media for offline use and optionally sync favorite creators
with a Pawchive account.

## Features

- **Filters and sorting** hidden keywords, media type, AI and unavailable
  posts and blocked creators
- **Built-in player** persistent mini-player, queue, speed control and optional desktop
  ffmpeg transcoding. The expanded player also offers [embedded VLC](docs/PLAYER.md#embedded-vlc) on macOS, iOS and Android.
- **Comic mode** read a post's images, then continue into the next post with
  configurable prefetch
- **Playlists, favorites and sync** editable local playlists, favorite creators
  on Home, and optional Pawchive account sync.
- **Downloads** save posts, playlists, attachments or download everything from a
  creator with weekly schedules
- **Native and private** tab stacks, mobile back and edge-swipe, desktop
  back/forward, HTTPS-only media, sanitized HTML, a strict CSP and a minimal
  Tauri capability set.

## Download

Prebuilt desktop and mobile builds are available on the
[Releases](https://github.com/tplw/Pawchive-Client/releases) page. Android APKs
use the release signing key configured in CI. The iOS IPA is unsigned and must
be signed with your Apple ID/team before installation.

### macOS via Homebrew

```bash
brew trust tplw/pawchive
brew install --cask tplw/pawchive/pawchive
```

Or tap first:

```bash
brew tap tplw/pawchive
brew trust tplw/pawchive
brew install --cask pawchive
```

Homebrew 7 asks you to trust third-party taps before installing from them.

The cask downloads the universal macOS DMG from the latest official release.

### iOS via KSign

KSign, ESign and other AltStore-compatible clients can use the official source:

```text
https://raw.githubusercontent.com/tplw/Pawchive-Client/main/docs/ksign-source.json
```

The source points at the official unsigned IPA. Sign it with your own Apple ID
or certificate before installing. See [docs/IOS.md](docs/IOS.md) for details.

## Technology

| Layer    | Stack |
| -------- | ----- |
| Backend  | Rust, Tauri 2, Tokio, Reqwest, Serde, Rusqlite |
| Frontend | React 19, TypeScript, Vite, Tailwind CSS, TanStack Query, Zustand |
| Storage  | SQLite |

## Requirements

- Node.js 20.19+ (or 22.12+) and npm.
- Rust stable (minimum 1.96).
- [Tauri 2 platform prerequisites](https://v2.tauri.app/start/prerequisites/):
  - **macOS**: Xcode command line tools.
  - **Windows**: WebView2 and the Microsoft C++ build tools.
  - **Linux**: `libwebkit2gtk-4.1-dev`, `libayatana-appindicator3-dev`,
    `librsvg2-dev`, `patchelf` and a C compiler. Install the GStreamer
    good/bad/ugly plugin sets for media playback.
  - **iOS**: macOS with Xcode 15+ and CocoaPods. See [docs/IOS.md](docs/IOS.md).
  - **Android**: JDK 17, Android SDK 36, NDK `27.0.12077973` and the Rust
    Android targets. See [docs/ANDROID.md](docs/ANDROID.md).

## Getting started

```bash
npm install
npm run tauri dev
```

The creator index (about 15 MB) downloads once in the background on first
launch and is reused afterwards.

## Quality checks

```bash
npm run typecheck
npm run lint
npm run test
npm run build

cd src-tauri
cargo fmt --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
```

## Builds

### Desktop

```bash
npm run tauri build
```

Installers are written to `src-tauri/target/release/bundle/`.

### Android

```bash
npm run android:doctor    # check Java, SDK, NDK, devices and emulators
npm run android:emulator  # start the first available AVD
npm run android:dev       # run with hot reload
npm run android:build     # release APKs split per ABI
npm run android:bundle    # release App Bundle (.aab)
```

Release APKs are unsigned; sign them with `apksigner` before distribution.
See [docs/ANDROID.md](docs/ANDROID.md) for setup, signing and known limitations.

### iOS

```bash
npm run ios         # build and run on a simulator
npm run ios:build   # build an archive for Xcode export
```

See [docs/IOS.md](docs/IOS.md) for signing, device setup and unsigned IPA
export.

Build output and caches can be removed with `npm run clean`; `node_modules` is
kept.

## Documentation

- [Android setup and limitations](docs/ANDROID.md)
- [iOS setup and signing](docs/IOS.md)
- [Packaging and release details](docs/PACKAGING.md)
- [Player engine notes](docs/PLAYER.md)
- [Performance notes](docs/PERFORMANCE.md)
- [Architecture contracts](docs/architecture/CONTRACTS.md)
- [Pawchive API specification](docs/pawchive_openapi.json)
- [Changelog](CHANGELOG.md)

## Security

Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md).
Please do not open a public issue for security problems.

## Contributing

Bug reports and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md)


## License

[MIT](LICENSE)
