// `browser-handoff log [--since <when>]`: the record for a person to read, newest last.
// It reads the file directly, so it works when the service is not running.
import { type RecordLine, readRecord } from "./record";

const USAGE = "usage: browser-handoff log [--since 7d|12h|30m|2026-11-01]";
const UNIT_MS = { m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

/** `--since`: a duration back from now (30m, 12h, 7d) or a local date (2026-11-01, from its midnight). */
export function parseSince(s: string, now = Date.now()): number | null {
  const d = s.match(/^(\d+)([mhd])$/);
  if (d) return now - Number(d[1]) * UNIT_MS[d[2] as keyof typeof UNIT_MS];
  const day = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (day) {
    const t = new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3])).getTime();
    return Number.isNaN(t) ? null : t;
  }
  return null;
}

/** Prints the record and returns the exit code. */
export function printLog(argv: string[], file: string): number {
  let since = Number.NEGATIVE_INFINITY;
  if (argv.length > 0) {
    const t = argv[0] === "--since" && argv.length === 2 ? parseSince(argv[1] as string) : null;
    if (t === null) {
      console.error(
        `${argv[0] === "--since" ? "--since must be like 7d, 12h, 30m or 2026-11-01" : `unknown argument ${argv[0]}`}\n${USAGE}`,
      );
      return 2;
    }
    since = t;
  }
  const lines = readRecord(file)
    .filter((l) => Date.parse(l.ended ?? "") >= since)
    .sort((a, b) => Date.parse(a.ended ?? "") - Date.parse(b.ended ?? ""));
  if (lines.length === 0) {
    console.log("No handoffs in the record.");
    return 0;
  }
  for (const l of lines) console.log(formatLine(l));
  return 0;
}

const pad = (n: number) => String(n).padStart(2, "0");
const day = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const time = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
const at = (iso: string | null) => (iso ? time(new Date(iso)) : "never");

/** Three lines per handoff: when it ended, how, where and who; then the details. Local time. */
export function formatLine(l: RecordLine) {
  const ended = new Date(l.ended ?? l.created);
  const how = `${(l.how ?? "").replace("_", " ")}${l.cause ? ` (${l.cause})` : ""}`;
  const gestures = Object.entries(l.gestures ?? {})
    .map(([kind, n]) => `${n} ${kind}${n === 1 ? "" : "s"}`)
    .join(", ");
  return [
    `${day(ended)} ${time(ended)}  ${how}  ${l.site || "(no site)"}  ${l.consumer}: ${l.reason}`,
    `    ${l.handoff}  ${l.browser} tab ${l.tab}  created ${at(l.created)}, opened ${at(l.opened)}, ended ${at(l.ended)}`,
    `    notified ${l.notified?.length ? l.notified.join(", ") : "no device"}; opened by ${l.opened_by ?? "nobody known"}; ${gestures || "no gestures"}`,
  ].join("\n");
}
