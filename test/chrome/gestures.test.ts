// Against a scratch Chrome: the live view page itself, in a phone-sized tab with touch,
// driven by synthetic touches, acting on the targets page in a background tab.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { testService, until } from "../harness/service";
import {
  browserSession,
  eventLogServer,
  openBackgroundTab,
  pageSession,
  SCRATCH_CHROME,
  type Session,
} from "../harness/scratch-chrome";

type Pt = { x: number; y: number };
type Rect = { x: number; y: number; width: number; height: number };

let browser: Session;
let fixture: ReturnType<typeof eventLogServer>;
let svc: ReturnType<typeof testService>;
beforeAll(async () => {
  browser = await browserSession();
  fixture = eventLogServer();
  svc = testService(SCRATCH_CHROME);
});
afterAll(() => {
  svc?.stop();
  fixture?.stop();
  browser?.close();
});

const rectOf = (expr: string) => `(${expr}).getBoundingClientRect().toJSON()`;

/** The agent's background tab on the targets page, a handoff on it, and the phone showing the live view. */
async function setUp(extra: string[] = [], gateOf?: string) {
  const tab = await openBackgroundTab(browser, fixture.targetsUrl);
  const agent = await pageSession(tab);
  await until(async () => (await agent.js<string>("document.readyState")) === "complete", "the page to load");
  let gateArgs = extra;
  if (gateOf) {
    const r = await agent.js<Rect>(rectOf(gateOf));
    gateArgs = [...extra, "--gate", [r.x, r.y, r.width, r.height].map(Math.round).join(",")];
  }
  const r = svc.request(["--tab", tab, "--consumer", "test-chrome", "--reason", "gesture test", ...gateArgs]);
  const phoneTab = await openBackgroundTab(browser, await r.link);
  const phone = await pageSession(phoneTab);
  await phone.call("Emulation.setFocusEmulationEnabled", { enabled: true });
  // About an iPhone's Safari page area, with touch.
  await phone.call("Emulation.setDeviceMetricsOverride", {
    width: 390,
    height: 664,
    deviceScaleFactor: 3,
    mobile: true,
  });
  await phone.call("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
  await until(
    async () => (await phone.js<number>("document.getElementById('screen').naturalWidth")) > 0,
    "the live view to show the tab's picture",
  );
  const pageSize = await agent.js<{ w: number; h: number }>("({ w: innerWidth, h: innerHeight })");

  const touch = (type: string, points: Pt[]) =>
    phone.call("Input.dispatchTouchEvent", {
      type,
      touchPoints: points.map((p, id) => ({ x: p.x, y: p.y, id })),
    });
  const view = () => phone.js<Rect>(rectOf("document.getElementById('screen')"));
  const area = () => phone.js<Rect>(rectOf("document.getElementById('page')"));
  /** Where a point of the agent's page is drawn on the phone now. */
  const toPhone = async (p: Pt) => {
    const v = await view();
    return { x: v.x + (p.x / pageSize.w) * v.width, y: v.y + (p.y / pageSize.h) * v.height };
  };
  const centre = async (expr: string) => {
    const b = await agent.js<Rect>(rectOf(expr));
    return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
  };
  const tapAt = async (p: Pt) => {
    await touch("touchStart", [p]);
    await touch("touchEnd", []);
  };
  const tapButton = async (id: string) => {
    const b = await phone.js<Rect>(rectOf(`document.getElementById('${id}')`));
    await tapAt({ x: b.x + b.width / 2, y: b.y + b.height / 2 });
  };
  // Moving fingers are synthetic pointer events in the phone page: in this headless setup Chrome's
  // emulated touch moves never reach a background tab, while its taps do.
  const finger = (type: string, id: number, p: Pt) =>
    phone.js(
      `document.getElementById('page').dispatchEvent(new PointerEvent(${JSON.stringify(type)}, { pointerId: ${id}, pointerType: "touch", isPrimary: ${id === 1}, clientX: ${p.x}, clientY: ${p.y}, bubbles: true, cancelable: true }))`,
    );
  /** A finger moving in steps from a to b, starting after a pause (ms). */
  const swipe = async (a: Pt, b: Pt, pauseMs = 0, steps = 10) => {
    await finger("pointerdown", 1, a);
    if (pauseMs) await Bun.sleep(pauseMs);
    let p = a;
    for (let i = 1; i <= steps; i++) {
      p = { x: a.x + ((b.x - a.x) * i) / steps, y: a.y + ((b.y - a.y) * i) / steps };
      await finger("pointermove", 1, p);
      await Bun.sleep(16);
    }
    await finger("pointerup", 1, p);
  };
  const clearEvents = () => agent.js("window.events = []; window.hits = []; true");
  /** Page events after a gesture, once anything it sent has had time to arrive. */
  const eventsAfter = async () => {
    await Bun.sleep(500);
    return agent.js<{ type: string }[]>("window.events");
  };

  return {
    r,
    agent,
    phone,
    finger,
    view,
    area,
    toPhone,
    centre,
    tapAt,
    tapButton,
    swipe,
    clearEvents,
    eventsAfter,
    shown: (id: string) => phone.js<boolean>(`!document.getElementById('${id}').hidden`),
    async end() {
      await tapButton("done");
      const out = await r.done;
      expect(out.exitCode).toBe(0);
      phone.close();
      agent.close();
      await browser.call("Target.closeTarget", { targetId: phoneTab });
      await browser.call("Target.closeTarget", { targetId: tab });
    },
  };
}

/** A seeded normal error, so every run taps the same offsets. */
function seededGauss(seed: number) {
  let a = seed >>> 0;
  const rand = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return (sigma: number) => sigma * Math.sqrt(-2 * Math.log(1 - rand())) * Math.cos(2 * Math.PI * rand());
}

test("without --gate: fit to width, no Gate switch; pan, pinch, − and + send nothing; the view never moves by itself", async () => {
  const t = await setUp();
  expect(await t.shown("fit")).toBe(false);
  const a = await t.area();
  const v0 = await t.view();
  expect(v0.width).toBeCloseTo(a.width, 0); // fit to width

  await t.clearEvents();
  await t.tapButton("zin");
  await t.tapButton("zin");
  const zoomed = await t.view();
  expect(zoomed.width).toBeCloseTo(v0.width * 2.25, 0);
  await t.tapButton("zout");
  expect((await t.view()).width).toBeCloseTo(v0.width * 1.5, 0);

  const before = await t.view();
  await t.swipe({ x: 300, y: 300 }, { x: 100, y: 250 }); // one finger: pan
  const panned = await t.view();
  expect(panned.x).toBeLessThan(before.x - 50);
  expect(panned.width).toBe(before.width);

  // Two fingers apart: pinch zoom.
  await t.finger("pointerdown", 1, { x: 150, y: 300 });
  await t.finger("pointerdown", 2, { x: 240, y: 300 });
  for (let i = 1; i <= 8; i++) {
    await t.finger("pointermove", 1, { x: 150 - i * 10, y: 300 });
    await t.finger("pointermove", 2, { x: 240 + i * 10, y: 300 });
  }
  await t.finger("pointerup", 1, { x: 70, y: 300 });
  await t.finger("pointerup", 2, { x: 320, y: 300 });
  expect((await t.view()).width).toBeGreaterThan(panned.width * 1.5);

  expect(await t.eventsAfter()).toEqual([]); // none of it reached the page

  // The page changes under the view; the view stays where the owner left it.
  const held = await t.view();
  await t.agent.js(
    "document.body.style.background = '#fdd'; document.getElementById('grid').style.top = '300px'; true",
  );
  await Bun.sleep(800);
  expect(await t.view()).toEqual(held);
  await t.end();
}, 30_000);

test("hold-then-move drags a slider from one end to the other; a quick tap still clicks", async () => {
  const t = await setUp();
  await t.tapButton("zin"); // about 0.4 page px per pt: a slider of 300 px is ~120 pt on the phone
  await t.tapButton("zin");
  // Bring the slider into the picture area by panning to the page's top left.
  await t.swipe({ x: 50, y: 100 }, { x: 350, y: 400 });
  const sl = await t.agent.js<Rect>(rectOf("document.getElementById('sl')"));
  const from = await t.toPhone({ x: sl.x + 4, y: sl.y + sl.height / 2 });
  const to = await t.toPhone({ x: sl.x + sl.width + 20, y: sl.y + sl.height / 2 });
  expect(await t.agent.js("document.getElementById('sl').value")).toBe("0");
  await t.clearEvents();
  const viewBefore = await t.view();
  await t.swipe(from, to, 600);
  await until(
    async () => (await t.agent.js<string>("document.getElementById('sl').value")) === "100",
    "the slider at 100",
  );
  expect(await t.view()).toEqual(viewBefore); // a drag on the page does not pan the view
  const events =
    await t.agent.js<{ type: string; trusted: boolean; pointerType: string; buttons: number }[]>(
      "window.events",
    );
  const down = events.find((e) => e.type === "pointerdown");
  expect(down).toMatchObject({ trusted: true, pointerType: "mouse", buttons: 1 });
  expect(events.filter((e) => e.type === "pointermove" && e.buttons === 1).length).toBeGreaterThan(3);
  expect(events.some((e) => e.type === "pointerup")).toBe(true);

  // A quick tap on a tile clicks it.
  await t.clearEvents();
  await t.tapAt(await t.toPhone(await t.centre("document.getElementById('tile1')")));
  await until(async () => (await t.agent.js<unknown[]>("window.hits")).length > 0, "the tap");
  expect(await t.agent.js("window.hits")).toEqual([{ tile: 1, trusted: true }]);
  await t.end();
}, 30_000);

test("the Drag button arms one drag: it drags the slider back, then the next swipe pans again", async () => {
  const t = await setUp();
  await t.agent.js("document.getElementById('sl').value = 100; true");
  await t.tapButton("zin");
  await t.tapButton("zin");
  await t.swipe({ x: 50, y: 100 }, { x: 350, y: 400 });
  const sl = await t.agent.js<Rect>(rectOf("document.getElementById('sl')"));
  const from = await t.toPhone({ x: sl.x + sl.width - 4, y: sl.y + sl.height / 2 });
  const to = await t.toPhone({ x: sl.x - 20, y: sl.y + sl.height / 2 });
  await t.tapButton("drag");
  expect(await t.phone.js("document.getElementById('drag').classList.contains('on')")).toBe(true);
  await t.swipe(from, to); // no pause: the armed button makes it a drag
  await until(
    async () => (await t.agent.js<string>("document.getElementById('sl').value")) === "0",
    "the slider at 0",
  );
  expect(await t.phone.js("document.getElementById('drag').classList.contains('on')")).toBe(false);

  await t.clearEvents();
  const before = await t.view();
  await t.swipe({ x: 300, y: 300 }, { x: 100, y: 300 }); // the view is at its left edge: pan left
  expect((await t.view()).x).not.toBe(before.x);
  expect(await t.eventsAfter()).toEqual([]);
  await t.end();
}, 30_000);

test("with --gate: opens zoomed on the gate with a Gate / Whole page switch; taps with finger error hit a tile", async () => {
  const t = await setUp([], "document.getElementById('grid')");
  expect(await t.shown("fit")).toBe(true);
  expect(await t.phone.js("document.getElementById('fit').textContent")).toBe("Whole page");
  // The gate fills the picture area's width (less a small margin).
  const grid = await t.agent.js<Rect>(rectOf("document.getElementById('grid')"));
  const a = await t.area();
  const gridTopLeft = await t.toPhone(grid);
  const gridBottomRight = await t.toPhone({ x: grid.x + grid.width, y: grid.y + grid.height });
  expect(gridTopLeft.x).toBeGreaterThanOrEqual(a.x);
  expect(gridBottomRight.x).toBeLessThanOrEqual(a.x + a.width);
  expect(gridBottomRight.x - gridTopLeft.x).toBeGreaterThan(a.width * 0.9);

  // Taps with finger error on the middle tile: seeded normal error, sigma 6 pt.
  const tile = await t.toPhone(await t.centre("document.getElementById('tile5')"));
  const tilePt = ((gridBottomRight.x - gridTopLeft.x) * 126) / grid.width;
  const gauss = seededGauss(12);
  const n = 20;
  const sigma = 6;
  await t.clearEvents();
  for (let i = 0; i < n; i++) {
    await t.tapAt({ x: tile.x + gauss(sigma), y: tile.y + gauss(sigma) });
    await until(async () => (await t.agent.js<unknown[]>("window.hits")).length > i, `tap ${i + 1}`);
  }
  const hits = await t.agent.js<{ tile: number }[]>("window.hits");
  const good = hits.filter((h) => h.tile === 5).length;
  console.log(
    `gate zoom: tile ${tilePt.toFixed(1)} pt on a ${Math.round(a.width)} pt wide view; ${good}/${n} taps on target (sigma ${sigma} pt, seed 12); landed on ${JSON.stringify(hits.map((h) => h.tile))}`,
  );
  expect(good).toBe(n);

  // The switch: to the whole page (fit to width) and back to the gate.
  await t.tapButton("fit");
  expect(await t.phone.js("document.getElementById('fit').textContent")).toBe("Gate");
  expect((await t.view()).width).toBeCloseTo(a.width, 0);
  await t.tapButton("fit");
  expect(await t.phone.js("document.getElementById('fit').textContent")).toBe("Whole page");
  expect((await t.toPhone(grid)).x).toBeCloseTo(gridTopLeft.x, 0);
  await t.end();
}, 60_000);
