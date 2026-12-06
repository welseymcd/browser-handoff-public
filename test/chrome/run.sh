#!/usr/bin/env bash
# Runs the scratch-Chrome tests: a Chrome with an empty profile on its own Xvfb display and port,
# both as transient user units, removed afterwards. The live Chrome on 9222 is only counted.
# `run.sh gates` runs the networked demo-gate check instead (`just test-gates`).
set -euo pipefail
cd "$(dirname "$0")/../.."

DISPLAY_NUM="${SCRATCH_DISPLAY:-93}"
PORT="${SCRATCH_PORT:-9333}"
LIVE="http://127.0.0.1:9222"
UNIT="browser-handoff-test-$$"

if [[ "$PORT" == 9222 ]]; then echo "refusing to use the live Chrome's port" >&2; exit 2; fi
if curl -sf "http://127.0.0.1:$PORT/json/version" >/dev/null; then
  echo "port $PORT is already in use; set SCRATCH_PORT" >&2; exit 2
fi
if [[ -e "/tmp/.X11-unix/X$DISPLAY_NUM" ]]; then
  echo "display :$DISPLAY_NUM is in use; set SCRATCH_DISPLAY" >&2; exit 2
fi

# Made after the checks above, so a refused run leaves no profile behind.
PROFILE="$(mktemp -d -t browser-handoff-chrome-XXXXXX)"

# The live Chrome's page tabs as "id url" lines (kept in memory, never printed), or "unreachable".
live_tabs() { curl -sf "$LIVE/json/list" | jq -r '.[] | select(.type == "page") | "\(.id) \(.url)"' || echo unreachable; }

cleanup() {
  systemctl --user stop "$UNIT-chrome.service" "$UNIT-xvfb.service" 2>/dev/null || true
  rm -rf "$PROFILE"
}
trap cleanup EXIT

before="$(live_tabs)"
systemd-run --user --quiet --collect --unit="$UNIT-xvfb" Xvfb ":$DISPLAY_NUM" -screen 0 1440x900x24 -nolisten tcp
for _ in $(seq 50); do [[ -e "/tmp/.X11-unix/X$DISPLAY_NUM" ]] && break; sleep 0.1; done
systemd-run --user --quiet --collect --unit="$UNIT-chrome" -E DISPLAY=":$DISPLAY_NUM" \
  google-chrome --user-data-dir="$PROFILE" --remote-debugging-port="$PORT" \
  --no-first-run --no-default-browser-check --disable-background-networking --disable-sync \
  --password-store=basic --window-size=1440,900 about:blank
for _ in $(seq 100); do curl -sf "http://127.0.0.1:$PORT/json/version" >/dev/null && break; sleep 0.1; done

status=0
if [[ "${1:-}" == gates ]]; then
  # `just test-gates`: the vendors' public demo pages, on the network; nothing else.
  SCRATCH_CHROME="http://127.0.0.1:$PORT" bun test --timeout 120000 ./test/gates/ || status=$?
else
  SCRATCH_CHROME="http://127.0.0.1:$PORT" bun test ./test/chrome/ || status=$?
  # Last, because it kills the scratch Chrome.
  SCRATCH_CHROME="http://127.0.0.1:$PORT" SCRATCH_CHROME_UNIT="$UNIT-chrome.service" \
    bun test ./test/chrome-killed/ || status=$?
fi

after="$(live_tabs)"
count() { if [[ "$1" == unreachable ]]; then echo unreachable; else grep -c . <<<"$1" || true; fi; }
echo "live Chrome tabs before: $(count "$before"), after: $(count "$after")"
if [[ "$(count "$before")" != "$(count "$after")" ]]; then
  # Other agents share the live Chrome and open or close tabs while this runs. The change fails the
  # run when it could be ours: a new tab on this test's pages (the event log or a handoff link).
  new="$(comm -13 <(cut -d' ' -f1 <<<"$before" | sort) <(cut -d' ' -f1 <<<"$after" | sort))"
  ours="$(grep -E ' https?://(127\.0\.0\.1|localhost):[0-9]+/(eventlog|targets|h/h_)' <<<"$after" | grep -cFf <(echo "${new:-none}") || true)"
  if [[ "$ours" != 0 || "$before" == unreachable || "$after" == unreachable ]]; then
    echo "FAIL: the live Chrome's tab count changed and the change may be this test's" >&2
    status=1
  else
    echo "note: the count changed, but no new tab is on this test's pages: another agent's work"
  fi
fi
exit "$status"
