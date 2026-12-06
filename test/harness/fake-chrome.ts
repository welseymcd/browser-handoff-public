// A fake Chrome debugging endpoint: a tab list over HTTP and page-level sockets that record
// every method the service sends. Start screencast and it sends frames back.

export type FakeTab = { id: string; url: string; type?: string; title?: string };
export type Sent = { tab: string; method: string; params: Record<string, unknown> };

export function fakeChrome(tabs: FakeTab[]) {
  const sent: Sent[] = [];
  const connections: string[] = [];
  const sockets = new Map<string, Set<import("bun").ServerWebSocket<{ tab: string }>>>();
  const frameTimers = new Map<string, Timer>();
  // A 1x1 JPEG is enough: the service relays bytes without looking at them.
  const jpeg =
    "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==";

  let browserId = crypto.randomUUID();
  const server = Bun.serve<{ tab: string }>({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, srv) {
      const u = new URL(req.url);
      if (u.pathname === "/json/version")
        return Response.json({ webSocketDebuggerUrl: `ws://${u.host}/devtools/browser/${browserId}` });
      if (u.pathname === "/json/list")
        return Response.json(
          tabs.map((t) => ({ id: t.id, url: t.url, type: t.type ?? "page", title: t.title ?? "" })),
        );
      const m = u.pathname.match(/^\/devtools\/page\/(\w+)$/);
      if (m && tabs.some((t) => t.id === m[1]) && srv.upgrade(req, { data: { tab: m[1] as string } }))
        return undefined;
      return new Response("not found", { status: 404 });
    },
    websocket: {
      open(ws) {
        connections.push(ws.data.tab);
        if (!sockets.has(ws.data.tab)) sockets.set(ws.data.tab, new Set());
        sockets.get(ws.data.tab)?.add(ws);
      },
      message(ws, raw) {
        const m = JSON.parse(String(raw));
        sent.push({ tab: ws.data.tab, method: m.method, params: m.params ?? {} });
        ws.send(JSON.stringify({ id: m.id, result: {} }));
        if (m.method === "Page.startScreencast") {
          let n = 0;
          const timer = setInterval(() => {
            ws.send(
              JSON.stringify({
                method: "Page.screencastFrame",
                params: { sessionId: ++n, data: jpeg, metadata: { deviceWidth: 1440, deviceHeight: 737 } },
              }),
            );
          }, 20);
          frameTimers.set(ws.data.tab, timer);
        }
        if (m.method === "Page.stopScreencast") clearInterval(frameTimers.get(ws.data.tab));
      },
      close(ws) {
        clearInterval(frameTimers.get(ws.data.tab));
        sockets.get(ws.data.tab)?.delete(ws);
      },
    },
  });

  return {
    http: `http://127.0.0.1:${server.port}`,
    /** Methods sent to Chrome, in order, without frame acknowledgements. */
    methods: (tab?: string) =>
      sent.filter((s) => s.method !== "Page.screencastFrameAck" && (!tab || s.tab === tab)),
    allMethods: () => sent.map((s) => s.method),
    connections,
    /** Open page-level connections to a tab. */
    attached: (tab: string) => sockets.get(tab)?.size ?? 0,
    /** Chrome reports an event on every connection to the tab (a navigation, a dialog, a file picker). */
    emit(tab: string, method: string, params: Record<string, unknown>) {
      for (const ws of sockets.get(tab) ?? []) ws.send(JSON.stringify({ method, params }));
    },
    /** The tab's main frame moves to another URL, as Chrome's tab list and its Page events report it. */
    navigate(tab: string, url: string) {
      const t = tabs.find((x) => x.id === tab);
      if (t) t.url = url;
      for (const ws of sockets.get(tab) ?? [])
        ws.send(
          JSON.stringify({
            method: "Page.frameNavigated",
            params: { frame: { id: tab, url }, type: "Navigation" },
          }),
        );
    },
    /** The tab closes: Chrome drops every connection to it. */
    closeTab(tab: string) {
      for (const ws of sockets.get(tab) ?? []) ws.close();
    },
    /** A prerender swap: a new page target takes the tab's place and the old one's connections drop. */
    swapTab(tab: string, newId: string) {
      const t = tabs.find((x) => x.id === tab);
      if (t) t.id = newId;
      for (const ws of sockets.get(tab) ?? []) ws.close();
    },
    /** Chrome restarts: every connection drops and the browser's identity changes. */
    restart() {
      browserId = crypto.randomUUID();
      for (const set of sockets.values()) for (const ws of set) ws.close();
    },
    stop: () => server.stop(true),
  };
}
