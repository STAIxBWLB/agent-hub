import type { CommandContext } from "../command-context.ts";

export async function run({ dispatchCommand }: CommandContext) { await dispatchCommand("kill"); }
