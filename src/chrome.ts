// The service's own connection to one tab, beside the agent's. It only ever sends the methods
// below; it never reads or scripts the page.

export const ALLOWED_METHODS = new Set([
  "Page.startScreencast",
  "Page.screencastFrameAck",
  "Page.stopScreencast",
  "Input.dispatchMouseEvent",
  "Input.dispatchTouchEvent",
  "Input.dispatchKeyEvent",
  "Input.insertText",
  "Emulation.setFocusEmulationEnabled",
  "Page.enable",
  "Page.handleJavaScriptDialog",
  "Page.setInterceptFileChooserDialog",
]);

export type Tab = { id: string; hostname: string; url: string };

/** Reads the tab list over Chrome's HTTP endpoint. Null when the id is missing or not a page. */
export async function findTab(chromeHttp: string, tabId: string): Promise<Tab | null> {
  const list = (await (await fetch(`${chromeHttp}/json/list`)).json()) as {
    id: string;
    type: string;
    url: string;
  }[];
  const t = list.find((x) => x.id === tabId && x.type === "page");
  if (!t) return null;
  let hostname = "";
  try {
    hostname = new URL(t.url).hostname;
  } catch {}
  return { id: t.id, hostname, url: t.url };
}

/** The browser's identity: its browser-level socket address, new on every Chrome start. Null when unreachable. */
export async function browserIdentity(chromeHttp: string): Promise<string | null> {
  try {
    const v = (await (await fetch(`${chromeHttp}/json/version`)).json()) as { webSocketDebuggerUrl?: string };
    return v.webSocketDebuggerUrl ?? null;
  } catch {
    return null;
  }
}

export type Frame = { w: number; h: number; jpeg: Buffer };

/** The Page events the service acts on once `Page.enable` is on; every other event is ignored. */
export const PAGE_EVENTS = new Set([
  "Page.frameNavigated",
  "Page.javascriptDialogOpening",
  "Page.javascriptDialogClosed",
  "Page.fileChooserOpened",
  "Page.windowOpen",
]);

export class TabConnection {
  private ws: WebSocket;
  private nextId = 0;
  onFrame: (f: Frame) => void = () => {};
  onClosed: () => void = () => {};
  onPageEvent: (method: string, params: Record<string, unknown>) => void = () => {};

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.onmessage = (e) => {
      const m = JSON.parse(String(e.data));
      if (PAGE_EVENTS.has(m.method)) return this.onPageEvent(m.method, m.params ?? {});
      if (m.method !== "Page.screencastFrame") return;
      // Every frame is acknowledged, whether or not the live view keeps up.
      this.send("Page.screencastFrameAck", { sessionId: m.params.sessionId });
      const md = m.params.metadata;
      this.onFrame({
        w: md.deviceWidth,
        h: md.deviceHeight,
        jpeg: Buffer.from(m.params.data, "base64"),
      });
    };
    ws.onclose = () => this.onClosed();
  }

  /** Opens the page-level connection. Nothing is sent to Chrome until a method is called. */
  static open(chromeHttp: string, tabId: string): Promise<TabConnection> {
    const ws = new WebSocket(`${chromeHttp.replace(/^http/, "ws")}/devtools/page/${tabId}`);
    return new Promise((resolve, reject) => {
      ws.onopen = () => resolve(new TabConnection(ws));
      ws.onerror = () => reject(new Error("could not connect to the tab"));
    });
  }

  send(method: string, params: Record<string, unknown> = {}) {
    if (!ALLOWED_METHODS.has(method)) throw new Error(`refused Chrome method ${method}`);
    if (this.ws.readyState === WebSocket.OPEN)
      this.ws.send(JSON.stringify({ id: ++this.nextId, method, params }));
  }

  close() {
    this.onClosed = () => {};
    this.ws.close();
  }
}
