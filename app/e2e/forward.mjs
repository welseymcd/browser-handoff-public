// Test-only, on the Mac: forwards http://127.0.0.1:<port> to the development instance's host, page and live
// view connection both. The unreachable flow opens a link on that port while nothing listens, then starts this
// so Retry finds the service.   node forward.mjs <port> <host>
import http from "node:http";
import https from "node:https";
import tls from "node:tls";

const port = Number(process.argv[2]);
const target = process.argv[3];
if (!port || !target) {
  console.error("usage: node forward.mjs <port> <host>");
  process.exit(2);
}

const server = http.createServer((req, res) => {
  const up = https.request(
    { host: target, path: req.url, method: req.method, headers: { ...req.headers, host: target } },
    (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    },
  );
  up.on("error", () => res.writeHead(502).end());
  req.pipe(up);
});

server.on("upgrade", (req, socket, head) => {
  const up = tls.connect({ host: target, port: 443, servername: target }, () => {
    const headers = Object.entries({ ...req.headers, host: target }).map(([k, v]) => `${k}: ${v}`);
    up.write([`${req.method} ${req.url} HTTP/1.1`, ...headers, "", ""].join("\r\n"));
    if (head.length) up.write(head);
    up.pipe(socket);
    socket.pipe(up);
  });
  up.on("error", () => socket.destroy());
  socket.on("error", () => up.destroy());
});

server.listen(port, "127.0.0.1", () => console.log(`forwarding 127.0.0.1:${port} to ${target}`));
