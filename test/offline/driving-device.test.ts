// Who may open and drive a handoff link: the claim, the doubled first open, a second device,
// reconnecting, the end, and the link afterwards. Only through the outer edges.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { fakeChrome } from "../harness/fake-chrome";
import { openLiveView, testService, until } from "../harness/service";

const TAB = "A1B2C3D4E5F60718293A4B5C6D7E8F90";
const OTHER = "B1B2C3D4E5F60718293A4B5C6D7E8F90";
const args = (tab = TAB) => [
  "--tab",
  tab,
  "--consumer",
  "my-agent",
  "--reason",
  "reCAPTCHA on the sign-up form",
];

let chrome: ReturnType<typeof fakeChrome>;
let svc: ReturnType<typeof testService>;
beforeEach(() => {
  chrome = fakeChrome([
    { id: TAB, url: "https://shop.example.com/acme/123/signup" },
    { id: OTHER, url: "https://shop.example.net/acme" },
  ]);
  svc = testService(chrome.http);
});
afterEach(() => {
  svc.stop();
  chrome.stop();
});

type View = Awaited<ReturnType<typeof openLiveView>>;
const claimOf = async (v: View) => {
  await until(() => v.messages.some((m) => m.t === "claim"), "the claim");
  return v.messages.find((m) => m.t === "claim")?.claim as string;
};
const said = (v: View, t: string) => until(() => v.messages.some((m) => m.t === t), `a "${t}" message`);
const mouse = () => chrome.methods().filter((s) => s.method === "Input.dispatchMouseEvent").length;
const focusOn = () =>
  chrome.methods().filter((s) => s.method === "Emulation.setFocusEmulationEnabled" && s.params.enabled)
    .length;

describe("handoff links", () => {
  test("ids are 128 random bits, different for every handoff", async () => {
    const reqs = [svc.request(args()), svc.request(args(OTHER))];
    const ids = await Promise.all(reqs.map(async (r) => (await r.link).split("/").pop() as string));
    for (const id of ids) expect(id).toMatch(/^h_[0-9a-f]{32}$/);
    expect(new Set(ids).size).toBe(2);
    for (const r of reqs) r.kill();
  });

  test("an id that never existed is not found, page or live view", async () => {
    const base = `http://127.0.0.1:${svc.port}/h/h_${"0".repeat(32)}`;
    expect((await fetch(base)).status).toBe(404);
    expect((await fetch(`${base}/ws`)).status).toBe(404);
  });
});

describe("the driving device", () => {
  test("a doubled first request is one claim and one live view", async () => {
    const r = svc.request(args());
    const link = await r.link;
    // Safari asks twice; both get the page, and neither claims anything.
    const [a, b] = await Promise.all([fetch(link), fetch(link)]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(await a.text()).toContain("Can't solve");
    expect(await b.text()).toContain("Can't solve");
    expect(chrome.methods()).toEqual([]);

    const view = await openLiveView(link);
    expect(await claimOf(view)).toMatch(/^[0-9a-f]{64}$/);
    await view.waitForFrames(2);
    expect(view.messages).toContainEqual(expect.objectContaining({ t: "site", site: "shop.example.com" }));
    expect(focusOn()).toBe(1);
    view.done();
    expect((await r.done).exitCode).toBe(0);
  });

  test("reconnects with its claim and carries on; the old connection is let go without an end", async () => {
    const r = svc.request(args());
    const link = await r.link;
    const first = await openLiveView(link);
    const claim = await claimOf(first);
    await first.waitForFrames();

    // A dropped connection (lock, app switch): it comes back and drives again.
    first.close();
    await first.closed;
    const back = await openLiveView(link, claim);
    await back.waitForFrames();
    back.tap(100, 100);
    await until(() => mouse() === 4, "the tap after reconnecting");

    // A stale connection the service still holds is replaced, not ended.
    const again = await openLiveView(link, claim);
    await again.waitForFrames();
    await back.closed;
    expect(back.messages.some((m) => m.t === "ended")).toBe(false);
    expect(focusOn()).toBe(1);
    again.done();
    expect((await r.done).exitCode).toBe(0);
  });

  test("a second device sees another device, gets no frame, cannot act or take over, then sees the end", async () => {
    const r = svc.request(args());
    const link = await r.link;
    const phone = await openLiveView(link);
    await claimOf(phone);
    await phone.waitForFrames();

    const page = await fetch(link); // its HTTP request carries no picture of the page
    expect(page.status).toBe(200);
    for (const [name, claim] of [
      ["no claim", undefined],
      ["a guessed claim", "0".repeat(64)],
    ] as const) {
      const other = await openLiveView(link, claim);
      await said(other, "elsewhere");
      other.tap(100, 100);
      other.send({ t: "hello", claim: "0".repeat(64) });
      other.gaveUp();
      await Bun.sleep(150);
      expect(other.frames(), name).toBe(0);
      expect(
        other.messages.map((m) => m.t),
        name,
      ).toEqual(["elsewhere"]);
      expect(mouse(), name).toBe(0);
      other.close();
    }

    const watcher = await openLiveView(link);
    await said(watcher, "elsewhere");
    // The driving device still drives.
    const before = phone.frames();
    await phone.waitForFrames(before + 2);
    phone.done();
    const out = await r.done;
    expect(out.line).toMatchObject({ outcome: "resolved" });
    await watcher.closed;
    expect(watcher.frames()).toBe(0);
    expect(watcher.messages).toEqual([{ t: "elsewhere" }, { t: "ended", how: "resolved" }]);
  });
});

describe("the end", () => {
  test("within a second pictures and input stop; input after the end is dropped", async () => {
    const r = svc.request(args());
    const link = await r.link;
    const view = await openLiveView(link);
    const claim = await claimOf(view);
    await view.waitForFrames(3);

    const at = Date.now();
    view.done();
    view.tap(100, 100); // right behind Done
    await view.closed;
    expect(Date.now() - at).toBeLessThan(1000);
    const framesAtEnd = view.frames();
    expect(view.messages.at(-1)).toEqual({ t: "ended", how: "resolved" });
    expect((await r.done).exitCode).toBe(0);

    // The driving device reconnecting after the end is told how it ended, and nothing more.
    const late = await openLiveView(link, claim);
    late.tap(100, 100);
    late.done();
    await late.closed;
    expect(late.messages).toEqual([{ t: "ended", how: "resolved" }]);
    expect(late.frames()).toBe(0);
    expect(view.frames()).toBe(framesAtEnd);
    expect(mouse()).toBe(0);
    expect(chrome.attached(TAB)).toBe(0);
  });

  test("a link opened after the end shows only that it ended and how, never the page", async () => {
    const r = svc.request(args());
    const link = await r.link;
    await until(() => chrome.attached(TAB) === 1, "the service to hold the tab");
    chrome.closeTab(TAB);
    expect((await r.done).line).toMatchObject({ outcome: "failed", detail: "tab-closed" });

    const res = await fetch(link);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Handoff ended");
    expect(html).toContain("failed (tab-closed)");
    expect(html).not.toContain("<script");
    expect(html).not.toContain("Can't solve");
    expect(html).not.toContain("shop.example.com");
  });

  test("a cancelled handoff tells its view and its link that it was cancelled", async () => {
    const r = svc.request(args());
    const link = await r.link;
    const view = await openLiveView(link);
    await view.waitForFrames();
    r.kill(); // cancelled
    await view.closed;
    expect(view.messages.at(-1)).toEqual({ t: "ended", how: "cancelled" });
    expect(await (await fetch(link)).text()).toContain("cancelled");
  });
});
