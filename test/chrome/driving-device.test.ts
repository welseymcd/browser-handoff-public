// The live view page in a real browser: the driving device keeps its claim across a reload, and a
// second device (its own browser profile) sees "Being handled on another device", then the end.
import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  browserSession,
  eventLogServer,
  openBackgroundTab,
  pageSession,
  SCRATCH_CHROME,
  type Session,
} from "../harness/scratch-chrome";
import { testService, until } from "../harness/service";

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

/** A device: a background tab on the link, in its own browser profile when `context` is given. */
async function device(link: string, context?: string) {
  const { targetId } = await browser.call<{ targetId: string }>("Target.createTarget", {
    url: link,
    background: true,
    ...(context && { browserContextId: context }),
  });
  const s = await pageSession(targetId);
  await s.call("Emulation.setFocusEmulationEnabled", { enabled: true });
  return {
    ...s,
    text: () => s.js<string>("document.body.innerText"),
    picture: () => s.js<number>("document.getElementById('screen')?.naturalWidth ?? -1"),
    close: async () => {
      s.close();
      await browser.call("Target.closeTarget", { targetId });
    },
  };
}

test("the driving device keeps driving after a reload; a second device sees no picture, then the end", async () => {
  const agentTab = await openBackgroundTab(browser, fixture.url);
  const r = svc.request(["--tab", agentTab, "--consumer", "test-chrome", "--reason", "driving device test"]);
  const link = await r.link;

  const phone = await device(link);
  await until(async () => (await phone.picture()) > 0, "the phone to show the picture");
  const key = `browser-handoff:${new URL(link).pathname}`;
  expect(await phone.js<string>(`localStorage.getItem(${JSON.stringify(key)})`)).toMatch(/^[0-9a-f]{64}$/);

  // The page is thrown away and loaded again (Safari discarding it, the app's web view reloading).
  await phone.js("location.reload()");
  await until(async () => (await phone.picture()) > 0, "the phone to drive again after a reload");

  const { browserContextId } = await browser.call<{ browserContextId: string }>(
    "Target.createBrowserContext",
  );
  const ipad = await device(link, browserContextId);
  await until(
    async () => (await ipad.text()).includes("Being handled on another device"),
    "the other-device screen",
  );
  await Bun.sleep(300);
  expect(await ipad.picture()).toBe(0); // an image element with nothing in it
  expect(await ipad.text()).not.toContain("Done");
  expect(await phone.text()).not.toContain("Being handled on another device");

  await phone.js("document.getElementById('done').click()");
  expect((await r.done).exitCode).toBe(0);
  for (const d of [phone, ipad])
    await until(async () => (await d.text()).includes("Handoff ended"), "the ended screen on each device");
  expect(await phone.picture()).toBe(-1); // the last picture is gone
  expect(await ipad.text()).toContain("resolved");

  // The link opened afresh after the end shows only that it ended.
  await ipad.js("location.reload()");
  await until(async () => (await ipad.text()).includes("Handoff ended"), "the ended link");
  expect(await ipad.picture()).toBe(-1);

  await phone.close();
  await ipad.close();
  await browser.call("Target.disposeBrowserContext", { browserContextId });
  await browser.call("Target.closeTarget", { targetId: agentTab });
}, 30_000);
