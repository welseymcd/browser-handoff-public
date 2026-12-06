// The allow-list: whatever the phone sends, in any shape, the service sends Chrome nothing outside
// the design's list. A change that adds a message the live view can send adds a line to MESSAGES.
import { afterEach, expect, test } from "bun:test";
import { fakeChrome } from "../harness/fake-chrome";
import { openLiveView, testService, until } from "../harness/service";

/** The complete list of what the service may ask of Chrome. */
const SPEC_METHODS = new Set([
  "Page.startScreencast",
  "Page.screencastFrameAck",
  "Page.stopScreencast",
  "Input.dispatchMouseEvent",
  "Input.dispatchTouchEvent",
  "Input.dispatchKeyEvent",
  "Input.insertText",
  "Emulation.setFocusEmulationEnabled",
  "Page.enable",
  "Page.handleJavaScriptDialog",
  "Page.setInterceptFileChooserDialog",
]);

/** Every message the live view page can send, in its proper shape. One line per message. */
const MESSAGES: Record<string, unknown>[] = [
  { t: "hello" },
  { t: "tap", x: 300, y: 200 },
  { t: "drag", phase: "press", x: 10, y: 10 },
  { t: "drag", phase: "move", x: 40, y: 12 },
  { t: "drag", phase: "release", x: 80, y: 14 },
  { t: "key", text: "Ab3?" },
  { t: "key", key: "Enter" },
  { t: "scroll", dir: "down" },
  { t: "dialog", accept: true, text: "answer" },
  { t: "dialog", accept: false },
  { t: "dismiss" },
  { t: "gave_up" },
  { t: "done" },
];

/** Hostile variants of a message: smuggled CDP, wrong types, extreme values, extra fields. */
const SMUGGLED = [
  { method: "Runtime.evaluate", params: { expression: "document.cookie" } },
  { t: "cdp", method: "Page.navigate", params: { url: "https://example.com" } },
  { method: "Target.createTarget", params: { url: "https://example.com" } },
  { method: "DOM.getDocument", id: 1 },
];
function variants(m: Record<string, unknown>): unknown[] {
  const out: unknown[] = [];
  for (const s of SMUGGLED) out.push({ ...m, ...s }, { ...s, ...m });
  for (const key of Object.keys(m)) {
    if (key === "t") continue;
    for (const bad of [
      null,
      "1",
      {},
      [],
      -1e12,
      1e12,
      Number.NaN,
      true,
      "Runtime.evaluate",
      { method: "Page.navigate" },
    ])
      out.push({ ...m, [key]: bad });
  }
  out.push({ ...m, t: `${m.t}x` }, { ...m, t: ["tap"] }, { ...m, type: "mousePressed", button: "left" });
  return out;
}
/** Not JSON, or not an object at all. */
const RAW = ["", "null", "[]", "42", '"done"', "{", "Runtime.evaluate", '{"t":"tap","x":1e400,"y":-1e400}'];

let cleanup: (() => void)[] = [];
afterEach(() => {
  for (const f of cleanup.reverse()) f();
  cleanup = [];
});

const TAB = "A1B2C3D4E5F60718293A4B5C6D7E8F90";

test("every message the live view sends, in any shape, makes the service send only the allowed methods", async () => {
  const chrome = fakeChrome([{ id: TAB, url: "https://shop.example.com/acme/123/signup" }]);
  const svc = testService(chrome.http);
  cleanup.push(
    () => chrome.stop(),
    () => svc.stop(),
  );
  const r = svc.request(["--tab", TAB, "--consumer", "my-agent", "--reason", "allow-list"]);
  const view = await openLiveView(await r.link);
  await view.waitForFrames();
  // Chrome has things open that the phone could answer: a dialog, a picker, a window, a new site.
  chrome.navigate(TAB, "https://www.example.org/next");
  chrome.emit(TAB, "Page.fileChooserOpened", { frameId: TAB, mode: "selectSingle" });
  chrome.emit(TAB, "Page.windowOpen", {
    url: "https://popup.example.org/",
    windowName: "",
    windowFeatures: [],
    userGesture: true,
  });
  const ending = new Set(["done", "gave_up"]);
  const sendAll = (dialogFirst: boolean) => {
    for (const m of MESSAGES) {
      if (ending.has(m.t as string)) continue;
      if (dialogFirst)
        chrome.emit(TAB, "Page.javascriptDialogOpening", {
          url: "https://www.example.org/",
          message: "?",
          type: "prompt",
        });
      for (const v of variants(m)) view.send(v as object);
      view.send(m);
    }
    for (const raw of RAW) view.sendRaw(raw);
  };
  sendAll(false);
  sendAll(true);
  // Variants of the messages that end the handoff, sent before the real one.
  for (const t of ending) for (const v of variants({ t })) view.send(v as object);
  await Bun.sleep(100);
  view.done();
  await r.done;
  await until(() => chrome.attached(TAB) === 0, "the service to detach");

  const sent = new Set(chrome.allMethods());
  for (const m of sent) expect(SPEC_METHODS.has(m), `${m} sent to Chrome`).toBe(true);
  // The messages really reached the service and were acted on, so the test is not vacuous.
  for (const m of ["Input.dispatchMouseEvent", "Page.handleJavaScriptDialog", "Page.enable"])
    expect(sent.has(m), `${m} was exercised`).toBe(true);
});
