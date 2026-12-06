# Browser Handoff: one Bun binary with `serve` and `request`.

bin := "browser-handoff"

# List recipes.
default:
    @just --list

# Format check, typecheck and offline tests: what must pass before a commit.
check: fmt-check typecheck test

fmt-check:
    bunx biome format .

typecheck:
    bunx tsc --noEmit -p .

# Offline tests: a fake Chrome debugging endpoint and a temporary socket.
test:
    bun test test/offline

fmt:
    bunx biome format --write .

# Compile the single binary into dist/ (gitignored).
build:
    bun build --compile src/main.ts --outfile dist/{{bin}}

# One push per environment to Apple with a made-up device token, with the unit's env file. Expect BadDeviceToken.
apns-check:
    bun --env-file="$HOME/.config/browser-handoff/apns.env" deploy/apns-check.ts

# Done and Can't solve against a scratch Chrome on its own display and port; the live Chrome's tab count must not change.
test-chrome:
    test/chrome/run.sh

# Networked: one relayed tap on each vendor's demo captcha on a scratch Chrome, with the service's Page calls on, beside a control tap without them. Not part of `check`.
test-gates:
    test/chrome/run.sh gates

# Check, build, then stage the binary beside ~/.local/bin/browser-handoff and rename it into place.
install: check build
    mkdir -p ~/.local/bin
    install -m 755 dist/{{bin}} ~/.local/bin/.{{bin}}.new
    mv -f ~/.local/bin/.{{bin}}.new ~/.local/bin/{{bin}}

# Install and restart only browser-handoff.service (production, 3928). Refuses while a handoff is open; `just deploy --force` drops it.
deploy *flags:
    #!/usr/bin/env bash
    set -euo pipefail
    sock="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/{{bin}}.sock"
    # The service's own count, over its local socket; a stopped service has nothing open.
    counts() { curl -sf --max-time 5 --unix-socket "$sock" http://localhost/handoffs || echo '{"waiting":0,"open":0}'; }
    refuse() {
      local c; c="$(counts)"
      if [[ "$(jq .open <<<"$c")" != 0 && " {{flags}} " != *" --force "* ]]; then
        echo "deploy refused: a handoff is open ($c); wait for it to end, or run 'just deploy --force'" >&2; exit 1
      fi
    }
    refuse
    just install
    install -D -m 644 deploy/{{bin}}.service ~/.config/systemd/user/{{bin}}.service
    systemctl --user daemon-reload
    systemctl --user enable --quiet {{bin}}.service
    refuse
    echo "restarting {{bin}}.service; waiting handoffs end as failed (service-restarted): $(counts)" >&2
    systemctl --user restart {{bin}}.service
    for _ in $(seq 50); do curl -sf http://127.0.0.1:3928/healthz >/dev/null && break; sleep 0.2; done
    curl -sf http://127.0.0.1:3928/healthz >/dev/null || { echo "deploy: healthz did not answer" >&2; exit 1; }
    pid="$(systemctl --user show -p MainPID --value {{bin}}.service)"
    echo "{{bin}}.service healthy, pid $pid running $(readlink /proc/$pid/exe)"

dev_unit := bin + "-dev"
# The HTTPS address that reaches 127.0.0.1:3929 on your private network.
dev_link_base := env_var_or_default("BROWSER_HANDOFF_DEV_LINK_BASE", "https://handoff-dev.example.com")

# Start or restart the development instance from this checkout: 127.0.0.1:3929, linked as $BROWSER_HANDOFF_DEV_LINK_BASE, socket $XDG_RUNTIME_DIR/browser-handoff-dev.sock, its own record in ~/.local/state/browser-handoff-dev.
dev chrome="http://127.0.0.1:9222": build
    #!/usr/bin/env bash
    set -euo pipefail
    systemctl --user stop {{dev_unit}}.service 2>/dev/null || true
    # A copy, so a later `just build` never rewrites the running executable.
    install -m 755 dist/{{bin}} dist/{{dev_unit}}
    systemd-run --user --quiet --collect --unit={{dev_unit}} \
      -E BROWSER_HANDOFF_SOCKET="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/{{dev_unit}}.sock" \
      -E BROWSER_HANDOFF_STATE_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/{{dev_unit}}" \
      "{{justfile_directory()}}/dist/{{dev_unit}}" serve --port 3929 --chrome "{{chrome}}" \
      --link-base "{{dev_link_base}}"
    for _ in $(seq 50); do curl -sf http://127.0.0.1:3929/healthz >/dev/null && break; sleep 0.2; done
    curl -sf http://127.0.0.1:3929/healthz >/dev/null || { journalctl --user -u {{dev_unit}} -n 20 --no-pager >&2; exit 1; }
    echo "{{dev_unit}} up: {{dev_link_base}}; request with BROWSER_HANDOFF_SOCKET=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/{{dev_unit}}.sock"

# Stop the development instance.
dev-stop:
    systemctl --user stop {{dev_unit}}.service
