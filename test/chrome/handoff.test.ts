// Against a scratch Chrome: run by `just test-chrome`, which starts and removes that Chrome.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { openLiveView, testService, until } from "../harness/service";
import {
  browserSession,
  eventLogServer,
  foregroundTab,
  openBackgroundTab,
  pageSession,
  SCRATCH_CHROME,
  type Session,
} from "../harness/scratch-chrome";

type PageEvent = {
  type: string;
  trusted: boolean;
  frame: boolean;
  buttons: number;
  movesBefore: number;
  pointerType?: string;
  pressure?: number;
};

let browser: Session;
let fixture: ReturnType<typeof eventLogServer>;
let svc: ReturnType<typeof testService>;
let visibleTab: string;
beforeAll(async () => {
  browser = await browserSession();
  visibleTab = await foregroundTab();
  fixture = eventLogServer();
  svc = testService(SCRATCH_CHROME);
});
afterAll(() => {
  svc?.stop();
  fixture?.stop();
  browser?.close();
});

/** A background tab on the event-logging page, the agent's own session on it, and the visible tab. */
async function agentTab() {
  const tab = await openBackgroundTab(browser, fixture.url);
  const agent = await pageSession(tab);
  await until(async () => (await agent.js<string>("document.readyState")) === "complete", "the page to load");
  const visible = await pageSession(visibleTab);
  expect(await visible.js("document.visibilityState")).toBe("visible");
  return {
    tab,
    agent,
    visible,
    hasFocus: () => agent.js<boolean>("document.hasFocus()"),
    events: () => agent.js<PageEvent[]>("window.events"),
    centre: (expr: string) =>
      agent.js<{ x: number; y: number }>(
        `(() => { const r = (${expr}).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`,
      ),
    /** Whether any client other than the agent is attached, once the agent has let go. */
    async serviceAttached() {
      agent.close();
      await Bun.sleep(200);
      const { targetInfos } = await browser.call<{ targetInfos: { targetId: string; attached: boolean }[] }>(
        "Target.getTargets",
      );
      return targetInfos.find((t) => t.targetId === tab)?.attached;
    },
    async cleanup() {
      expect(await visible.js("document.visibilityState")).toBe("visible");
      visible.close();
      await browser.call("Target.closeTarget", { targetId: tab });
    },
  };
}

const request = (tab: string) =>
  svc.request(["--tab", tab, "--consumer", "test-chrome", "--reason", "event log tap test"]);

function expectMouseClick(events: PageEvent[], frame: boolean) {
  const seen = events.filter((e) => e.frame === frame);
  expect(seen.map((e) => e.type)).toEqual(["pointerdown", "mousedown", "pointerup", "mouseup", "click"]);
  for (const e of seen) expect(e.trusted).toBe(true);
  expect(seen[0]).toMatchObject({ pointerType: "mouse", pressure: 0.5, buttons: 1 });
  // Both moves are sent (the offline test asserts the exact sequence); Chrome may coalesce
  // moves that land in one frame, so the page sees at least one trusted move before the press.
  expect(seen[0]?.movesBefore).toBeGreaterThanOrEqual(1);
  expect(seen[4]).toMatchObject({ pointerType: "mouse", buttons: 0 });
}

test("Done: a background tab renders, taps are trusted mouse clicks (also in a cross-origin frame), resolved", async () => {
  const t = await agentTab();
  const r = request(t.tab);
  const link = await r.link;
  expect(await t.hasFocus()).toBe(false); // nothing enabled before the live view opens

  const page = await fetch(link);
  expect(page.status).toBe(200);
  const view = await openLiveView(link);
  await view.waitForFrames(1);
  expect(view.messages).toContainEqual(expect.objectContaining({ t: "frame" }));
  expect(await t.hasFocus()).toBe(true); // focus emulation renders it while in the background

  const button = await t.centre("document.getElementById('b')");
  view.tap(button.x, button.y);
  await until(async () => (await t.events()).length >= 5, "the click on the button");
  const frameBox = await t.agent.js<{ x: number; y: number }>(
    "(() => { const r = document.getElementById('f').getBoundingClientRect(); return { x: r.x, y: r.y }; })()",
  );
  view.tap(frameBox.x + 60, frameBox.y + 30); // on the cross-origin frame's button
  await until(async () => (await t.events()).length >= 10, "the click in the frame");
  const events = await t.events();
  expectMouseClick(events, false);
  expectMouseClick(events, true);

  view.done();
  const out = await r.done;
  expect(out.exitCode).toBe(0);
  expect(out.line).toEqual({
    outcome: "resolved",
    handoff: expect.stringMatching(/^h_[0-9a-f]{32}$/),
    site: "127.0.0.1",
    detail: "",
  });
  await view.closed;
  await Bun.sleep(200);
  // No hasFocus() check here: a trusted click focuses a background tab's document by itself,
  // with or without focus emulation. Detaching drops the session's emulation; the Can't solve
  // test (no taps) checks hasFocus() and the offline test checks the explicit off call.
  expect(await t.serviceAttached()).toBe(false);
  await t.cleanup();
}, 30_000);

