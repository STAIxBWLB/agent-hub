import { closeSync, constants, fstatSync, openSync } from "node:fs";
import { dirname, join } from "node:path";
import { bunCommand, isCompiledCli } from "../../cli/self-command.ts";
import { bundleInStatus, mcpExecutableInStatus } from "../../hub/status-roster.ts";
import { VERSION } from "../../version.ts";

export interface McpCaller { compiled: boolean; bun: () => string | undefined }
export const CURRENT_CALLER: McpCaller = { compiled: isCompiledCli, bun: bunCommand };
type Launcher = "jcode" | "kimi" | "agy";
type Target = { executable?: string; bundle?: string; hookScript?: string };
const stay = "The project file was not changed.";

function checkScript(script: string, launcher: Launcher): void {
  if (script.includes("/$bunfs/")) throw new Error(`The running hub reports a script inside a compiled executable. ${stay} Restart the hub with the matching installation and retry ahub ${launcher}.`);
  try {
    const fd = openSync(script, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try { if (fstatSync(fd).isFile()) return; } finally { closeSync(fd); }
  } catch { /* Give the same remedy for a missing or inaccessible script. */ }
  throw new Error(`The MCP script ${script} named by the running hub is not a readable file. ${stay} Reinstall the daemon package and retry ahub ${launcher}.`);
}

/** Only a compiled caller lacks an on-disk installation to fall back to. */
export function checkCompiledCaller(script: string | undefined, launcher: Launcher, caller: McpCaller): void {
  if (!script) throw new Error(`The running hub reports no plugin bundle and this compiled ahub has no plugin files of its own. ${stay} Run ahub status --json and retry ahub ${launcher} with the installation that started the daemon.`);
  checkScript(script, launcher);
  if (!caller.bun()) throw new Error(`Bun was not found on PATH. ${stay} Install Bun or put it on PATH, then retry ahub ${launcher}.`);
}

/** Choose from authenticated status before file changes or native launch admission. */
export function daemonMcpTarget(status: unknown, launcher: Launcher, caller = CURRENT_CALLER): Target {
  const executable = mcpExecutableInStatus(status), bundle = bundleInStatus(status);
  if (executable) return { executable, bundle };
  const reported = status as { version?: unknown; mcpExecutable?: unknown } | undefined;
  if (reported?.mcpExecutable !== undefined) throw new Error(`cannot verify the running hub's MCP executable. ${stay} Retry ahub ${launcher} with the installation that started the daemon.`);
  // Jcode checks its version-specific server or relay after selecting its entry format (#2163).
  if (launcher === "jcode" || !caller.compiled) return { bundle };
  if (reported?.version !== VERSION) throw new Error(`cannot verify the running hub's version. ${stay} Run ahub status --json and retry ahub ${launcher} with the matching installation.`);
  checkCompiledCaller(bundle, launcher, caller);
  if (launcher === "agy" && bundle) {
    const hookScript = join(dirname(bundle), "../../src/cli/facts-hook.ts");
    checkScript(hookScript, launcher);
    return { bundle, hookScript };
  }
  return { bundle };
}
