#!/usr/bin/env bun
import { printLog } from "./log";
import { openRecord, stateDirectory } from "./record";
import { EXIT, request } from "./request";
import { startService } from "./service";

// The consumer API's socket: the user's runtime directory, readable only by that user.
const socket =
  process.env.BROWSER_HANDOFF_SOCKET ??
  `${process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid?.()}`}/browser-handoff.sock`;

const [cmd, ...argv] = process.argv.slice(2);

// The state directory holds the record: $BROWSER_HANDOFF_STATE_DIR, else $XDG_STATE_HOME/browser-handoff.
const stateDir = stateDirectory();

if (cmd === "request") {
  process.exit(await request(argv, socket));
} else if (cmd === "log") {
  process.exit(printLog(argv, openRecord(stateDir).file));
} else if (cmd === "serve") {
  const opt = (name: string, fallback: string) => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 && argv[i + 1] ? (argv[i + 1] as string) : fallback;
  };
  const service = startService({
    browsers: { host: opt("chrome", "http://127.0.0.1:9222") },
    socket,
    stateDir,
    port: Number(opt("port", "3928")),
    linkBase: opt("link-base", "") || undefined,
  });
  console.error(`browser-handoff serving live views on 127.0.0.1:${service.port}, consumer API on ${socket}`);
  for (const sig of ["SIGINT", "SIGTERM"] as const)
    process.on(sig, async () => {
      await service.stop();
      process.exit(0);
    });
} else {
  console.error(
    "usage: browser-handoff serve [--port 3928] [--chrome http://127.0.0.1:9222] [--link-base <url>]\n" +
      "       browser-handoff request --tab <targetId> --consumer <name> --reason <text> [--wait 10m] [--browser host]\n" +
      "         [--gate x,y,width,height]\n" +
      "       browser-handoff log [--since 7d|12h|30m|2026-11-01]",
  );
  process.exit(EXIT.bad_arguments);
}
