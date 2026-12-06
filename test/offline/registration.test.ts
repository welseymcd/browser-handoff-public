// The registration route the app calls on the tailnet port, seen from outside: what it answers,
// and what the devices file holds afterwards.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Device } from "../../src/devices";
import { fakeChrome } from "../harness/fake-chrome";
import { testService } from "../harness/service";

const TAB = "A1B2C3D4E5F60718293A4B5C6D7E8F90";
let chrome: ReturnType<typeof fakeChrome>;
let svc: ReturnType<typeof testService>;
beforeEach(() => {
  chrome = fakeChrome([{ id: TAB, url: "https://shop.example.com/a" }]);
  svc = testService(chrome.http, { devices: [] });
});
afterEach(() => {
  svc.stop();
  chrome.stop();
});

const PHONE = {
  installation: "6F1C2A9E-1B7D-4E0B-9A11-3C5D7E9F0A12",
  token: "ab".repeat(32),
  environment: "sandbox",
  name: "iPhone",
};
const register = (body: unknown) =>
  fetch(`http://127.0.0.1:${svc.port}/devices`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
const devices = () => {
  const f = join(svc.stateDir, "devices.json");
  return existsSync(f) ? (JSON.parse(readFileSync(f, "utf8")) as { devices: Device[] }).devices : [];
};

test("registering stores the device and answers 204 with nothing in the body", async () => {
  const before = Date.now();
  const res = await register(PHONE);
  expect(res.status).toBe(204);
  expect(await res.text()).toBe("");
  const [d, ...rest] = devices();
  expect(rest).toEqual([]);
  expect(d).toMatchObject(PHONE);
  expect(Date.parse(d?.lastSeen ?? "")).toBeGreaterThanOrEqual(before - 1000);
  expect(readdirSync(svc.stateDir)).toEqual(["devices.json"]); // rewritten by rename, no leftovers
});

test("registering again updates the same device", async () => {
  await register(PHONE);
  await register({ ...PHONE, token: "cd".repeat(32), name: "Owner's iPhone", environment: "production" });
  expect(devices()).toEqual([
    expect.objectContaining({
      ...PHONE,
      token: "cd".repeat(32),
      name: "Owner's iPhone",
      environment: "production",
    }),
  ]);
});

test("a second device is added; the answer says nothing about the first", async () => {
  await register(PHONE);
  const res = await register({ ...PHONE, installation: "second-install-01", token: "ef".repeat(32) });
  expect(res.status).toBe(204);
  expect(await res.text()).toBe("");
  expect(devices().length).toBe(2);
});

for (const [what, body] of [
  ["a body that is not JSON", "{nope"],
  ["an array", [PHONE]],
  ["a missing token", { ...PHONE, token: undefined }],
  ["a token that is not hex", { ...PHONE, token: "zz".repeat(32) }],
  ["a token too short", { ...PHONE, token: "ab".repeat(8) }],
  ["a token too long", { ...PHONE, token: "ab".repeat(101) }],
  ["an unknown environment", { ...PHONE, environment: "development" }],
  ["an installation id with a slash", { ...PHONE, installation: "../../etc/passwd" }],
  ["an installation id too long", { ...PHONE, installation: "a".repeat(65) }],
  ["an empty name", { ...PHONE, name: " " }],
  ["a name too long", { ...PHONE, name: "n".repeat(65) }],
  ["an unknown field", { ...PHONE, notes: "x" }],
] as const)
  test(`${what} is refused with 400 and stores nothing`, async () => {
    const res = await register(body);
    expect(res.status).toBe(400);
    expect(Object.keys(await res.json())).toEqual(["error"]);
    expect(devices()).toEqual([]);
  });

test("a large body is refused and stores nothing", async () => {
  const res = await register({ ...PHONE, name: "n".repeat(10_000) });
  expect([413, 400]).toContain(res.status);
  expect(devices()).toEqual([]);
});

test("at most 20 devices are kept; the one seen longest ago goes first", async () => {
  for (let i = 0; i < 21; i++) {
    await register({
      ...PHONE,
      installation: `install-${String(i).padStart(4, "0")}`,
      token: i.toString(16).padStart(64, "0"),
      name: `Phone ${i}`,
    });
    await Bun.sleep(2);
  }
  const names = devices().map((d) => d.name);
  expect(names.length).toBe(20);
  expect(names).not.toContain("Phone 0");
  expect(names).toContain("Phone 20");
});

test("only POST registers; nothing lists devices", async () => {
  await register(PHONE);
  const res = await fetch(`http://127.0.0.1:${svc.port}/devices`);
  expect(res.status).toBe(404);
  expect(await res.text()).not.toContain(PHONE.token);
});

test("once a device has registered, a request creates a handoff", async () => {
  const before = await svc.request(["--tab", TAB, "--consumer", "t", "--reason", "r"]).done;
  expect(before.line?.detail).toBe("no-device");
  await register(PHONE);
  const r = svc.request(["--tab", TAB, "--consumer", "t", "--reason", "r"]);
  expect(await r.link).toContain("/h/h_");
  r.kill();
  await r.done;
});
