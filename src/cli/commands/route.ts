import type { CommandContext } from "../command-context.ts";

export async function run(context: CommandContext) {
  const { args, takeFlags, taskOp } = context;
  const fail: CommandContext["fail"] = context.fail;
  if (args[0] !== "explain") fail("usage: ahub route explain <id> | --class <class> <title...>");
  const flags = takeFlags(args.slice(1), ["--class"], []);
  console.log(await taskOp("route_explain", flags.one["--class"] ? { class: flags.one["--class"], title: flags.rest.join(" ") } : { id: flags.rest[0] }));
}
