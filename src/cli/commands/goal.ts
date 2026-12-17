import { unknownOption, unknownOptionRefusal } from "../free-text.ts";
import { goalCommand } from "../memory.ts";
import { withAgentAttribution } from "../agent-attribution.ts";
import { subcommandUsage } from "../help.ts";
import type { CommandContext } from "../command-context.ts";

// #2257: the admitted conductor's goal writes are recorded under its own peer id, never as the person (the daemon admitted the form before this ran).
export async function run(context: CommandContext) {
  const { caller, cwd } = context;
  return caller.role === "tools" && caller.peer ? withAgentAttribution(caller.peer, cwd, () => runGoal(context)) : runGoal(context);
}

async function runGoal(context: CommandContext) {
    const { GOAL_NEW_FLAGS, GOAL_NEW_VALUE_FLAGS, args, caller, connect, cwd } = context;
    const fail: CommandContext["fail"] = context.fail;
    // #258: long-term tasks; a link goes through the project's hub, so Tasks validates the board task.
    const link = async (goal: string, task: string) => {
      const hub = await connect();
      try { const r = await hub.request({ t: "goal_link", goal, task: Number(task) }); if (!r.ok) throw new Error(String(r.error)); return String(r.text); }
      finally { hub.close(); }
    };
    // #1433: `goal new` takes its title from the words the flags leave, so `--help` or a mistyped flag would become the goal's title: refuse it before anything is written.
    if (args[0] === "new") {
      const titleWords = args.slice(1).filter((word, index, all) => !GOAL_NEW_FLAGS.includes(word) && !GOAL_NEW_VALUE_FLAGS.includes(all[index - 1] ?? ""));
      const stray = unknownOption(titleWords);
      if (stray) return fail(unknownOptionRefusal(stray, "ahub goal new", subcommandUsage("goal", "new")));
    }
    try { console.log(await goalCommand(args, cwd, { link, person: caller.role === "console" })); } catch (e) { fail((e as Error).message); }
  }
