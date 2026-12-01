#!/usr/bin/env bash
# iOS Simulator playtest of the PWA (docs/PLAYTEST.md).
#   scripts/playtest.sh [SCENARIO ...] [--lane both|safari|pwa] [--old-ref REF] [--no-sw]
# Writes artifacts/playtest/<ts>/summary.md; exit 1 if any scenario failed.
set -euo pipefail
cd "$(dirname "$0")/.."

command -v xcrun >/dev/null || { echo "playtest: Xcode command line tools missing" >&2; exit 2; }
if ! xcrun simctl list runtimes | grep -q '^iOS'; then
  echo "playtest: no iOS simulator runtime; run: xcodebuild -downloadPlatform iOS (about 8 GB)" >&2
  exit 2
fi
load1=$(sysctl -n vm.loadavg | awk '{print int($2)}')
if [ "$load1" -gt "${PLAYTEST_MAX_LOAD:-20}" ]; then
  echo "playtest: 1-min load $load1 > ${PLAYTEST_MAX_LOAD:-20}; refusing to boot a simulator next to the live server" >&2
  exit 3
fi
if [ ! -d playtest/node_modules/webdriverio ]; then
  (cd playtest && npm ci --no-audit --no-fund)
fi
# The simulator is the biggest memory consumer on the laptop: never leave one booted.
trap 'xcrun simctl shutdown all >/dev/null 2>&1 || true' EXIT
node playtest/run.mjs "$@"
