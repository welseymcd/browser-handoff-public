import { timingSafeEqual } from "node:crypto";
import { chmodSync, rmSync } from "node:fs";
import type { ServerWebSocket } from "bun";
import { type ApnsConfig, apnsFromEnv, apnsSender } from "./apns";
import { browserIdentity, findTab, type Tab, TabConnection } from "./chrome";
import { openDevices, parseRegistration } from "./devices";
import { keyCalls, scrollCall } from "./keys";
import type { Gate } from "./request";
import liveViewHtml from "./live-view.html" with { type: "text" };
import { type How, openRecord, type RecordLine } from "./record";
import { type Notice, notifier } from "./notify";
import { type Site, siteOf } from "./site";

// Bun's types see an .html import as a bundle; with type "text" it is the file's contents.
const liveViewPage = liveViewHtml as unknown as string;

export type Outcome = "resolved" | "gave_up" | "timed_out" | "failed";
export type OutcomeLine = { outcome: Outcome; handoff: string; site: string; detail: string };

export type ServiceConfig = {
  /** Chrome debugging endpoint per browser name. */
  browsers: Record<string, string>;
  /** Unix socket for the consumer API. */
  socket: string;
  /** Loopback port the live view is served on (0 picks one). */
  port: number;
  /** Base of handoff links; defaults to the loopback address. */
  linkBase?: string;
  /** Timers for the wait and idle clocks; the real ones by default. */
  clock?: Clock;
  /** Where the record is kept. */
  stateDir: string;
  /** The journal: lifecycle lines. stderr by default. */
  log?: (line: string) => void;
  /** Apple push keys, team id, topic and hosts; those in the environment by default. */
  apns?: ApnsConfig;
};

/** A live view connection is pending until its hello, then driving or watching ("another device"). */
type ViewData = {
  handoff: Handoff | null;
  role: "pending" | "driving" | "watching";
  ended: Ended | null;
  /** The app's installation id, when the app opened the link with `?device=`. */
  device: string | null;
};
type LiveView = ServerWebSocket<ViewData>;
type Ended = { how: string; detail: string };

/** Timers, injectable so tests run the lifecycle on a fake clock. */
export type Clock = {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(t: unknown): void;
  now(): number;
};
const realClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (t) => clearTimeout(t as Timer),
};

type Handoff = {
  id: string;
  /** Handoffs are keyed by browser and tab id; a repeat request joins. */
  key: string;
  browser: string;
  consumer: string;
  reason: string;
  tabId: string;
  site: string;
  created: number;
  openedAt: number | null;
  /** Gestures relayed to the page, by kind; recorded as counts only. */
  gestures: Record<string, number>;
  tab: TabConnection;
  viewer: LiveView | null;
  /** The driving device's secret, set by the first live view to say hello. */
  claim: string | null;
  /** Other devices, shown "Being handled on another device" and never a frame. */
  watchers: Set<LiveView>;
  opened: boolean;
  frame: { w: number; h: number } | null;
  /** What the owner's devices are told; the same for every push about this handoff. */
  notice: Notice;
  /** Names of the devices Apple accepted the first push for. */
  notified: string[];
  /** The driving device's installation id, when the app said which it is. */
  drivenBy: string | null;
  /** Each waiting request; it receives the outcome, or null when cancelled. */
  waiters: Set<(line: OutcomeLine | null) => void>;
  /** Owner input (or the first open): stops the wait clock and restarts the idle clock. */
  touch: () => void;
  /** The gate's rectangle from the request, if the consumer gave one. */
  gate: Gate | null;
  /** Where the left button is held during a drag, or null. */
  held: { x: number; y: number } | null;
  /** The Chrome debugging endpoint the tab is on. */
  chrome: string;
  /** Where the tab is now, for the address strip; `site` stays the hostname it was created on. */
  place: Site;
  /** The site-change notice, until the owner taps it away: the hostname the owner last knew. */
  moved: { was: string } | null;
  /** A JavaScript dialog Chrome holds open, waiting for the owner's answer. */
  dialog: Dialog | null;
  /** "cancelled" is how a handoff ends with no consumer left; it is not an outcome. */
  end: (how: Outcome | "cancelled", detail?: string) => void;
};

