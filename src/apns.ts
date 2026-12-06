// Sends pushes straight to Apple over HTTP/2, signed with the service's own key for each
// environment. Keys, team id and topic come from the environment; nothing here ever logs a key, a
// signed token or a device token.
import { createPrivateKey, type KeyObject, sign } from "node:crypto";
import { type ClientHttp2Stream, connect } from "node:http2";
import type { Environment } from "./devices";

/** The app's bundle id, the topic of every push, unless APNS_TOPIC says otherwise. */
export const DEFAULT_TOPIC = "com.example.browserhandoff";
const APPLE_HOSTS: Record<Environment, string> = {
  sandbox: "https://api.sandbox.push.apple.com",
  production: "https://api.push.apple.com",
};
/** Apple accepts a provider token for an hour and refuses one refreshed more often than every 20 minutes. */
const TOKEN_TTL_MS = 50 * 60_000;

export type ApnsKey = { keyId: string; key: KeyObject };
export type ApnsConfig = {
  keys: Partial<Record<Environment, ApnsKey>>;
  /** The Apple developer team id the keys belong to: the provider token's issuer. */
  teamId?: string;
  /** The app's bundle id; DEFAULT_TOPIC when unset. */
  topic?: string;
  /** Apple's hosts, replaced by a fake endpoint in tests. */
  hosts?: Partial<Record<Environment, string>>;
};
export type Push = {
  collapseId: string;
  payload: object;
  /** 10 sends at once; 5 lets the phone pick its moment (the silent end update). */
  priority: 5 | 10;
  /** Unix seconds after which Apple stops trying to deliver it. */
  expiration: number;
};
export type PushResult = { status: number; reason: string };

/**
 * The push settings in the environment: APNS_TEAM_ID, APNS_TOPIC (default DEFAULT_TOPIC), and per
 * environment APNS_<SANDBOX|PRODUCTION>_KEY_ID and APNS_<…>_KEY_P8_BASE64 (the .p8 file, base64). An
 * environment with either missing, or a key that does not parse, has no key; without APNS_TEAM_ID
 * there are no keys at all.
 */
export function apnsFromEnv(env = process.env): ApnsConfig {
  const teamId = env.APNS_TEAM_ID?.trim();
  const topic = env.APNS_TOPIC?.trim() || DEFAULT_TOPIC;
  const keys: ApnsConfig["keys"] = {};
  for (const e of ["sandbox", "production"] as const) {
    const keyId = env[`APNS_${e.toUpperCase()}_KEY_ID`];
    const p8 = env[`APNS_${e.toUpperCase()}_KEY_P8_BASE64`];
    if (!keyId || !p8) continue;
    try {
      keys[e] = { keyId, key: createPrivateKey(Buffer.from(p8, "base64").toString("utf8")) };
    } catch {
      console.error(
        `the ${e} push key in APNS_${e.toUpperCase()}_KEY_P8_BASE64 does not parse; ${e} pushes are off`,
      );
    }
  }
  if (!teamId) {
    if (keys.sandbox || keys.production) console.error("APNS_TEAM_ID is not set; pushes are off");
    return { keys: {}, topic };
  }
  return { keys, teamId, topic };
}

export function apnsSender(config: ApnsConfig) {
  const tokens = new Map<Environment, { jwt: string; at: number }>();

  /** The provider token: an ES256 JWT with the key id, reused for 50 minutes. */
  function providerToken(e: Environment, k: ApnsKey) {
    const cached = tokens.get(e);
    if (cached && Date.now() - cached.at < TOKEN_TTL_MS) return cached.jwt;
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const input = `${b64({ alg: "ES256", kid: k.keyId })}.${b64({ iss: config.teamId ?? "", iat: Math.floor(Date.now() / 1000) })}`;
    const sig = sign("sha256", Buffer.from(input), { key: k.key, dsaEncoding: "ieee-p1363" });
    const jwt = `${input}.${sig.toString("base64url")}`;
    tokens.set(e, { jwt, at: Date.now() });
    return jwt;
  }

  return {
    /** Whether pushes for this environment can be sent. */
    has: (e: Environment) => !!config.keys[e],
    async send(e: Environment, deviceToken: string, push: Push): Promise<PushResult> {
      const k = config.keys[e];
      if (!k) throw new Error(`no ${e} push key`);
      const host = config.hosts?.[e] ?? APPLE_HOSTS[e];
      const res = await http2Post(`${host}/3/device/${deviceToken}`, JSON.stringify(push.payload), {
        authorization: `bearer ${providerToken(e, k)}`,
        "apns-topic": config.topic ?? DEFAULT_TOPIC,
        "apns-push-type": "alert",
        "apns-priority": String(push.priority),
        "apns-expiration": String(push.expiration),
        "apns-collapse-id": push.collapseId,
      });
      let reason = "";
      try {
        reason = String((JSON.parse(res.body) as { reason?: unknown }).reason ?? "");
      } catch {}
      // A refused provider token is not kept, so the next push signs a fresh one.
      if (res.status === 403) tokens.delete(e);
      return { status: res.status, reason };
    },
  };
}

/** A push that got no answer from Apple: it may well go through on a later try. */
export class NoAnswer extends Error {}

/** Apple's answers that mean the device token will never work again. */
export const deviceGone = (r: PushResult) =>
  r.status === 410 || r.reason === "BadDeviceToken" || r.reason === "Unregistered";

/** One HTTP/2 POST on its own connection. Plain http only to loopback (the fake endpoint in tests). */
function http2Post(url: string, body: string, headers: Record<string, string>) {
  const target = new URL(url);
  const loopback = target.hostname === "127.0.0.1" || target.hostname === "localhost";
  if (target.protocol !== "https:" && !(target.protocol === "http:" && loopback))
    return Promise.reject(new Error("APNs host must be https"));
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    // shortcut: a connection per push; handoffs are rare, so pooling is not worth it yet.
    const session = connect(target.origin);
    let stream: ClientHttp2Stream | undefined;
    let done = false;
    const timer = setTimeout(() => finish(new NoAnswer("APNs request timed out")), 10_000);
    const finish = (err: Error | null, res?: { status: number; body: string }) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      stream?.destroy();
      session.destroy();
      if (err) reject(err);
      else resolve(res as { status: number; body: string });
    };
    session.on("error", () => finish(new NoAnswer("APNs connection failed")));
    try {
      stream = session.request({ ...headers, ":method": "POST", ":path": target.pathname });
      let status = 0;
      let text = "";
      stream.on("response", (h) => {
        status = Number(h[":status"]);
      });
      stream.setEncoding("utf8");
      stream.on("data", (c: string) => {
        text += c;
        if (text.length > 16_384) finish(new Error("APNs response too large"));
      });
      stream.on("error", () => finish(new NoAnswer("APNs request failed")));
      stream.on("end", () =>
        finish(status ? null : new NoAnswer("APNs gave no status"), { status, body: text }),
      );
      stream.on("close", () => finish(new NoAnswer("APNs stream closed early")));
      stream.end(body);
    } catch {
      finish(new NoAnswer("APNs request failed"));
    }
  });
}
