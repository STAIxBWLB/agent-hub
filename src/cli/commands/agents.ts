import { runAgents } from "../agents.ts";
import { runAgentsLatest } from "../agents-latest.ts";
import { runAgentsAdd, runAgentsPresets } from "../agents-presets.ts";
import { configuredCommands } from "../../adapters/compat.ts";
import { loadConfig } from "../../hub/config.ts";
import type { CommandContext } from "../command-context.ts";

export function run(context: CommandContext) {
    const { args, cwd } = context;
    const fail: CommandContext["fail"] = context.fail;
  // #1809 T1: both forms are person-only through src/cli/identity.ts (any `agents` argument but --json); neither loads the project config.
  if (args[0] === "presets") return runAgentsPresets(args.slice(1), fail);
  if (args[0] === "add") return runAgentsAdd(args.slice(1), cwd, fail);
  const commands = configuredCommands(loadConfig(cwd));
  // #1808 T5: the one network read, person-run (src/cli/identity.ts keeps an agent shell out of every `agents` form but a plain listing).
  if (args.includes("--latest")) return runAgentsLatest(args, commands, fail);
  return runAgents(args, commands, fail);
}
