import type { OutcomeLine } from "./service";

export const EXIT = { resolved: 0, gave_up: 10, timed_out: 11, failed: 12, bad_arguments: 2 } as const;

const USAGE =
  "usage: browser-handoff request --tab <targetId> --consumer <name> --reason <text> [--wait 10m] [--browser host] [--gate x,y,width,height]";

export type Gate = { x: number; y: number; w: number; h: number };
type Args = { tab: string; consumer: string; reason: string; browser: string; wait: number; gate?: Gate };

/** The gate's rectangle in the tab's viewport, in CSS pixels: "x,y,width,height". */
export function parseGate(value: string): Gate | null {
  if (!/^\d+(\.\d+)?(,\d+(\.\d+)?){3}$/.test(value)) return null;
  const [x, y, w, h] = value.split(",").map(Number) as [number, number, number, number];
  return w > 0 && h > 0 ? { x, y, w, h } : null;
}

export function parseRequestArgs(argv: string[]): Args | string {
  const a: Record<string, string> = { browser: "host" };
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i] as string;
    const value = argv[i + 1];
    if (!["--tab", "--consumer", "--reason", "--browser", "--wait", "--gate"].includes(flag))
      return `unknown argument ${flag}`;
    if (value === undefined || value.startsWith("--")) return `${flag} needs a value`;
    a[flag.slice(2)] = value;
  }
  if (!a.tab || !/^[0-9A-F]{32}$/i.test(a.tab)) return "--tab must be a CDP target id (32 hex characters)";
  if (!a.consumer?.trim()) return "--consumer is required";
  if (!a.reason?.trim()) return "--reason is required";
  if (a.browser !== "host") return `unknown browser ${a.browser}; the only browser is host`;
  // Whole minutes, 1 to 60, written "10" or "10m".
  const wait = /^\d+m?$/.test(a.wait ?? "10") ? Number.parseInt(a.wait ?? "10", 10) : Number.NaN;
  if (!(wait >= 1 && wait <= 60)) return "--wait must be 1 to 60 minutes, such as 10m";
  const args: Args = {
    tab: a.tab as string,
    consumer: a.consumer,
    reason: a.reason,
    browser: a.browser,
    wait,
  };
  if (a.gate === undefined) return args;
  const gate = parseGate(a.gate);
  if (!gate) return "--gate must be x,y,width,height in CSS pixels, with a width and height above 0";
  return { ...args, gate };
}

/** Runs the consumer command: prints one JSON line on stdout and returns the exit code. */
export async function request(argv: string[], socket: string): Promise<number> {
  const args = parseRequestArgs(argv);
  if (typeof args === "string") {
    console.error(`${args}\n${USAGE}`);
    return EXIT.bad_arguments;
  }
  const print = (line: OutcomeLine) => {
    const { outcome, handoff, site, detail } = line;
    process.stdout.write(`${JSON.stringify({ outcome, handoff, site, detail })}\n`);
    return EXIT[outcome] ?? EXIT.failed;
  };
  const unreachable = (handoff = "") =>
    print({ outcome: "failed", handoff, site: "", detail: "service-unreachable" });

  let res: Response;
  try {
    res = await fetch("http://localhost/handoffs", {
      unix: socket,
      method: "POST",
      body: JSON.stringify(args),
    });
  } catch {
    console.error(`browser-handoff service unreachable at ${socket}`);
    return unreachable();
  }
  if (!res.ok || !res.body) return unreachable();

  let handoff = "";
  let buf = "";
  const dec = new TextDecoder();
  try {
    for await (const chunk of res.body) {
      buf += dec.decode(chunk, { stream: true });
      let nl = buf.indexOf("\n");
      while (nl >= 0) {
        const m = JSON.parse(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        nl = buf.indexOf("\n");
        if (m.link) {
          handoff = String(m.link).split("/").pop() ?? "";
          console.error(`handoff link: ${m.link}`);
          if (m.joined)
            console.error(
              `joined the open handoff ${handoff} for this tab; this request's --wait and --reason were ignored`,
            );
        } else if (m.outcome) return print(m);
      }
    }
    // A single, non-streamed reply (the handoff could not be created).
    if (buf.trim()) return print(JSON.parse(buf));
  } catch {}
  // Once the service has accepted the request, losing it means the service went away with the handoff.
  if (handoff) {
    console.error("lost the connection to the browser-handoff service; the handoff is gone");
    return print({ outcome: "failed", handoff, site: "", detail: "service-restarted" });
  }
  console.error("lost the connection to the browser-handoff service");
  return unreachable();
}
