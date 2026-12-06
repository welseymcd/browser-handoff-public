// The service as the unit runs it: a real `serve` process, stopped the way systemd stops it.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeChrome } from "../harness/fake-chrome";
import { openLiveView, runRequest, testStateDir, until } from "../harness/service";

const MAIN = join(import.meta.dir, "../../src/main.ts");
const TAB = "A1B2C3D4E5F60718293A4B5C6D7E8F90";
const OTHER = "0123456789ABCDEF0123456789ABCDEF";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

function serve(chrome: string) {
  const dir = mkdtempSync(join(tmpdir(), "browser-handoff-serve-"));
  const socket = join(dir, "api.sock");
  testStateDir(undefined, join(dir, "state")); // one registered device
  const proc = Bun.spawn(["bun", MAIN, "serve", "--port", "0", "--chrome", chrome], {
    // Its own socket and its own record: a test never writes to the real state directory.
    env: { ...process.env, BROWSER_HANDOFF_SOCKET: socket, BROWSER_HANDOFF_STATE_DIR: join(dir, "state") },
    stderr: "pipe",
  });
  cleanups.push(() => {
    proc.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  });
  const count = async () =>
    (await (await fetch("http://localhost/handoffs", { unix: socket })).json()) as {
      waiting: number;
      open: number;
    };
  return { proc, socket, count };
}

test("the socket says how many handoffs are waiting and open", async () => {
  const chrome = fakeChrome([
    { id: TAB, url: "https://shop.example.com/a" },
    { id: OTHER, url: "https://shop.example.net/b" },
  ]);
  cleanups.push(() => chrome.stop());
  const svc = serve(chrome.http);
  await until(async () => !!(await svc.count().catch(() => null)), "the service to start");
  expect(await svc.count()).toEqual({ waiting: 0, open: 0 });

  const a = runRequest(["--tab", TAB, "--consumer", "t", "--reason", "r"], svc.socket);
  const b = runRequest(["--tab", OTHER, "--consumer", "t", "--reason", "r"], svc.socket);
  await Promise.all([a.link, b.link]);
  expect(await svc.count()).toEqual({ waiting: 2, open: 0 });

  const view = await openLiveView(await a.link);
  await until(async () => (await svc.count()).open === 1, "the handoff to open");
  expect(await svc.count()).toEqual({ waiting: 1, open: 1 });
  view.done();
  await a.done;
  b.kill();
  await b.done;
  await until(async () => (await svc.count()).waiting === 0, "the cancel");
  expect(await svc.count()).toEqual({ waiting: 0, open: 0 });
});

test("stopping the service makes a waiting command print failed with service-restarted", async () => {
  const chrome = fakeChrome([{ id: TAB, url: "https://shop.example.com/a" }]);
  cleanups.push(() => chrome.stop());
  const svc = serve(chrome.http);
  await until(async () => !!(await svc.count().catch(() => null)), "the service to start");

  const r = runRequest(["--tab", TAB, "--consumer", "t", "--reason", "r"], svc.socket);
  await r.link;
  svc.proc.kill("SIGTERM");
  const out = await r.done;
  expect(out.line).toMatchObject({
    outcome: "failed",
    site: "shop.example.com",
    detail: "service-restarted",
  });
  expect(out.exitCode).toBe(12);
});
