// What Apple receives about a handoff, through a fake Apple endpoint: the first push, the halfway
// reminder, the silent end update, environment routing and pruning. Never the real Apple.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { apnsFromEnv, DEFAULT_TOPIC } from "../../src/apns";
import type { Device } from "../../src/devices";
import { fakeClock } from "../harness/clock";
import { fakeChrome } from "../harness/fake-chrome";
import { fakeApple, signedBy, testKey } from "../harness/fake-apple";
import { openLiveView, testService, until } from "../harness/service";

const TAB = "A1B2C3D4E5F60718293A4B5C6D7E8F90";
const MIN = 60_000;
const args = (extra: string[] = []) => [
  "--tab",
  TAB,
  "--consumer",
  "my-agent",
  "--reason",
  "reCAPTCHA on the sign-up form",
  ...extra,
];
const device = (n: number, environment: Device["environment"] = "sandbox"): Device => ({
  installation: `install-${n}-0000`,
  token: String(n).repeat(64).slice(0, 64),
  environment,
  name: `Phone ${n}`,
  lastSeen: "2026-12-01T00:00:00.000Z",
});
const PHONE = device(1);
const IPAD = device(2, "production");

const TEAM_ID = "test-team";
const sandboxKey = testKey("SANDBOXKEY");
const productionKey = testKey("PRODKEY001");
let chrome: ReturnType<typeof fakeChrome>;
let time: ReturnType<typeof fakeClock>;
let sandbox: Awaited<ReturnType<typeof fakeApple>>;
let production: Awaited<ReturnType<typeof fakeApple>>;
let svc: ReturnType<typeof testService>;
const logs: string[] = [];
const consoleError = console.error;

beforeEach(async () => {
  chrome = fakeChrome([{ id: TAB, url: "https://shop.example.com/acme/123/signup?token=secret" }]);
  time = fakeClock();
  sandbox = await fakeApple();
  production = await fakeApple();
  logs.length = 0;
  console.error = (...a: unknown[]) => logs.push(a.join(" "));
});
afterEach(async () => {
  console.error = consoleError;
  svc?.stop();
  chrome.stop();
  await Promise.all([sandbox.stop(), production.stop()]);
});

function start(devices: Device[] = [PHONE, IPAD]) {
  svc = testService(chrome.http, {
    clock: time.clock,
    devices,
    linkBase: "https://handoff.example",
    apns: {
      keys: { sandbox: sandboxKey, production: productionKey },
      teamId: TEAM_ID,
      hosts: { sandbox: sandbox.url, production: production.url },
    },
  });
}
/** The link reached on loopback, as the tailnet proxy would. */
const local = (link: string) => link.replace("https://handoff.example", `http://127.0.0.1:${svc.port}`);
const all = () => [...sandbox.received, ...production.received];
const to = (d: Device) => all().filter((r) => r.token === d.token);
const devicesFile = () =>
  (JSON.parse(readFileSync(join(svc.stateDir, "devices.json"), "utf8")) as { devices: Device[] }).devices;

