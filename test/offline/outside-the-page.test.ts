// Against the fake Chrome: the address strip, the site-change notice, a page's dialogs,
// the file picker and new windows. Asserted through what the phone receives and what Chrome is sent.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { siteOf } from "../../src/site";
import { fakeChrome } from "../harness/fake-chrome";
import { openLiveView, testService, until } from "../harness/service";

const TAB = "A1B2C3D4E5F60718293A4B5C6D7E8F90";
const args = ["--tab", TAB, "--consumer", "my-agent", "--reason", "reCAPTCHA on the sign-up form"];

let chrome: ReturnType<typeof fakeChrome>;
let svc: ReturnType<typeof testService>;
const start = (url = "https://shop.example.com/acme/123/signup?src=x") => {
  chrome = fakeChrome([{ id: TAB, url }]);
  svc = testService(chrome.http);
};
afterEach(() => {
  svc?.stop();
  chrome?.stop();
});

async function opened() {
  const r = svc.request(args);
  const link = await r.link;
  const view = await openLiveView(link);
  await view.waitForFrames();
  await until(() => chrome.methods().some((m) => m.method === "Page.enable"), "Page.enable");
  const next = async (t: string, from = 0) => {
    await until(() => view.messages.slice(from).some((m) => m.t === t), `a ${t} message`);
    return view.messages
      .slice(from)
      .filter((m) => m.t === t)
      .at(-1);
  };
  const sent = (method: string) => chrome.methods().filter((m) => m.method === method);
  return { r, link, view, next, sent };
}

describe("registrable domain", () => {
  for (const [url, host, domain, insecure] of [
    ["https://shop.example.com/x", "shop.example.com", "example.com", false],
    ["https://a.example.co.uk/x", "a.example.co.uk", "example.co.uk", false],
    ["https://foo.github.io/", "foo.github.io", "foo.github.io", false],
    ["http://shop.example.net/x?y", "shop.example.net", "example.net", true],
    // Punycode and addresses are shown as they are, never dressed up.
    ["https://xn--80ak6aa92e.com/", "xn--80ak6aa92e.com", "xn--80ak6aa92e.com", false],
    ["https://аррӏе.com/", "xn--80ak6aa92e.com", "xn--80ak6aa92e.com", false],
    ["http://192.168.1.20:8080/admin", "192.168.1.20", "192.168.1.20", true],
    ["http://[::1]/", "[::1]", "[::1]", true],
    ["http://localhost:3000/", "localhost", "localhost", true],
    ["about:blank", "", "", false],
    ["data:text/html,<b>hi</b>", "", "", false],
  ] as const) {
    test(`${url} → ${host || "(no address)"}`, () => {
      expect(siteOf(url)).toEqual({ host, domain, insecure });
    });
  }
});

