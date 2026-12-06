// Keys from the live view become Chrome key events built by the service, and anything
// outside printable characters and the Keys panel's keys is refused, against the fake Chrome.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { fakeChrome } from "../harness/fake-chrome";
import { openLiveView, testService, until } from "../harness/service";

const TAB = "A1B2C3D4E5F60718293A4B5C6D7E8F90";
const args = ["--tab", TAB, "--consumer", "my-agent", "--reason", "text captcha"];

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

const inputCalls = () =>
  chrome
    .methods()
    .filter((s) => s.method.startsWith("Input."))
    .map((s): Record<string, unknown> => ({ method: s.method, ...s.params }));

/** Sends each message from the driving device, then Done, and returns the Input calls Chrome received. */
async function drive(messages: object[]) {
  const r = svc.request(args);
  const view = await openLiveView(await r.link);
  await view.waitForFrames();
  for (const m of messages) view.send(m);
  view.done();
  expect((await r.done).exitCode).toBe(0);
  return inputCalls();
}

const press = (key: string, code: string, vk: number, modifiers = 0) => [
  {
    method: "Input.dispatchKeyEvent",
    type: "keyDown",
    key,
    code,
    windowsVirtualKeyCode: vk,
    modifiers,
    text: key,
    unmodifiedText: key,
  },
  { method: "Input.dispatchKeyEvent", type: "keyUp", key, code, windowsVirtualKeyCode: vk, modifiers },
];

test("typed characters are US key presses: letters, capitals, digits, space and punctuation with their codes", async () => {
  expect(
    await drive([
      { t: "key", text: "aZ7 ?" },
      { t: "key", text: ";" },
      { t: "key", text: '"' },
    ]),
  ).toEqual([
    ...press("a", "KeyA", 65),
    ...press("Z", "KeyZ", 90, 8),
    ...press("7", "Digit7", 55),
    ...press(" ", "Space", 32),
    ...press("?", "Slash", 191, 8),
    ...press(";", "Semicolon", 186),
    ...press('"', "Quote", 222, 8),
  ]);
});

test("every printable ASCII character has a code and a key code", async () => {
  const ascii = Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i)).join("");
  const calls = await drive([{ t: "key", text: ascii }]);
  expect(calls).toHaveLength(190);
  for (const c of calls) {
    expect(c.method).toBe("Input.dispatchKeyEvent");
    expect(c.code).toBeTruthy();
    expect(c.windowsVirtualKeyCode).toBeGreaterThan(0);
  }
  expect(calls.filter((c) => c.type === "keyDown").map((c) => c.text)).toEqual([...ascii]);
});

test("characters with no US key are inserted as text, in order with the typed ones", async () => {
  expect(await drive([{ t: "key", text: "café👍🏽!" }])).toEqual([
    ...press("c", "KeyC", 67),
    ...press("a", "KeyA", 65),
    ...press("f", "KeyF", 70),
    { method: "Input.insertText", text: "é👍🏽" },
    ...press("!", "Digit1", 49, 8),
  ]);
});

test("the Keys panel's keys: arrows, Tab, Esc and Backspace insert nothing; Enter types a return", async () => {
  const keys = ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Tab", "Escape", "Backspace", "Enter"];
  const vks = [38, 40, 37, 39, 9, 27, 8, 13];
  const calls = await drive(keys.map((key) => ({ t: "key", key })));
  expect(calls).toEqual(
    keys.flatMap((key, i) => {
      const base = { key, code: key, windowsVirtualKeyCode: vks[i] };
      return [
        key === "Enter"
          ? { method: "Input.dispatchKeyEvent", type: "keyDown", ...base, text: "\r", unmodifiedText: "\r" }
          : { method: "Input.dispatchKeyEvent", type: "rawKeyDown", ...base },
        { method: "Input.dispatchKeyEvent", type: "keyUp", ...base },
      ];
    }),
  );
});

test("page scroll is a mouse wheel over the middle of the page, never a key", async () => {
  expect(
    await drive([
      { t: "scroll", dir: "down" },
      { t: "scroll", dir: "up" },
    ]),
  ).toEqual([
    {
      method: "Input.dispatchMouseEvent",
      type: "mouseWheel",
      x: 720,
      y: 369,
      deltaX: 0,
      deltaY: 590,
      pointerType: "mouse",
    },
    {
      method: "Input.dispatchMouseEvent",
      type: "mouseWheel",
      x: 720,
      y: 369,
      deltaX: 0,
      deltaY: -590,
      pointerType: "mouse",
    },
  ]);
});

test("the service refuses any other key, any modifier, any raw event field and any control character", async () => {
  const refused = [
    { t: "key", key: "F5" },
    { t: "key", key: "Delete" },
    { t: "key", key: "PageDown" },
    { t: "key", key: "Control" },
    { t: "key", key: "Meta" },
    { t: "key", key: "a" },
    { t: "key", key: "toString" },
    { t: "key", key: "Enter", modifiers: 2 },
    { t: "key", key: "ArrowLeft", shiftKey: true },
    { t: "key", text: "a", modifiers: 4 },
    { t: "key", text: "c", ctrl: true },
    { t: "key", text: "v", meta: true },
    { t: "key", text: "x", key: "Enter" },
    { t: "key", text: "a", code: "KeyA" },
    { t: "key", text: "a", type: "rawKeyDown" },
    { t: "key", text: "a", windowsVirtualKeyCode: 116 },
    { t: "key", text: "\u0003" },
    { t: "key", text: "ab\ncd" },
    { t: "key", text: "\t" },
    { t: "key", text: "\r" },
    { t: "key", text: "\u001b[A" },
    { t: "key", text: "\u007f" },
    { t: "key", text: "a b" },
    { t: "key", text: "" },
    { t: "key", text: "x".repeat(1001) },
    { t: "key", text: 5 },
    { t: "key", text: ["a"] },
    { t: "key" },
    { t: "scroll", dir: "left" },
    { t: "scroll", dir: "down", deltaY: 99999 },
    { t: "Input.dispatchKeyEvent", type: "keyDown", key: "a" },
    { t: "Input.insertText", text: "a" },
  ];
  expect(await drive(refused)).toEqual([]);
});

test("keys arriving after the end are dropped", async () => {
  const r = svc.request(args);
  const view = await openLiveView(await r.link);
  await view.waitForFrames();
  view.send({ t: "key", text: "a" });
  await until(() => inputCalls().length === 2, "the key");
  view.done();
  await r.done;
  view.send({ t: "key", text: "b" });
  await Bun.sleep(100);
  expect(inputCalls()).toHaveLength(2);
});
