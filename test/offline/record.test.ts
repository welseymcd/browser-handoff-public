// The record: one line per ended handoff, the journal's lifecycle lines, `log`, pruning, and dead
// links answered from the record across a restart. Only through the outer edges and the file.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeClock } from "../harness/clock";
import { fakeChrome } from "../harness/fake-chrome";
import { openLiveView, testService, until } from "../harness/service";

const TAB = "A1B2C3D4E5F60718293A4B5C6D7E8F90";
const OTHER = "B1B2C3D4E5F60718293A4B5C6D7E8F90";
const args = (tab = TAB, consumer = "my-agent") => [
  "--tab",
  tab,
  "--consumer",
  consumer,
  "--reason",
  "reCAPTCHA on the sign-up form",
];
const DAY = 86_400_000;
const START = Date.parse("2026-12-05T09:00:00Z");
const MAIN = join(import.meta.dir, "../../src/main.ts");

let chrome: ReturnType<typeof fakeChrome>;
let time: ReturnType<typeof fakeClock>;
let stateDir: string;
let services: ReturnType<typeof testService>[];
const start = () => {
  const s = testService(chrome.http, { clock: time.clock, stateDir });
  services.push(s);
  return s;
};
const recordFile = () => join(stateDir, "handoffs.jsonl");
const recordLines = () =>
  readFileSync(recordFile(), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
/** A line as the service writes it, for seeding the record directly. */
const seeded = (id: string, endedAt: number) => ({
  handoff: id,
  consumer: "my-agent",
  reason: "reCAPTCHA on the sign-up form",
  browser: "host",
  tab: TAB,
  site: "shop.example.com",
  created: new Date(endedAt - 60_000).toISOString(),
  opened: null,
  ended: new Date(endedAt).toISOString(),
  notified: [],
  opened_by: null,
  how: "timed_out",
  cause: "",
  gestures: {},
});
const seed = (...lines: object[]) =>
  writeFileSync(recordFile(), lines.map((l) => `${JSON.stringify(l)}\n`).join(""));
const id = (n: number) => `h_${String(n).padStart(32, "0")}`;

beforeEach(() => {
  chrome = fakeChrome([
    { id: TAB, url: "https://shop.example.com/acme/123/signup" },
    { id: OTHER, url: "https://shop.example.net/acme" },
  ]);
  time = fakeClock(START);
  stateDir = mkdtempSync(join(tmpdir(), "browser-handoff-state-"));
  services = [];
});
afterEach(() => {
  for (const s of services) s.stop();
  chrome.stop();
  rmSync(stateDir, { recursive: true, force: true });
});

describe("the record", () => {
  test("one line per ended handoff with the documented fields, including cancelled and the failure cause", async () => {
    const svc = start();
    // Resolved after two taps.
    const r = svc.request(args());
    const link = await r.link;
    time.advance(30_000);
    const view = await openLiveView(link);
    await view.waitForFrames();
    view.tap(100, 100);
    view.tap(200, 200);
    await until(
      () => chrome.methods().filter((m) => m.method === "Input.dispatchMouseEvent").length === 8,
      "taps",
    );
    time.advance(15_000);
    view.done();
    expect((await r.done).exitCode).toBe(0);

    // Failed: the tab closed while waiting.
    const f = svc.request(args(OTHER, "other-consumer"));
    await f.link;
    await until(() => chrome.attached(OTHER) === 1, "the service to hold the tab");
    chrome.closeTab(OTHER);
    expect((await f.done).line).toMatchObject({ outcome: "failed", detail: "tab-closed" });

    // Cancelled: the only waiting command went away.
    const c = svc.request(args());
    await c.link;
    c.kill();
    await until(() => recordLines().length === 3, "the cancelled line");

    const [resolved, failed, cancelled] = recordLines();
    expect(resolved).toEqual({
      handoff: link.split("/").pop(),
      consumer: "my-agent",
      reason: "reCAPTCHA on the sign-up form",
      browser: "host",
      tab: TAB,
      site: "shop.example.com",
      created: "2026-12-05T09:00:00.000Z",
      opened: "2026-12-05T09:00:30.000Z",
      ended: "2026-12-05T09:00:45.000Z",
      notified: [],
      opened_by: null,
      how: "resolved",
      cause: "",
      gestures: { tap: 2 },
    });
    expect(failed).toMatchObject({
      consumer: "other-consumer",
      tab: OTHER,
      site: "shop.example.net",
      opened: null,
      how: "failed",
      cause: "tab-closed",
      gestures: {},
    });
    expect(cancelled).toMatchObject({ how: "cancelled", cause: "" });
  });

  test("the journal's lifecycle lines carry the record's fields and nothing else", async () => {
    const svc = start();
    const r = svc.request(args());
    await r.link;
    const j = svc.request(args(TAB, "second-consumer"));
    await j.link;
    chrome.closeTab(TAB);
    await r.done;
    await j.done;

    const events = svc.journal.map((l) => {
      const m = l.match(/^handoff (created|joined|ended) (\{.*\})$/);
      expect(m, l).not.toBeNull();
      return { event: m?.[1], fields: JSON.parse(m?.[2] as string) };
    });
    expect(events.map((e) => e.event)).toEqual(["created", "joined", "ended"]);
    const [line] = recordLines();
    expect(events[2]?.fields).toEqual(line);
    for (const e of events) expect(Object.keys(e.fields)).toEqual(Object.keys(line));
    expect(events[0]?.fields).toMatchObject({ consumer: "my-agent", ended: null, how: null });
    // A joined line names the consumer that joined.
    expect(events[1]?.fields).toMatchObject({ handoff: line.handoff, consumer: "second-consumer" });
  });
});

describe("pruning", () => {
  test("lines older than 90 days are pruned at start", () => {
    seed(seeded(id(1), START - 91 * DAY), seeded(id(2), START - 89 * DAY), seeded(id(3), START - DAY));
    start();
    expect(recordLines().map((l) => l.handoff)).toEqual([id(2), id(3)]);
  });

  test("and daily, on the service's clock", () => {
    seed(seeded(id(1), START - 89 * DAY - DAY / 2), seeded(id(2), START - 10 * DAY));
    start();
    expect(recordLines()).toHaveLength(2);
    time.advance(DAY - 1);
    expect(recordLines()).toHaveLength(2);
    time.advance(1);
    expect(recordLines().map((l) => l.handoff)).toEqual([id(2)]);
  });
});

describe("a dead link", () => {
  test("is answered from the record after a restart, for 90 days, then says not found", async () => {
    const first = start();
    const r = first.request(args());
    const link = await r.link;
    await until(() => chrome.attached(TAB) === 1, "the service to hold the tab");
    chrome.closeTab(TAB);
    await r.done;
    first.stop();
    services = [];

    const hid = link.split("/").pop() as string;
    const second = start();
    const url = `http://127.0.0.1:${second.port}/h/${hid}`;
    const res = await fetch(url);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-handoff-ended")).toBe("failed");
    expect(res.headers.get("x-handoff-detail")).toBe("tab-closed");
    const html = await res.text();
    expect(html).toContain("Handoff ended");
    expect(html).toContain("failed (tab-closed)");
    expect(html).not.toContain("shop.example.com");
    // A live view reconnecting is told how it ended.
    const view = await openLiveView(url);
    await view.closed;
    expect(view.messages).toEqual([{ t: "ended", how: "failed", detail: "tab-closed" }]);

    time.advance(89 * DAY);
    expect((await fetch(url)).status).toBe(200);
    time.advance(DAY);
    expect((await fetch(url)).status).toBe(404);
    expect((await fetch(`${url}/ws`)).status).toBe(404);
    // And an id that never existed.
    expect((await fetch(`http://127.0.0.1:${second.port}/h/${id(9)}`)).status).toBe(404);
  });
});

describe("browser-handoff log", () => {
  const log = async (...argv: string[]) => {
    const proc = Bun.spawn(["bun", MAIN, "log", ...argv], {
      env: { ...process.env, BROWSER_HANDOFF_STATE_DIR: stateDir, TZ: "UTC" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr] = [await new Response(proc.stdout).text(), await new Response(proc.stderr).text()];
    return { stdout, stderr, exitCode: await proc.exited };
  };

  test("prints the record newest last; --since limits it by a duration or a date; no service needed", async () => {
    const now = Date.now();
    const at = (t: number) => ({ ...seeded(id(0), t) });
    // Out of order in the file on purpose.
    seed(
      {
        ...at(now - 2 * DAY),
        handoff: id(2),
        how: "resolved",
        opened: new Date(now - 2 * DAY - 30_000).toISOString(),
        gestures: { tap: 3, drag: 1 },
      },
      { ...at(now - 10 * DAY), handoff: id(1), how: "failed", cause: "tab-closed" },
      { ...at(now - 60_000), handoff: id(3), how: "cancelled" },
    );
    const all = await log();
    expect(all.exitCode).toBe(0);
    const order = (s: string) =>
      [id(1), id(2), id(3)].filter((h) => s.includes(h)).sort((a, b) => s.indexOf(a) - s.indexOf(b));
    expect(order(all.stdout)).toEqual([id(1), id(2), id(3)]);
    expect(all.stdout).toContain(
      "failed (tab-closed)  shop.example.com  my-agent: reCAPTCHA on the sign-up form",
    );
    expect(all.stdout).toContain("3 taps, 1 drag");
    expect(all.stdout).toContain("notified no device; opened by nobody known");

    expect(order((await log("--since", "7d")).stdout)).toEqual([id(2), id(3)]);
    expect(order((await log("--since", "1h")).stdout)).toEqual([id(3)]);
    const d = new Date(now - 5 * DAY);
    const date = d.toISOString().slice(0, 10); // TZ is UTC
    expect(order((await log("--since", date)).stdout)).toEqual([id(2), id(3)]);

    const bad = await log("--since", "last tuesday");
    expect(bad.exitCode).toBe(2);
    expect(bad.stderr).toContain("--since must be like 7d");
  });

  test("an empty or missing record says so", async () => {
    const out = await log();
    expect(out.exitCode).toBe(0);
    expect(out.stdout).toBe("No handoffs in the record.\n");
  });
});
