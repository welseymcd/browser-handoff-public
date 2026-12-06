// A fake Apple push endpoint: a plain HTTP/2 server on loopback that records every push and
// answers 200, or whatever a test says for a device token. It can also refuse the next connections
// outright, as an overloaded host or network does.
import { createPrivateKey, generateKeyPairSync, type KeyObject, verify } from "node:crypto";
import { createServer } from "node:http2";
import type { ApnsKey } from "../../src/apns";

export type Received = {
  token: string;
  headers: Record<string, string>;
  payload: Record<string, any>;
  /** The provider token's header and claims, and whether its signature checks out with `publicKey`. */
  jwt: { header: Record<string, any>; claims: Record<string, any>; signed: string };
};

export async function fakeApple() {
  const received: Received[] = [];
  const answers = new Map<string, { status: number; reason?: string; times?: number }>();
  let refusals = 0;
  let refused = 0;
  let stalls = 0;
  const held: (() => void)[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (c: string) => {
      body += c;
    });
    req.on("end", () => {
      const token = String(req.url).replace("/3/device/", "");
      const auth = String(req.headers.authorization ?? "").replace(/^bearer /, "");
      const [h, c] = auth.split(".");
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) if (!k.startsWith(":")) headers[k] = String(v);
      received.push({
        token,
        headers,
        payload: JSON.parse(body),
        jwt: {
          header: JSON.parse(Buffer.from(h ?? "", "base64url").toString()),
          claims: JSON.parse(Buffer.from(c ?? "", "base64url").toString()),
          signed: auth,
        },
      });
      const a = answers.get(token) ?? { status: 200 };
      if (a.times !== undefined && --a.times <= 0) answers.delete(token);
      const reply = () => {
        res.writeHead(a.status, { "apns-id": crypto.randomUUID() });
        res.end(a.reason ? JSON.stringify({ reason: a.reason }) : "");
      };
      if (stalls > 0) {
        stalls--;
        held.push(reply);
      } else reply();
    });
  });
  server.on("connection", (socket: { destroy(): void }) => {
    if (refusals <= 0) return;
    refusals--;
    refused++;
    socket.destroy();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}`,
    received,
    /** Apple's answer for one device token from now on. */
    answer: (token: string, status: number, reason?: string) => answers.set(token, { status, reason }),
    /** Apple's answer for one device token for its next `times` pushes, then 200 again. */
    answerTimes: (token: string, times: number, status: number, reason?: string) =>
      answers.set(token, { status, reason, times }),
    /** Drops the next `n` connections as they open, before any request is read. */
    refuse: (n: number) => {
      refusals = n;
    },
    /** Records the next `n` pushes but holds their answers until `release`. */
    stall: (n: number) => {
      stalls = n;
    },
    release: () => {
      for (const reply of held.splice(0)) reply();
    },
    /** How many connections were dropped. */
    refused: () => refused,
    stop: () => {
      for (const reply of held.splice(0)) reply();
      return new Promise<void>((r) => server.close(() => r()));
    },
  };
}

/** A made-up push key, with its public half to check signatures against. */
export function testKey(keyId: string): ApnsKey & { publicKey: KeyObject } {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }) as string;
  return { keyId, key: createPrivateKey(pem), publicKey };
}

/** Whether a provider token was signed by the key. */
export function signedBy(jwt: string, key: ReturnType<typeof testKey>) {
  const [h, c, s] = jwt.split(".");
  return verify(
    "sha256",
    Buffer.from(`${h}.${c}`),
    { key: key.publicKey, dsaEncoding: "ieee-p1363" },
    Buffer.from(s ?? "", "base64url"),
  );
}
