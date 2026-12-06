// The record: one JSON line per handoff, written when it ends, kept 90 days. It holds who asked,
// why, the site, the times, the devices and how it ended. Nothing typed, pictured or pointed at.
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

export const KEEP_MS = 90 * 24 * 60 * 60_000;

/** How a handoff ended: an outcome, or cancelled (no consumer left; not an outcome). */
export type How = "resolved" | "gave_up" | "timed_out" | "failed" | "cancelled";

export type RecordLine = {
  handoff: string;
  consumer: string;
  reason: string;
  browser: string;
  tab: string;
  /** The tab's hostname when the handoff was created. Never a path or query. */
  site: string;
  /** ISO times; opened and ended are null until they happen (only in journal lines). */
  created: string;
  opened: string | null;
  ended: string | null;
  /** Names of the devices notified; empty until notifications exist. */
  notified: string[];
  /** Name of the driving device; null until devices have identities, or when nobody opened it. */
  opened_by: string | null;
  how: How | null;
  /** The failure cause, empty otherwise. */
  cause: string;
  /** Gestures relayed to the page, by kind ("tap", "drag", ...). Never their positions. */
  gestures: Record<string, number>;
};

/** The record file in a state directory. Every read goes to the file, so a restart loses nothing. */
export function openRecord(stateDir: string) {
  const file = join(stateDir, "handoffs.jsonl");
  return {
    file,
    append(line: RecordLine) {
      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      appendFileSync(file, `${JSON.stringify(line)}\n`, { mode: 0o600 });
    },
    lines: () => readRecord(file),
    /** A handoff's line, if it ended within the last 90 days. */
    find(id: string, now: number) {
      return (
        readRecord(file).find((l) => l.handoff === id && Date.parse(l.ended ?? "") > now - KEEP_MS) ?? null
      );
    },
    has: (id: string) => readRecord(file).some((l) => l.handoff === id),
    /** Drops lines that ended more than 90 days ago, rewriting the file atomically. */
    prune(now: number) {
      const all = readRecord(file);
      const kept = all.filter((l) => Date.parse(l.ended ?? "") > now - KEEP_MS);
      if (kept.length === all.length) return;
      const tmp = `${file}.tmp`;
      writeFileSync(tmp, kept.map((l) => `${JSON.stringify(l)}\n`).join(""), { mode: 0o600 });
      chmodSync(tmp, 0o600);
      renameSync(tmp, file);
    },
  };
}

export function readRecord(file: string): RecordLine[] {
  if (!existsSync(file)) return [];
  const out: RecordLine[] = [];
  for (const raw of readFileSync(file, "utf8").split("\n")) {
    if (!raw.trim()) continue;
    try {
      out.push(JSON.parse(raw));
    } catch {} // a torn last line from a crash is skipped
  }
  return out;
}

/** The service's state directory: $BROWSER_HANDOFF_STATE_DIR, else $XDG_STATE_HOME/browser-handoff. */
export function stateDirectory(env = process.env) {
  return (
    env.BROWSER_HANDOFF_STATE_DIR ||
    join(env.XDG_STATE_HOME || join(env.HOME ?? "", ".local/state"), "browser-handoff")
  );
}
