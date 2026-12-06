// Ways a handoff ends other than a button, against a scratch Chrome. The idle clock is a fake one,
// so the timeout runs without real waiting.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { fakeClock } from "../harness/clock";
import {
  browserSession,
  eventLogServer,
  openBackgroundTab,
  pageSession,
  SCRATCH_CHROME,
  type Session,
} from "../harness/scratch-chrome";
import { openLiveView, testService, until } from "../harness/service";

let browser: Session;
let fixture: ReturnType<typeof eventLogServer>;
let time: ReturnType<typeof fakeClock>;
let svc: ReturnType<typeof testService>;
beforeAll(async () => {
  browser = await browserSession();
  fixture = eventLogServer();
  time = fakeClock();
  svc = testService(SCRATCH_CHROME, { clock: time.clock });
});
afterAll(() => {
  svc?.stop();
  fixture?.stop();
  browser?.close();
});

const request = (tab: string) =>
  svc.request(["--tab", tab, "--consumer", "test-chrome", "--reason", "lifecycle test"]);

/** Whether any client is attached to the tab (the test holds no session on it). */
async function attached(tab: string) {
  const { targetInfos } = await browser.call<{ targetInfos: { targetId: string; attached: boolean }[] }>(
    "Target.getTargets",
  );
  return targetInfos.find((t) => t.targetId === tab)?.attached;
}

async function hasFocus(tab: string) {
  const s = await pageSession(tab);
  const v = await s.js<boolean>("document.hasFocus()");
  s.close();
  return v;
}

test("timeout: an opened handoff left idle for 3 minutes times out, focus emulation off, detached", async () => {
  const tab = await openBackgroundTab(browser, fixture.url);
  const r = request(tab);
  const view = await openLiveView(await r.link);
  await view.waitForFrames(1);
  expect(await hasFocus(tab)).toBe(true);
  time.advance(3 * 60_000);
  const out = await r.done;
  expect(out.exitCode).toBe(11);
  expect(out.line).toMatchObject({ outcome: "timed_out", site: "127.0.0.1", detail: "" });
  await view.closed;
  expect(view.messages.at(-1)).toEqual({ t: "ended", how: "timed_out" });
  await Bun.sleep(200);
  expect(await hasFocus(tab)).toBe(false);
  expect(await attached(tab)).toBe(false);
  await browser.call("Target.closeTarget", { targetId: tab });
}, 30_000);

test("tab closed: closing the tab fails its handoff with tab-closed", async () => {
  const tab = await openBackgroundTab(browser, fixture.url);
  const r = request(tab);
  const view = await openLiveView(await r.link);
  await view.waitForFrames(1);
  await browser.call("Target.closeTarget", { targetId: tab });
  const out = await r.done;
  expect(out.exitCode).toBe(12);
  expect(out.line).toMatchObject({ outcome: "failed", site: "127.0.0.1", detail: "tab-closed" });
  await view.closed;
  expect(view.messages.at(-1)).toEqual({ t: "ended", how: "failed", detail: "tab-closed" });
}, 30_000);

test("command killed: SIGKILL of the waiting command cancels the handoff and detaches", async () => {
  const tab = await openBackgroundTab(browser, fixture.url);
  const r = request(tab);
  const view = await openLiveView(await r.link);
  await view.waitForFrames(1);
  r.kill("SIGKILL");
  expect((await r.done).exitCode).toBe(137);
  await view.closed;
  expect(view.messages.at(-1)).toEqual({ t: "ended", how: "cancelled" });
  await until(async () => (await attached(tab)) === false, "the service to detach");
  expect(await hasFocus(tab)).toBe(false);
  await browser.call("Target.closeTarget", { targetId: tab });
}, 30_000);
