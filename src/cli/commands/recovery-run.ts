import { retireConductorOperation } from "../conductor-recovery.ts";
import { runRecovery } from "../upgrade.ts";
import { makeRecoveryDriver } from "../upgrade-runtime.ts";
import type { CommandContext } from "../command-context.ts";

export async function run(context: CommandContext) {
  const { args, conductorPeer, delegatedPeer } = context;
  const fail: CommandContext["fail"] = context.fail;
  if (args.length !== 1 || process.env.AGENTHUB_RECOVERY_OPERATION !== args[0]) fail("recovery-run is an internal command");
  const result = await runRecovery(args[0]!, makeRecoveryDriver(undefined, delegatedPeer, undefined, conductorPeer));
  if (result.phase !== "completed") process.exitCode = 1;
  else if (conductorPeer) retireConductorOperation(result, conductorPeer);
}
