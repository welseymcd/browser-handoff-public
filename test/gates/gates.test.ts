// `just test-gates` (networked): one relayed tap on each vendor's demo widget on the scratch Chrome,
// through this service with Page.enable and file-picker interception on, beside a control tap relayed
// without them, and a reference result for each widget. A demo widget's verdict also depends on the
// network's and profile's reputation that day, so the control, not the reference, is the bar.
// It never attempts a puzzle: one tap per widget, then Can't solve.
// The test's own session (standing in for the agent) loads the page and reads the result with the
// Runtime domain; the service never does.
import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  browserSession,
  openBackgroundTab,
  pageSession,
  SCRATCH_CHROME,
  type Session,
} from "../harness/scratch-chrome";
import { openLiveView, testService, until } from "../harness/service";

type Result = "passed on the tap" | "passed with no tap" | "puzzle shown" | "no pass, no puzzle";

/** The vendors' public demo pages, and the result a plain relay (no Page calls) recorded for each. */
const GATES: { name: string; url: string; reference: Result }[] = [
  {
    name: "reCAPTCHA v2 demo",
    url: "https://www.google.com/recaptcha/api2/demo",
    reference: "passed on the tap",
  },
  { name: "hCaptcha demo", url: "https://accounts.hcaptcha.com/demo", reference: "puzzle shown" },
  {
    name: "Turnstile, real key, managed",
    url: "https://peet.ws/turnstile-test/managed.html",
    reference: "passed on the tap",
  },
  {
    name: "Turnstile, real key, non-interactive",
    url: "https://peet.ws/turnstile-test/non-interactive.html",
    reference: "passed with no tap",
  },
];

// The page state after a tap: the length of each vendor's response token, and whether a puzzle
// frame is showing (hCaptcha's small checkbox frame is titled "challenge" too; only a big one is a puzzle).
const STATE = `(()=>{const len=(s)=>{const e=document.querySelector(s);return e?String(e.value||'').length:null};
  const vis=(e)=>{if(!e)return null;const r=e.getBoundingClientRect(),c=getComputedStyle(e);return r.width>50&&r.height>50&&c.visibility!=='hidden'&&c.display!=='none'&&r.top>-1000?Math.round(r.width)+'x'+Math.round(r.height):null};
  return {recaptcha:len('#g-recaptcha-response'),hcaptcha:len('[name=h-captcha-response]'),turnstile:len('[name=cf-turnstile-response]'),
    puzzle: vis(document.querySelector('iframe[title*="challenge" i]:not([src*="hcaptcha"])'))||[...document.querySelectorAll('iframe[src*="hcaptcha"]')].map((e)=>{const v=vis(e),r=e.getBoundingClientRect();return v&&r.width>300&&r.height>300?v:null}).find(Boolean)||null}})()`;
const WIDGET = `(()=>{const e=document.querySelector('iframe[title="reCAPTCHA"]')||document.querySelector('iframe[src*="hcaptcha"]')||document.querySelector('[name=cf-turnstile-response]')?.parentElement||document.querySelector('.cf-turnstile');
  if(!e)return null;e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();return {x:Math.round(r.left+30),y:Math.round(r.top+r.height/2),w:Math.round(r.width),h:Math.round(r.height)}})()`;
type State = {
  recaptcha: number | null;
  hcaptcha: number | null;
  turnstile: number | null;
  puzzle: string | null;
};
const passed = (s: State) => (s.recaptcha ?? 0) + (s.hcaptcha ?? 0) + (s.turnstile ?? 0) > 0;

const RANK: Record<Result, number> = {
  "passed with no tap": 2,
  "passed on the tap": 2,
  "puzzle shown": 1,
  "no pass, no puzzle": 0,
};

let browser: Session;
let svc: ReturnType<typeof testService>;
const report: string[] = [];
beforeAll(async () => {
  browser = await browserSession();
  svc = testService(SCRATCH_CHROME);
});
afterAll(() => {
  console.log(
    `\ntest-gates: one tap per widget through the service (Page.enable and file-picker interception on),\n` +
      `beside a control tap relayed without Page calls, and each widget's reference result:\n${report.join("\n")}`,
  );
  svc?.stop();
  browser?.close();
});