describe("a new handoff", () => {
  test("pushes to every registered device: who, why, which site, time-sensitive, nothing from the page", async () => {
    start();
    const r = svc.request(args());
    const id = (await r.link).split("/").pop() as string;
    await until(() => all().length === 2, "a push to each device");
    for (const got of all()) {
      expect(got.payload).toEqual({
        aps: {
          alert: { title: "my-agent needs you", body: "reCAPTCHA on the sign-up form on shop.example.com" },
          "interruption-level": "time-sensitive",
          sound: "default",
        },
        handoff: id,
        link: `https://handoff.example/h/${id}`,
      });
      expect(got.headers).toMatchObject({
        "apns-topic": DEFAULT_TOPIC,
        "apns-push-type": "alert",
        "apns-priority": "10",
        "apns-collapse-id": id,
      });
      expect(JSON.stringify(got.payload)).not.toContain("token=secret");
    }
    r.kill();
    await r.done;
  });

  test("each push uses the key and Apple host of its device's environment", async () => {
    start();
    const r = svc.request(args());
    await r.link;
    await until(() => all().length === 2, "a push to each device");
    expect(sandbox.received.map((x) => x.token)).toEqual([PHONE.token]);
    expect(production.received.map((x) => x.token)).toEqual([IPAD.token]);
    const [s, p] = [sandbox.received[0], production.received[0]] as const;
    expect(s?.jwt.header).toEqual({ alg: "ES256", kid: "SANDBOXKEY" });
    expect(p?.jwt.header).toEqual({ alg: "ES256", kid: "PRODKEY001" });
    expect(s?.jwt.claims.iss).toBe(TEAM_ID);
    expect(signedBy(s?.jwt.signed ?? "", sandboxKey)).toBe(true);
    expect(signedBy(p?.jwt.signed ?? "", productionKey)).toBe(true);
    expect(signedBy(s?.jwt.signed ?? "", productionKey)).toBe(false);
    r.kill();
    await r.done;
  });

  test("with no registered device the request exits 12 with no-device and nothing is sent", async () => {
    start([]);
    const out = await svc.request(args()).done;
    expect(out.exitCode).toBe(12);
    expect(out.line).toEqual({ outcome: "failed", handoff: "", site: "", detail: "no-device" });
    expect(out.stderr).not.toContain("handoff link");
    expect(chrome.connections).toEqual([]);
    await Bun.sleep(50);
    expect(all()).toEqual([]);
  });

  test("a device whose environment has no key is skipped, and stderr says pushes are off for it", async () => {
    svc = testService(chrome.http, {
      clock: time.clock,
      devices: [PHONE, IPAD],
      apns: {
        keys: { sandbox: sandboxKey },
        teamId: TEAM_ID,
        hosts: { sandbox: sandbox.url, production: production.url },
      },
    });
    const r = svc.request(args());
    await r.link;
    await until(() => sandbox.received.length === 1, "the sandbox push");
    await until(() => logs.some((l) => l.includes("pushes are off for production")), "the note");
    expect(production.received).toEqual([]);
    r.kill();
    await r.done;
  });
});

describe("the halfway reminder", () => {
  test("once, with sound, at half the wait, then the silent end update; never a second", async () => {
    start([PHONE]);
    const r = svc.request(args(["--wait", "10"]));
    const id = (await r.link).split("/").pop() as string;
    await until(() => all().length === 1, "the first push");
    time.advance(5 * MIN - 1);
    await Bun.sleep(50);
    expect(all().length).toBe(1);
    time.advance(1);
    await until(() => all().length === 2, "the reminder");
    const reminder = all()[1];
    expect(reminder?.headers["apns-collapse-id"]).toBe(id);
    expect(reminder?.payload.aps).toEqual({
      alert: { title: "my-agent needs you", body: "reCAPTCHA on the sign-up form on shop.example.com" },
      "interruption-level": "time-sensitive",
      sound: "default",
    });
    expect(reminder?.payload.reminder).toBe(true);
    time.advance(5 * MIN);
    expect((await r.done).exitCode).toBe(11);
    await until(() => all().length === 3, "the end update");
    await Bun.sleep(50);
    expect(all().map((x) => x.payload.reminder ?? x.payload.ended ?? "created")).toEqual([
      "created",
      true,
      "timed_out",
    ]);
  });

  test("none once the handoff is opened", async () => {
    start([PHONE]);
    const r = svc.request(args(["--wait", "4"]));
    const link = await r.link;
    await until(() => all().length === 1, "the first push");
    const view = await openLiveView(local(link));
    await until(() => view.messages.some((m) => m.t === "site"), "the view to open");
    // Half of 4 minutes, before the 3-minute idle limit would end it.
    time.advance(2 * MIN);
    await Bun.sleep(50);
    expect(all().length).toBe(1);
    view.done();
    await r.done;
  });
});

