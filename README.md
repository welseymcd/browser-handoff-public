# Browser Handoff

Browser Handoff lets an agent that drives a Chrome tab hand that one live tab to its owner's iPhone when the
page shows something the agent may not pass by itself, such as a captcha or a one-time code, and take the tab
back afterwards. The agent runs one command; the owner gets a notification, acts on the tab in a live view
inside a small iOS app, and the command returns how it went.

The words used here (handoff, gate, owner, consumer, live view, outcome, handoff link, driving device) are
defined in [GLOSSARY.md](GLOSSARY.md). The procedure an agent follows at a gate is the skill in
[`skill/SKILL.md`](skill/SKILL.md); link that folder into a project's skills to make it available there. The iOS
app is in [`app/`](app/README.md), with its own dependencies, checks and build instructions.

## How a handoff goes

1. An agent driving a tab of the host's Chrome meets a gate. It runs
   `browser-handoff request --tab <targetId> --consumer my-agent --reason "reCAPTCHA on the sign-up form"`.
2. The command asks the service over a local Unix socket. The service finds the tab in Chrome's tab list,
   opens its own debugging connection to it, and sends one push notification through Apple (APNs) to every
   registered iPhone: "my-agent needs you", "reCAPTCHA on the sign-up form on shop.example.com". The command
   prints the handoff link on stderr and blocks.
3. The owner taps the notification. The app opens the handoff link, and the first device to open it becomes
   the driving device: it sees the tab as a stream of pictures and can tap, drag, scroll and type into it.
   Any other device that opens the link is told the handoff is being handled elsewhere.
4. The owner presses **Done** or **Can't solve**, or the handoff runs out of time, or something fails. The
   service stops its connection to the tab, writes one line to its record, updates the notification, and the
   command prints one JSON line and exits with the outcome. The agent has its tab back, still in place.

The service never opens, closes, navigates or reads the content of a tab; it only relays pictures one way and
input the other. The agent's own connection to the tab stays open throughout, and the agent must leave the tab
alone until the command returns.

## What it needs

- **A Linux host** that runs the service and Chrome, with **Chrome started with remote debugging on port
  9222** (`--remote-debugging-port=9222`; current Chrome versions also need a non-default
  `--user-data-dir` before they open the port). The agent drives tabs of this Chrome; Browser Handoff connects to the
  same endpoint (`http://127.0.0.1:9222` by default).
