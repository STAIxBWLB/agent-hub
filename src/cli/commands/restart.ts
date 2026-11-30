import type { CommandContext } from "../command-context.ts";

export function run({ upgrade }: CommandContext) {
  return upgrade("restart");
}