/** A plain relay, for the control: focus emulation, pictures and the mouse, nothing from Page. */
async function controlRelay(tab: string) {
  const relay = await pageSession(tab);
  relay.onEvent(
    "Page.screencastFrame",
    (p) => void relay.call("Page.screencastFrameAck", { sessionId: p.sessionId }),
  );
  await relay.call("Emulation.setFocusEmulationEnabled", { enabled: true });
  await relay.call("Page.startScreencast", { format: "jpeg", quality: 60, maxWidth: 1600, maxHeight: 1600 });
  const mouse = (p: object) => relay.call("Input.dispatchMouseEvent", { pointerType: "mouse", ...p });
  return {
    tap: async (x: number, y: number) => {
      await mouse({ type: "mouseMoved", x: x - 5, y: y - 3, button: "none", buttons: 0 });
      await mouse({ type: "mouseMoved", x, y, button: "none", buttons: 0 });
      await mouse({ type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1, force: 0.5 });
      await mouse({ type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 });
    },
    notices: () => "",
    end: async () => relay.close(),
  };
}

/** The service: a handoff of the tab, opened from a scripted live view. */
async function serviceRelay(tab: string, name: string) {
  const r = svc.request(["--tab", tab, "--consumer", "test-gates", "--reason", `${name} check`]);
  const view = await openLiveView(await r.link);
  await view.waitForFrames();
  await until(() => viewOpen(view.messages), "the live view to open");
  return {
    tap: async (x: number, y: number) => view.tap(x, y), // one tap, built into mouse events by the service
    notices: () =>
      view.messages
        .filter((m) => ["dialog", "notice"].includes(m.t))
        .map((m) => m.t)
        .join(", "),
    end: async () => {
      view.gaveUp();
      await r.done;
    },
  };
}
const viewOpen = (messages: { t: string }[]) => messages.some((m) => m.t === "site");

/** One tap on a demo widget. A blank background tab is relayed first, so the widget loads, runs and is
 * tapped entirely with the relay's calls on. Returns what the page did. */
async function tapGate(url: string, via: "service" | "control", name: string) {
  const tab = await openBackgroundTab(browser, "about:blank");
  const agent = await pageSession(tab);
  const relay = via === "service" ? await serviceRelay(tab, name) : await controlRelay(tab);
  try {
    await agent.call("Page.navigate", { url }); // the agent's session, not the service's
    await Bun.sleep(6000);
    const before = await agent.js<State>(STATE);
    let after = before;
    let w = await agent.js<{ x: number; y: number; w: number } | null>(WIDGET);
    if (!passed(before) && w && w.w > 0) {
      await Bun.sleep(400);
      w = (await agent.js<{ x: number; y: number; w: number } | null>(WIDGET)) ?? w;
      await relay.tap(w.x, w.y);
      for (let i = 0; i < 5; i++) {
        await Bun.sleep(2000);
        after = await agent.js<State>(STATE);
        if (passed(after) || after.puzzle) break;
      }
    }
    const result: Result = passed(after)
      ? passed(before)
        ? "passed with no tap"
        : "passed on the tap"
      : after.puzzle
        ? "puzzle shown"
        : "no pass, no puzzle";
    return { result, notices: relay.notices() };
  } finally {
    await relay.end();
    agent.close();
    await browser.call("Target.closeTarget", { targetId: tab }).catch(() => {});
  }
}

// The control runs first, so any rise in the profile's risk from repeated visits counts against the service.
for (const gate of GATES) {
  test(gate.name, async () => {
    const control = await tapGate(gate.url, "control", gate.name);
    const service = await tapGate(gate.url, "service", gate.name);
    report.push(
      `  ${gate.name}: service ${service.result}; control ${control.result}; reference ${gate.reference}` +
        (service.notices ? `; phone told: ${service.notices}` : ""),
    );
    // A regression is the service doing worse than the same tap without its Page calls.
    expect(RANK[service.result]).toBeGreaterThanOrEqual(RANK[control.result]);
  }, 90_000);
}