test("Can't solve: gave up, focus emulation off, detached", async () => {
  const t = await agentTab();
  const r = request(t.tab);
  const view = await openLiveView(await r.link);
  await view.waitForFrames(1);
  expect(await t.hasFocus()).toBe(true);
  view.gaveUp();
  const out = await r.done;
  expect(out.exitCode).toBe(10);
  expect(out.line).toMatchObject({ outcome: "gave_up", site: "127.0.0.1", detail: "" });
  await view.closed;
  await Bun.sleep(200);
  expect(await t.hasFocus()).toBe(false);
  expect(await t.serviceAttached()).toBe(false);
  await t.cleanup();
}, 30_000);

test("the live view page itself shows the picture, a tap on it clicks the page, and its Done button resolves", async () => {
  const t = await agentTab();
  const r = request(t.tab);
  // The phone: the served page, opened in another background tab of the scratch Chrome.
  const phoneTab = await openBackgroundTab(browser, await r.link);
  const phone = await pageSession(phoneTab);
  // A phone shows the page in front; a background tab that never rendered does not take input.
  await phone.call("Emulation.setFocusEmulationEnabled", { enabled: true });
  await until(
    async () => (await phone.js<number>("document.getElementById('screen').naturalWidth")) > 0,
    "the live view to show the tab's picture",
  );
  expect(await phone.js("document.getElementById('site').textContent")).toBe("127.0.0.1Not secure");

  // A finger on the phone, played by the test through the phone tab's own session.
  const press = async (p: { x: number; y: number }) => {
    await phone.call("Input.dispatchMouseEvent", { type: "mouseMoved", ...p, button: "none", buttons: 0 });
    await phone.call("Input.dispatchMouseEvent", {
      type: "mousePressed",
      ...p,
      button: "left",
      buttons: 1,
      clickCount: 1,
    });
    await phone.call("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      ...p,
      button: "left",
      buttons: 0,
      clickCount: 1,
    });
  };
  const click = async (expr: string) => {
    const p = await phone.js<{ x: number; y: number }>(
      `(() => { const r = (${expr}).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`,
    );
    await press(p);
  };
  // Tap the picture where the page's button is drawn.
  const button = await t.centre("document.getElementById('b')");
  const frame = await phone.js<{ w: number; h: number }>("({ w: innerWidth, h: innerHeight })");
  const img = await phone.js<{ x: number; y: number; width: number; height: number }>(
    "document.getElementById('screen').getBoundingClientRect().toJSON()",
  );
  const pageSize = await t.agent.js<{ w: number; h: number }>("({ w: innerWidth, h: innerHeight })");
  const at = {
    x: img.x + (button.x / pageSize.w) * img.width,
    y: img.y + (button.y / pageSize.h) * img.height,
  };
  expect(at.y).toBeLessThan(frame.h);
  await press(at);
  await until(
    async () => (await t.events()).some((e) => e.type === "click" && e.trusted),
    "the tap to click",
  );

  await click("document.getElementById('done')");
  const out = await r.done;
  expect(out.exitCode).toBe(0);
  expect(out.line).toMatchObject({ outcome: "resolved", site: "127.0.0.1" });
  await until(
    async () => (await phone.js<string>("document.body.innerText")).includes("Handoff ended"),
    "the ended screen",
  );
  expect(await phone.js("document.getElementById('screen')")).toBeNull(); // the last picture is gone
  phone.close();
  await browser.call("Target.closeTarget", { targetId: phoneTab });
  await t.cleanup();
}, 30_000);