describe("the end update", () => {
  const silent = (how: string, body: string) => ({
    aps: {
      alert: {
        title: "my-agent: handoff ended",
        body: `${body}. reCAPTCHA on the sign-up form on shop.example.com`,
      },
      "interruption-level": "passive",
    },
    ended: how,
  });

  test("timed out: replaced silently, same collapse id, lower priority", async () => {
    start([PHONE]);
    const r = svc.request(args(["--wait", "1"]));
    const id = (await r.link).split("/").pop() as string;
    time.advance(MIN);
    await r.done;
    await until(() => all().some((x) => x.payload.ended), "the end update");
    const end = all().find((x) => x.payload.ended);
    expect(end?.payload).toMatchObject(silent("timed_out", "Timed out"));
    expect(end?.payload.aps.sound).toBeUndefined();
    expect(end?.headers["apns-collapse-id"]).toBe(id);
    expect(end?.headers["apns-priority"]).toBe("5");
  });

  test("cancelled: the last waiting command killed", async () => {
    start([PHONE]);
    const r = svc.request(args());
    await r.link;
    r.kill("SIGKILL");
    await r.done;
    await until(() => all().some((x) => x.payload.ended), "the end update");
    expect(all().find((x) => x.payload.ended)?.payload).toMatchObject(silent("cancelled", "Cancelled"));
  });

  test("failed: the tab closed", async () => {
    start([PHONE]);
    const r = svc.request(args());
    await r.link;
    chrome.closeTab(TAB);
    await r.done;
    await until(() => all().some((x) => x.payload.ended), "the end update");
    expect(all().find((x) => x.payload.ended)?.payload).toMatchObject(
      silent("failed", "Failed (tab-closed)"),
    );
  });

  test("Done on a device that said which it is: only the other devices are updated", async () => {
    start([PHONE, IPAD]);
    const r = svc.request(args());
    const link = await r.link;
    await until(() => all().length === 2, "the first pushes");
    const view = await openLiveView(`${local(link)}?device=${PHONE.installation}`);
    await until(() => view.messages.some((m) => m.t === "site"), "the view to open");
    view.done();
    expect((await r.done).exitCode).toBe(0);
    await until(() => to(IPAD).length === 2, "the iPad's end update");
    expect(to(IPAD)[1]?.payload).toMatchObject(silent("resolved", "Done"));
    await Bun.sleep(50);
    expect(to(PHONE).length).toBe(1);
  });

  test("Can't solve by a view that did not say which device it is: every device is updated", async () => {
    start([PHONE, IPAD]);
    const r = svc.request(args());
    const link = await r.link;
    const view = await openLiveView(local(link));
    await until(() => view.messages.some((m) => m.t === "site"), "the view to open");
    view.gaveUp();
    expect((await r.done).exitCode).toBe(10);
    await until(() => all().filter((x) => x.payload.ended).length === 2, "both end updates");
    expect(to(PHONE)[1]?.payload).toMatchObject(silent("gave_up", "Can't solve"));
  });

  test("a device that drove the handoff until it timed out is updated", async () => {
    start([PHONE]);
    const r = svc.request(args());
    const link = await r.link;
    const view = await openLiveView(`${local(link)}?device=${PHONE.installation}`);
    await until(() => view.messages.some((m) => m.t === "site"), "the view to open");
    time.advance(3 * MIN);
    expect((await r.done).exitCode).toBe(11);
    await until(() => to(PHONE).length === 2, "the end update");
    expect(to(PHONE)[1]?.payload.ended).toBe("timed_out");
  });
});

