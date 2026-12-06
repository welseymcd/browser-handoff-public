// Kills the scratch Chrome, so `just test-chrome` runs it last, after test/chrome.
import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  browserSession,
  eventLogServer,
  openBackgroundTab,
  SCRATCH_CHROME,
  type Session,
} from "../harness/scratch-chrome";
import { openLiveView, testService } from "../harness/service";

const UNIT = process.env.SCRATCH_CHROME_UNIT ?? "";
if (!/^browser-handoff-test-\d+-chrome\.service$/.test(UNIT))
  throw new Error("SCRATCH_CHROME_UNIT must name the scratch Chrome's unit (run `just test-chrome`)");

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
});

test("Chrome killed: every handoff on that browser fails with browser-restarted", async () => {
  const tabs = [await openBackgroundTab(browser, fixture.url), await openBackgroundTab(browser, fixture.url)];
  browser.close();
  const requests = tabs.map((tab) =>
    svc.request(["--tab", tab, "--consumer", "test-chrome", "--reason", "chrome killed test"]),
  );
  const view = await openLiveView(await (requests[0] as (typeof requests)[0]).link);
  await view.waitForFrames(1);
  await Promise.all(requests.map((r) => r.link));
  await Bun.$`systemctl --user kill --signal=SIGKILL ${UNIT}`;
  for (const r of requests) {
    const out = await r.done;
    expect(out.exitCode).toBe(12);
    expect(out.line).toMatchObject({ outcome: "failed", site: "127.0.0.1", detail: "browser-restarted" });
  }
  await view.closed;
  expect(view.messages.at(-1)).toEqual({ t: "ended", how: "failed", detail: "browser-restarted" });
}, 30_000);
