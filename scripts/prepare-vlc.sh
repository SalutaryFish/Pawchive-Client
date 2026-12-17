#!/bin/sh
# Run from src-tauri. Cache only the verified SDK, outside version control.
set -eu
mkdir -p target/vlc
cd target/vlc
archive=VLCKit-3.7.3.tar.xz
if [ ! -f "$archive" ]; then
  curl --fail --location --retry 3 --proto '=https' \
    https://download.videolan.org/pub/cocoapods/prod/VLCKit-3.7.3-319ed2c0-79128878.tar.xz \
    -o "$archive.tmp"
  mv "$archive.tmp" "$archive"
fi
echo "019afdae4e2e2d0f3ac325fac8f7ba0af25dca70b9d157df7d60db88e0be8e5d  $archive" | shasum -a 256 -c -
if [ ! -f VLCKit.framework/VLCKit ] || [ "$archive" -nt VLCKit.framework ]; then
  tar -xf "$archive" --strip-components 3 \
    'VLCKit - binary package/VLCKit.xcframework/macos-arm64_x86_64/VLCKit.framework'
  touch VLCKit.framework
fi
