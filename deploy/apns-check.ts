// Sends one push per environment to Apple with a well-formed, made-up device token, using the keys
// in the environment. BadDeviceToken (400) means Apple accepted the key, the signed token and the
// topic; InvalidProviderToken, TopicDisallowed and the like mean it did not. Prints status and
// reason only, never a key, a token or a device token.
//   bun --env-file=$HOME/.config/browser-handoff/apns.env deploy/apns-check.ts   (or `just apns-check`)
import { apnsFromEnv, apnsSender } from "../src/apns";

const config = apnsFromEnv();
console.log(`topic ${config.topic}`);
const sender = apnsSender(config);
const madeUp = "0".repeat(64);
let ok = true;
for (const e of ["sandbox", "production"] as const) {
  if (!sender.has(e)) {
    console.log(`${e}: no key in the environment`);
    ok = false;
    continue;
  }
  const r = await sender.send(e, madeUp, {
    collapseId: "apns-check",
    payload: { aps: { alert: { title: "Browser Handoff", body: "key check" } } },
    priority: 5,
    expiration: 0,
  });
  const accepted = r.status === 400 && r.reason === "BadDeviceToken";
  console.log(`${e}: HTTP ${r.status} ${r.reason}${accepted ? " (key, signed token and topic accepted)" : ""}`);
  ok &&= accepted;
}
process.exit(ok ? 0 : 1);