/** A page's alert, confirm, prompt or beforeunload, as the phone shows it. `from` is the hostname of
 * the frame that opened it, so a page cannot pass its words off as another site's or the app's. */
type Dialog = { kind: string; message: string; from: string };
/** Page-controlled text shown on the phone is cut to this many characters. */
const DIALOG_MESSAGE_MAX = 500;
/** The longest answer to a prompt passed on to the page. */
const PROMPT_TEXT_MAX = 1000;

const HEARTBEAT_MS = 15_000;
const MINUTE = 60_000;
/** An opened handoff ends as timed out after this long with no input from the owner. */
const IDLE_MS = 3 * MINUTE;
const DAY = 24 * 60 * MINUTE;

export function startService(config: ServiceConfig) {
  const handoffs = new Map<string, Handoff>();
  const clock = config.clock ?? realClock;
  const log = config.log ?? ((line: string) => console.error(line));
  // Ended handoffs live in the record, so their link shows how they ended for 90 days, across restarts.
  const record = openRecord(config.stateDir);
  const iso = (t: number | null) => (t === null ? null : new Date(t).toISOString());
  /** The record's fields for a handoff; journal lines carry exactly these. */
  const fields = (
    h: Handoff,
    ended: number | null = null,
    how: How | null = null,
    cause = "",
  ): RecordLine => ({
    handoff: h.id,
    consumer: h.consumer,
    reason: h.reason,
    browser: h.browser,
    tab: h.tabId,
    site: h.site,
    created: iso(h.created) as string,
    opened: iso(h.openedAt),
    ended: iso(ended),
    notified: [...h.notified],
    // The driving device's name, when the app said which device it is.
    opened_by: devices.list().find((d) => d.installation === h.drivenBy)?.name ?? null,
    how,
    cause,
    gestures: { ...h.gestures },
  });
  // Pruning: at start, then daily.
  let pruneTimer: unknown = null;
  const prune = () => {
    record.prune(clock.now());
    pruneTimer = clock.setTimeout(prune, DAY);
  };
  prune();
  /** Each browser's identity when its handoffs began, to tell a restart from a closed tab. */
  const identities = new Map<string, string | null>();
  const devices = openDevices(config.stateDir);
  const apns = config.apns ?? apnsFromEnv();
  const notify = notifier(devices, apnsSender(apns), clock);
  if (!apns.keys.sandbox && !apns.keys.production)
    console.error(
      "pushes are off: no Apple push keys in the environment (APNS_TEAM_ID, APNS_*_KEY_ID, APNS_*_KEY_P8_BASE64)",
    );
  const linkFor = (id: string) => `${config.linkBase ?? `http://127.0.0.1:${server.port}`}/h/${id}`;

  /** The tab's connection closed: a restarted (or unreachable) browser fails all of its handoffs. */
  async function lostTab(h: Handoff, chrome: string) {
    const now = await browserIdentity(chrome);
    if (!handoffs.has(h.id)) return;
    if (now === null || now !== identities.get(h.browser)) {
      for (const o of [...handoffs.values()])
        if (o.browser === h.browser) o.end("failed", "browser-restarted");
    } else h.end("failed", "tab-closed");
  }

  async function createHandoff(req: Request): Promise<Response> {
    const body = (await req.json()) as {
      tab: string;
      consumer: string;
      reason: string;
      browser: string;
      wait?: number;
      gate?: Gate;
    };
    const chrome = config.browsers[body.browser];
    const fail = (detail: string) =>
      Response.json({ outcome: "failed", handoff: "", site: "", detail } satisfies OutcomeLine);
    if (!chrome) return fail("unknown-browser");
    const key = `${body.browser}/${body.tab.toUpperCase()}`;
    const open = () => [...handoffs.values()].find((o) => o.key === key);
    let h = open();
    // Nobody to tell: fail at once, before anything is asked of Chrome.
    if (!h && !notify.any()) return fail("no-device");
    if (!h) {
      const identity = await browserIdentity(chrome);
      const found = await findTab(chrome, body.tab).catch(() => null);
      if (!found) return fail("tab-not-found");
      const tab = await TabConnection.open(chrome, found.id).catch(() => null);
      if (!tab) return fail("tab-not-found");
      h = open(); // another request for the tab may have created it meanwhile
      if (h) tab.close();
      else {
        if (![...handoffs.values()].some((o) => o.browser === body.browser))
          identities.set(body.browser, identity);
        h = newHandoff(key, body, found, tab, chrome);
      }
    } else log(`handoff joined ${JSON.stringify({ ...fields(h), consumer: body.consumer })}`);
    return waitOn(h, req, h.waiters.size > 0);
  }

  function newHandoff(
    key: string,
    body: { tab: string; consumer: string; reason: string; browser: string; wait?: number; gate?: Gate },
    found: Tab,
    tab: TabConnection,
    chrome: string,
  ): Handoff {
    let id: string;
    do id = `h_${randomHex(16)}`;
    while (handoffs.has(id) || record.has(id));
    const wait =
      Number.isInteger(body.wait) && (body.wait as number) >= 1 && (body.wait as number) <= 60
        ? (body.wait as number)
        : 10;
    let timer: unknown = null;
    let reminder: unknown = null;
    const h: Handoff = {
      id,
      key,
      browser: body.browser,
      consumer: body.consumer,
      reason: body.reason,
      tabId: body.tab.toUpperCase(),
      site: found.hostname,
      chrome,
      place: siteOf(found.url),
      moved: null,
      dialog: null,
      created: clock.now(),
      openedAt: null,
      gestures: {},
      tab,
      viewer: null,
      claim: null,
      watchers: new Set(),
      opened: false,
      frame: null,
      notice: {
        id,
        consumer: body.consumer,
        reason: body.reason,
        site: found.hostname,
        link: linkFor(id),
        waitEnds: Date.now() + wait * MINUTE,
      },
      notified: [],
      drivenBy: null,
      waiters: new Set(),
      touch() {
        if (!handoffs.has(id)) return;
        clock.clearTimeout(timer);
        clock.clearTimeout(reminder);
        timer = clock.setTimeout(() => h.end("timed_out"), IDLE_MS);
      },
      gate: body.gate ?? null,
      held: null,
      end(how, detail = "") {
        if (!handoffs.delete(id)) return;
        const line = fields(h, clock.now(), how, detail);
        record.append(line);
        clock.clearTimeout(timer);
        if (h.held) release(tab, h.held.x, h.held.y); // never hand the tab back with the button held
        h.held = null;
        clock.clearTimeout(reminder);
        void notify.ended(h.notice, how, detail, h.drivenBy, Date.now());
        if (h.opened) {
          // A dialog still open is dismissed, as Cancel. Left open, it outlives this connection with
          // nobody able to answer it: a new session's Page.enable hangs and it is told "No dialog is
          // showing" (measured on Chrome 155), so the agent would get back a frozen tab.
          if (h.dialog) tab.send("Page.handleJavaScriptDialog", { accept: false });
          tab.send("Page.stopScreencast");
          tab.send("Emulation.setFocusEmulationEnabled", { enabled: false });
          tab.send("Page.setInterceptFileChooserDialog", { enabled: false });
        }
        tab.close();
        for (const v of [h.viewer, ...h.watchers]) {
          v?.send(JSON.stringify({ t: "ended", how, ...(detail && { detail }) }));
          v?.close();
        }
        log(`handoff ended ${JSON.stringify(line)}`);
        const out = how === "cancelled" ? null : { outcome: how, handoff: id, site: h.site, detail };
        for (const w of h.waiters) w(out);
      },
    };
    handoffs.set(id, h);
    // The wait clock: nobody opening the handoff in time ends it as timed out.
    timer = clock.setTimeout(() => h.end("timed_out"), wait * MINUTE);
    // One reminder with sound at half the wait, unless the handoff is opened first.
    reminder = clock.setTimeout(
      () => {
        if (!h.opened) void notify.reminder(h.notice);
      },
      (wait * MINUTE) / 2,
    );
    // Each device as Apple accepts it, so one still being retried when the handoff ends is not lost.
    void notify.created(h.notice, (name) => h.notified.push(name));
    tab.onClosed = () => void lostTab(h, chrome);
    tab.onPageEvent = (method, params) => pageEvent(h, method, params);
    tab.onFrame = (f) => {
      h.frame = { w: f.w, h: f.h };
      const v = h.viewer;
      if (!v || v.getBufferedAmount() > 1_500_000) return; // drop when the phone falls behind
      v.send(JSON.stringify({ t: "frame", w: f.w, h: f.h }));
      v.send(f.jpeg);
    };
    log(`handoff created ${JSON.stringify(fields(h))}`);
    return h;
  }

  /** One request waiting on a handoff: streams the link, heartbeats, then the outcome line. */
  function waitOn(h: Handoff, req: Request, joined: boolean): Response {
    const link = `${config.linkBase ?? `http://127.0.0.1:${server.port}`}/h/${h.id}`;
    const enc = new TextEncoder();
    let finish: (line: OutcomeLine | null) => void = () => {};
    const ended = new Promise<OutcomeLine | null>((r) => (finish = r));
    h.waiters.add(finish);

    // A waiting request disconnecting drops it; when the last one goes, the handoff is cancelled.
    const leave = () => {
      h.waiters.delete(finish);
      if (h.waiters.size === 0) h.end("cancelled");
    };
    // A request gone while the tab was being looked up leaves at once.
    if (req.signal.aborted) leave();
    else req.signal.addEventListener("abort", leave);

    const stream = new ReadableStream({
      async start(c) {
        // The request may already be gone (a killed command); its stream is then closed.
        const write = (o: object) => {
          try {
            c.enqueue(enc.encode(`${JSON.stringify(o)}\n`));
          } catch {}
        };
        write(joined ? { link, joined: true } : { link });
        const beat = setInterval(() => write({ heartbeat: true }), HEARTBEAT_MS);
        const line = await ended;
        clearInterval(beat);
        if (line) write(line);
        try {
          c.close();
        } catch {}
      },
    });
    return new Response(stream, { headers: { "content-type": "application/x-ndjson" } });
  }

  // The consumer API: only on the local socket.
  rmSync(config.socket, { force: true });
  const api = Bun.serve({
    unix: config.socket,
    // A request waits as long as its handoff does; Bun's default would drop it after 10 s.
    // Bun's types omit idleTimeout for unix sockets, but it applies there.
    ...({ idleTimeout: 0 } as object),
    fetch(req) {
      const u = new URL(req.url);
      if (req.method === "POST" && u.pathname === "/handoffs") {
        return createHandoff(req);
      }
      // How many handoffs are waiting and open: what `just deploy` checks before a restart.
      if (req.method === "GET" && u.pathname === "/handoffs") {
        const open = [...handoffs.values()].filter((h) => h.opened).length;
        return Response.json({ waiting: handoffs.size - open, open });
      }
      return new Response("not found", { status: 404 });
    },
  });
  chmodSync(config.socket, 0o600);

  // The live view: loopback port, behind the tailnet proxy. It never serves the consumer API.
  const server = Bun.serve<ViewData>({
    port: config.port,
    hostname: "127.0.0.1",
    // It takes live view sockets and small registrations, never anything large.
    maxRequestBodySize: 64 * 1024,
    fetch(req, srv) {
      const u = new URL(req.url);
      if (u.pathname === "/healthz") return new Response("ok");
      if (u.pathname === "/devices" && req.method === "POST") return register(req);
      if (u.pathname === "/waiting" && req.method === "GET") return waiting();
      const m = u.pathname.match(/^\/h\/(h_[0-9a-f]{32})(\/ws)?$/);
      const h = (m && handoffs.get(m[1] as string)) ?? null;
      const line = !h && m ? record.find(m[1] as string, clock.now()) : null;
      const ended = line ? { how: line.how as string, detail: line.cause } : null;
      if (!m || (!h && !ended)) return new Response("not found", { status: 404 });
      // Any device gets the page; the live view connection decides who drives. A doubled first
      // request (Safari) is two page loads and claims nothing.
      if (!m[2])
        return new Response(h ? liveViewPage : endedPage(ended as Ended), {
          headers: {
            "content-type": "text/html; charset=utf-8",
            "cache-control": "no-store",
            // How it ended, for the app, which shows its own ended screen for a dead link.
            ...(!h && endedHeaders(ended as Ended)),
          },
        });
      const device = u.searchParams.get("device");
      const data = {
        handoff: h,
        role: "pending",
        ended,
        device: device && /^[A-Za-z0-9-]{8,64}$/.test(device) ? device : null,
      };
      return srv.upgrade(req, { data: data as ViewData })
        ? undefined
        : new Response("upgrade failed", { status: 400 });
    },
    websocket: {
      open(ws) {
        // A view reconnecting after the end is told how it ended. Others wait for their hello.
        if (ws.data.ended) {
          const { how, detail } = ws.data.ended;
          ws.send(JSON.stringify({ t: "ended", how, ...(detail && { detail }) }));
          ws.close();
        }
      },
      message(ws, raw) {
        const h = ws.data.handoff;
        if (!h || !handoffs.has(h.id)) return;
        let m: {
          t?: unknown;
          x?: unknown;
          y?: unknown;
          claim?: unknown;
          phase?: unknown;
          dir?: unknown;
          accept?: unknown;
          text?: unknown;
        };
        try {
          m = JSON.parse(String(raw));
        } catch {
          return;
        }
        if (typeof m !== "object" || m === null) return;
        if (ws.data.role === "pending") {
          if (m.t === "hello") hello(ws, h, m.claim);
          return;
        }
        if (h.viewer !== ws) return;
        h.touch(); // any message from the driving device is input
        if (m.t === "done") h.end("resolved");
        else if (m.t === "gave_up") h.end("gave_up");
        else if (m.t === "tap" && h.frame && typeof m.x === "number" && typeof m.y === "number") {
          const x = Math.round(Math.min(Math.max(m.x, 0), h.frame.w));
          const y = Math.round(Math.min(Math.max(m.y, 0), h.frame.h));
          tap(h.tab, x, y);
          count(h, "tap");
        } else if (m.t === "key") {
          // Typed text and panel keys: built here, refused unless printable or a panel key. Never counted.
          for (const c of keyCalls(m as Record<string, unknown>) ?? []) h.tab.send(c.method, c.params);
        } else if (m.t === "scroll" && h.frame) {
          const c = scrollCall(m as Record<string, unknown>, h.frame);
          if (c) h.tab.send(c.method, c.params);
        } else if (m.t === "drag" && h.frame && typeof m.x === "number" && typeof m.y === "number") {
          // A drag is a gesture from the phone (press, moves, release); the mouse events are built here.
          const x = Math.round(Math.min(Math.max(m.x, 0), h.frame.w));
          const y = Math.round(Math.min(Math.max(m.y, 0), h.frame.h));
          if (m.phase === "press") {
            if (h.held) release(h.tab, h.held.x, h.held.y);
            press(h.tab, x, y);
            count(h, "drag");
            h.held = { x, y };
          } else if (m.phase === "move" && h.held) {
            mouse(h.tab, { type: "mouseMoved", x, y, button: "left", buttons: 1 });
            h.held = { x, y };
          } else if (m.phase === "release" && h.held) {
            release(h.tab, x, y);
            h.held = null;
          }
        } else if (m.t === "dialog" && h.dialog && typeof m.accept === "boolean") {
          // The owner's answer. A prompt's text goes to the page and nowhere else: never logged or recorded.
          const text = h.dialog.kind === "prompt" && m.accept && typeof m.text === "string" ? m.text : null;
          h.tab.send("Page.handleJavaScriptDialog", {
            accept: m.accept,
            ...(text !== null && { promptText: text.slice(0, PROMPT_TEXT_MAX) }),
          });
          h.dialog = null;
        } else if (m.t === "dismiss") h.moved = null; // the site-change notice, tapped away
      },
      close(ws) {
        const h = ws.data.handoff;
        if (!h) return;
        h.watchers.delete(ws);
        if (h.viewer !== ws) return;
        h.viewer = null;
        if (h.held) release(h.tab, h.held.x, h.held.y); // never leave the button held
        h.held = null;
        if (handoffs.has(h.id)) h.tab.send("Page.stopScreencast");
      },
    },
  });

  /**
   * A device registers to be told of handoffs: the app, each time it opens on the tailnet. The answer
   * says nothing about other devices or about handoffs.
   */
  async function register(req: Request): Promise<Response> {
    const bad = (error: string, status = 400) => Response.json({ error }, { status });
    const text = await req.text().catch(() => null);
    if (text === null || text.length > 4096) return bad("body too large", 413);
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return bad("body must be JSON");
    }
    const d = parseRegistration(body);
    if (typeof d === "string") return bad(d);
    devices.register(d, Date.now());
    console.error(`device registered: ${d.name} (${d.environment})`);
    return new Response(null, { status: 204 });
  }

  /**
   * The handoffs waiting now, for the app's list: oldest first, each with what its notification already
   * shows (consumer, reason, hostname), when it was created, and its link. A handoff a device has opened
   * is left out entirely. Anything on the tailnet can call this; the link is what lets a device open a
   * waiting handoff, which the design accepts (tailnet membership is the boundary, no pairing step).
   * Never a picture, a claim secret, or anything about devices.
   */
  function waiting(): Response {
    const list = [...handoffs.values()]
      .filter((h) => !h.opened)
      .sort((a, b) => a.created - b.created)
      .map((h) => ({
        consumer: h.consumer,
        reason: h.reason,
        site: h.site,
        created: iso(h.created) as string,
        link: linkFor(h.id),
      }));
    return Response.json({ waiting: list }, { headers: { "cache-control": "no-store" } });
  }

  /** The first hello claims the handoff; only the claim's holder drives after that. */
  function hello(ws: LiveView, h: Handoff, claim: unknown) {
    if (h.claim === null) {
      h.claim = randomHex(32);
      ws.send(JSON.stringify({ t: "claim", claim: h.claim }));
      return drive(ws, h);
    }
    if (typeof claim === "string" && sameSecret(claim, h.claim)) return drive(ws, h);
    ws.data.role = "watching";
    h.watchers.add(ws);
    ws.send(JSON.stringify({ t: "elsewhere" }));
  }

  /** The driving device (re)connects; a connection it left behind is closed without an end. */
  function drive(ws: LiveView, h: Handoff) {
    ws.data.role = "driving";
    if (ws.data.device) h.drivenBy = ws.data.device;
    const old = h.viewer;
    h.viewer = ws;
    old?.close(4000, "replaced");
    // Nothing is enabled in Chrome until the live view is opened.
    if (!h.opened) {
      h.opened = true;
      h.openedAt = clock.now();
      h.touch(); // opening stops the wait clock and starts the idle clock
      h.tab.send("Emulation.setFocusEmulationEnabled", { enabled: true });
      // Dialogs, file pickers, new windows and navigations are reported from here on.
      h.tab.send("Page.enable");
      h.tab.send("Page.setInterceptFileChooserDialog", { enabled: true });
      // The tab may have moved since the handoff was created; Chrome's tab list says where it is now.
      void findTab(h.chrome, h.tabId)
        .then((t) => t && navigated(h, t.url))
        .catch(() => {});
    }
    h.tab.send("Page.startScreencast", { format: "jpeg", quality: 60, maxWidth: 1600, maxHeight: 1600 });
    ws.send(JSON.stringify(siteMessage(h.place)));
    if (h.moved) ws.send(JSON.stringify({ t: "moved", now: h.place.host, was: h.moved.was }));
    if (h.dialog) ws.send(JSON.stringify({ t: "dialog", ...h.dialog }));
    if (h.gate) ws.send(JSON.stringify({ t: "gate", ...h.gate }));
  }

  /** Tells the driving device, if one is connected. */
  const tell = (h: Handoff, m: object) => h.viewer?.send(JSON.stringify(m));

  /** The tab's main frame is on a new URL: the strip follows it, and a new site raises the notice. */
  function navigated(h: Handoff, url: string) {
    const was = h.place;
    h.place = siteOf(url);
    if (h.place.host === was.host && h.place.insecure === was.insecure) return;
    tell(h, siteMessage(h.place));
    if (h.place.domain === was.domain) return;
    // The notice names the site the owner last knew, through any number of hops, until tapped away.
    const known = h.moved?.was ?? was.host;
    h.moved = siteOf(`https://${known}`).domain === h.place.domain ? null : { was: known };
    tell(h, h.moved ? { t: "moved", now: h.place.host, was: known } : { t: "moved", now: null });
  }

  /** What Chrome reports once the live view is open. The service reads nothing else from the tab. */
  function pageEvent(h: Handoff, method: string, p: Record<string, unknown>) {
    if (!handoffs.has(h.id) || !h.opened) return;
    if (method === "Page.frameNavigated") {
      const f = p.frame as { parentId?: string; url?: string } | undefined;
      // Only the main frame: a subframe's URL is never looked at.
      if (f && !f.parentId && typeof f.url === "string") navigated(h, f.url);
    } else if (method === "Page.javascriptDialogOpening") {
      const message = String(p.message ?? "");
      h.dialog = {
        kind: String(p.type ?? "alert"),
        message: message.length > DIALOG_MESSAGE_MAX ? `${message.slice(0, DIALOG_MESSAGE_MAX)}…` : message,
        from: siteOf(String(p.url ?? "")).host || h.place.host,
      };
      tell(h, { t: "dialog", ...h.dialog });
    } else if (method === "Page.javascriptDialogClosed") {
      h.dialog = null;
      tell(h, { t: "dialog-closed" });
    } else if (method === "Page.fileChooserOpened") tell(h, { t: "notice", what: "file" });
    else if (method === "Page.windowOpen") tell(h, { t: "notice", what: "window" }); // never followed or attached to
  }

  return {
    port: server.port as number,
    stop() {
      clock.clearTimeout(pruneTimer);
      for (const h of handoffs.values()) h.end("failed", "service-restarted");
      notify.stop(); // the end updates just sent get one try each; no retry timer outlives the service
      server.stop(true);
      // Close the socket gracefully, so each waiting command receives its line before the process exits.
      const closed = Promise.race([api.stop(), Bun.sleep(2000)]).then(() => api.stop(true));
      rmSync(config.socket, { force: true });
      return closed;
    },
  };
}

