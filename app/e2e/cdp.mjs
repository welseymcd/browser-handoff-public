// Test-only: the e2e run's own background tab in the host's Chrome. It opens, reads and closes only the tab
// it opened, by id; it never activates, navigates or attaches to any other tab.
//   node cdp.mjs open <url>    prints the new tab's target id
//   node cdp.mjs events <id>   prints the event-logging page's window.events as JSON
//   node cdp.mjs close <id>
const CHROME = process.env.CHROME ?? "http://127.0.0.1:9222";
const [cmd, arg] = process.argv.slice(2);

function session(url) {
  const ws = new WebSocket(url);
  let next = 1;
  const waiting = new Map();
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    const w = waiting.get(m.id);
    if (!w) return;
    waiting.delete(m.id);
    m.error ? w.reject(new Error(m.error.message)) : w.resolve(m.result);
  };
  const ready = new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error(`cannot connect to ${url}`));
  });
  return {
    async call(method, params = {}) {
      await ready;
      const id = next++;
      ws.send(JSON.stringify({ id, method, params }));
      return new Promise((resolve, reject) => waiting.set(id, { resolve, reject }));
    },
    close: () => ws.close(),
  };
}

const browser = async () =>
  session((await (await fetch(`${CHROME}/json/version`)).json()).webSocketDebuggerUrl);

if (cmd === "open") {
  const b = await browser();
  const { targetId } = await b.call("Target.createTarget", { url: arg, background: true });
  console.log(targetId);
  b.close();
} else if (cmd === "close") {
  const b = await browser();
  await b.call("Target.closeTarget", { targetId: arg });
  b.close();
} else if (cmd === "events") {
  if (!/^[0-9A-F]{32}$/.test(arg ?? "")) throw new Error("events needs this run's own tab id");
  const p = session(`${CHROME.replace(/^http/, "ws")}/devtools/page/${arg}`);
  const r = await p.call("Runtime.evaluate", { expression: "JSON.stringify(window.events)", returnByValue: true });
  console.log(r.result.value);
  p.close();
} else {
  console.error("usage: cdp.mjs open <url> | events <id> | close <id>");
  process.exit(2);
}
