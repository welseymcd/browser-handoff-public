// Test-only, on the host: prints the exact APNs payload the service builds for a handoff, by running the
// service's own notifier (src/notify.ts) against a capturing sender. The flows deliver it to the Simulator
// with `xcrun simctl push`, since a Simulator cannot receive a real push from Apple.
//   bun payload.ts <created|reminder|ended> <link> <consumer> <reason> <site> [how] [detail]
import type { apnsSender } from "../../src/apns";
import type { openDevices } from "../../src/devices";
import { notifier } from "../../src/notify";

const [kind, link, consumer, reason, site, how = "gave_up", detail = ""] = process.argv.slice(2);
if (!kind || !link || !consumer || !reason || !site) {
  console.error("usage: bun payload.ts <created|reminder|ended> <link> <consumer> <reason> <site> [how] [detail]");
  process.exit(2);
}
const id = link.split("/").pop() as string;
const device = {
  installation: "e2e-payload-0001",
  token: "0".repeat(64),
  environment: "sandbox" as const,
  name: "e2e",
  lastSeen: "",
};
let payload: unknown = null;
const devices = { list: () => [device], remove() {}, register() {}, file: "" } as unknown as ReturnType<
  typeof openDevices
>;
const sender = {
  has: () => true,
  async send(_e: string, _t: string, push: { payload: unknown }) {
    payload = push.payload;
    return { status: 200, reason: "" };
  },
} as unknown as ReturnType<typeof apnsSender>;
const n = notifier(devices, sender, { setTimeout, clearTimeout }); // always 200: never retries
const notice = { id, consumer, reason, site, link, waitEnds: Date.now() + 600_000 };
const orig = console.error;
console.error = () => {}; // the notifier's own "sent to" line
if (kind === "created") await n.created(notice);
else if (kind === "reminder") await n.reminder(notice);
else if (kind === "ended") await n.ended(notice, how, detail, null, Date.now());
console.error = orig;
if (!payload) {
  console.error(`no payload for ${kind}`);
  process.exit(1);
}
console.log(JSON.stringify(payload));