- **[Bun](https://bun.sh)** to build and test, and **[just](https://just.systems)** for the recipes. `just
  deploy` also uses systemd user units, `curl` and `jq`.
- **A private network with HTTPS in front of the live view.** The service serves the live view on
  `127.0.0.1:3928` only, over plain HTTP, with no login. Put a reverse proxy that terminates HTTPS in front of
  it on a private network that only your devices can reach, such as a Tailscale tailnet (`tailscale serve`
  does this). Its address, for example `https://handoff.example.com`, is the service's `--link-base` and the
  address the app is built with.
- **An iPhone with the app**, built under your own Apple developer account with your own bundle id. See
  [app/README.md](app/README.md).
- **An APNs auth key** (a `.p8` file from your Apple developer account, under Certificates, Identifiers &
  Profiles, Keys, with Apple Push Notifications service enabled), its key id, and your team id. Without a key
  the service still runs, but nobody is told about a handoff.

## Build and run

```sh
bun install --frozen-lockfile
just check     # format check, typecheck and the offline tests
just build     # compiles the single binary to dist/browser-handoff
```

`just install` runs `check` and `build`, then installs the binary as `~/.local/bin/browser-handoff`.

To run it as a systemd user service:

1. Edit [`deploy/browser-handoff.service`](deploy/browser-handoff.service): set `--link-base` to your HTTPS
   address (the placeholder is `https://handoff.example.com`), and `--chrome` if Chrome's debugging endpoint is
   not `http://127.0.0.1:9222`.
2. Copy [`deploy/apns.env.example`](deploy/apns.env.example) to `~/.config/browser-handoff/apns.env`,
   `chmod 600` it, and fill it in (see [Notifications](#notifications)). The unit reads it with
   `EnvironmentFile=`. If you keep secrets in a password manager, its command-line tool can
   supply these variables instead.
3. `just deploy` installs the binary, copies the unit into `~/.config/systemd/user/`, enables it, restarts it
   and checks `/healthz`. It refuses while a handoff is open (one the owner is acting on); `just deploy
   --force` restarts anyway. Handoffs still waiting when the service restarts end as failed with
   `service-restarted`. To keep the service running while you are logged out, enable lingering
   (`loginctl enable-linger`).
4. `just apns-check` checks the Apple settings (see [Notifications](#notifications)).
5. Build the app with the same HTTPS address and bundle id, install it, and open it once on the private
   network so it registers.

Logs: `journalctl --user -u browser-handoff`. The service writes a journal line when a handoff is created,
joined and ended, with the same fields as the record.

### Development instance

`just dev [chrome]` builds this checkout and runs it as the transient user unit `browser-handoff-dev` on
`127.0.0.1:3929`, with its own socket `$XDG_RUNTIME_DIR/browser-handoff-dev.sock` and its own state directory
`~/.local/state/browser-handoff-dev`. Its links use `$BROWSER_HANDOFF_DEV_LINK_BASE` (default
`https://handoff-dev.example.com`); point a second HTTPS address at port 3929 for it. `chrome` defaults to
`http://127.0.0.1:9222`. Send requests to it with `BROWSER_HANDOFF_SOCKET` set to its socket. `just dev-stop`
stops it. It reads no Apple keys, so it sends no pushes.

## Commands

One binary, `browser-handoff`, with three commands.

### `serve`

```
browser-handoff serve [--port 3928] [--chrome http://127.0.0.1:9222] [--link-base <url>]
```

| Flag | Default | Meaning |
|---|---|---|
| `--port` | `3928` | Port of the live view, always on `127.0.0.1`. |
| `--chrome` | `http://127.0.0.1:9222` | Chrome's debugging HTTP endpoint. |
| `--link-base` | `http://127.0.0.1:<port>` | Start of every handoff link (`<link-base>/h/<id>`). Set it to the HTTPS address that reaches the port; the default only works on the host itself. |

The consumer API listens on a Unix socket (see the environment variables below), created with mode 600.

### `request`

```
browser-handoff request --tab <targetId> --consumer <name> --reason <text>
                        [--wait 10m] [--browser host] [--gate x,y,width,height]
```

| Flag | Meaning |
|---|---|
| `--tab` | The tab's CDP target id, 32 hex characters (the page's `id` in Chrome's `/json/list`). |
| `--consumer` | The agent workflow's name. The notification's title is `<consumer> needs you`. |
| `--reason` | What the gate is and where, shown on the lock screen: `<reason> on <hostname>`. |
| `--wait` | How long to wait for the owner to open the handoff: whole minutes, 1 to 60, written `10` or `10m`. Default 10. |
| `--browser` | The browser to use. The only one is `host`, the Chrome given to `serve --chrome`. |
| `--gate` | The gate's rectangle in the tab's viewport, in CSS pixels. The live view then opens zoomed on it, with a Gate / Whole page switch; without it the view opens fit to width. |

It blocks until the handoff ends, prints the handoff link on stderr as soon as there is one, then prints one
JSON line on stdout:

```json
{"outcome":"resolved","handoff":"h_…","site":"shop.example.com","detail":""}
```

| Exit | Outcome | When |
|---|---|---|
| 0 | `resolved` | The owner pressed Done. |
| 10 | `gave_up` | The owner pressed Can't solve. |
| 11 | `timed_out` | Nobody opened the handoff within `--wait`, or, once it was opened, 3 minutes passed with no input from the owner. |
| 12 | `failed` | See `detail`. |
| 2 | | Bad arguments. No handoff was created and nothing was printed on stdout. |

Failure causes in `detail`:

| `detail` | Meaning |
|---|---|
| `no-device` | No device has registered. No handoff is created and nothing is sent. |
| `tab-not-found` | Chrome has no page with that id, or the service could not connect to it. |
| `tab-closed` | The tab closed during the handoff. |
| `browser-restarted` | Chrome restarted or stopped answering during the handoff; every handoff on it fails. |
| `service-restarted` | The service stopped during the handoff, or the connection to it was lost after the handoff was created. |
| `service-unreachable` | The command could not reach the service's socket. |
| `unknown-browser` | The service has no browser of that name. Only a direct caller of the socket can see this: the command refuses any other name with exit 2. |

A second request for a tab that already has an open handoff joins it and gets the same outcome; its `--wait`
and `--reason` are ignored, and stderr says so. When every waiting command has gone away (killed, or its
connection closed), the handoff is cancelled: it ends with no outcome, and the notification says so.

### `log`

```
browser-handoff log [--since 7d|12h|30m|2026-11-01]
```

Prints the record, newest last, in local time, three lines per handoff: when it ended, how, the site, the
consumer and reason; the handoff id, browser, tab and times; the devices notified, the device that opened it
and the counts of gestures. `--since` is a duration back from now (minutes, hours or days) or a local date,
from its midnight. It reads the file directly, so the service need not be running.

## Environment variables

| Variable | Used by | Meaning |
|---|---|---|
| `BROWSER_HANDOFF_SOCKET` | `serve`, `request` | The consumer API's socket. Default `$XDG_RUNTIME_DIR/browser-handoff.sock` (`/run/user/<uid>/` when `XDG_RUNTIME_DIR` is unset). |
| `BROWSER_HANDOFF_STATE_DIR` | `serve`, `log` | The state directory. Default `$XDG_STATE_HOME/browser-handoff`, which is `~/.local/state/browser-handoff` when `XDG_STATE_HOME` is unset. |
| `APNS_TEAM_ID` | `serve` | Your Apple developer team id: the issuer of the token the service signs for Apple. Without it no push is sent. |
| `APNS_TOPIC` | `serve` | The app's bundle id, the topic of every push. Default `com.example.browserhandoff`. **It must equal the bundle id the app is built with**, or Apple refuses every push (`DeviceTokenNotForTopic`). |
| `APNS_SANDBOX_KEY_ID`, `APNS_SANDBOX_KEY_P8_BASE64` | `serve` | Key id and `.p8` file (base64, one line) for development builds of the app (sandbox APNs). |
| `APNS_PRODUCTION_KEY_ID`, `APNS_PRODUCTION_KEY_P8_BASE64` | `serve` | The same for TestFlight and App Store builds (production APNs). One key may serve both. |
| `BROWSER_HANDOFF_DEV_LINK_BASE` | `just dev` | The development instance's link base. Default `https://handoff-dev.example.com`. |
| `SCRATCH_DISPLAY`, `SCRATCH_PORT` | `just test-chrome`, `just test-gates` | The scratch Chrome's Xvfb display number and debugging port. Default `93` and `9333`. |

An environment whose key id or key is missing, or whose key does not parse, has no key; devices of that
environment get no pushes, and stderr says so when a push is due.

## Notifications

The service pushes straight to Apple over HTTP/2 (`src/apns.ts`), one push per registered device, signed with
the key of that device's environment. Every push about a handoff has the handoff id as its collapse id, so each
replaces the one before:

- **Created:** title `<consumer> needs you`, body `<reason> on <hostname>`, time-sensitive, with sound.
- **Reminder:** the same again, once, at half the wait, only if nobody has opened the handoff.
- **Ended:** a silent update (passive, priority 5) saying how it ended, to every device except the one that
  pressed Done or Can't solve.

Each payload carries `handoff` (the id) and `link` (the handoff link) for the app, and nothing from the page.
A push that gets no answer, a 429 or a 5xx is tried up to four times over about a minute. A device Apple
answers 410, `BadDeviceToken` or `Unregistered` for is removed.

`just apns-check` sends one push per environment to a made-up device token, with the settings in
`~/.config/browser-handoff/apns.env`. Both environments must answer `400 BadDeviceToken`: Apple accepted the
key, the signed token and the topic. It does not prove delivery to a phone.

### Devices

The app registers each time it opens, with `POST /devices` on the live view port:
`{"installation": "<8-64 letters, digits, dashes>", "token": "<APNs token, hex>", "environment": "sandbox" |
"production", "name": "<1-64 characters>"}` (4 KB at most). The answer is 204 with no body, or 400 (413 for a body over 4 KB) with
`{"error": …}`. Registering again with the same installation id updates that device. Devices are kept in
`devices.json` in the state directory (mode 600), at most 20, the one seen longest ago dropped first. Nothing
lists them.

`GET /waiting` on the same port lists the handoffs nobody has opened yet, oldest first, for the app's list:
`{"waiting": [{"consumer", "reason", "site", "created", "link"}]}`.

The app opens a handoff link with `?device=<installation id>`. That is how the record knows which device
opened a handoff, and how the service knows not to send the end update to the device that pressed Done or
Can't solve.

## The live view

The live view is the page at the handoff link. It shows the tab as JPEG pictures from Chrome's screencast and
sends the owner's taps, drags, scrolls and typing back as Chrome input events, which the service builds itself.
Typed text is limited to printable characters and a small panel of keys (arrows, Tab, Escape, Enter,
Backspace); nothing else reaches Chrome.

Once the owner opens the view, the service turns on Chrome's `Page` events and file-picker interception and
shows what Chrome would draw outside the page:

- **Address strip:** the tab's current hostname, its registrable domain emphasized (public suffix list from the
  pinned `tldts` package; an IP address or punycode is shown as it is), and "Not secure" on plain HTTP. Never a
  path, query, fragment or subframe. When the registrable domain changes, a notice ("Now on www.example.org,
  was shop.example.com") stays until tapped away. Navigation is never blocked.
- **Alert, confirm, prompt and beforeunload:** a sheet labelled with the hostname of the frame that opened it,
  the message as plain text cut to 500 characters, and the buttons to answer it. The answer goes to the page
  and is never logged or recorded. A dialog still open when the handoff ends is dismissed as Cancel, so the
  agent does not get back a tab stuck behind it.
- **File picker:** never opens; the view says the page asks for a file.
- **Popup or new tab:** the view says the page opened another window; the service never follows it.
- **Permission prompts** are not handled.

After the end, the link shows only how the handoff ended, for 90 days.

## The record

Each handoff writes one JSON line when it ends to `handoffs.jsonl` in the state directory (mode 600):
`handoff`, `consumer`, `reason`, `browser`, `tab`, `site` (the hostname when the handoff was created),
`created`, `opened`, `ended`, `notified` (names of the devices Apple accepted the first push for), `opened_by`
(the driving device's name, when the app said which device it is), `how` (an outcome, or `cancelled`), `cause`
(the failure cause) and `gestures` (counts by kind, such as `{"tap":2}`). Lines are kept 90 days, pruned at
start and daily. Nothing typed, pictured or pointed at is written: no pictures, keys, coordinates, URLs beyond
the hostname, page content, device tokens or Apple credentials.

## Security model

What the code does:

- **The consumer API is local.** `request` talks to the service over a Unix socket with mode 600, so only the
  user the service runs as can create handoffs.
- **The live view listens on loopback only** (`127.0.0.1`), and the service has no TLS and no login of its
  own. Who can reach it is decided entirely by the HTTPS proxy and the private network in front of it.
- **A handoff link is hard to guess**: `h_` and 128 random bits. After the end it shows only how the handoff
  ended.
- **One driving device.** The first live view to connect receives a random 256-bit claim secret, kept in its
  local storage; only a connection presenting that secret can act on the tab. Others get no pictures and
  nothing they send is used.
- **A fixed list of Chrome methods.** The service's connection to the tab can send only screencast, input,
  focus emulation, `Page.enable`, dialog answers and file-picker interception (`ALLOWED_METHODS` in
  `src/chrome.ts`); anything else throws. It never runs script in the page or reads its content. Input events
  are built by the service from a few message shapes, with coordinates clamped to the picture.
- **Little is kept.** The record, the journal and the notifications carry the consumer, the reason and the
  hostname, never a path, query or anything from the page. Device tokens and Apple keys are never logged.

What it does not do:

- **It does not authenticate the owner or the phone.** Anything that can reach the live view port can register
  a device and receive notifications (consumer, reason, hostname and link), list waiting handoffs with
  `GET /waiting`, and open a waiting handoff and drive it. Membership of the private network is the boundary;
  there is no pairing step. Do not expose the port or the proxy to the internet.
- **It does not limit what the owner does in the tab.** The driving device can tap, type and navigate anywhere
  the tab can go, as the owner. The tab's pictures show whatever is on the page, including anything
  confidential on it.
- **It does not protect the tab from other programs.** Anything on the host that can reach Chrome's debugging
  port controls the whole browser, with or without Browser Handoff.
- **It does not decide whether an action behind a gate is allowed.** That is the consumer's rule; see
  [`skill/SKILL.md`](skill/SKILL.md).

## Tests

```sh
just check        # offline: format check, typecheck and the tests in test/offline
```

The offline tests run the real service against a fake Chrome debugging endpoint (`test/harness/fake-chrome.ts`)
and a fake Apple push endpoint (`test/harness/fake-apple.ts`), on a temporary socket and state directory. They
never read real Apple keys or the real state directory (`test/harness/preload.ts`).

Two more suites need a real Chrome, Xvfb and systemd user units, and are not part of `check`:

- `just test-chrome` runs `test/chrome` against a scratch Chrome with an empty profile on its own Xvfb display
  and port (default `:93` and `9333`), both started as transient user units and removed afterwards; then
  `test/chrome-killed`, which kills that Chrome. It refuses port 9222. It reads the tab list of the Chrome on
  9222 before and after, and fails if a new tab there is on one of its own pages.
- `just test-gates` (needs internet) taps once on each of the public reCAPTCHA v2, hCaptcha and Turnstile demo
  pages through the service, beside a control tap relayed without the service's `Page` calls. It fails when the
  service does worse than the control. It never attempts a puzzle.

`just fmt` formats the code.

## Licence

Apache License 2.0. See [LICENSE](LICENSE).
