#!/usr/bin/env bash
# Builds the app's test build for the iOS Simulator and installs it on $SIM, which must be booted. Runs on a
# Mac with Xcode; no signing. The test build is a Release build that talks to the development instance
# (EXPO_PUBLIC_BROWSER_HANDOFF_DEV_SERVICE), whose link rules also accept http://127.0.0.1:<port>, and that may
# register a made-up token when the Simulator has none (see README).
#
#   SIM="iPhone 16" scripts/build-sim.sh
set -euo pipefail
cd "$(dirname "$0")/.."
SIM="${SIM:?set SIM to the name of a Simulator device (xcrun simctl list devices)}"

udid="$(xcrun simctl list devices | sed -n "s/^ *$SIM (\([0-9A-F-]*\)).*/\1/p" | head -1)"
[[ -n "$udid" ]] || { echo "no simulator named $SIM" >&2; exit 1; }

npm ci --no-audit --no-fund
export EXPO_PUBLIC_BROWSER_HANDOFF_TEST_BUILD=1 CI=1
# ios/ is generated from app.json and the native modules; made again whenever either changes.
stamp="$(cat app.json package-lock.json | shasum | cut -c1-16)"
if [[ ! -d ios || "$(cat ios/.prebuild-stamp 2>/dev/null)" != "$stamp" ]]; then
  npx expo prebuild --platform ios --clean
  echo "$stamp" >ios/.prebuild-stamp
fi
xcodebuild -workspace ios/BrowserHandoff.xcworkspace -scheme BrowserHandoff -configuration Release \
  -sdk iphonesimulator -destination "id=$udid" -derivedDataPath build CODE_SIGNING_ALLOWED=NO \
  -quiet build
app=build/Build/Products/Release-iphonesimulator/BrowserHandoff.app
if ! xcrun simctl list devices | grep -F "$udid" | grep -q Booted; then
  echo "$SIM is not booted; boot it first" >&2; exit 1
fi
xcrun simctl install "$udid" "$app"
echo "installed $app on $SIM ($udid)"
