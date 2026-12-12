// @bun
// src/adapters/relay-launcher.ts
import { spawnSync } from "child_process";
import { join } from "path";
var CONTRACT_VERSION = "1";
var PROBE_TIMEOUT_MS = 500;
var PROBE_OUTPUT_BYTES = 64;
var relayArgs = ["mcp-shim", "ahub"];
var asuite = Bun.which("asuite", { PATH: process.env.PATH ?? "" });
if (asuite) {
  try {
    const probe = spawnSync(asuite, [...relayArgs, "--contract"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: PROBE_TIMEOUT_MS,
      maxBuffer: PROBE_OUTPUT_BYTES,
      killSignal: "SIGKILL"
    });
    if (!probe.error && probe.status === 0 && probe.stdout.trim() === CONTRACT_VERSION) {
      process.execve(asuite, [asuite, ...relayArgs], { ...process.env, CLAUDE_PLUGIN_ROOT: import.meta.dir });
    }
  } catch {}
}
process.execve(process.execPath, [process.execPath, "run", join(import.meta.dir, "server.js")]);