describe("retries", () => {
  const kinds = () => all().map((x) => x.payload.reminder ?? x.payload.ended ?? "created");
  const logged = (text: string) => until(() => logs.some((l) => l.includes(text)), text);

  test("a refused connection is tried again 5 s later, on the service's clock, and delivered", async () => {
    start([PHONE]);
    sandbox.refuse(1);
    const r = svc.request(args());
    const id = (await r.link).split("/").pop() as string;
    await logged(`push created for ${id} to Phone 1 failed: APNs`);
    expect(logs.join("\n")).toContain("; try 2 of 4 in 5 s");
    expect(sandbox.refused()).toBe(1);
    time.advance(5_000 - 1);
    await Bun.sleep(50);
    expect(all()).toEqual([]);
    time.advance(1);
    await until(() => all().length === 1, "the second try");
    expect(all()[0]?.headers["apns-collapse-id"]).toBe(id);
    await logged(`push created for ${id} sent to Phone 1`);
    r.kill();
    await r.done;
  });

  test("429 and 5xx are tried again with a growing delay; four tries, then it gives up", async () => {
    start([PHONE]);
    sandbox.answerTimes(PHONE.token, 1, 429, "TooManyRequests");
    const r = svc.request(args(["--wait", "60"]));
    const id = (await r.link).split("/").pop() as string;
    await logged("Apple answered 429 TooManyRequests; try 2 of 4 in 5 s");
    sandbox.answer(PHONE.token, 503, "ServiceUnavailable");
    time.advance(5_000);
    await logged("Apple answered 503 ServiceUnavailable; try 3 of 4 in 15 s");
    time.advance(15_000);
    await logged("Apple answered 503 ServiceUnavailable; try 4 of 4 in 45 s");
    time.advance(45_000);
    await logged(
      `push created for ${id} to Phone 1: Apple answered 503 ServiceUnavailable; gave up after 4 tries`,
    );
    time.advance(10 * MIN);
    await Bun.sleep(50);
    expect(kinds()).toEqual(["created", "created", "created", "created"]);
    r.kill();
    await r.done;
  });

  test("a first push still being retried is dropped when the handoff ends; the end update is the last push", async () => {
    start([PHONE]);
    sandbox.answerTimes(PHONE.token, 1, 503, "ServiceUnavailable");
    const r = svc.request(args());
    const id = (await r.link).split("/").pop() as string;
    await logged("try 2 of 4 in 5 s");
    r.kill();
    await r.done;
    await until(() => all().some((x) => x.payload.ended), "the end update");
    await logged(`push created for ${id} to Phone 1: retry dropped`);
    time.advance(5 * MIN);
    await Bun.sleep(50);
    expect(kinds()).toEqual(["created", "cancelled"]);
    expect(all().at(-1)?.headers["apns-collapse-id"]).toBe(id);
  });

  test("the end update waits for a first push still on its way to Apple, so it lands last", async () => {
    start([PHONE]);
    sandbox.stall(1);
    const r = svc.request(args());
    await r.link;
    await until(() => all().length === 1, "the first push to reach Apple");
    r.kill();
    await r.done;
    await Bun.sleep(100);
    expect(kinds()).toEqual(["created"]);
    sandbox.release();
    await until(() => all().length === 2, "the end update");
    expect(kinds()).toEqual(["created", "cancelled"]);
  });

  test("the end update is retried too", async () => {
    start([PHONE]);
    const r = svc.request(args(["--wait", "1"]));
    await until(() => all().length === 1, "the first push");
    sandbox.refuse(2);
    time.advance(MIN);
    await r.done;
    await logged("push ended");
    time.advance(5_000);
    await logged("try 3 of 4 in 15 s");
    time.advance(15_000);
    await until(() => all().some((x) => x.payload.ended), "the end update");
    expect(kinds()).toEqual(["created", "timed_out"]);
  });

  test("a token Apple reports as gone, or a bad request, is not retried; the gone one is still pruned", async () => {
    const gone = device(3);
    const wrongTopic = device(6);
    start([PHONE, gone, wrongTopic]);
    sandbox.answer(gone.token, 410, "Unregistered");
    sandbox.answer(wrongTopic.token, 400, "DeviceTokenNotForTopic");
    const r = svc.request(args());
    await r.link;
    await until(() => devicesFile().length === 2, "the gone device to be removed");
    time.advance(2 * MIN);
    await Bun.sleep(50);
    expect(to(gone).length).toBe(1);
    expect(to(wrongTopic).length).toBe(1);
    expect(logs.join("\n")).not.toContain("try 2 of 4");
    r.kill();
    await r.done;
  });

  test("stopping the service drops waiting retries and leaves no timer running", async () => {
    start([PHONE]);
    sandbox.answer(PHONE.token, 503, "ServiceUnavailable");
    const r = svc.request(args());
    await r.link;
    await logged("try 2 of 4 in 5 s");
    svc.stop();
    const stopped = svc;
    // @ts-expect-error: stopped already; afterEach must not stop it twice
    svc = undefined;
    await r.done;
    await logged("push ended");
    await Bun.sleep(50);
    expect(time.pending()).toBe(0);
    expect(logs.join("\n")).toContain("retry dropped");
    expect(logs.join("\n")).toContain("not retried, the service is stopping");
    expect(stopped.journal.join("\n")).toContain("service-restarted");
  });
});