describe("the address strip", () => {
  beforeEach(() => start());

  test("shows the hostname, its registrable domain and whether it is plain HTTP; never the path", async () => {
    const { view, r } = await opened();
    expect(view.messages.find((m) => m.t === "site")).toEqual({
      t: "site",
      site: "shop.example.com",
      domain: "example.com",
      insecure: false,
    });
    view.done();
    await r.done;
  });

  test("follows the main frame, says when the site changes, and never sends a path, query or subframe", async () => {
    const { view, next, r } = await opened();
    // A subframe's navigation is not looked at.
    chrome.emit(TAB, "Page.frameNavigated", {
      frame: { id: "F2", parentId: TAB, url: "https://ads.evil.example/frame?x=1" },
    });
    // Within the same registrable domain: the strip follows, no notice.
    let from = view.messages.length;
    chrome.navigate(TAB, "https://api.example.com/v1/form?step=2");
    expect(await next("site", from)).toEqual({
      t: "site",
      site: "api.example.com",
      domain: "example.com",
      insecure: false,
    });
    // To another site over plain HTTP: the strip and a notice naming both.
    from = view.messages.length;
    chrome.navigate(TAB, "http://www.example.org/landing/page?ref=abc");
    expect(await next("moved", from)).toEqual({ t: "moved", now: "www.example.org", was: "api.example.com" });
    expect(await next("site", from)).toEqual({
      t: "site",
      site: "www.example.org",
      domain: "example.org",
      insecure: true,
    });
    // Another hop: the notice still names the site the owner last knew.
    from = view.messages.length;
    chrome.navigate(TAB, "https://evil.test/");
    expect(await next("moved", from)).toEqual({ t: "moved", now: "evil.test", was: "api.example.com" });
    const said = JSON.stringify(view.messages);
    for (const part of ["ads.evil", "/v1", "step", "/landing", "ref=", "https://", "http://"])
      expect(said).not.toContain(part);
    // Navigation is never blocked or reversed: nothing but the allowed methods went to Chrome.
    for (const m of chrome.allMethods()) expect(m.startsWith("Page.navigat")).toBe(false);
    view.done();
    // The record keeps the site the handoff was created on.
    expect((await r.done).line).toMatchObject({ outcome: "resolved", site: "shop.example.com" });
  });

  test("going back to the site the owner knew takes the notice away", async () => {
    const { view, next, r } = await opened();
    let from = view.messages.length;
    chrome.navigate(TAB, "https://www.example.org/");
    await next("moved", from);
    from = view.messages.length;
    chrome.navigate(TAB, "https://shop.example.com/acme/123/thanks");
    expect(await next("moved", from)).toEqual({ t: "moved", now: null });
    view.done();
    await r.done;
  });

  test("the notice is shown again after a reconnect until it is tapped away", async () => {
    const { view, next, r } = await opened();
    const claim = view.messages.find((m) => m.t === "claim")?.claim as string;
    chrome.navigate(TAB, "https://www.example.org/");
    await next("moved");
    view.close();
    await view.closed;
    const back = await openLiveView((await r.link) as string, claim);
    await until(() => back.messages.some((m) => m.t === "moved"), "the notice again");
    expect(back.messages.find((m) => m.t === "site")).toMatchObject({ site: "www.example.org" });
    back.send({ t: "dismiss" });
    await Bun.sleep(50);
    back.close();
    await back.closed;
    const again = await openLiveView((await r.link) as string, claim);
    await until(() => again.messages.some((m) => m.t === "site"), "the strip");
    expect(again.messages.map((m) => m.t)).not.toContain("moved");
    again.done();
    await r.done;
  });

  test("a move before the owner opened the view is noticed on opening", async () => {
    const r = svc.request(args);
    const link = await r.link;
    chrome.navigate(TAB, "https://login.example.org/sso?next=/signup");
    const view = await openLiveView(link);
    await until(() => view.messages.some((m) => m.t === "moved"), "the notice");
    expect(view.messages.find((m) => m.t === "moved")).toEqual({
      t: "moved",
      now: "login.example.org",
      was: "shop.example.com",
    });
    expect(JSON.stringify(view.messages)).not.toContain("sso");
    view.done();
    await r.done;
  });
});

