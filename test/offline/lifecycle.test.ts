// The handoff's lifecycle on a fake clock: waits, idle, joins, cancels and failures.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fakeClock } from "../harness/clock";
import { fakeChrome } from "../harness/fake-chrome";
import { openLiveView, runRequest, testService, until } from "../harness/service";

const TAB = "A1B2C3D4E5F60718293A4B5C6D7E8F90";
const OTHER = "11112222333344445555666677778888";
const MIN = 60_000;
const args = (tab = TAB, extra: string[] = []) => [
  "--tab",
  tab,
  "--consumer",
  "my-agent",
  "--reason",
  "reCAPTCHA on the sign-up form",
  ...extra,
];

let chrome: ReturnType<typeof fakeChrome>;
let time: ReturnType<typeof fakeClock>;
let svc: ReturnType<typeof testService>;
beforeEach(() => {
  chrome = fakeChrome([
    { id: TAB, url: "https://shop.example.com/acme/123/signup" },
    { id: OTHER, url: "https://shop.example.net/acme/items/9" },
  ]);
  time = fakeClock();
  svc = testService(chrome.http, { clock: time.clock });
});
afterEach(() => {
  svc.stop();
  chrome.stop();
});

/** Whether the handoff behind a link is still waiting or open. */
// A live link serves the live view page; after the end it serves only the scriptless ended page.
const alive = async (link: string) => {
  const res = await fetch(link);
  return res.status === 200 && (await res.text()).includes("<script>");
};

describe("the wait clock", () => {
  test("nobody opening it ends it as timed out after the default 10 minutes, exit 11", async () => {
    const r = svc.request(args());
    const link = await r.link;
    time.advance(10 * MIN - 1);
    expect(await alive(link)).toBe(true);
    time.advance(1);
    const out = await r.done;
    expect(out.exitCode).toBe(11);
    expect(out.line).toMatchObject({ outcome: "timed_out", site: "shop.example.com", detail: "" });
    await until(() => chrome.attached(TAB) === 0, "the service to detach");
    expect(chrome.methods()).toEqual([]);
  });

  for (const [given, minutes] of [
    ["1", 1],
    ["60m", 60],
  ] as const) {
    test(`--wait ${given} waits ${minutes} minutes`, async () => {
      const r = svc.request(args(TAB, ["--wait", given]));
      const link = await r.link;
      time.advance(minutes * MIN - 1);
      expect(await alive(link)).toBe(true);
      time.advance(1);
      expect((await r.done).exitCode).toBe(11);
    });
  }

  for (const bad of ["0", "61", "90m", "5s", "1.5", "ten", "-1"]) {
    test(`--wait ${bad} exits 2 and creates no handoff`, async () => {
      const out = await svc.request(args(TAB, ["--wait", bad])).done;
      expect(out.exitCode).toBe(2);
      expect(out.stdout).toBe("");
      expect(out.stderr).toContain("--wait");
      expect(chrome.connections).toEqual([]);
    });
  }
});

describe("the idle clock", () => {
  test("opening stops the wait clock; 3 minutes without input then ends it as timed out", async () => {
    const r = svc.request(args(TAB, ["--wait", "1"]));
    const link = await r.link;
    const view = await openLiveView(link);
    await view.waitForFrames();
    time.advance(MIN); // the wait would have run out here
    expect(await alive(link)).toBe(true);
    time.advance(2 * MIN - 1);
    view.tap(10, 10); // input restarts the idle clock
    await until(
      () => chrome.methods().some((s) => s.method === "Input.dispatchMouseEvent"),
      "the tap to reach Chrome",
    );
    time.advance(3 * MIN - 1);
    expect(await alive(link)).toBe(true);
    time.advance(1);
    const out = await r.done;
    expect(out.exitCode).toBe(11);
    expect(out.line).toMatchObject({ outcome: "timed_out", detail: "" });
    await view.closed;
    expect(view.messages.at(-1)).toEqual({ t: "ended", how: "timed_out" });
  });

  test("a disconnected driving device counts as no input", async () => {
    const r = svc.request(args());
    const link = await r.link;
    const view = await openLiveView(link);
    await view.waitForFrames();
    view.close();
    await view.closed;
    time.advance(3 * MIN - 1);
    expect(await alive(link)).toBe(true);
    time.advance(1);
    expect((await r.done).line).toMatchObject({ outcome: "timed_out" });
  });
});

describe("joining", () => {
  test("a repeat request for the tab joins, gets the same outcome, and says its wait and reason were ignored", async () => {
    const first = svc.request(args(TAB, ["--wait", "2"]));
    const link = await first.link;
    const second = svc.request([
      "--tab",
      TAB.toLowerCase(),
      "--consumer",
      "other",
      "--reason",
      "x",
      "--wait",
      "60",
    ]);
    expect(await second.link).toBe(link);
    expect(chrome.connections).toEqual([TAB]); // one connection to the tab, one handoff
    time.advance(2 * MIN); // the first request's wait, not the second's
    const [a, b] = await Promise.all([first.done, second.done]);
    expect(a.exitCode).toBe(11);
    expect(b.exitCode).toBe(11);
    expect(b.line).toEqual(a.line);
    expect(b.stderr).toMatch(/joined the open handoff h_[0-9a-f]{32}.*--wait and --reason were ignored/);
    expect(a.stderr).not.toContain("joined");
  });

  test("an open handoff is joined too, and Done resolves every waiter", async () => {
    const first = svc.request(args());
    const view = await openLiveView(await first.link);
    await view.waitForFrames();
    const second = svc.request(args());
    await second.link;
    view.done();
    const [a, b] = await Promise.all([first.done, second.done]);
    expect([a.exitCode, b.exitCode]).toEqual([0, 0]);
    expect(b.line).toEqual(a.line);
  });
});

