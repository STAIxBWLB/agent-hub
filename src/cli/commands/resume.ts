import type { CommandContext } from "../command-context.ts";

export function run({ hold }: CommandContext) {
  return hold("resume");
}
