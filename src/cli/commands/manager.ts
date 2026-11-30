import { loadConfig } from "../../hub/config.ts";
import { hubHome } from "../../hub/project.ts";
import { startManager } from "../../hub/manager.ts";
import { effectiveStartAgents, startProjectAgents } from "../start-agents-run.ts";
import type { CommandContext } from "../command-context.ts";

export async function run({ lifecycle }: CommandContext) {
  // #608: the dashboard's "start" counts as the person's `ahub up`: the manager starts the project's default agent set after the hub is ready.
  const manager = await startManager({ lifecycle, afterStart: async (project) => {
    const chosen = effectiveStartAgents(project.root, loadConfig(project.root).start.agents, hubHome(), [project.root]);
    return startProjectAgents(project, chosen.agents);
  } });
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => void manager.stop());
  await manager.stopped;
}
