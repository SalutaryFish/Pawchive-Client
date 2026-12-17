#!/bin/sh
# Check an unpacked simulator or device app before distribution.
set -eu
app=${1:?Pass the path to Pawchive.app}
export DEVELOPER_DIR="${DEVELOPER_DIR:-/Applications/Xcode.app/Contents/Developer}"
test -f "$app/Frameworks/MobileVLCKit.framework/MobileVLCKit" || {
  echo "MobileVLCKit is missing from the app bundle" >&2
  exit 1
}
binary="$app/Pawchive"
if [ -f "$app/Pawchive.debug.dylib" ]; then
  binary="$app/Pawchive.debug.dylib"
fi
imports=$(xcrun dyld_info -imports "$binary")
# MobileVLCKit exports a clock_gettime shim that fails on Rust's clock IDs.
if printf '%s\n' "$imports" | grep -E '_clock_gettime[[:space:]]+\(from MobileVLCKit\)'; then
  echo "Pawchive must use the system clock on iOS" >&2
  exit 1
fi
printf '%s\n' "$imports" | grep -E '_OBJC_CLASS_\$_VLCMediaPlayer[[:space:]]+\(from MobileVLCKit\)'
