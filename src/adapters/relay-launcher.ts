import { spawnSync } from "node:child_process";
import { join } from "node:path";

const CONTRACT_VERSION = "1";
const PROBE_TIMEOUT_MS = 500;
const PROBE_OUTPUT_BYTES = 64;
const relayArgs = ["mcp-shim", "ahub"];
const asuite = Bun.which("asuite", { PATH: process.env.PATH ?? "" });

if (asuite) {
  try {
    const probe = spawnSync(asuite, [...relayArgs, "--contract"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: PROBE_TIMEOUT_MS,
      maxBuffer: PROBE_OUTPUT_BYTES,
      killSignal: "SIGKILL",
    });
    if (!probe.error && probe.status === 0 && probe.stdout.trim() === CONTRACT_VERSION) {
      // The native relay falls back to server.js through this variable. Only Claude Code sets it, and an inherited one may name another plugin.
      process.execve!(asuite, [asuite, ...relayArgs], { ...process.env, CLAUDE_PLUGIN_ROOT: import.meta.dir } as Record<string, string>);
    }
  } catch {
    // An exec can fail even after the probe succeeded, for example during an asuite update.
  }
}

process.execve!(process.execPath, [process.execPath, "run", join(import.meta.dir, "server.js")]);
