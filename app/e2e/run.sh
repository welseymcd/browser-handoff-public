#!/usr/bin/env bash
# The app's Maestro flows, in one command, run on the host (the Linux machine with the development instance
# and Chrome). Over ssh it checks out this commit on a Mac, builds and installs the test build on a Simulator
# there, and runs the flows against the development instance. It sets up its own handoffs on its own
# background tab and removes everything after. The commit must be pushed: the Mac fetches it from `origin`.
#
#   MAC=me@my-mac SIM="iPhone 16" EXPO_PUBLIC_BROWSER_HANDOFF_DEV_SERVICE=https://handoff-dev.example.com e2e/run.sh
set -euo pipefail
APP="$(cd "$(dirname "$0")/.." && pwd)"
REPO="$(dirname "$APP")"
MAC="${MAC:?set MAC to the ssh destination of the Mac (Xcode, Node, Maestro)}"
MAC_DIR="${MAC_DIR:-browser-handoff-e2e}" # under the Mac home; this script's own clone
SIM="${SIM:?set SIM to the name of a Simulator device on the Mac}"
# The development instance's public URL, which the test build talks to and whose links it opens.
DEV_SERVICE="${EXPO_PUBLIC_BROWSER_HANDOFF_DEV_SERVICE:?set EXPO_PUBLIC_BROWSER_HANDOFF_DEV_SERVICE to the URL of the development instance}"
[[ "$DEV_SERVICE" =~ ^https://[a-z0-9.-]+$ ]] || { echo "EXPO_PUBLIC_BROWSER_HANDOFF_DEV_SERVICE must be https://<host>" >&2; exit 1; }
APP_ID="$(jq -r .expo.ios.bundleIdentifier "$APP/app.json")"
SOCK="${BROWSER_HANDOFF_SOCKET:-${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/browser-handoff-dev.sock}"
BIN="${BROWSER_HANDOFF_BIN:-$HOME/.local/bin/browser-handoff}"
OUT="${OUT:-$APP/e2e/out}"
FWD_PORT="${FWD_PORT:-39291}"
PUSH_PORT="${PUSH_PORT:-39292}"
# The development instance's devices file: the run checks the app registered there, then removes the entry.
DEVICES="${XDG_STATE_HOME:-$HOME/.local/state}/browser-handoff-dev/devices.json"
RECORD="$(dirname "$DEVICES")/handoffs.jsonl"
BUILD="${BUILD:-1}" # BUILD=0 skips the build and uses the installed app (the flows still come from this commit)
RUN="bh-app-e2e-$$"
commit="$(git -C "$REPO" rev-parse HEAD)"
remote="$(git -C "$REPO" remote get-url origin)"

say() { echo "== $*" >&2; }
# One command on the Mac, in a login shell (so Xcode's, Node's and Maestro's PATH apply).
mac() { ssh -n -o BatchMode=yes "$MAC" "zsh -lc $(printf '%q' "$1")"; }
# A process left running on the Mac in e2e/out, with its pid in <name>.pid and its output in <name>.log.
mac_bg() {
  mac "cd ~/$MAC_DIR/app/e2e && mkdir -p out && { nohup $2 >out/$1.log 2>&1 </dev/null & echo \$! >out/$1.pid; }"
}
mac_stop() { mac "kill \$(cat ~/$MAC_DIR/app/e2e/out/$1.pid)"; }

curl -sf --max-time 5 --unix-socket "$SOCK" http://localhost/handoffs >/dev/null ||
  { echo "the development instance is not answering on $SOCK" >&2; exit 1; }
# The run's tab is in the live Chrome; other work sometimes points the development instance at a scratch one.
if ! systemctl --user show -p ExecStart --value browser-handoff-dev.service | grep -q -- '--chrome http://127.0.0.1:9222'; then
  echo "the development instance is not driving the live Chrome (127.0.0.1:9222): $(systemctl --user show -p ExecStart --value browser-handoff-dev.service | grep -o 'path=[^ ;]*')" >&2
  exit 1
fi

udid="$(mac "xcrun simctl list devices | sed -n 's/^ *$SIM (\([0-9A-F-]*\)).*/\1/p' | head -1")"
[[ -n "$udid" ]] || { echo "no simulator named $SIM on $MAC" >&2; exit 1; }
was_booted=0
mac "xcrun simctl list devices | grep -F '$udid' | grep -q Booted" && was_booted=1

tab="" page_unit="$RUN-page" req_units=() fwd=0 pusher=0
# Registrations are told apart by when they were last seen: this run's app registers after this moment.
run_start="$(date -u +%Y-%m-%dT%H:%M:%S.000Z)"
# Removes the devices that registered during this run (this run's app), leaving every other entry as
# it was.
forget_new_devices() {
  local tmp="$DEVICES.e2e.$$"
  jq --arg t "$run_start" '.devices |= map(select(.lastSeen < $t))' \
    "$DEVICES" >"$tmp" && chmod 600 "$tmp" && mv -f "$tmp" "$DEVICES"
}
cleanup() {
  set +e
  for u in "${req_units[@]}"; do systemctl --user stop "$u.service" 2>/dev/null; done
  [[ -n "$tab" ]] && node "$APP/e2e/cdp.mjs" close "$tab"
  systemctl --user stop "$page_unit.service" 2>/dev/null
  ((fwd)) && mac_stop forward
  ((pusher)) && { mac "grep ' push ' ~/$MAC_DIR/app/e2e/out/push-server.log" >&2; mac_stop push-server; }
  mac "xcrun simctl terminate '$udid' '$APP_ID'" 2>/dev/null
  forget_new_devices
  ((was_booted)) || mac "xcrun simctl shutdown '$udid'"
}
trap cleanup EXIT

say "checking out $commit on $MAC in ~/$MAC_DIR"
mac "[[ -d ~/$MAC_DIR ]] || git clone -q '$remote' ~/$MAC_DIR
     cd ~/$MAC_DIR && git fetch -q origin && git checkout -qf --detach '$commit'" ||
  { echo "could not check out $commit on $MAC; is it pushed?" >&2; exit 1; }
((was_booted)) || { say "booting $SIM"; mac "xcrun simctl boot '$udid' && xcrun simctl bootstatus '$udid' >/dev/null"; }
if ((BUILD)); then
  say "building and installing the test build"
  mac "cd ~/$MAC_DIR/app && SIM='$SIM' EXPO_PUBLIC_BROWSER_HANDOFF_DEV_SERVICE='$DEV_SERVICE' scripts/build-sim.sh"
fi
# A fresh install every run: first launch asks for permission and registers anew, and no notification is left
# over from an earlier run in Notification Center, where the end update is tapped.
say "installing the test build afresh"
mac "xcrun simctl uninstall '$udid' '$APP_ID' &&
     xcrun simctl install '$udid' ~/$MAC_DIR/app/build/Build/Products/Release-iphonesimulator/BrowserHandoff.app"

# The event-logging page on a loopback port, as a transient unit, and one background tab of our own on it.
port="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')"
systemd-run --user --quiet --collect --unit="$page_unit" "$(command -v bun)" -e \
  "Bun.serve({ hostname: '127.0.0.1', port: $port, fetch: () => new Response(Bun.file('$REPO/test/chrome/eventlog.html'), { headers: { 'content-type': 'text/html' } }) })"
for _ in $(seq 50); do curl -sf "http://127.0.0.1:$port/eventlog" >/dev/null && break; sleep 0.1; done
tab="$(node "$APP/e2e/cdp.mjs" open "http://127.0.0.1:$port/eventlog")"
say "own background tab $tab on the event-logging page"

# Requests a handoff for our tab as a transient unit, which outlives this shell's turn; prints its link.
request() {
  local unit="$RUN-req$1"
  req_units+=("$unit")
  systemd-run --user --quiet --collect --unit="$unit" -E BROWSER_HANDOFF_SOCKET="$SOCK" \
    "$BIN" request --tab "$tab" --consumer app-e2e --reason "Maestro flow for the app" --wait 10m
  for _ in $(seq 100); do
    link="$(journalctl --user -u "$unit" -o cat 2>/dev/null | grep -oE 'https?://[^ ]+/h/h_[0-9a-f]{32}' | head -1)"
    [[ -n "$link" ]] && { echo "$link"; return; }
    sleep 0.2
  done
  echo "no handoff link from $unit" >&2
  journalctl --user -u "$unit" -o cat >&2
  return 1
}
app_url() { echo "browserhandoff://open?link=$(python3 -c 'import sys, urllib.parse; print(urllib.parse.quote(sys.argv[1], safe=""))' "$1")"; }
flow() {
  say "flow $1"
  mac "cd ~/$MAC_DIR/app/e2e && rm -rf out/$1 && mkdir -p out/$1 &&
       maestro --device '$udid' test --test-output-dir out/$1 -e APP_ID='$APP_ID' -e PUSH_PORT=$PUSH_PORT \
         ${2:+-e APP_URL='$2'} flows/$1.yaml"
}
# Puts the exact payload the service would push (src/notify.ts, through e2e/payload.ts) on the Mac as
# e2e/out/push/<name>.json, for the push server to deliver.
payload() {
  local name="$1"; shift
  local b64; b64="$(bun "$APP/e2e/payload.ts" "$@" | base64 -w0)"
  mac "mkdir -p ~/$MAC_DIR/app/e2e/out/push && echo '$b64' | base64 -d >~/$MAC_DIR/app/e2e/out/push/$name.json"
}

flow no-link

# Registration: the app's first launch registered this install with the development instance.
registered=""
for _ in $(seq 50); do
  registered="$(jq -c --arg t "$run_start" \
    '[.devices[] | select(.lastSeen >= $t)
      | {installation, name, environment, token_hex: (.token | test("^[0-9a-f]{64,200}$"))}]' "$DEVICES")"
  [[ "$registered" != "[]" ]] && break
  sleep 0.2
done
[[ "$(jq length <<<"$registered")" == 1 ]] || { echo "FAIL: expected one device registered during the run in $DEVICES, got $registered" >&2; exit 1; }
jq -e '.[0] | .environment == "sandbox" and .token_hex and (.name | length > 0)' <<<"$registered" >/dev/null ||
  { echo "FAIL: the registration is not as expected: $registered" >&2; exit 1; }
installation="$(jq -r '.[0].installation' <<<"$registered")"
device_name="$(jq -r '.[0].name' <<<"$registered")"
say "the app registered: installation $installation, \"$device_name\", sandbox (token not shown)"

link="$(request 1)"
say "handoff 1: $link"
flow list
clicked=0
for _ in $(seq 25); do
  if node "$APP/e2e/cdp.mjs" events "$tab" |
    jq -e 'map(select(.type == "click" and .trusted and .frame == false and .pointerType == "mouse")) | length > 0' >/dev/null; then
    clicked=1 && break
  fi
  sleep 0.2
done
((clicked)) || { echo "FAIL: the tap in the app did not reach the page as a trusted mouse click" >&2; exit 1; }
say "the page saw a trusted mouse click from the tap"
flow ended "$(app_url "$link")"
for _ in $(seq 50); do
  out="$(journalctl --user -u "$RUN-req1" -o cat | grep -E '^\{"outcome"' || true)"
  [[ -n "$out" ]] && break
  sleep 0.2
done
[[ "$out" == *'"outcome":"gave_up"'* ]] || { echo "FAIL: expected gave_up, the command printed: $out" >&2; exit 1; }
say "the request printed $out"
# The live view was loaded with ?device=<installation id>, so the record names this device as the one that opened it.
opened_by="$(jq -r --arg h "${link##*/}" 'select(.handoff == $h) | .opened_by' "$RECORD")"
[[ "$opened_by" == "$device_name" ]] ||
  { echo "FAIL: the record says handoff 1 was opened by \"$opened_by\", not \"$device_name\"" >&2; exit 1; }
say "the record names \"$opened_by\" as the device that opened handoff 1"
ended_link="$link"

link="$(request 2)"
say "handoff 2: $link"
flow open "$(app_url "$link")"

# Notification taps, with the exact payloads the service builds, delivered by simctl.
mac "! nc -z 127.0.0.1 $PUSH_PORT" || { echo "port $PUSH_PORT is in use on $MAC; set PUSH_PORT" >&2; exit 1; }
args=(app-e2e "Maestro flow for the app" 127.0.0.1)
payload created created "$link" "${args[@]}"
payload reminder reminder "$link" "${args[@]}"
payload ended ended "$ended_link" "${args[@]}" gave_up
payload refused created "https://example.com/h/${link##*/}" "${args[@]}"
pusher=1
mac_bg push-server "node push-server.mjs $PUSH_PORT '$udid' out/push '$APP_ID'"
mac "for _ in \$(seq 50); do nc -z 127.0.0.1 $PUSH_PORT && exit 0; sleep 0.2; done; exit 1"
flow push-front
flow push-background
flow push-closed
flow push-ended
flow push-refused

# Handoff 2 is still open on the same tab, and a request for that tab would join it; cancel it first.
systemctl --user stop "$RUN-req2.service"
for _ in $(seq 50); do
  [[ "$(curl -sf --unix-socket "$SOCK" http://localhost/handoffs | jq '.waiting + .open')" == 0 ]] && break
  sleep 0.2
done

link="$(request 3)"
loop="http://127.0.0.1:$FWD_PORT/h/${link##*/}"
say "handoff 3: $link, opened as $loop"
mac "! nc -z 127.0.0.1 $FWD_PORT" || { echo "port $FWD_PORT is in use on $MAC; set FWD_PORT" >&2; exit 1; }
flow unreachable "$(app_url "$loop")"
fwd=1
mac_bg forward "node forward.mjs $FWD_PORT '${DEV_SERVICE#https://}'"
mac "for _ in \$(seq 50); do nc -z 127.0.0.1 $FWD_PORT && exit 0; sleep 0.2; done; exit 1"
say "the link's port answers now, forwarded to ${DEV_SERVICE#https://}"
flow retry
flow home

mkdir -p "$OUT"
for s in no-link list live ended push-front push-background push-closed push-ended unreachable home; do
  mac "base64 -i \"\$(find ~/$MAC_DIR/app/e2e/out -name $s.png | head -1)\"" | base64 -d >"$OUT/$s.png"
done
say "all flows passed; screenshots in $OUT and ~/$MAC_DIR/app/e2e/out on $MAC"