describe("pruning", () => {
  test("a device Apple reports as gone or invalid is removed from the devices file; others stay", async () => {
    const gone = device(3);
    const bad = device(4, "production");
    const unregistered = device(5);
    const wrongTopic = device(6);
    start([PHONE, gone, bad, unregistered, wrongTopic]);
    sandbox.answer(gone.token, 410, "Unregistered");
    production.answer(bad.token, 400, "BadDeviceToken");
    sandbox.answer(unregistered.token, 400, "Unregistered");
    sandbox.answer(wrongTopic.token, 400, "DeviceTokenNotForTopic");
    const r = svc.request(args());
    await r.link;
    await until(() => devicesFile().length === 2, "the gone devices to be removed");
    expect(devicesFile().map((d) => d.name)).toEqual([PHONE.name, wrongTopic.name]);
    r.kill();
    await r.done;
  });
});

test("no key, signed token or device token reaches the log", async () => {
  start();
  const r = svc.request(args());
  await r.link;
  r.kill();
  await r.done;
  await until(() => all().length === 4, "first pushes and end updates");
  const log = logs.join("\n");
  expect(log).toContain("push created");
  for (const got of all()) {
    expect(log).not.toContain(got.token);
    expect(log).not.toContain(got.jwt.signed);
    expect(log).not.toContain(got.jwt.signed.split(".")[2] as string);
  }
  for (const k of [sandboxKey, productionKey]) {
    const pem = k.key.export({ type: "pkcs8", format: "pem" }) as string;
    expect(log).not.toContain(pem.split("\n")[1] as string);
  }
  expect(existsSync(join(import.meta.dir, "../../devices.json"))).toBe(false);
});

test("the record says which devices were notified and which one opened it", async () => {
  start([PHONE, IPAD]);
  production.answer(IPAD.token, 500, "InternalServerError");
  const r = svc.request(args());
  const link = await r.link;
  await until(() => all().length === 2, "the first pushes");
  const view = await openLiveView(`${local(link)}?device=${PHONE.installation}`);
  await until(() => view.messages.some((m) => m.t === "site"), "the view to open");
  view.done();
  await r.done;
  const [line] = readFileSync(join(svc.stateDir, "handoffs.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  expect(line).toMatchObject({ notified: [PHONE.name], opened_by: PHONE.name, how: "resolved" });
  expect(JSON.stringify(line)).not.toContain(PHONE.token);
});

test("the team id, the topic and the keys come from the environment; without a team id there are no keys", () => {
  const pem = sandboxKey.key.export({ type: "pkcs8", format: "pem" }) as string;
  const env = {
    APNS_SANDBOX_KEY_ID: "SANDBOXKEY",
    APNS_SANDBOX_KEY_P8_BASE64: Buffer.from(pem).toString("base64"),
  };
  const set = apnsFromEnv({ ...env, APNS_TEAM_ID: TEAM_ID, APNS_TOPIC: "org.example.handoff" });
  expect(set).toMatchObject({ teamId: TEAM_ID, topic: "org.example.handoff" });
  expect(set.keys.sandbox?.keyId).toBe("SANDBOXKEY");
  expect(set.keys.production).toBeUndefined();
  expect(apnsFromEnv({ ...env, APNS_TEAM_ID: TEAM_ID }).topic).toBe(DEFAULT_TOPIC);
  expect(apnsFromEnv(env).keys).toEqual({});
  expect(logs).toContain("APNS_TEAM_ID is not set; pushes are off");
});