const mouse = (tab: TabConnection, p: Record<string, unknown>) =>
  tab.send("Input.dispatchMouseEvent", { pointerType: "mouse", ...p });

/** Approach, then press with pressure, as a mouse does. */
function press(tab: TabConnection, x: number, y: number) {
  mouse(tab, { type: "mouseMoved", x: x - 5, y: y - 3, button: "none", buttons: 0 });
  mouse(tab, { type: "mouseMoved", x, y, button: "none", buttons: 0 });
  mouse(tab, { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1, force: 0.5 });
}

function release(tab: TabConnection, x: number, y: number) {
  mouse(tab, { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 });
}

/** Counts a gesture by its kind; the record keeps the counts, never where it landed. */
function count(h: Handoff, kind: string) {
  h.gestures[kind] = (h.gestures[kind] ?? 0) + 1;
}

/** A click that looks like a mouse to the page: approach, press with pressure, release. */
function tap(tab: TabConnection, x: number, y: number) {
  press(tab, x, y);
  release(tab, x, y);
}

const randomHex = (bytes: number) =>
  Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString("hex");

function sameSecret(a: string, b: string) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** The address strip: the hostname only, never a path or query. */
const siteMessage = (p: Site) => ({ t: "site", site: p.host, domain: p.domain, insecure: p.insecure });

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const endedHeaders = ({ how, detail }: Ended): Record<string, string> => ({
  "x-handoff-ended": how,
  ...(detail && { "x-handoff-detail": detail }),
});