describe("cancelling", () => {
  test("SIGKILL of the only waiting command cancels the handoff", async () => {
    const r = svc.request(args());
    const view = await openLiveView(await r.link);
    await view.waitForFrames();
    r.kill("SIGKILL");
    await view.closed;
    expect(view.messages.at(-1)).toEqual({ t: "ended", how: "cancelled" });
    await until(() => chrome.attached(TAB) === 0, "the service to detach");
  });

  test("killing one of two waiters does not; killing the last does", async () => {
    const a = svc.request(args());
    const link = await a.link;
    const b = svc.request(args());
    await b.link;
    a.kill("SIGKILL");
    expect((await a.done).exitCode).toBe(137);
    await Bun.sleep(100);
    expect(await alive(link)).toBe(true);
    const view = await openLiveView(link);
    view.done();
    expect((await b.done).line).toMatchObject({ outcome: "resolved" });
    await view.closed;

    const c = svc.request(args());
    const link2 = await c.link;
    const d = svc.request(args());
    await d.link;
    c.kill();
    d.kill("SIGKILL");
    await until(async () => !(await alive(link2)), "the handoff to be cancelled");
    await until(() => chrome.attached(TAB) === 0, "the service to detach");
  });
});

describe("side by side", () => {
  test("handoffs for different tabs wait at once and end independently", async () => {
    const a = svc.request(args(TAB, ["--wait", "1"]));
    const b = svc.request(args(OTHER, ["--wait", "5"]));
    const [linkA, linkB] = await Promise.all([a.link, b.link]);
    expect(linkA).not.toBe(linkB);
    time.advance(MIN);
    expect((await a.done).exitCode).toBe(11);
    expect(await alive(linkB)).toBe(true);
    const view = await openLiveView(linkB);
    view.gaveUp();
    const out = await b.done;
    expect(out.exitCode).toBe(10);
    expect(out.line).toMatchObject({ outcome: "gave_up", site: "shop.example.net" });
  });
});

describe("failures", () => {
  test("a closed tab fails only its own handoff, with tab-closed", async () => {
    const a = svc.request(args());
    const b = svc.request(args(OTHER));
    const linkB = await b.link;
    await a.link;
    await until(() => chrome.attached(TAB) === 1 && chrome.attached(OTHER) === 1, "both tabs held");
    chrome.closeTab(TAB);
    const out = await a.done;
    expect(out.exitCode).toBe(12);
    expect(out.line).toMatchObject({ outcome: "failed", detail: "tab-closed" });
    await Bun.sleep(100);
    expect(await alive(linkB)).toBe(true);
  });

  test("a prerender swap, which replaces the page target, counts as a closed tab", async () => {
    const r = svc.request(args());
    await r.link;
    await until(() => chrome.attached(TAB) === 1, "the tab held");
    chrome.swapTab(TAB, "ABCDEFABCDEFABCDEFABCDEFABCDEF00");
    const out = await r.done;
    expect(out.line).toMatchObject({ outcome: "failed", detail: "tab-closed" });
  });

  test("a Chrome restart fails every handoff on that browser, with browser-restarted", async () => {
    const a = svc.request(args());
    const b = svc.request(args(OTHER));
    const view = await openLiveView(await a.link);
    await view.waitForFrames();
    await b.link;
    chrome.restart();
    const [oa, ob] = await Promise.all([a.done, b.done]);
    for (const o of [oa, ob]) {
      expect(o.exitCode).toBe(12);
      expect(o.line).toMatchObject({ outcome: "failed", detail: "browser-restarted" });
    }
    await view.closed;
    expect(view.messages.at(-1)).toEqual({ t: "ended", how: "failed", detail: "browser-restarted" });
  });

  test("Chrome becoming unreachable fails its handoffs with browser-restarted", async () => {
    const a = svc.request(args());
    await a.link;
    await until(() => chrome.attached(TAB) === 1, "the tab held");
    chrome.stop();
    const out = await a.done;
    expect(out.line).toMatchObject({ outcome: "failed", detail: "browser-restarted" });
  });

  test("the service stopping fails its handoffs with service-restarted", async () => {
    const a = svc.request(args());
    await a.link;
    svc.stop();
    const out = await a.done;
    expect(out.exitCode).toBe(12);
    expect(out.line).toMatchObject({ outcome: "failed", detail: "service-restarted" });
  });
});

describe("a killed service", () => {
  test("the waiting command prints failed with service-restarted and its handoff id", async () => {
    const socket = join(svc.socket, "..", "killed.sock");
    const serve = Bun.spawn(
      ["bun", join(import.meta.dir, "../../src/main.ts"), "serve", "--port", "0", "--chrome", chrome.http],
      { env: { ...process.env, BROWSER_HANDOFF_SOCKET: socket }, stdout: "ignore", stderr: "ignore" },
    );
    try {
      await until(() => existsSync(socket), "the service's socket");
      const r = runRequest(args(), socket);
      const link = await r.link;
      serve.kill("SIGKILL");
      const out = await r.done;
      expect(out.exitCode).toBe(12);
      expect(out.line).toEqual({
        outcome: "failed",
        handoff: link.split("/").pop(),
        site: "",
        detail: "service-restarted",
      });
    } finally {
      serve.kill("SIGKILL");
    }
  });
});