describe("things Chrome draws outside the page", () => {
  beforeEach(() => start());

  test("nothing about dialogs or file pickers is turned on before the live view opens", async () => {
    const r = svc.request(args);
    await r.link;
    await until(() => chrome.attached(TAB) === 1, "the service to hold the tab");
    await Bun.sleep(50);
    expect(chrome.methods()).toEqual([]);
    r.kill();
    await r.done;
  });

  test("a prompt is a sheet labelled with its site, and the owner's answer reaches the page", async () => {
    const { view, next, sent, r } = await opened();
    chrome.emit(TAB, "Page.javascriptDialogOpening", {
      url: "https://shop.example.com/acme/123/signup?x=1",
      message: "What is 3 + 4?",
      type: "prompt",
      defaultPrompt: "",
      hasBrowserHandler: true,
    });
    expect(await next("dialog")).toEqual({
      t: "dialog",
      kind: "prompt",
      message: "What is 3 + 4?",
      from: "shop.example.com",
    });
    view.send({ t: "dialog", accept: true, text: "7" });
    await until(() => sent("Page.handleJavaScriptDialog").length === 1, "the answer");
    expect(sent("Page.handleJavaScriptDialog")[0]?.params).toEqual({ accept: true, promptText: "7" });
    chrome.emit(TAB, "Page.javascriptDialogClosed", { result: true, userInput: "7" });
    await next("dialog-closed");
    // A second answer with no dialog open sends nothing.
    view.send({ t: "dialog", accept: true, text: "again" });
    view.done();
    await r.done;
    expect(sent("Page.handleJavaScriptDialog")).toHaveLength(1);
  });

  test("confirm Cancel sends no text; the message is plain, capped, and labelled by the frame that opened it", async () => {
    const { view, next, sent, r } = await opened();
    const long = `<b>Your session expired</b> ${"x".repeat(2000)}`;
    chrome.emit(TAB, "Page.javascriptDialogOpening", {
      url: "https://ads.example.net/frame",
      message: long,
      type: "confirm",
    });
    const d = (await next("dialog")) as unknown as { message: string; from: string; kind: string };
    expect(d.kind).toBe("confirm");
    expect(d.from).toBe("ads.example.net");
    expect(d.message).toBe(`${long.slice(0, 500)}…`);
    view.send({ t: "dialog", accept: false, text: "ignored" });
    await until(() => sent("Page.handleJavaScriptDialog").length === 1, "the answer");
    expect(sent("Page.handleJavaScriptDialog")[0]?.params).toEqual({ accept: false });
    view.done();
    await r.done;
  });

  test("an open dialog is shown again after a reconnect, and dismissed if the handoff ends with it open", async () => {
    const { view, next, sent, r } = await opened();
    const claim = view.messages.find((m) => m.t === "claim")?.claim as string;
    chrome.emit(TAB, "Page.javascriptDialogOpening", {
      url: "https://shop.example.com/",
      message: "Leave?",
      type: "beforeunload",
    });
    await next("dialog");
    view.close();
    await view.closed;
    const back = await openLiveView((await r.link) as string, claim);
    await until(() => back.messages.some((m) => m.t === "dialog"), "the dialog again");
    expect(back.messages.find((m) => m.t === "dialog")).toMatchObject({
      kind: "beforeunload",
      message: "Leave?",
    });
    back.done();
    await r.done;
    expect(sent("Page.handleJavaScriptDialog").map((m) => m.params)).toEqual([{ accept: false }]);
  });

  test("a file picker and a new window are notices; interception goes off at the end and the service detaches", async () => {
    const { view, next, r } = await opened();
    chrome.emit(TAB, "Page.fileChooserOpened", { frameId: TAB, mode: "selectSingle", backendNodeId: 7 });
    expect(await next("notice")).toEqual({ t: "notice", what: "file" });
    const from = view.messages.length;
    chrome.emit(TAB, "Page.windowOpen", {
      url: "https://popup.example.org/secret?x=1",
      windowName: "w",
      windowFeatures: [],
      userGesture: true,
    });
    expect(await next("notice", from)).toEqual({ t: "notice", what: "window" });
    expect(JSON.stringify(view.messages)).not.toContain("popup");
    view.done();
    await r.done;
    await until(() => chrome.attached(TAB) === 0, "the service to detach", 1000);
    const intercept = chrome.methods().filter((m) => m.method === "Page.setInterceptFileChooserDialog");
    expect(intercept.map((m) => m.params)).toEqual([{ enabled: true }, { enabled: false }]);
    // The new window was never touched: every method went to the handed-off tab.
    expect(new Set(chrome.methods().map((m) => m.tab))).toEqual(new Set([TAB]));
  });
});
