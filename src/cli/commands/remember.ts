import { freeText } from "../free-text.ts";
import type { CommandContext } from "../command-context.ts";

export async function run({ args, taskOp }: CommandContext) {
  return console.log(await taskOp("hub_remember", { text: freeText(args, "ahub remember <text>") }));
}
