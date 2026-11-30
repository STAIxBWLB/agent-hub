import { renderCapabilities } from "../capabilities-output.ts";
import type { CommandContext } from "../command-context.ts";

export async function run(context: CommandContext) {
  const { args, outputOptions, showToolText, splitPresentation, taskOp } = context;
  const fail: CommandContext["fail"] = context.fail;
  // #445 C1: what each attached peer offers and which of it you share. Person only, like `learn`: `capabilities` has no entry in classifyPeerCommand, so an agent shell is refused before this runs and the daemon refuses any caller but the person again. It lists; it never calls anything.
  const split = splitPresentation(args);
  const present = outputOptions(split.flags);
  if (split.operands.length) return fail("usage: ahub capabilities [--json] [--color=auto|always|never]");
  return showToolText((data, _c, now, ascii) => renderCapabilities(data, present.columns, now, ascii), await taskOp("capabilities_list", {}), present);
}
