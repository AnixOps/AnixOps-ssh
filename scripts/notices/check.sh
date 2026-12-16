#!/usr/bin/env bash
# Run from the repository root after npm ci and cargo fetch --locked.
set -euo pipefail
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
case "${1:-}" in
  --write) ;;
  ""|--release) ;;
  *) echo "usage: bash scripts/notices/check.sh [--write|--release]" >&2; exit 2 ;;
esac

# Generate both files before touching either checked-in copy.
python3 scripts/notices/cargo.py --mpl-sources "$tmp/MPL-sources.tar.gz" > "$tmp/Cargo.txt"
node scripts/notices/npm.mjs > "$tmp/npm.txt"
for file in Cargo.txt npm.txt; do
  if [[ ${1:-} == --write ]]; then
    mv "$tmp/$file" "notices/$file"
  elif ! cmp "$tmp/$file" "notices/$file"; then
    echo "Stale notices/$file. Review the changed licenses, then run bash scripts/notices/check.sh --write." >&2
    exit 1
  fi
done
if [[ ${1:-} == --release ]]; then
  mv "$tmp/MPL-sources.tar.gz" MPL-sources.tar.gz
fi
echo "Rust and frontend notices match the locked dependencies."
