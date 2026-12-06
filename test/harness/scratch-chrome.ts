// Test-side access to the scratch Chrome that `just test-chrome` starts (never the live one).
// These sessions play the agent and read the page; the service itself never does.
import { join } from "node:path";

export const SCRATCH_CHROME = process.env.SCRATCH_CHROME ?? "";
if (!SCRATCH_CHROME || /:9222\b/.test(SCRATCH_CHROME))
  throw new Error("SCRATCH_CHROME must name a scratch Chrome (run `just test-chrome`), never port 9222");

export type Session = Awaited<ReturnType<typeof cdpSession>>;

export async function cdpSession(wsUrl: string) {
  const ws = new WebSocket(wsUrl);
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new Error(`could not open ${wsUrl}`));
  });
  let id = 0;
  const pending = new Map<number, (m: { result?: unknown; error?: { message: string } }) => void>();
  const listeners = new Map<string, (params: Record<string, unknown>) => void>();
  ws.onmessage = (e) => {
    const m = JSON.parse(String(e.data));
    if (m.method) listeners.get(m.method)?.(m.params);
    pending.get(m.id)?.(m);
    pending.delete(m.id);
  };
  const call = <T = Record<string, unknown>>(method: string, params: object = {}) =>
    new Promise<T>((resolve, reject) => {
      pending.set(++id, (m) => (m.error ? reject(new Error(m.error.message)) : resolve(m.result as T)));
      ws.send(JSON.stringify({ id, method, params }));
    });
  return {
    call,
    /** Evaluates an expression in the page (test side only). */
    js: async <T>(expression: string) =>
      (await call<{ result: { value: T } }>("Runtime.evaluate", { expression, returnByValue: true })).result
        .value,
    /** Calls fn on each event of this method (test side only). */
    onEvent: (method: string, fn: (params: Record<string, unknown>) => void) => listeners.set(method, fn),
    close: () => ws.close(),
  };
}

export async function browserSession() {
  const v = (await (await fetch(`${SCRATCH_CHROME}/json/version`)).json()) as {
    webSocketDebuggerUrl: string;
  };
  return cdpSession(v.webSocketDebuggerUrl);
}

export const pageSession = (tabId: string) =>
  cdpSession(`${SCRATCH_CHROME.replace(/^http/, "ws")}/devtools/page/${tabId}`);

/** Opens a tab without switching to it, as an agent's tab sits behind another. */
export async function openBackgroundTab(browser: Session, url: string) {
  const { targetId } = await browser.call<{ targetId: string }>("Target.createTarget", {
    url,
    background: true,
  });
  return targetId;
}

/** The tab the scratch Chrome started with, which is the visible one. Call it before opening others. */
export async function foregroundTab() {
  const list = (await (await fetch(`${SCRATCH_CHROME}/json/list`)).json()) as { id: string; type: string }[];
  const t = list.find((x) => x.type === "page");
  if (!t) throw new Error("the scratch Chrome has no foreground tab");
  return t.id;
}

/** Serves the event-logging page on 127.0.0.1 (its frame loads from localhost, so it is cross-origin). */
export function eventLogServer() {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req) => {
      const page = new URL(req.url).pathname.slice(1);
      return page === "eventlog" || page === "targets" || page === "outside"
        ? new Response(Bun.file(join(import.meta.dir, `../chrome/${page}.html`)), {
            headers: { "content-type": "text/html; charset=utf-8" },
          })
        : new Response("not found", { status: 404 });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}/eventlog`,
    targetsUrl: `http://127.0.0.1:${server.port}/targets`,
    outsideUrl: `http://127.0.0.1:${server.port}/outside`,
    stop: () => server.stop(true),
  };
}
