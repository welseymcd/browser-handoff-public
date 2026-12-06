// The handoffs waiting now, from the service's list route. Each row is what its notification already showed,
// when it was created, and its link. Rows whose link fails the link check are dropped.
import { SERVICE } from "./build";
import { handoffLink } from "./handoff-link";

export type Waiting = { consumer: string; reason: string; site: string; created: number; link: string };

/** The list, or null when the service cannot be reached (off the tailnet, or the service is down). */
export async function fetchWaiting(): Promise<Waiting[] | null> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 10_000);
  try {
    const res = await fetch(`${SERVICE}/waiting`, { cache: "no-store", signal: abort.signal });
    if (!res.ok) return null;
    const body = (await res.json()) as { waiting?: unknown };
    if (!Array.isArray(body.waiting)) return null;
    const rows: Waiting[] = [];
    for (const r of body.waiting as Record<string, unknown>[]) {
      const link = typeof r?.link === "string" ? handoffLink(r.link) : null;
      const created = typeof r?.created === "string" ? Date.parse(r.created) : Number.NaN;
      if (!link || Number.isNaN(created)) continue;
      if (typeof r.consumer !== "string" || typeof r.reason !== "string" || typeof r.site !== "string") continue;
      rows.push({ consumer: r.consumer, reason: r.reason, site: r.site, created, link });
    }
    return rows;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** How long a handoff has waited, as the row shows it. */
export function age(created: number, now: number): string {
  const s = Math.max(0, Math.floor((now - created) / 1000));
  if (s < 60) return "just now";
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h ${m % 60} min`;
}
