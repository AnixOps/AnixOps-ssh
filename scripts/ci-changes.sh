#!/usr/bin/env bash
# Decides which CI jobs a change needs (.github/workflows/ci.yml, job
# `changes`). Prints `key=value` lines for $GITHUB_OUTPUT.
#
#   native      The end-to-end and Android jobs. False only when every changed
#               file is frontend or docs (the list below): nothing the Rust
#               code compiles, includes or tests.
#   terminal    The terminal end-to-end job (scripts/terminal-e2e.mjs). False
#               only when every changed file is docs.
#   installers  `tauri build` (the AnixOps-SSH-<OS> artifacts). Always on
#               manual runs; on a pull request or merge queue entry only when
#               it changes the version (the release smoke test, RELEASING.md)
#               or packaging.
#   full        Rust on Windows and macOS (and iOS) plus Android. Always in
#               the merge queue, on manual and nightly runs. A pull request
#               gets the fast Linux checks only, unless it builds installers:
#               the release smoke test needs them on the pull request itself.
#   rust_os     The Rust job's matrix, as JSON.
#   skip        Nightly run on a main that has not changed for a day: nothing
#               to do.
#
# Pull requests and merge queue entries are judged by their files, the same
# way, so the queue gates exactly what the pull request check used to.
#
# Usage: EVENT=pull_request scripts/ci-changes.sh [base-ref]
#        EVENT=merge_group BASE_SHA=<queue base> scripts/ci-changes.sh
# The pull request base defaults to HEAD^1: CI checks out the pull request's
# merge commit, whose first parent is the base branch.
set -euo pipefail

event=${EVENT:-workflow_dispatch}
base=${1:-HEAD^1}
[ "$event" != "merge_group" ] || base=${BASE_SHA:?merge_group needs BASE_SHA}

all_os='["windows-latest","macos-latest","ubuntu-22.04"]'
linux_os='["ubuntu-22.04"]'

case "$event" in
  pull_request | merge_group) ;;
  schedule)
    # Nightly: refreshes main's Rust caches (caches saved by merge queue runs
    # are not visible to other branches) and catches toolchain drift. No
    # installers; skipped when nothing landed since the last one.
    skip=false
    age=$(( $(date +%s) - $(git log -1 --format=%ct HEAD) ))
    if [ "$age" -gt $(( 26 * 3600 )) ]; then
      skip=true
      echo "schedule: main unchanged for $(( age / 3600 ))h, skipping" >&2
    fi
    echo "native=true"
    echo "terminal=true"
    echo "installers=false"
    echo "full=true"
    echo "rust_os=$all_os"
    echo "skip=$skip"
    exit 0
    ;;
  *)
    echo "native=true"
    echo "terminal=true"
    echo "installers=true"
    echo "full=true"
    echo "rust_os=$all_os"
    echo "skip=false"
    echo "reason=$event: everything runs" >&2
    exit 0
    ;;
esac

files=$(git diff --name-only "$base" HEAD)
native=false
terminal=false
installers=false

while IFS= read -r file; do
  [ -n "$file" ] || continue
  case "$file" in
    # Frontend and docs only. The Rust code includes nothing from these
    # (its include_str!/include_bytes! targets are under crates/ and
    # shell-integration/), and the frontend job builds and tests them.
    docs/* | *.md | .gitignore | \
    src/* | public/* | completion/* | index.html | tsconfig.json | vite.config.ts | \
    scripts/check-colors.mjs | scripts/check-specs.mjs | scripts/mobile-e2e.mjs | scripts/screenshots.mjs)
      ;;
    *)
      native=true
      echo "native: $file" >&2
      ;;
  esac
  case "$file" in
    docs/* | *.md) ;;
    *) terminal=true ;;
  esac
  case "$file" in
    # Packaging: bundle settings, icons, the release scripts and CI itself.
    notices/* | scripts/notices/* | LICENSE | src-tauri/tauri.conf.json | src-tauri/icons/* | src-tauri/gen/* | \
    scripts/build-update-feeds.sh | scripts/windows-sign.ps1 | .github/workflows/*)
      installers=true
      echo "installers: $file" >&2
      ;;
  esac
done <<< "$files"

version() { jq -r .version 2>/dev/null || echo "?"; }
old=$(git show "$base:package.json" | version)
new=$(version < package.json)
if [ "$old" != "$new" ]; then
  installers=true
  echo "installers: version $old -> $new" >&2
fi

full=$installers
[ "$event" != "merge_group" ] || full=true
rust_os=$linux_os
[ "$full" != "true" ] || rust_os=$all_os

echo "native=$native"
echo "terminal=$terminal"
echo "installers=$installers"
echo "full=$full"
echo "rust_os=$rust_os"
echo "skip=false"
