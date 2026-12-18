import { unknownOption, unknownOptionRefusal } from "../free-text.ts";
import { goalCommand, goalTargetProblem } from "../memory.ts";
import { subcommandUsage } from "../help.ts";
import { withAgentAttribution } from "../agent-attribution.ts";
import type { CommandContext } from "../command-context.ts";

/** #2257: an instructed conductor's goal writes. The hub's `goal` authorization names the conductor and the receipt, the targets are checked against this project and the current policy, and the memory write is recorded under the conductor's peer. */
const INSTRUCTED_GOAL_WRITES = ["new", "state", "done", "take"];

export async function run(context: CommandContext) {
    const { GOAL_NEW_FLAGS, GOAL_NEW_VALUE_FLAGS, args, caller, connect, cwd } = context;
    const fail: CommandContext["fail"] = context.fail;
    const sub = args.find(arg => arg !== "--json");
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
    if (process.env.AGENTHUB_INSTRUCTED_IPC === "1" && caller.role === "console" && sub !== undefined && INSTRUCTED_GOAL_WRITES.includes(sub)) {
      // The inherited channel is claimable once: one client serves the authorization, and closes after the write.
      const hub = await connect();
      try {
        const operands = args.filter(arg => arg !== "--json").slice(1);
        const targets = sub === "new" ? operands.flatMap((word, index) => operands[index - 1] === "--depends" ? [word] : []) : operands.slice(0, 1);
        const problem = await goalTargetProblem(cwd, targets);
        if (problem) return fail(`${problem}; nothing was changed; run ahub goal list to see this project's goals`);
        const reply = await hub.request({ t: "goal", op: "authorize", sub, ...(targets[0] ? { goal: targets[0].replace(/^goal:/, "") } : {}) }, 30_000);
        if (reply.ok !== true || typeof reply.peer !== "string") return fail(`${String(reply.error ?? "the hub did not authorize the goal change")}; nothing was changed; ask the person to confirm the exact goal command in the conductor session, or run ahub goal list`);
        process.stdout.write(`${await withAgentAttribution(reply.peer, cwd, () => goalCommand(args, cwd, { link, person: false }))}\n`);
        process.stdout.write(`goal ${sub}: run by ${reply.peer} on the person's instruction (receipt ${String(reply.receipt)})\n`);
      } catch (e) { fail(`goal ${sub} was not applied: ${(e as Error).message}; run ahub goal list to see where it stands`); }
      finally { hub.close(); }
      return;
    }
    try { console.log(await goalCommand(args, cwd, { link, person: caller.role === "console" })); } catch (e) { fail((e as Error).message); }
  }
