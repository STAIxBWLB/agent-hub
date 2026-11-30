import type { CommandContext } from "../command-context.ts";

export async function run(context: CommandContext) {
  const { args, stateDir } = context;
  const fail: CommandContext["fail"] = context.fail;
  const { runBrokerCommand, brokerCommandError } = await import("../broker.ts");
  try { await runBrokerCommand(args, stateDir); }
  catch (error) { fail(brokerCommandError(error)); }
}
