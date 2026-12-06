// Against a scratch Chrome: the address strip following the tab, a page's dialogs answered
// from the phone, the file picker intercepted and a popup only reported. Taps go through the live
// view; the test's own session plays the agent and reads the page.
import { afterAll, beforeAll, expect, test } from "bun:test";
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

type Msg = { t: string; [k: string]: unknown };

/** A background tab on the fixture, handed off and opened from a scripted live view. */
async function handedOff() {
  const tab = await openBackgroundTab(browser, fixture.outsideUrl);
  const agent = await pageSession(tab);
  await until(async () => (await agent.js<string>("document.readyState")) === "complete", "the page to load");
  const r = svc.request(["--tab", tab, "--consumer", "test-chrome", "--reason", "outside the page test"]);
  const view = await openLiveView(await r.link);
  await view.waitForFrames();
  const centre = (id: string) =>
    agent.js<{ x: number; y: number }>(
      `(() => { const r = document.getElementById(${JSON.stringify(id)}).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`,
    );
  /** Taps an element through the live view; positions are read before, while the page is not frozen. */
  const tapOn = async (id: string) => {
    const c = await centre(id);
    view.tap(c.x, c.y);
  };
  const next = async (t: string, from = view.messages.length) => {
    await until(() => view.messages.slice(from).some((m) => m.t === t), `a ${t} message`, 8000);
    return view.messages.slice(from).find((m) => m.t === t) as Msg;
  };
  return {
    tab,
    agent,
    view,
    r,
    tapOn,
    next,
    results: () => agent.js<Record<string, unknown>[]>("window.results"),
    async attached(id = tab) {
      const { targetInfos } = await browser.call<{ targetInfos: { targetId: string; attached: boolean }[] }>(
        "Target.getTargets",
      );
      return targetInfos.find((t) => t.targetId === id)?.attached;
    },
    async cleanup() {
      agent.close();
      await browser.call("Target.closeTarget", { targetId: tab }).catch(() => {});
    },
  };
}

test("the strip follows the tab to another site, by hostname only, and the notice names both", async () => {
  const h = await handedOff();
  expect(h.view.messages.find((m) => m.t === "site")).toEqual({
    t: "site",
    site: "127.0.0.1",
    domain: "127.0.0.1",
    insecure: true,
  });
  const from = h.view.messages.length;
  await h.tapOn("away");
  expect(await h.next("moved", from)).toEqual({ t: "moved", now: "localhost", was: "127.0.0.1" });
  expect(h.view.messages.slice(from).find((m) => m.t === "site")).toEqual({
    t: "site",
    site: "localhost",
    domain: "localhost",
    insecure: true,
  });
  // Navigation was not blocked: the agent's tab really is on the other site.
  await until(async () => (await h.agent.js<string>("location.hostname")) === "localhost", "the navigation");
  const said = JSON.stringify(h.view.messages);
  for (const part of ["SECRETPATH", "/outside", "frag", "http://"]) expect(said).not.toContain(part);
  h.view.done();
  expect((await h.r.done).line).toMatchObject({ outcome: "resolved", site: "127.0.0.1" });
  await h.cleanup();
});

test("alert, confirm and prompt are sheets on the phone, and the page receives the owner's answers", async () => {
  const h = await handedOff();
  await h.tapOn("alert");
  expect(await h.next("dialog")).toEqual({
    t: "dialog",
    kind: "alert",
    message: "ALERT from the page",
    from: "127.0.0.1",
  });
  h.view.send({ t: "dialog", accept: true });
  await h.next("dialog-closed");

  let from = h.view.messages.length;
  await h.tapOn("confirm");
  expect(await h.next("dialog", from)).toMatchObject({ kind: "confirm", message: "Confirm from the page?" });
  h.view.send({ t: "dialog", accept: false });
  await h.next("dialog-closed", from);

  from = h.view.messages.length;
  await h.tapOn("prompt");
  expect(await h.next("dialog", from)).toMatchObject({ kind: "prompt", message: "Prompt from the page" });
  h.view.send({ t: "dialog", accept: true, text: "typed answer" });
  await h.next("dialog-closed", from);

  expect(await h.results()).toEqual([{}, { confirm: false }, { prompt: "typed answer" }]);
  h.view.done();
  await h.r.done;
  await h.cleanup();
});

test("a file picker never opens: the phone is told, and interception ends with the handoff", async () => {
  const h = await handedOff();
  await h.tapOn("file");
  expect(await h.next("notice")).toEqual({ t: "notice", what: "file" });
  expect(await h.results()).toEqual([{ file: "clicked" }]);
  h.view.done();
  await h.r.done;
  // The service has let go of the tab, and with it the interception, within a second of the end.
  h.agent.close();
  await until(async () => (await h.attached()) === false, "the service to detach", 1000);
  await browser.call("Target.closeTarget", { targetId: h.tab }).catch(() => {});
});

