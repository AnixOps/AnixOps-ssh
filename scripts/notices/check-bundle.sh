#!/usr/bin/env bash
# Compare the distributed bytes, including the installer's copy, to the
# reviewed texts. No installed application, registry or network required.
set -euo pipefail
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
bundle="$PWD/target/release/bundle"

check() {
  local root=$1 copy
  copy=$(find "$root" -type f -path '*/licenses/Cargo.txt' -print)
  if [[ -z $copy ]]; then
    echo "Missing licenses in $root" >&2
    exit 1
  fi
  cmp notices/Cargo.txt "$copy"
  cmp notices/npm.txt "${copy%/*}/npm.txt"
  cmp LICENSE "${copy%/*}/AnixOps-SSH.txt"
  echo "Verified $copy and companion notices"
}

case "$1" in
  Windows)
    (cd "$tmp" && 7z x -y "$bundle"/nsis/*.exe > /dev/null)
    check "$tmp"
    ;;
  macOS)
    # The signed .app is the payload wrapped by the DMG.
    check "$bundle/macos"
    ;;
  Linux)
    dpkg-deb -x "$bundle"/deb/*.deb "$tmp/deb"
    check "$tmp/deb"
    (cd "$tmp" && "$bundle"/appimage/*.AppImage --appimage-extract > /dev/null)
    check "$tmp/squashfs-root"
    ;;
  mobile)
    # APK, AAB and IPA use different prefixes for Tauri's assets directory.
    unzip -q "$2" '*/licenses/*.txt' -d "$tmp"
    check "$tmp"
    ;;
  *) echo "Unknown bundle platform $1" >&2; exit 2 ;;
esac
