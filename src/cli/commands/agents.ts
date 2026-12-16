import { piInstallReceiptLines, runAgents } from "../agents.ts";
import { renderLifecycleReceipt } from "../reset-output.ts";
import { runAgentsLatest } from "../agents-latest.ts";
import { runAgentsAdd, runAgentsPresets } from "../agents-presets.ts";
import { COMPAT, configuredCommands, newestVerifiedPiVersion } from "../../adapters/compat.ts";
import { loadConfig } from "../../hub/config.ts";
import type { CommandContext } from "../command-context.ts";

export function run(context: CommandContext) {
    const { args, cwd } = context;
    const fail: CommandContext["fail"] = context.fail;
  // #1809 T1: both forms are person-only through src/cli/identity.ts (any `agents` argument but --json); neither loads the project config.
  if (args[0] === "presets") return runAgentsPresets(args.slice(1), fail);
  if (args[0] === "add") return runAgentsAdd(args.slice(1), cwd, fail);
  if (args[0] === "install") return installPi(args.slice(1), context);
  const commands = configuredCommands(loadConfig(cwd));
  // #1808 T5: the one network read, person-run (src/cli/identity.ts keeps an agent shell out of every `agents` form but a plain listing).
  if (args.includes("--latest")) return runAgentsLatest(args, commands, fail);
  return runAgents(args, commands, fail);
}

async function installPi(args: string[], { cwd, fail, printOutput }: CommandContext): Promise<void> {
  const [kind, requested, ...rest] = args;
  const version = requested ?? newestVerifiedPiVersion();
  if (kind !== COMPAT.pi.probe[0] || rest.length || !(COMPAT.pi.verified as readonly string[]).includes(version)) {
    fail(`usage: ahub agents install pi [<verified-version>] (verified: ${COMPAT.pi.verified.join(", ")})`);
  }
  try {
    const { installPinnedPi } = await import("../../pi/install.ts");
    const pinned = await installPinnedPi(version);
    let hasExplicitPiCmd = false;
    try { hasExplicitPiCmd = !!loadConfig(cwd).pi.cmd?.length; } catch { /* outside a project or unreadable config never blocks install */ }
    printOutput(renderLifecycleReceipt({ title: "Pi install", lines: piInstallReceiptLines(pinned, hasExplicitPiCmd) }), false);
  } catch {
    fail(`Pi ${version} install could not be verified. Check the registry and matching install files, then retry with ahub agents install pi ${version}.`);
  }
}
