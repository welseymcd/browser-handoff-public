// Against a scratch Chrome: the live view page itself, in a phone-sized tab with touch, types
// into a background tab through its hidden input and works the Keys panel, including a native dropdown.
// Typing on the phone is played with Input.insertText into the phone page's hidden input, which is how an
// on-screen keyboard's characters, a paste, a one-time code and a replacement arrive there (input events).
import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import { testService, until } from "../harness/service";
import {
  browserSession,
  openBackgroundTab,
  pageSession,
  SCRATCH_CHROME,
  type Session,
} from "../harness/scratch-chrome";

type Pt = { x: number; y: number };
type Rect = { x: number; y: number; width: number; height: number };
type Ev = {
  type: string;
  trusted: boolean;
  target: string;
  key?: string;
  code?: string;
  keyCode?: number;
  shift?: boolean;
  ctrl?: boolean;
  alt?: boolean;
  meta?: boolean;
  inputType?: string;
  data?: string | null;
};

let browser: Session;
let fixture: ReturnType<typeof Bun.serve>;
let svc: ReturnType<typeof testService>;
beforeAll(async () => {
  browser = await browserSession();
  fixture = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () =>
      new Response(Bun.file(join(import.meta.dir, "typing.html")), {
        headers: { "content-type": "text/html; charset=utf-8" },
      }),
  });
  svc = testService(SCRATCH_CHROME);
});
afterAll(() => {
  svc?.stop();
  fixture?.stop(true);
  browser?.close();
});

const rectOf = (expr: string) => `(${expr}).getBoundingClientRect().toJSON()`;

