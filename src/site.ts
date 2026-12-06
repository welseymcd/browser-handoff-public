// What the address strip shows: a URL reduced to its hostname. Never a path, query or fragment.
import { getDomain } from "tldts";

export type Site = {
  /** The hostname as Chrome reports it: punycode stays punycode, an IP stays an IP. Empty when the URL has none. */
  host: string;
  /** The registrable domain, the part a site's owner cannot choose under (`example.com` in `shop.example.com`),
   * from the public suffix list including its private section (`foo.github.io` stays whole). For an IP
   * address, `localhost` and the like it is the whole hostname. */
  domain: string;
  /** Plain HTTP. */
  insecure: boolean;
};

export function siteOf(url: string): Site {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return { host: "", domain: "", insecure: false };
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return { host: "", domain: "", insecure: false };
  const host = u.hostname;
  const domain = getDomain(host, { allowPrivateDomains: true, extractHostname: false }) ?? host;
  return { host, domain, insecure: u.protocol === "http:" };
}
