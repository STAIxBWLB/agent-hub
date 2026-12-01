import { runAccountsImport } from "../accounts-import.ts";
import type { CommandContext } from "../command-context.ts";

export function run(context: CommandContext) {
  // #1811 T4: person only through src/cli/identity.ts; it reads Orca once and writes nothing.
  if (context.args[0] === "import") return runAccountsImport(context.args.slice(1), context.fail);
  return context.fail("usage: ahub accounts import --from orca");
}
