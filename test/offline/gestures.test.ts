// --gate, and drags as gestures from the live view, against the fake Chrome.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { fakeChrome } from "../harness/fake-chrome";
import { openLiveView, testService, until } from "../harness/service";

const TAB = "A1B2C3D4E5F60718293A4B5C6D7E8F90";
const args = (extra: string[] = []) => [
  "--tab",
  TAB,
  "--consumer",
  "my-agent",
  "--reason",
  "reCAPTCHA on the sign-up form",
  ...extra,
];

let chrome: ReturnType<typeof fakeChrome>;
let svc: ReturnType<typeof testService>;
beforeEach(() => {
  chrome = fakeChrome([{ id: TAB, url: "https://shop.example.com/acme/123/signup" }]);
  svc = testService(chrome.http);
});
afterEach(() => {
  svc.stop();
  chrome.stop();
});

const mouseParams = () =>
  chrome
    .methods()
    .filter((s) => s.method === "Input.dispatchMouseEvent")
    .map((s) => s.params);

describe("--gate", () => {
  for (const bad of ["1,2,3", "1,2,3,4,5", "a,b,c,d", "10,20,0,50", "-1,0,10,10", "1,2,3,4px", " "]) {
    test(`a malformed rectangle (${JSON.stringify(bad)}) exits 2 and creates no handoff`, async () => {
      const out = await svc.request(args(["--gate", bad])).done;
      expect(out.exitCode).toBe(2);
      expect(out.stdout).toBe("");
      expect(out.stderr).toContain("--gate");
      expect(chrome.connections).toEqual([]);
    });
  }

  test("a rectangle is handed to the live view, which opens on it", async () => {
    const r = svc.request(args(["--gate", "560,90,400.5,580"]));
    const view = await openLiveView(await r.link);
    await view.waitForFrames();
    expect(view.messages).toContainEqual({ t: "gate", x: 560, y: 90, w: 400.5, h: 580 });
    view.done();
    expect((await r.done).exitCode).toBe(0);
  });

  test("without --gate the live view is sent no gate", async () => {
    const r = svc.request(args());
    const view = await openLiveView(await r.link);
    await view.waitForFrames();
    expect(view.messages.map((m) => m.t)).not.toContain("gate");
    view.done();
    await r.done;
  });
});

describe("drag", () => {
  test("a handoff that ends in the middle of a drag releases the button before the tab goes back", async () => {
    const r = svc.request(args());
    const view = await openLiveView(await r.link);
    await view.waitForFrames();
    view.send({ t: "drag", phase: "press", x: 100, y: 50 });
    view.send({ t: "drag", phase: "move", x: 150, y: 52 });
    await until(() => mouseParams().length === 4, "the press and the move");
    r.kill();
    await view.closed;
    expect(mouseParams().at(-1)).toMatchObject({ type: "mouseReleased", x: 150, y: 52, buttons: 0 });
  });

  test("press, moves and release become a mouse press, moves with the left button held, and a release", async () => {
    const r = svc.request(args());
    const view = await openLiveView(await r.link);
    await view.waitForFrames();
    view.send({ t: "drag", phase: "move", x: 1, y: 1 }); // no press yet: ignored
    view.send({ t: "drag", phase: "press", x: 100.4, y: 50 });
    view.send({ t: "drag", phase: "move", x: 150, y: 52 });
    view.send({ t: "drag", phase: "move", x: 5000, y: 52 }); // off the frame: clamped to its edge
    view.send({ t: "drag", phase: "release", x: 400, y: 52 });
    view.send({ t: "drag", phase: "release", x: 400, y: 52 }); // nothing held: ignored
    view.done();
    await r.done;
    expect(mouseParams()).toEqual([
      { pointerType: "mouse", type: "mouseMoved", x: 95, y: 47, button: "none", buttons: 0 },
      { pointerType: "mouse", type: "mouseMoved", x: 100, y: 50, button: "none", buttons: 0 },
      {
        pointerType: "mouse",
        type: "mousePressed",
        x: 100,
        y: 50,
        button: "left",
        buttons: 1,
        clickCount: 1,
        force: 0.5,
      },
      { pointerType: "mouse", type: "mouseMoved", x: 150, y: 52, button: "left", buttons: 1 },
      { pointerType: "mouse", type: "mouseMoved", x: 1440, y: 52, button: "left", buttons: 1 },
      {
        pointerType: "mouse",
        type: "mouseReleased",
        x: 400,
        y: 52,
        button: "left",
        buttons: 0,
        clickCount: 1,
      },
    ]);
  });

  test("a live view that goes away mid-drag lets go of the button where it was", async () => {
    const r = svc.request(args());
    const view = await openLiveView(await r.link);
    await view.waitForFrames();
    view.send({ t: "drag", phase: "press", x: 10, y: 10 });
    view.send({ t: "drag", phase: "move", x: 30, y: 12 });
    await until(() => mouseParams().length === 4, "the press and move");
    view.close();
    await until(() => mouseParams().length === 5, "the release");
    expect(mouseParams().at(-1)).toMatchObject({ type: "mouseReleased", x: 30, y: 12, buttons: 0 });
    r.kill();
    await r.done;
  });
});
