// Which links the app opens: a handoff link on one of the service's own hosts, and nothing else.
import { SERVICE_HOSTS, TEST_BUILD } from "./build";

// Parsed by hand: exact, and independent of how complete React Native's URL is. The one query a link may
// carry is `?device=<installation id>`, which the caller then checks is this install's own.
const LINK =
  /^(https|http):\/\/([a-z0-9.-]+)(?::(\d{1,5}))?(\/h\/h_[0-9a-f]{32})(?:\?device=([A-Za-z0-9-]{8,64}))?$/;

/**
 * The handoff link in `raw`, normalized and without a query, or null when it is not one the app may open.
 * `?device=` is accepted only with exactly `device`, this install's id; any other query is refused.
 *
 * Test builds only also accept `http://127.0.0.1:<port>/h/...`, so the Maestro flows can point the app at a
 * host that does not answer and then make it answer. On a phone 127.0.0.1 is the phone itself.
 */
export function handoffLink(raw: string, device: string | null = null): string | null {
  const m = LINK.exec(raw.trim());
  if (!m) return null;
  const [, scheme, host, port, path, query] = m as unknown as [
    string,
    string,
    string,
    string | undefined,
    string,
    string | undefined,
  ];
  if (query !== undefined && query !== device) return null;
  if (scheme === "https" && port === undefined && SERVICE_HOSTS.includes(host)) return `https://${host}${path}`;
  if (TEST_BUILD && scheme === "http" && host === "127.0.0.1" && port !== undefined) {
    return `http://127.0.0.1:${port}${path}`;
  }
  return null;
}

/** The URL the web view loads for a link: the link with this install's id, so the service knows who drives. */
export const withDevice = (link: string, device: string) => `${link}?device=${device}`;

/** The origin a handoff link's page lives on; the web view never leaves it. */
export const originOf = (link: string) => link.slice(0, link.indexOf("/h/"));

/**
 * How a link reaches the app: `browserhandoff://open?link=<handoff link>`, the link URL-encoded or not.
 * Returns the raw link, still to be checked with `handoffLink`, or null for any other app URL.
 */
export function linkFromAppUrl(url: string): string | null {
  const m = /^browserhandoff:\/\/open\?link=([^&#]+)$/.exec(url);
  if (!m) return null;
  try {
    return decodeURIComponent(m[1] as string);
  } catch {
    return null;
  }
}
