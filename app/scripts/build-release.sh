#!/usr/bin/env bash
# Builds a signed App Store .ipa in build/release/export, for TestFlight or the App Store. Runs on a Mac with
# Xcode and CocoaPods, from a clean checkout; it needs no secret. Signing uses an Apple Distribution identity
# already in the login keychain and an App Store provisioning profile for the app's bundle id (app.json),
# installed in Xcode. The upload is not done here.
#
#   TEAM_ID=<Apple team id> PROFILE="<App Store profile name>" BUILD_NUMBER=1 scripts/build-release.sh
#
# The service URL comes from EXPO_PUBLIC_BROWSER_HANDOFF_SERVICE, in the environment or in an .env file here.
# A phone build is never a test build: EXPO_PUBLIC_BROWSER_HANDOFF_TEST_BUILD is removed from the environment,
# and the finished bundle is checked for it.
set -euo pipefail
cd "$(dirname "$0")/.."
: "${BUILD_NUMBER:?set BUILD_NUMBER}"
: "${TEAM_ID:?set TEAM_ID to your Apple developer team id}"
: "${PROFILE:?set PROFILE to the name of the App Store provisioning profile for the bundle id}"
[[ "$BUILD_NUMBER" =~ ^[0-9]{1,18}$ ]] || { echo "BUILD_NUMBER must be digits" >&2; exit 1; }
BUNDLE_ID="$(node -p 'require("./app.json").expo.ios.bundleIdentifier')"
[[ -n "${EXPO_PUBLIC_BROWSER_HANDOFF_SERVICE:-}" ]] || grep -qs '^EXPO_PUBLIC_BROWSER_HANDOFF_SERVICE=' .env* ||
  { echo "set EXPO_PUBLIC_BROWSER_HANDOFF_SERVICE (environment or .env.local) to your service URL" >&2; exit 1; }
unset EXPO_PUBLIC_BROWSER_HANDOFF_TEST_BUILD
export CI=1 EXPO_NO_GIT_STATUS=1 EXPO_NO_TELEMETRY=1
OUT=build/release
LOG="$OUT/logs"
step() { echo "== $*" >&2; }
# Long tools write to a log file kept beside the build (no secrets reach them); the tail is shown on failure.
quiet() {
  local name="$1"
  shift
  if ! "$@" >"$LOG/$name.log" 2>&1; then
    tail -40 "$LOG/$name.log" >&2
    echo "$name failed; full log: $PWD/$LOG/$name.log" >&2
    exit 1
  fi
}

[[ -z "$(git status --porcelain)" ]] || { echo "the checkout is not clean" >&2; git status --short >&2; exit 1; }
rm -rf "$OUT" ios
mkdir -p "$LOG"

step "npm ci"
quiet npm-ci npm ci --no-audit --no-fund
step "expo prebuild"
quiet prebuild npx expo prebuild --platform ios --clean --no-install
quiet pod-install bash -c "cd ios && pod install"

plist=ios/BrowserHandoff/Info.plist
/usr/libexec/PlistBuddy -c "Set :CFBundleVersion $BUILD_NUMBER" "$plist"
version="$(/usr/libexec/PlistBuddy -c "Print :CFBundleShortVersionString" "$plist")"
# sign.rb needs the xcodeproj gem, which CocoaPods brings: Homebrew's CocoaPods keeps it in its own gem home
# beside Homebrew's Ruby; a CocoaPods installed with `gem` has it in the default Ruby.
if [[ -d /opt/homebrew/opt/cocoapods/libexec && -x /opt/homebrew/opt/ruby/bin/ruby ]]; then
  GEM_HOME=/opt/homebrew/opt/cocoapods/libexec /opt/homebrew/opt/ruby/bin/ruby scripts/sign.rb \
    ios/BrowserHandoff.xcodeproj "$BUNDLE_ID" "$TEAM_ID" "$PROFILE"
else
  ruby scripts/sign.rb ios/BrowserHandoff.xcodeproj "$BUNDLE_ID" "$TEAM_ID" "$PROFILE"
fi

step "archive $version ($BUILD_NUMBER)"
quiet archive xcodebuild -workspace ios/BrowserHandoff.xcworkspace -scheme BrowserHandoff -configuration Release \
  -destination generic/platform=iOS -archivePath "$OUT/BrowserHandoff.xcarchive" -derivedDataPath "$OUT/DerivedData" \
  CURRENT_PROJECT_VERSION="$BUILD_NUMBER" archive

cat >"$OUT/ExportOptions.plist" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>method</key><string>app-store-connect</string>
<key>destination</key><string>export</string>
<key>teamID</key><string>$TEAM_ID</string>
<key>signingStyle</key><string>manual</string>
<key>signingCertificate</key><string>Apple Distribution</string>
<key>provisioningProfiles</key><dict>
<key>$BUNDLE_ID</key><string>$PROFILE</string>
</dict>
<key>manageAppVersionAndBuildNumber</key><false/>
<key>uploadSymbols</key><true/>
</dict></plist>
PL
step "export"
quiet export xcodebuild -exportArchive -archivePath "$OUT/BrowserHandoff.xcarchive" \
  -exportOptionsPlist "$OUT/ExportOptions.plist" -exportPath "$OUT/export"

