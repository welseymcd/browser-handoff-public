// The list of waiting handoffs the app shows when opened by hand, seen from outside: what the route on
// the tailnet port answers in each state, and what it never gives out.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { fakeChrome } from "../harness/fake-chrome";
import { openLiveView, TEST_DEVICE, testService, until } from "../harness/service";

const TAB = "A1B2C3D4E5F60718293A4B5C6D7E8F90";
const OTHER = "B1B2C3D4E5F60718293A4B5C6D7E8F90";
const args = (tab = TAB, consumer = "my-agent", reason = "reCAPTCHA on the sign-up form") => [
  "--tab",
  tab,
  "--consumer",
  consumer,
  "--reason",
  reason,
];

let chrome: ReturnType<typeof fakeChrome>;
let svc: ReturnType<typeof testService>;
beforeEach(() => {
  chrome = fakeChrome([
    { id: TAB, url: "https://shop.example.com/acme/123/signup?ref=secret-query" },
    { id: OTHER, url: "https://shop.example.net/acme/items/9" },
  ]);
  svc = testService(chrome.http);
});
afterEach(() => {
  svc.stop();
  chrome.stop();
});

type Row = { consumer: string; reason: string; site: string; created: string; link: string };
const list = async () => {
  const res = await fetch(`http://127.0.0.1:${svc.port}/waiting`);
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toContain("application/json");
  expect(res.headers.get("cache-control")).toBe("no-store");
  const text = await res.text();
  return { text, rows: (JSON.parse(text) as { waiting: Row[] }).waiting };
};

test("with nothing waiting the list is empty", async () => {
  const { text } = await list();
  expect(text).toBe('{"waiting":[]}');
});

test("a waiting handoff is listed with exactly what its notification shows, its created time and its link", async () => {
  const before = Date.now();
  const r = svc.request(args());
  const link = await r.link;
  const { rows } = await list();
  expect(rows).toEqual([
    {
      consumer: "my-agent",
      reason: "reCAPTCHA on the sign-up form",
      site: "shop.example.com",
      created: expect.any(String),
      link,
    },
  ]);
  const created = Date.parse(rows[0]?.created ?? "");
  expect(created).toBeGreaterThanOrEqual(before - 1000);
  expect(created).toBeLessThanOrEqual(Date.now());
  expect(rows[0]?.created).toBe(new Date(created).toISOString());
  r.kill();
  await r.done;
});

test("several waiting handoffs are listed oldest first; a joined request adds no row", async () => {
  const a = svc.request(args(TAB, "my-agent", "reCAPTCHA on the sign-up form"));
  const first = await a.link;
  await Bun.sleep(5);
  const b = svc.request(args(OTHER, "other-agent", "Turnstile on the checkout page"));
  const second = await b.link;
  const joined = svc.request(args(TAB, "someone-else", "ignored"));
  await joined.link;
  const { rows } = await list();
  expect(rows.map((x) => [x.link, x.consumer, x.site])).toEqual([
    [first, "my-agent", "shop.example.com"],
    [second, "other-agent", "shop.example.net"],
  ]);
  for (const r of [a, b, joined]) r.kill();
  await Promise.all([a.done, b.done, joined.done]);
});

test("a handoff a device has opened is left out entirely; the others stay", async () => {
  const a = svc.request(args());
  const opened = await a.link;
  const b = svc.request(args(OTHER));
  const still = await b.link;
  const view = await openLiveView(`${opened}?device=${TEST_DEVICE.installation}`);
  await until(() => view.messages.some((m) => m.t === "claim"), "the claim");
  await view.waitForFrames();
  const claim = view.messages.find((m) => m.t === "claim")?.claim as string;

  const { text, rows } = await list();
  expect(rows.map((x) => x.link)).toEqual([still]);
  expect(text).not.toContain(opened.split("/").pop() as string);
  expect(text).not.toContain(claim);
  view.done();
  b.kill();
  await Promise.all([a.done, b.done]);
});

test("an ended handoff is gone from the list", async () => {
  const r = svc.request(args());
  await r.link;
  expect((await list()).rows.length).toBe(1);
  r.kill(); // the last waiter goes: cancelled
  await r.done;
  await until(async () => (await list()).rows.length === 0, "the cancelled handoff to leave the list");
});

test("the list never carries a picture, a page URL, a tab id, a claim or anything about devices", async () => {
  const r = svc.request(args());
  const link = await r.link;
  const { text, rows } = await list();
  for (const row of rows)
    expect(Object.keys(row).sort()).toEqual(["consumer", "created", "link", "reason", "site"]);
  for (const forbidden of [
    "/acme/123", // path
    "secret-query", // query
    TAB,
    TAB.toLowerCase(),
    TEST_DEVICE.installation,
    TEST_DEVICE.token,
    TEST_DEVICE.name,
    "claim",
    "frame",
    "jpeg",
    "base64",
  ])
    expect(text, forbidden).not.toContain(forbidden);
  // A device that loads the link listed gets the page, which claims nothing until its live view says hello.
  expect((await fetch(link)).status).toBe(200);
  expect(chrome.methods()).toEqual([]);
  r.kill();
  await r.done;
});

test("only GET lists; other methods and nearby paths are not found", async () => {
  for (const [method, path] of [
    ["POST", "/waiting"],
    ["DELETE", "/waiting"],
    ["GET", "/waiting/"],
    ["GET", "/handoffs"],
  ] as const) {
    const res = await fetch(`http://127.0.0.1:${svc.port}${path}`, { method });
    expect(res.status, `${method} ${path}`).toBe(404);
  }
});
