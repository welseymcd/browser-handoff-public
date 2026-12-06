// Test-only, on the Mac: lets a Maestro flow deliver a push at the moment it is ready to tap the banner.
// GET /push/<name> runs `xcrun simctl push <udid> <bundle id> <dir>/<name>.json`, then waits for the banner
// to slide in before answering. Loopback only.   node push-server.mjs <port> <udid> <dir> <bundle id>
import { execFile } from "node:child_process";
import http from "node:http";
import { join } from "node:path";

const [port, udid, dir, bundleId] = process.argv.slice(2);
if (!bundleId) {
  console.error("usage: node push-server.mjs <port> <udid> <dir> <bundle id>");
  process.exit(2);
}

http
  .createServer((req, res) => {
    const m = /^\/push\/([a-z0-9-]+)$/.exec(req.url ?? "");
    if (!m) return res.writeHead(404).end();
    execFile(
      "xcrun",
      ["simctl", "push", udid, bundleId, join(dir, `${m[1]}.json`)],
      (err, _out, stderr) => {
        console.log(`${new Date().toISOString()} push ${m[1]}: ${err ? `failed: ${stderr}` : "sent"}`);
        if (err) return res.writeHead(500).end(stderr);
        setTimeout(() => res.writeHead(200).end("pushed"), 1500);
      },
    );
  })
  .listen(Number(port), "127.0.0.1", () => console.log(`push server on 127.0.0.1:${port} for ${udid}`));