test("typing, paste, a one-time code, a replacement, the Keys panel and a native dropdown", async () => {
  const tab = await openBackgroundTab(browser, `http://127.0.0.1:${fixture.port}/typing`);
  const agent = await pageSession(tab);
  await until(async () => (await agent.js<string>("document.readyState")) === "complete", "the page to load");
  const r = svc.request(["--tab", tab, "--consumer", "test-chrome", "--reason", "typing test"]);
  const phoneTab = await openBackgroundTab(browser, await r.link);
  const phone = await pageSession(phoneTab);
  await phone.call("Emulation.setFocusEmulationEnabled", { enabled: true });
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
  const tapAt = async (p: Pt) => {
    await touch("touchStart", [p]);
    await touch("touchEnd", []);
  };
  const tapButton = async (sel: string) => {
    const b = await phone.js<Rect>(rectOf(`document.querySelector(${JSON.stringify(sel)})`));
    await tapAt({ x: b.x + b.width / 2, y: b.y + b.height / 2 });
  };
  const tapOnPage = async (sel: string) => {
    const b = await agent.js<Rect>(rectOf(`document.querySelector(${JSON.stringify(sel)})`));
    const v = await phone.js<Rect>(rectOf("document.getElementById('screen')"));
    const p = { x: b.x + b.width / 2, y: b.y + b.height / 2 };
    await tapAt({ x: v.x + (p.x / pageSize.w) * v.width, y: v.y + (p.y / pageSize.h) * v.height });
  };
  const keyboardUp = () => phone.js<boolean>("document.activeElement === document.getElementById('kb')");
  /** Characters arriving in the hidden input in one go, as iOS inserts them. */
  const insert = (text: string) => phone.call("Input.insertText", { text });
  const field = () => agent.js<string>("document.getElementById('f').value");
  const events = () => agent.js<Ev[]>("window.events");
  const clear = () => agent.js("window.events = []; true");

  // The hidden input: no autocorrect, auto-capitals or spellcheck; a one-time-code field, in no form.
  expect(
    await phone.js(
      "(() => { const k = document.getElementById('kb'); return { type: k.type, ac: k.getAttribute('autocomplete'), corr: k.getAttribute('autocorrect'), cap: k.getAttribute('autocapitalize'), spell: k.spellcheck, form: k.form, name: k.name }; })()",
    ),
  ).toEqual({
    type: "text",
    ac: "one-time-code",
    corr: "off",
    cap: "none",
    spell: false,
    form: null,
    name: "",
  });

  // The owner taps the field on the page, then Keyboard.
  await tapOnPage("#f");
  await until(async () => (await agent.js<string>("document.activeElement.id")) === "f", "the field focused");
  await tapButton("#kbd");
  expect(await keyboardUp()).toBe(true);
  expect(await phone.js("document.getElementById('kbd').classList.contains('on')")).toBe(true);

  // A capital, a lowercase letter, a digit and punctuation, one key at a time.
  await clear();
  for (const ch of "Ab3?") await insert(ch);
  await until(async () => (await field()) === "Ab3?", "Ab3? in the field");
  const typed = (await events()).filter((e) => ["keydown", "input", "keyup"].includes(e.type));
  expect(typed.map((e) => [e.type, e.key, e.code, e.keyCode, e.shift])).toEqual([
    ["keydown", "A", "KeyA", 65, true],
    ["input", undefined, undefined, undefined, undefined],
    ["keyup", "A", "KeyA", 65, true],
    ["keydown", "b", "KeyB", 66, false],
    ["input", undefined, undefined, undefined, undefined],
    ["keyup", "b", "KeyB", 66, false],
    ["keydown", "3", "Digit3", 51, false],
    ["input", undefined, undefined, undefined, undefined],
    ["keyup", "3", "Digit3", 51, false],
    ["keydown", "?", "Slash", 191, true],
    ["input", undefined, undefined, undefined, undefined],
    ["keyup", "?", "Slash", 191, true],
  ]);
  for (const e of typed) expect(e).toMatchObject({ trusted: true, target: "f" });
  for (const e of typed.filter((e) => e.type !== "input"))
    expect(e).toMatchObject({ ctrl: false, alt: false, meta: false });
  expect(typed.filter((e) => e.type === "input").map((e) => [e.inputType, e.data])).toEqual([
    ["insertText", "A"],
    ["insertText", "b"],
    ["insertText", "3"],
    ["insertText", "?"],
  ]);

  // Pasted text, with a character no US key has: typed in order, never a paste on the page.
  await clear();
  await insert(" x-1 café");
  await until(async () => (await field()) === "Ab3? x-1 café", "the paste in the field");
  const pasted = await events();
  expect(pasted.filter((e) => e.type === "keydown").map((e) => e.key)).toEqual([
    " ",
    "x",
    "-",
    "1",
    " ",
    "c",
    "a",
    "f",
  ]);
  expect(pasted.some((e) => ["paste", "copy", "cut"].includes(e.type))).toBe(false);
  expect(pasted.filter((e) => e.type === "input").map((e) => e.inputType)).not.toContain("insertFromPaste");

  // A one-time code inserted in one go, then a replacement (autocorrect, or a suggestion) of the last word:
  // the changed end is deleted and the new text typed, so nothing is doubled or dropped.
  await insert(" 482913 helo");
  await until(async () => (await field()) === "Ab3? x-1 café 482913 helo", "the code");
  await clear();
  await phone.js(
    "(() => { const k = document.getElementById('kb'); k.setSelectionRange(k.value.length - 4, k.value.length); return true; })()",
  );
  await insert("hello");
  await until(async () => (await field()) === "Ab3? x-1 café 482913 hello", "the replacement");
  expect((await events()).filter((e) => e.type === "keydown").map((e) => e.key)).toEqual([
    "Backspace",
    "l",
    "o",
  ]);

  // The Keys panel opens with the keyboard still up; Backspace and Enter keep it up.
  await tapButton("#keys");
  expect(await phone.js("getComputedStyle(document.getElementById('keypanel')).display")).toBe("flex");
  expect(await keyboardUp()).toBe(true);
  await clear();
  await tapButton("#keypanel [data-k=Backspace]");
  await until(async () => (await field()) === "Ab3? x-1 café 482913 hell", "Backspace");
  expect(await keyboardUp()).toBe(true);
  await tapButton("#keypanel [data-k=Enter]");
  await until(async () => (await events()).some((e) => e.type === "keyup" && e.key === "Enter"), "Enter");
  expect(await keyboardUp()).toBe(true);
  // The phone keyboard's own Backspace with nothing left in the hidden input deletes on the page.
  await phone.call("Input.dispatchKeyEvent", {
    type: "rawKeyDown",
    key: "Backspace",
    code: "Backspace",
    windowsVirtualKeyCode: 8,
  });
  await phone.call("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "Backspace",
    code: "Backspace",
    windowsVirtualKeyCode: 8,
  });
  await until(async () => (await field()) === "Ab3? x-1 café 482913 hel", "the keyboard's Backspace");
  const keys = (await events()).filter((e) => e.type === "keydown");
  expect(keys.map((e) => [e.key, e.code, e.keyCode, e.trusted])).toEqual([
    ["Backspace", "Backspace", 8, true],
    ["Enter", "Enter", 13, true],
    ["Backspace", "Backspace", 8, true],
  ]);

  // Tab moves to the dropdown; arrows move through it, closed.
  await tapButton("#keypanel [data-k=Tab]");
  await until(
    async () => (await agent.js<string>("document.activeElement.id")) === "s",
    "Tab to the dropdown",
  );
  await tapButton("#keypanel [data-k=ArrowDown]");
  await until(
    async () => (await agent.js<string>("document.getElementById('s').value")) === "mx",
    "ArrowDown",
  );
  await tapButton("#keypanel [data-k=ArrowUp]");
  await until(async () => (await agent.js<string>("document.getElementById('s').value")) === "ca", "ArrowUp");

  // Tapped open, then moved through and chosen with the arrows and Enter.
  await agent.js("window.changes = []; true");
  await tapOnPage("#s");
  await Bun.sleep(500);
  expect(await keyboardUp()).toBe(true); // a tap on the page leaves the keyboard up
  await tapButton("#keypanel [data-k=ArrowDown]");
  await tapButton("#keypanel [data-k=ArrowDown]");
  await tapButton("#keypanel [data-k=ArrowDown]");
  await tapButton("#keypanel [data-k=ArrowUp]");
  await tapButton("#keypanel [data-k=Enter]");
  await until(
    async () => (await agent.js<string>("document.getElementById('s').value")) === "us",
    "the choice",
  );
  expect(await agent.js<string[]>("window.changes")).toContain("us");
  // Esc reaches the page as a key.
  await clear();
  await tapButton("#keypanel [data-k=Escape]");
  await until(async () => (await events()).some((e) => e.type === "keydown" && e.key === "Escape"), "Esc");

  // Page scroll scrolls the page and sends no key.
  await clear();
  await tapButton("#keypanel [data-scroll=down]");
  await until(async () => (await agent.js<number>("scrollY")) > 300, "the page scrolled down");
  await tapButton("#keypanel [data-scroll=up]");
  await until(async () => (await agent.js<number>("scrollY")) === 0, "the page scrolled back up");
  expect(await events()).toEqual([]);
  expect(await keyboardUp()).toBe(true);

  // Keyboard again puts it away.
  await tapButton("#kbd");
  expect(await keyboardUp()).toBe(false);

  await tapButton("#done");
  expect((await r.done).exitCode).toBe(0);
  // Nothing typed reached the journal.
  const journal = svc.journal.join("\n");
  for (const s of ["Ab3", "café", "482913", "hello", "Backspace", "Escape", "ArrowDown"])
    expect(journal).not.toContain(s);
  phone.close();
  agent.close();
  await browser.call("Target.closeTarget", { targetId: phoneTab });
  await browser.call("Target.closeTarget", { targetId: tab });
}, 60_000);
