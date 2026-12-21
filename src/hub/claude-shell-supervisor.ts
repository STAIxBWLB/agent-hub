import { createReadStream, closeSync, fstatSync, writeSync } from "node:fs";
import { spawn } from "node:child_process";
import { constants } from "node:os";

export const MAX_EXECUTION_PAYLOAD = 256 * 1024;

function hasOwnerPipes(): boolean {
  try {
    return [0, 3, 4].every(fd => {
      const stat = fstatSync(fd);
      return stat.isFIFO() || stat.isSocket();
    });
  } catch { return false; }
}

// Private child entry. The host owns stdin and sends the descriptor on fd4, never argv or env.
// Keep the original detached group leader alive until the host verifies and cleans the group.
// used-by: src/cli/main.js
export async function runHostShellSupervisor(): Promise<void> {
  if (!hasOwnerPipes()) process.exit(125);
  let finished = false;
  const finish = (code: number) => {
    if (finished) return;
    finished = true;
    try { writeSync(3, String(code) + "\n"); } catch {}
    for (const fd of [1, 2, 3]) { try { closeSync(fd); } catch {} }
  };
  process.stdin.on("end", () => { try { process.kill(-process.pid, "SIGKILL"); } catch { process.exit(125); } });
  process.stdin.resume();
  try {
    const pieces: Buffer[] = [];
    let bytes = 0;
    for await (const part of createReadStream("/dev/null", { fd: 4, autoClose: true, highWaterMark: 16384 })) {
      const block = Buffer.isBuffer(part) ? part : Buffer.from(part);
      bytes += block.length;
      if (bytes > MAX_EXECUTION_PAYLOAD) throw new Error();
      pieces.push(block);
    }
    const value = JSON.parse(Buffer.concat(pieces, bytes).toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).sort().join(",") !== "argv,env,executable,root"
      || typeof value.root !== "string" || !value.root.startsWith("/") || typeof value.executable !== "string" || !value.executable.startsWith("/")
      || !Array.isArray(value.argv) || value.argv.some((v: unknown) => typeof v !== "string" || v.includes("\0"))
      || !value.env || typeof value.env !== "object" || Array.isArray(value.env)
      || Object.entries(value.env).some(([key, v]) => !key || key.includes("=") || key.includes("\0") || typeof v !== "string" || v.includes("\0"))) throw new Error();
    const child = spawn(value.executable, value.argv, { cwd: value.root, env: value.env, stdio: ["ignore", 1, 2, "ignore", "ignore"] });
    const status = (code: number | null, signal: NodeJS.Signals | null) => {
      const found = code ?? (signal && constants.signals[signal] ? 128 + constants.signals[signal] : 125);
      finish(Number.isInteger(found) && found >= 0 && found <= 255 ? found : 125);
    };
    child.once("error", () => finish(256));
    child.once("exit", status);
    if (child.exitCode !== null || child.signalCode !== null) status(child.exitCode, child.signalCode);
  } catch { finish(256); }
}

if (import.meta.main) await runHostShellSupervisor();
