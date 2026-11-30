import { runProjectDaemon } from "../../hub/lifecycle.ts";
import type { CommandContext } from "../command-context.ts";

export async function run({ args, registeredProject, unattendedEnv }: CommandContext) {
  process.on("unhandledRejection", (e) => console.error(`${new Date().toISOString()} unhandled rejection:`, e));
  process.on("uncaughtException", (e) => console.error(`${new Date().toISOString()} uncaught exception:`, e));
  await runProjectDaemon(registeredProject(), unattendedEnv || args.includes("--unattended"));
}
