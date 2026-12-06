// What kind of build this is and which service it talks to, decided when the bundle is made, never at run
// time. Every value here is an `EXPO_PUBLIC_*` variable, which the bundler inlines as a constant. Set them in
// the environment of the build or in `app/.env.local` (see README).

/**
 * A test build: made only by `scripts/build-sim.sh`, which builds for the Simulator, unsigned. The bundler
 * inlines this at build time, so a build for a phone is made without it and none of the test-only code paths
 * below are reachable there.
 */
export const TEST_BUILD = process.env.EXPO_PUBLIC_BROWSER_HANDOFF_TEST_BUILD === "1";

/** Production, which every build but the test build talks to. `https://<host>`, no port, path or slash. */
export const PRODUCTION_SERVICE = process.env.EXPO_PUBLIC_BROWSER_HANDOFF_SERVICE || "https://handoff.example.com";
/** The development instance, which the test build and so the Maestro flows talk to. Same form. */
export const DEVELOPMENT_SERVICE =
  process.env.EXPO_PUBLIC_BROWSER_HANDOFF_DEV_SERVICE || "https://handoff-dev.example.com";

/** Where this build registers and fetches the list of waiting handoffs. */
export const SERVICE = TEST_BUILD ? DEVELOPMENT_SERVICE : PRODUCTION_SERVICE;

/** The host of a service URL. A URL of any other form stops the app at launch rather than open nothing. */
function hostOf(service: string): string {
  const m = /^https:\/\/([a-z0-9.-]+)$/.exec(service);
  if (!m) throw new Error(`Browser Handoff service URL "${service}" is not https://<host> (no port, path or slash)`);
  return m[1] as string;
}

/** The hosts whose handoff links the app opens: production's and the development instance's. */
export const SERVICE_HOSTS = [hostOf(PRODUCTION_SERVICE), hostOf(DEVELOPMENT_SERVICE)];