test("a popup is reported, never shown, followed or attached to", async () => {
  const h = await handedOff();
  const { targetInfos: before } = await browser.call<{ targetInfos: { targetId: string }[] }>(
    "Target.getTargets",
  );
  await h.tapOn("popup");
  expect(await h.next("notice")).toEqual({ t: "notice", what: "window" });
  let popup = "";
  await until(async () => {
    const { targetInfos } = await browser.call<{ targetInfos: { targetId: string; type: string }[] }>(
      "Target.getTargets",
    );
    popup = targetInfos.find((t) => t.type === "page" && !before.some((b) => b.targetId === t.targetId))
      ?.targetId as string;
    return !!popup;
  }, "the popup");
  expect(await h.attached(popup)).toBe(false);
  // The live view still shows the handed-off tab, not the popup.
  const frames = h.view.frames();
  await h.view.waitForFrames(frames + 1);
  h.view.done();
  await h.r.done;
  await browser.call("Target.closeTarget", { targetId: popup });
  await h.cleanup();
});

test("a dialog still open at the end is dismissed, so the agent gets back a page that answers", async () => {
  const h = await handedOff();
  await h.tapOn("confirm");
  await h.next("dialog");
  h.view.done();
  await h.r.done;
  // The page runs again: the confirm returned false, as Cancel.
  expect(await h.results()).toEqual([{ confirm: false }]);
  h.agent.close();
  await until(async () => (await h.attached()) === false, "the service to detach", 1000);
  await browser.call("Target.closeTarget", { targetId: h.tab });
});

test("the live view page shows the strip, the site-change notice and a dialog sheet as plain text", async () => {
  const h = await handedOff();
  h.view.close(); // the served page drives instead; the scripted view held no claim worth keeping
  await h.view.closed;
  // The page takes over as the driving device only with the claim; give it the scripted view's.
  const claim = h.view.messages.find((m) => m.t === "claim")?.claim as string;
  const link = (await h.r.link) as string;
  const phoneTab = await openBackgroundTab(browser, "about:blank");
  const phone = await pageSession(phoneTab);
  await phone.call("Emulation.setFocusEmulationEnabled", { enabled: true });
  await phone.call("Page.navigate", { url: link });
  await until(
    async () => (await phone.js<string>("document.readyState")) === "complete",
    "the live view page",
  );
  await phone.js(
    `localStorage.setItem("browser-handoff:" + location.pathname, ${JSON.stringify(claim)}); location.reload()`,
  );
  const text = (id: string) =>
    phone.js<string>(`document.getElementById(${JSON.stringify(id)})?.innerText ?? ""`);
  await until(async () => (await text("site")).includes("127.0.0.1"), "the strip");
  expect(await phone.js("document.querySelector('#site .insecure')?.textContent")).toBe("Not secure");

  // The scripted view has gone, so the agent follows the link (a redirect would look the same).
  await h.agent.js("document.getElementById('away').click()");
  await until(async () => (await text("notices")).includes("Now on localhost, was 127.0.0.1"), "the notice");
  expect(await text("site")).toContain("localhost");
  expect(await phone.js<string>("document.body.innerText")).not.toContain("SECRETPATH");

  // A dialog: the page's words appear as text, labelled with their site, and OK answers it.
  const agent = await pageSession(h.tab);
  await until(async () => (await agent.js<string>("document.readyState")) === "complete", "the new page");
  void agent.js(`setTimeout(() => window.results.push({ c: confirm("<b>bold?</b>") }), 0)`);
  await until(
    () => phone.js<boolean>("document.getElementById('sheet').classList.contains('open')"),
    "the sheet",
  );
  expect(await phone.js("document.querySelector('#sheet .from').textContent")).toBe("localhost says:");
  expect(await phone.js("document.querySelector('#sheet .msg').textContent")).toBe("<b>bold?</b>");
  expect(await phone.js("document.querySelector('#sheet .msg b')")).toBeNull();
  await phone.js("document.getElementById('yes').click()");
  await until(async () => JSON.stringify(await agent.js("window.results")) === '[{"c":true}]', "the answer");

  await phone.js("document.getElementById('done').click()");
  expect((await h.r.done).exitCode).toBe(0);
  agent.close();
  phone.close();
  await browser.call("Target.closeTarget", { targetId: phoneTab });
  await h.cleanup();
}, 30_000);
