import { COMPLETION_SHELLS, completionScript } from "../completion.ts";
import type { CommandContext } from "../command-context.ts";

export function run({ args, fail }: CommandContext): void {
  const script = completionScript(args[0]);
  if (args.length !== 1 || !script) fail(`usage: ahub completion ${COMPLETION_SHELLS.join("|")}`);
  process.stdout.write(script!);
}
