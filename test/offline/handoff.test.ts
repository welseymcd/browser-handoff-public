import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { ALLOWED_METHODS } from "../../src/chrome";
import { fakeChrome } from "../harness/fake-chrome";
import { openLiveView, runRequest, testService, until } from "../harness/service";

const TAB = "A1B2C3D4E5F60718293A4B5C6D7E8F90";
const WORKER = "0F0E0D0C0B0A09080706050403020100";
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
let svc: ReturnType<typeof testService>;
beforeEach(() => {
  chrome = fakeChrome([
    { id: TAB, url: "https://shop.example.com/acme/123/signup?token=secret" },
    { id: WORKER, url: "https://shop.example.com/sw.js", type: "service_worker" },
  ]);
  svc = testService(chrome.http);
});
afterEach(() => {
  svc.stop();
  chrome.stop();
});

describe("outcomes", () => {
  test("Done prints resolved with the tab's hostname and exits 0", async () => {
    const r = svc.request(args());
    const view = await openLiveView(await r.link);
    view.done();
    const out = await r.done;
    expect(out.exitCode).toBe(0);
    expect(out.lines).toHaveLength(1);
    expect(out.line).toEqual({
      outcome: "resolved",
      handoff: expect.stringMatching(/^h_[0-9a-f]{32}$/),
      site: "shop.example.com",
      detail: "",
    });
    expect(Object.keys(out.line)).toEqual(["outcome", "handoff", "site", "detail"]);
    expect(await r.link).toEndWith(`/h/${out.line.handoff}`);
    await view.closed;
    expect(view.messages.at(-1)).toEqual({ t: "ended", how: "resolved" });
  });

  test("Can't solve prints gave_up and exits 10", async () => {
    const r = svc.request(args());
    const view = await openLiveView(await r.link);
    view.gaveUp();
    const out = await r.done;
    expect(out.exitCode).toBe(10);
    expect(out.line).toMatchObject({ outcome: "gave_up", site: "shop.example.com", detail: "" });
  });

  test("each handoff has its own link", async () => {
    const a = svc.request(args());
    const linkA = await a.link;
    const viewA = await openLiveView(linkA);
    viewA.done();
    await a.done;
    const b = svc.request(args());
    const linkB = await b.link;
    expect(linkB).not.toBe(linkA);
    (await openLiveView(linkB)).done();
    await b.done;
  });
});

describe("refusals", () => {
  for (const [name, bad] of [
    ["missing --reason", ["--tab", TAB, "--consumer", "my-agent"]],
    ["empty consumer", ["--tab", TAB, "--consumer", "", "--reason", "x"]],
    ["a tab id that is not 32 hex", args("not-a-target")],
    ["an unknown flag, such as a site", args(TAB, ["--site", "example.com"])],
    ["an unknown browser", args(TAB, ["--browser", "other"])],
  ] as const) {
    test(`bad arguments (${name}) exit 2 and create no handoff`, async () => {
      const out = await svc.request([...bad]).done;
      expect(out.exitCode).toBe(2);
      expect(out.stdout).toBe("");
      expect(chrome.connections).toEqual([]);
    });
  }

  test("a missing tab exits 12 with tab-not-found", async () => {
    const out = await svc.request(args("FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF")).done;
    expect(out.exitCode).toBe(12);
    expect(out.line).toEqual({ outcome: "failed", handoff: "", site: "", detail: "tab-not-found" });
    expect(chrome.connections).toEqual([]);
  });

  test("a tab that is not a page exits 12 with tab-not-found", async () => {
    const out = await svc.request(args(WORKER)).done;
    expect(out.exitCode).toBe(12);
    expect(out.line).toMatchObject({ outcome: "failed", detail: "tab-not-found" });
  });

  test("an unreachable service exits 12", async () => {
    const out = await runRequest(args(), `${svc.socket}.nothing-here`).done;
    expect(out.exitCode).toBe(12);
    expect(out.line).toEqual({ outcome: "failed", handoff: "", site: "", detail: "service-unreachable" });
  });

  test("the consumer API is not served on the live view port", async () => {
    const res = await fetch(`http://127.0.0.1:${svc.port}/handoffs`, {
      method: "POST",
      body: JSON.stringify({ tab: TAB, consumer: "x", reason: "y", browser: "host" }),
    });
    expect(res.status).toBe(404);
    expect(chrome.connections).toEqual([]);
  });

  test("an unknown handoff link is not found", async () => {
    const res = await fetch(`http://127.0.0.1:${svc.port}/h/h_${"0".repeat(32)}`);
    expect(res.status).toBe(404);
  });
});