ipa="$OUT/export/BrowserHandoff.ipa"
[[ -f "$ipa" ]] || { echo "no .ipa at $ipa" >&2; exit 1; }

# Checks on what will actually ship: the exported .ipa, not the project.
step "checking the .ipa"
check="$OUT/check"
rm -rf "$check" && mkdir -p "$check" && (cd "$check" && unzip -q "../export/BrowserHandoff.ipa")
app="$(ls -d "$check"/Payload/*.app)"
fail=0
bad() { echo "CHECK FAILED: $*" >&2; fail=1; }
codesign -d --entitlements - --xml "$app" 2>/dev/null >"$check/entitlements.plist"
ent() { /usr/libexec/PlistBuddy -c "Print :$1" "$check/entitlements.plist" 2>/dev/null; }
[[ "$(ent aps-environment)" == production ]] || bad "aps-environment is '$(ent aps-environment)', not production"
[[ "$(ent com.apple.developer.usernotifications.time-sensitive)" == true ]] || bad "time-sensitive entitlement missing"
[[ "$(ent get-task-allow)" != true ]] || bad "get-task-allow is true (a development signature)"
info="$app/Info.plist"
[[ "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' "$info")" == "$BUILD_NUMBER" ]] || bad "CFBundleVersion is not $BUILD_NUMBER"
[[ "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$info")" == "$BUNDLE_ID" ]] || bad "wrong bundle id"
[[ "$(/usr/libexec/PlistBuddy -c 'Print :ITSAppUsesNonExemptEncryption' "$info")" == false ]] || bad "ITSAppUsesNonExemptEncryption is not false"
signer="$(codesign -dvv "$app" 2>&1 | sed -n 's/^Authority=//p' | head -1)"
[[ "$signer" == "Apple Distribution: "* ]] || bad "signed by '$signer'"
# The JavaScript. main.jsbundle is Hermes bytecode, whose packed string table cannot be searched reliably, so
# the check reads the JavaScript the archive's bundling step handed to hermesc, then compiles it again the way
# React Native's script does (same absolute path, which Hermes records) and requires the same bytes as the
# shipped bundle: what was read is what ships.
# In it the bundler must have inlined the test switch as the constant false (the variable's name gone), and the
# service must be production, and not the placeholder. The test-only code itself stays in the bundle (Hermes builds are not
# minified), unreachable behind that constant.
bundle="$app/main.jsbundle"
js="$PWD/$OUT/DerivedData/Build/Intermediates.noindex/ArchiveIntermediates/BrowserHandoff/BuildProductsPath/Release-iphoneos/main.jsbundle"
[[ -f "$bundle" && -f "$js" ]] || bad "main.jsbundle (shipped or source) missing"
ios/Pods/hermes-engine/destroot/bin/hermesc -emit-binary -max-diagnostic-width=80 -O -out "$check/rebuilt.hbc" "$js" 2>/dev/null
[[ "$(shasum -a 256 <"$check/rebuilt.hbc")" == "$(shasum -a 256 <"$bundle")" ]] || bad "the checked JavaScript does not compile to the shipped bundle"
[[ "$(grep -c -E '^ *var TEST_BUILD = false;$' "$js")" == 1 ]] || bad "TEST_BUILD is not the constant false"
grep -q -E 'TEST_BUILD = (true|process)' "$js" && bad "TEST_BUILD is not the constant false"
grep -q 'EXPO_PUBLIC_BROWSER_HANDOFF_TEST_BUILD' "$js" && bad "the test switch is read at run time"
service="$(sed -n 's/^ *var PRODUCTION_SERVICE = "\(https:\/\/[a-z0-9.-]*\)";$/\1/p' "$js")"
[[ -n "$service" ]] || bad "PRODUCTION_SERVICE is not a constant https://<host> in the bundle"
[[ "$service" != https://handoff.example.com ]] || bad "PRODUCTION_SERVICE is the placeholder; set EXPO_PUBLIC_BROWSER_HANDOFF_SERVICE"
grep -q -E '^ *var SERVICE = PRODUCTION_SERVICE;$' "$js" || bad "SERVICE was not folded to PRODUCTION_SERVICE"
((fail == 0)) || exit 1

echo "aps-environment=$(ent aps-environment) time-sensitive=$(ent com.apple.developer.usernotifications.time-sensitive) get-task-allow=$(ent get-task-allow || echo absent) team=$(ent com.apple.developer.team-identifier) application-identifier=$(ent application-identifier)"
echo "signed-by=$signer"
echo "bundle: sha256 $(shasum -a 256 <"$bundle" | cut -c1-16)… equals hermesc of the checked JavaScript; TEST_BUILD inlined as false; SERVICE = $service"
echo "IPA $PWD/$ipa version=$version build=$BUILD_NUMBER"
