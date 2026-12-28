#!/usr/bin/env bash
# Checks hooks/pi-roam/panel against the Pi Roam version its package.json names: types, Biome, Pi Roam's own plugin check, the
# server tests, and the pane's tests in Chrome. Run it before a release that changes the plugin; it downloads npm packages.
#
# Usage: scripts/check-pi-roam-plugin.sh [work-folder]
#
# The packages go into the folder ABOVE the copy: Pi Roam's plugin builder refuses its own published files when Pi Roam is
# installed inside the plugin's folder.
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
work="${1:-$(mktemp -d)}"
mkdir -p "$work"
work="$(cd "$work" && pwd -P)"
# The folder is written over, so it must be empty or one that this script made.
mark="$work/.tickmarkr-pi-roam-check"
if [ ! -e "$mark" ] && [ -n "$(ls -A "$work")" ]; then
  echo "check-pi-roam-plugin: $work is not empty and was not made by this script" >&2
  exit 1
fi
touch "$mark"
mkdir -p "$work/plugin"
rsync -a --delete "$here/hooks/pi-roam/panel/" "$work/plugin/"
if ! cmp -s "$work/plugin/package.json" "$work/package.json"; then
  cp "$work/plugin/package.json" "$work/package.json"
  (cd "$work" && npm install --ignore-scripts --no-audit --no-fund)
fi
export PATH="$work/node_modules/.bin:$PATH"
cd "$work/plugin"
# The check reads files only; its settings go to a folder of its own.
mkdir -p "$work/home"
tsc -p . --typeRoots "$work/node_modules/@types"
biome check --error-on-warnings .
HOME="$work/home" pi-roam plugin check .
run() { node --disable-warning=ExperimentalWarning --import @earendil-works/pi-roam/v1/testing/register --test --test-timeout=120000 --test-force-exit "$@"; }
run "test/*.test.ts"
run "test/*.test.tsx"
echo "pi-roam plugin: OK"