describe("what Chrome is asked", () => {
  test("nothing is sent until the live view opens; ending turns focus emulation off and detaches", async () => {
    const r = svc.request(args());
    const link = await r.link;
    await until(() => chrome.attached(TAB) === 1, "the service to hold the tab");
    await Bun.sleep(100);
    expect(chrome.methods()).toEqual([]);

    const page = await fetch(link);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Can't solve");
    expect(chrome.methods()).toEqual([]);

    const view = await openLiveView(link);
    await view.waitForFrames(3);
    expect(chrome.methods().map((s) => [s.method, s.params])).toEqual([
      ["Emulation.setFocusEmulationEnabled", { enabled: true }],
      ["Page.enable", {}],
      ["Page.setInterceptFileChooserDialog", { enabled: true }],
      ["Page.startScreencast", expect.objectContaining({ format: "jpeg" })],
    ]);
    expect(view.messages).toContainEqual({ t: "frame", w: 1440, h: 737 });
    expect(chrome.allMethods()).toContain("Page.screencastFrameAck");

    view.done();
    await r.done;
    await until(() => chrome.attached(TAB) === 0, "the service to detach");
    expect(
      chrome
        .methods()
        .slice(-3)
        .map((s) => [s.method, s.params]),
    ).toEqual([
      ["Page.stopScreencast", {}],
      ["Emulation.setFocusEmulationEnabled", { enabled: false }],
      ["Page.setInterceptFileChooserDialog", { enabled: false }],
    ]);
  });

  test("a tap is a mouse approach, a press with pressure 0.5, and a release, at the frame's coordinates", async () => {
    const r = svc.request(args());
    const view = await openLiveView(await r.link);
    await view.waitForFrames();
    view.tap(300.4, 200.6);
    view.tap(5000, -20); // off the frame: clamped to its edge
    view.done();
    await r.done;
    const mouse = chrome.methods().filter((s) => s.method === "Input.dispatchMouseEvent");
    expect(mouse.map((s) => s.params)).toEqual([
      { pointerType: "mouse", type: "mouseMoved", x: 295, y: 198, button: "none", buttons: 0 },
      { pointerType: "mouse", type: "mouseMoved", x: 300, y: 201, button: "none", buttons: 0 },
      {
        pointerType: "mouse",
        type: "mousePressed",
        x: 300,
        y: 201,
        button: "left",
        buttons: 1,
        clickCount: 1,
        force: 0.5,
      },
      {
        pointerType: "mouse",
        type: "mouseReleased",
        x: 300,
        y: 201,
        button: "left",
        buttons: 0,
        clickCount: 1,
      },
      expect.objectContaining({ type: "mouseMoved", x: 1435, y: -3 }),
      expect.objectContaining({ type: "mouseMoved", x: 1440, y: 0 }),
      expect.objectContaining({ type: "mousePressed", x: 1440, y: 0 }),
      expect.objectContaining({ type: "mouseReleased", x: 1440, y: 0 }),
    ]);
  });

  test("whatever the live view sends, only allowed Chrome methods go out", async () => {
    const r = svc.request(args());
    const view = await openLiveView(await r.link);
    await view.waitForFrames();
    view.send({ t: "cdp", method: "Runtime.evaluate", params: { expression: "1" } });
    view.send({ method: "Page.navigate", params: { url: "https://example.com" } });
    view.send({ t: "tap", x: "1", y: {} });
    view.send({ t: "key", key: "a" });
    view.done();
    await r.done;
    for (const m of chrome.allMethods()) expect(ALLOWED_METHODS.has(m)).toBe(true);
    expect(chrome.allMethods()).not.toContain("Input.dispatchMouseEvent");
  });

  test("the tab closing ends the handoff as failed with tab-closed", async () => {
    const r = svc.request(args());
    await r.link;
    await until(() => chrome.attached(TAB) === 1, "the service to hold the tab");
    chrome.closeTab(TAB);
    const out = await r.done;
    expect(out.exitCode).toBe(12);
    expect(out.line).toMatchObject({ outcome: "failed", site: "shop.example.com", detail: "tab-closed" });
  });

  test("killing the command cancels the handoff and detaches", async () => {
    const r = svc.request(args());
    const view = await openLiveView(await r.link);
    await view.waitForFrames();
    r.kill();
    await view.closed;
    expect(view.messages.at(-1)).toEqual({ t: "ended", how: "cancelled" });
    await until(() => chrome.attached(TAB) === 0, "the service to detach");
    expect(chrome.methods().at(-1)?.params).toEqual({ enabled: false });
  });
});
