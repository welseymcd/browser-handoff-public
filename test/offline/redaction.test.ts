// Nothing typed, pictured or pointed at reaches the record or the journal. A whole handoff is
// driven with a recognisable value in every forbidden place that exists today, then both are
// searched for each. Other tests add their own places (keys, typed text, device tokens, Apple
// credentials) to FORBIDDEN and drive them in the scenario.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeChrome } from "../harness/fake-chrome";
import { openLiveView, testService, until } from "../harness/service";

const TAB = "A1B2C3D4E5F60718293A4B5C6D7E8F90";
const URL_PATH = "/acme/PATHMARK-7731/signup";
const URL_QUERY = "QUERYMARK=4419";
const FULL_URL = `https://shop.example.com${URL_PATH}?${URL_QUERY}#FRAGMARK`;
const PAGE_TITLE = "PAGECONTENTMARK Sign up at Acme";
// The fake Chrome's screencast frame (a 1x1 JPEG), as it travels and as the phone gets it.
// What the owner types: letters, a code, a paste with a character that has no US key, and panel keys.
const TYPED = "TYPEDMARK";
const CODE = "482913";
const PASTED = "PASTEMARK café";
const PANEL_KEYS = ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Tab", "Escape", "Enter", "Backspace"];
const FRAME_B64 = "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4n";

/** What must never be written, and how to find it. Numbers match only as whole numbers. */
type Forbidden = { what: string; find: string | RegExp };
const FORBIDDEN: Forbidden[] = [
  { what: "full URL", find: FULL_URL },
  { what: "URL path", find: "PATHMARK" },
  { what: "URL query", find: "QUERYMARK" },
  { what: "URL fragment", find: "FRAGMARK" },
  { what: "page content (the tab's title)", find: "PAGECONTENTMARK" },
  { what: "frame (base64)", find: FRAME_B64.slice(0, 40) },
  { what: "frame (JPEG header)", find: "JFIF" },
  { what: "frame dimensions", find: /\b(1440|737)\b/ },
  { what: "tap x", find: /\b1357(\.25)?\b/ },
  { what: "tap y", find: /\b642(\.75)?\b/ },
  { what: "a navigated URL's path", find: "NAVPATHMARK" },
  { what: "a navigated URL's query", find: "NAVQUERYMARK" },
  { what: "a dialog's message", find: "DIALOGMARK" },
  { what: "a prompt's answer", find: "PROMPTANSWERMARK" },
  { what: "typed text", find: TYPED },
  { what: "typed text, one character at a time", find: /T"?,?"?Y"?,?"?P"?,?"?E"?,?"?D"?,?"?M/ },
  { what: "a typed code", find: /\b482913\b/ },
  { what: "pasted text", find: "PASTEMARK" },
  { what: "a character inserted as text", find: "café" },
  { what: "a key name", find: new RegExp(`\\b(${PANEL_KEYS.join("|")})\\b`) },
  { what: "a count of keys, typing or scrolling", find: /"(key|keys|text|typed|typing|scroll)"\s*:/ },
];

let cleanup: (() => void)[] = [];
afterEach(() => {
  for (const f of cleanup) f();
  cleanup = [];
});

test("no frame, coordinate, URL, path, query, page content, typed text, key or claim secret reaches the record or the journal", async () => {
  const chrome = fakeChrome([{ id: TAB, url: FULL_URL, title: PAGE_TITLE }]);
  const stateDir = mkdtempSync(join(tmpdir(), "browser-handoff-state-"));
  const svc = testService(chrome.http, { stateDir });
  cleanup.push(
    () => svc.stop(),
    () => chrome.stop(),
    () => rmSync(stateDir, { recursive: true, force: true }),
  );

  // A whole handoff: created, joined, opened, a doubled open from another device, taps, a
  // reconnect with the claim, Done.
  const r = svc.request([
    "--tab",
    TAB,
    "--consumer",
    "my-agent",
    "--reason",
    "reCAPTCHA on the sign-up form",
  ]);
  const link = await r.link;
  const joined = svc.request(["--tab", TAB, "--consumer", "my-agent", "--reason", "hCaptcha again"]);
  await joined.link;
  const phone = await openLiveView(link);
  await until(() => phone.messages.some((m) => m.t === "claim"), "the claim");
  const claim = phone.messages.find((m) => m.t === "claim")?.claim as string;
  await phone.waitForFrames(3);
  const other = await openLiveView(link);
  await until(() => other.messages.some((m) => m.t === "elsewhere"), "another device");
  phone.tap(1357.25, 642.75);
  await until(() => chrome.methods().some((m) => m.method === "Input.dispatchMouseEvent"), "the tap");
  phone.close();
  await phone.closed;
  const back = await openLiveView(link, claim);
  await back.waitForFrames();
  back.tap(1357.25, 642.75);
  // The tab moves to another site, and the page asks a question the owner answers.
  chrome.navigate(TAB, "https://www.example.org/NAVPATHMARK/next?NAVQUERYMARK=1");
  await until(() => back.messages.some((m) => m.t === "moved"), "the site-change notice");
  chrome.emit(TAB, "Page.javascriptDialogOpening", {
    url: "https://www.example.org/NAVPATHMARK/next?NAVQUERYMARK=1",
    message: "DIALOGMARK: what is 3 + 4?",
    type: "prompt",
  });
  await until(() => back.messages.some((m) => m.t === "dialog"), "the dialog");
  back.send({ t: "dialog", accept: true, text: "PROMPTANSWERMARK" });
  await until(
    () => chrome.methods().some((m) => m.method === "Page.handleJavaScriptDialog"),
    "the answer to reach Chrome",
  );
  back.send({ t: "key", text: TYPED });
  back.send({ t: "key", text: CODE });
  back.send({ t: "key", text: PASTED });
  for (const key of PANEL_KEYS) back.send({ t: "key", key });
  back.send({ t: "scroll", dir: "down" });
  back.send({ t: "key", key: "F5" }); // refused, and not logged either
  await until(
    () =>
      chrome.methods().filter((m) => m.method === "Input.dispatchKeyEvent").length === 2 * (9 + 6 + 13 + 8),
    "the keys",
  );
  back.done();
  expect((await r.done).exitCode).toBe(0);
  expect((await joined.done).exitCode).toBe(0);

  const record = readFileSync(join(stateDir, "handoffs.jsonl"), "utf8");
  const journal = svc.journal.join("\n");
  // The scenario really happened, and was recorded.
  expect(record).toContain('"how":"resolved"');
  expect(record).toContain('"gestures":{"tap":2}');
  expect(record).toContain('"site":"shop.example.com"');
  expect(journal).toContain("handoff ended");

  for (const { what, find } of [...FORBIDDEN, { what: "driving device's claim", find: claim }]) {
    for (const [where, text] of [
      ["record", record],
      ["journal", journal],
    ] as const) {
      const found = typeof find === "string" ? text.includes(find) : find.test(text);
      expect(found, `${what} in the ${where}`).toBe(false);
    }
  }
});
