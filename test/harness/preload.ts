// Loaded before every test file (bunfig.toml). A `serve` process a test spawns inherits this
// environment, so it never reads the real state directory or Apple keys, and it has one device.
import { afterAll } from "bun:test";
import { rmSync } from "node:fs";
import { testStateDir } from "./service";

const dir = testStateDir();
process.env.BROWSER_HANDOFF_STATE_DIR = dir;
for (const k of Object.keys(process.env)) if (k.startsWith("APNS_")) delete process.env[k];
afterAll(() => rmSync(dir, { recursive: true, force: true }));
