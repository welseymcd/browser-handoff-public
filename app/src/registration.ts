// Registration: each time the app opens on the tailnet, and when iOS hands it a new token, it tells the
// service its installation id, APNs device token, environment and device name. The token goes to this
// service and nowhere else: no Expo push service, no relay. It is never logged.
import * as Application from "expo-application";
import * as Device from "expo-device";
import * as Notifications from "expo-notifications";
import { SERVICE, TEST_BUILD } from "./build";
import { installationId } from "./installation";

export type Environment = "sandbox" | "production";

/**
 * Which APNs environment this build's tokens belong to, read from how the build was signed:
 * - the embedded provisioning profile's `aps-environment`: `development` (a development-signed build) is
 *   sandbox, `production` (ad hoc, enterprise) is production;
 * - no embedded profile on a phone: a TestFlight or App Store build, which Apple re-signs for production;
 * - the Simulator: sandbox, the only environment it registers in.
 * Anything else: null, and the app does not register rather than guess.
 */
export async function pushEnvironment(): Promise<Environment | null> {
  const aps = await Application.getIosPushNotificationServiceEnvironmentAsync().catch(() => null);
  if (aps === "development") return "sandbox";
  if (aps === "production") return "production";
  const release = await Application.getIosApplicationReleaseTypeAsync().catch(() => null);
  if (release === Application.ApplicationReleaseType.APP_STORE) return "production";
  if (release === Application.ApplicationReleaseType.SIMULATOR) return "sandbox";
  return null;
}

/** What the owner sees for this device in `browser-handoff log`: the model iOS reports, nothing personal. */
export function deviceName(): string {
  const kind = Device.deviceType === Device.DeviceType.TABLET ? "iPad" : "iPhone";
  if (!Device.isDevice) return `${kind} Simulator`;
  return (Device.modelName ?? kind).slice(0, 64);
}

const withTimeout = <T>(p: Promise<T>, ms: number) =>
  Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout")), ms))]);

/**
 * TEST BUILDS ONLY. A Simulator does not always get an APNs token. Then a test build registers this made-up
 * token instead, so the registration call can still be tested against the development instance (which has
 * no Apple keys, so nothing is ever pushed to it). It starts with 7e57 ("test") and carries the
 * installation id, so it is unique per install. `TEST_BUILD` is false in every build for a phone, so the
 * bundler drops this path there.
 */
const testToken = (installation: string) => `${"7e57".repeat(8)}${installation.replaceAll("-", "").toLowerCase()}`;

async function deviceToken(installation: string): Promise<string | null> {
  try {
    const t = await withTimeout(Notifications.getDevicePushTokenAsync(), 15_000);
    if (typeof t.data === "string" && /^[0-9a-fA-F]{64,200}$/.test(t.data)) return t.data;
  } catch {}
  if (TEST_BUILD && /^[0-9a-f]{32}$/i.test(installation.replaceAll("-", ""))) return testToken(installation);
  return null;
}

/** Asks for permission once (iOS remembers the answer); the token is fetched either way. */
async function askPermission() {
  const now = await Notifications.getPermissionsAsync();
  if (now.granted || !now.canAskAgain) return;
  await Notifications.requestPermissionsAsync({
    ios: { allowAlert: true, allowSound: true, allowBadge: false },
  });
}

let running: Promise<boolean> | null = null;

/**
 * Registers this device with the service. Resolves true when the service took it. Off the tailnet it fails
 * quietly; the next time the app comes to the front it tries again. `token` is one iOS just handed over.
 */
export function register(token?: string): Promise<boolean> {
  running ??= (async () => {
    try {
      await askPermission().catch(() => {});
      const installation = await installationId();
      const environment = await pushEnvironment();
      const t = token ?? (await deviceToken(installation));
      if (!environment || !t) return false;
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), 10_000);
      try {
        const res = await fetch(`${SERVICE}/devices`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ installation, token: t, environment, name: deviceName() }),
          signal: abort.signal,
        });
        return res.status === 204;
      } finally {
        clearTimeout(timer);
      }
    } catch {
      return false;
    } finally {
      running = null;
    }
  })();
  return running;
}
