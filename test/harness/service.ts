// Runs the real service on a temporary socket and drives it only through its outer edges:
// the consumer command (a real subprocess), and a scripted live view client.
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ApnsConfig } from "../../src/apns";
import type { Device } from "../../src/devices";
import { type Clock, startService } from "../../src/service";

const MAIN = join(import.meta.dir, "../../src/main.ts");

/** The device every test service starts with, unless a test gives its own list. No keys: pushes are off. */
export const TEST_DEVICE: Device = {
  installation: "test-device-0001",
  token: "0".repeat(64),
  environment: "sandbox",
  name: "Test iPhone",
  lastSeen: "2026-12-05T00:00:00.000Z",
};

/** A state directory holding a devices file (a new temporary one unless given); an existing file is kept. */
export function testStateDir(devices: Device[] = [TEST_DEVICE], dir?: string) {
  const d = dir ?? mkdtempSync(join(tmpdir(), "browser-handoff-state-"));
  mkdirSync(d, { recursive: true });
  if (!existsSync(join(d, "devices.json")))
    writeFileSync(join(d, "devices.json"), JSON.stringify({ devices }));
  return d;
}

/** `stateDir` keeps the record across a restart; by default each service gets its own temporary one. */
export function testService(
  chromeHttp: string,
  opts: { clock?: Clock; stateDir?: string; devices?: Device[]; apns?: ApnsConfig; linkBase?: string } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "browser-handoff-test-"));
  const socket = join(dir, "api.sock");
  const { devices, ...rest } = opts;
  const stateDir = testStateDir(devices, opts.stateDir ?? join(dir, "state"));
  /** The journal's lines, captured instead of printed. */
  const journal: string[] = [];
  const service = startService({
    browsers: { host: chromeHttp },
    socket,
    port: 0,
    apns: { keys: {} },
    ...rest,
    stateDir,
    log: (l) => journal.push(l),
  });
  return {
    socket,
    stateDir,
    journal,
    port: service.port,
    request: (args: string[]) => runRequest(args, socket),
    stop() {
      service.stop();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Starts `browser-handoff request`. `link` resolves when it prints the handoff link on stderr. */
export function runRequest(args: string[], socket: string) {
  const proc = Bun.spawn(["bun", MAIN, "request", ...args], {
    env: { ...process.env, BROWSER_HANDOFF_SOCKET: socket },
    stdout: "pipe",
    stderr: "pipe",
  });
  let stderr = "";
  let gotLink: (l: string) => void = () => {};
  const link = new Promise<string>((r) => (gotLink = r));
  const stderrDone = (async () => {
    for await (const chunk of proc.stderr) {
      stderr += new TextDecoder().decode(chunk);
      const m = stderr.match(/handoff link: (\S+)/);
      if (m) gotLink(m[1] as string);
    }
  })();
  const done = (async () => {
    const stdout = await new Response(proc.stdout).text();
    const exitCode = await proc.exited;
    await stderrDone;
    const lines = stdout.split("\n").filter(Boolean);
    return {
      exitCode,
      stdout,
      lines,
      line: lines.length === 1 ? JSON.parse(lines[0] as string) : null,
      stderr,
    };
  })();
  return { link, done, kill: (signal?: NodeJS.Signals) => proc.kill(signal) };
}

/** A scripted live view: what the phone page speaks. `claim` is the driving device's secret, if it holds one. */
export async function openLiveView(link: string, claim?: string) {
  // The socket is the link's path plus /ws, keeping any query (the app's ?device=).
  const u = new URL(link.replace(/^http/, "ws"));
  u.pathname += "/ws";
  const ws = new WebSocket(u.href);
  ws.binaryType = "arraybuffer";
  const messages: { t: string; [k: string]: unknown }[] = [];
  let frames = 0;
  ws.onmessage = (e) => {
    if (typeof e.data === "string") messages.push(JSON.parse(e.data));
    else frames++;
  };
  const closed = new Promise<void>((r) => ws.addEventListener("close", () => r()));
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => {
      ws.send(JSON.stringify(claim ? { t: "hello", claim } : { t: "hello" }));
      resolve();
    };
    ws.onerror = () => reject(new Error(`live view did not open: ${link}`));
  });
  const send = (m: object) => ws.send(JSON.stringify(m));
  return {
    messages,
    frames: () => frames,
    closed,
    /** Resolves once at least n frames (picture bytes) have arrived. */
    waitForFrames: (n = 1) => until(() => frames >= n, `${n} frames`),
    tap: (x: number, y: number) => send({ t: "tap", x, y }),
    done: () => send({ t: "done" }),
    gaveUp: () => send({ t: "gave_up" }),
    send,
    /** Sends text as it is, JSON or not. */
    sendRaw: (text: string) => ws.send(text),
    close: () => ws.close(),
  };
}

export async function until(test: () => boolean | Promise<boolean>, what: string, ms = 5000) {
  const end = Date.now() + ms;
  while (!(await test())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(20);
  }
}
