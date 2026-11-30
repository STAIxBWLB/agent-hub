import { runAgents } from "../agents.ts";
import { configuredCommands } from "../../adapters/compat.ts";
import { loadConfig } from "../../hub/config.ts";
import type { CommandContext } from "../command-context.ts";

export function run(context: CommandContext) {
    const { args, cwd } = context;
    const fail: CommandContext["fail"] = context.fail;
  return runAgents(args, configuredCommands(loadConfig(cwd)), fail);
}