/** The only thing a link shows after the end: that it ended, and how. Never the page. */
/** The ended screen's mark for each way a handoff ends: the same glyphs as the live view's. */
const ENDED_MARK: Record<string, string> = {
  resolved: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
  gave_up: '<path d="M5.5 21V4M5.5 4.5h12l-2.5 4 2.5 4h-12"/>',
  timed_out: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.25 2"/>',
  failed: '<path d="M12 3.5 2.5 20h19L12 3.5z"/><path d="M12 10v4.5M12 17.25v.01"/>',
};

function endedPage({ how, detail }: Ended) {
  const said = `${how.replaceAll("_", " ")}${detail ? ` (${detail})` : ""}`;
  const tone = how === "resolved" ? "#5ab9fc" : how === "failed" ? "#ff8a7a" : "#9aa3b2";
  return `<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="color-scheme" content="dark">
<meta name="theme-color" content="#131824">
<title>Browser Handoff</title>
<style>
  html { font: -apple-system-body; }
  html, body { margin: 0; height: 100%; background: #0a0d14; color: #e9edf3; }
  html { font-family: -apple-system, system-ui, "Segoe UI", Roboto, sans-serif; -webkit-text-size-adjust: 100%; }
  body { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 6px; box-sizing: border-box; min-height: 100dvh; padding: max(24px, env(safe-area-inset-top)) 24px max(24px, env(safe-area-inset-bottom)); text-align: center; font-size: 1rem; line-height: 1.35; }
  .mark { display: grid; place-items: center; width: 64px; height: 64px; margin-bottom: 10px; border-radius: 50%; background: #1e2533; border: 1px solid rgb(233 237 243 / 0.13); color: ${tone}; }
  svg { width: 30px; height: 30px; fill: none; stroke: currentColor; stroke-width: 1.75; stroke-linecap: round; stroke-linejoin: round; }
  h1 { margin: 0; font-size: 1.375rem; font-weight: 650; line-height: 1.25; }
  p { margin: 0; max-width: 32ch; color: #9aa3b2; }
  .how { color: #e9edf3; font-size: 1.0625rem; }
</style>
<span class="mark"><svg viewBox="0 0 24 24" aria-hidden="true">${ENDED_MARK[how] ?? '<path d="M6 6l12 12M18 6 6 18"/>'}</svg></span>
<h1>Handoff ended</h1>
<p class="how">${escapeHtml(said)}</p>
<p>You can close this page.</p>
`;
}
