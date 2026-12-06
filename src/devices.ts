// The devices file: every device that has registered to be told of handoffs. It lives in the
// service's state directory and is rewritten whole, atomically, on every change.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type Environment = "sandbox" | "production";
export type Device = {
  /** The app's installation id: one per install, the key a device is known by. */
  installation: string;
  /** The APNs device token. Never logged. */
  token: string;
  environment: Environment;
  /** What the owner calls the device, such as "iPhone". */
  name: string;
  /** ISO time of the last registration. */
  lastSeen: string;
};

/** At most this many devices are kept; registering one more drops the one seen longest ago. */
const MAX_DEVICES = 20;

/** Checks a registration's body. Returns the device's fields, or what is wrong with them. */
export function parseRegistration(body: unknown): Omit<Device, "lastSeen"> | string {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return "body must be a JSON object";
  const b = body as Record<string, unknown>;
  const extra = Object.keys(b).filter((k) => !["installation", "token", "environment", "name"].includes(k));
  if (extra.length) return `unknown field ${extra[0]}`;
  if (typeof b.installation !== "string" || !/^[A-Za-z0-9-]{8,64}$/.test(b.installation))
    return "installation must be 8 to 64 letters, digits or dashes";
  // APNs tokens are 32 bytes today; Apple says they may grow, so up to 100 bytes is accepted.
  if (typeof b.token !== "string" || !/^(?:[0-9a-fA-F]{2}){32,100}$/.test(b.token))
    return "token must be the APNs device token in hex";
  if (b.environment !== "sandbox" && b.environment !== "production")
    return "environment must be sandbox or production";
  if (typeof b.name !== "string") return "name must be a string";
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it removes
  const name = b.name.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (!name || name.length > 64) return "name must be 1 to 64 characters";
  return { installation: b.installation, token: b.token.toLowerCase(), environment: b.environment, name };
}

export function openDevices(stateDir: string) {
  const file = join(stateDir, "devices.json");

  function read(): Device[] {
    try {
      const d = JSON.parse(readFileSync(file, "utf8")) as { devices?: Device[] };
      return Array.isArray(d.devices) ? d.devices : [];
    } catch {
      return [];
    }
  }

  function write(devices: Device[]) {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ devices }, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, file);
  }

  return {
    file,
    list: read,
    /** Registering again (same installation id) updates that device in place. */
    register(d: Omit<Device, "lastSeen">, now: number) {
      const others = read().filter((x) => x.installation !== d.installation && x.token !== d.token);
      others.sort((a, b) => b.lastSeen.localeCompare(a.lastSeen));
      write([{ ...d, lastSeen: new Date(now).toISOString() }, ...others.slice(0, MAX_DEVICES - 1)]);
    },
    /** Apple said the token is gone or invalid. */
    remove(token: string) {
      const all = read();
      const kept = all.filter((x) => x.token !== token);
      if (kept.length !== all.length) write(kept);
    },
  };
}
