import { memoryCommand } from "../memory.ts";
import { selectedMemoryProfile } from "../../hub/memory-profile.ts";
import { checkMemoryProfiles, formatMemoryProfileCheck } from "../../hub/memory-profile-check.ts";
import type { CommandContext } from "../command-context.ts";

export async function run(context: CommandContext) {
    const { args, caller, cwd } = context;
    const fail: CommandContext["fail"] = context.fail;
    // #258: the hub's own memory on this machine; reads are anyone's, changes a person's.
    if (args.filter(arg => arg !== "--json")[0] === "profile-check") {
      if (args.some(arg => arg !== "profile-check" && arg !== "--json")) fail("usage: ahub memory profile-check [--json]");
      let selected: ReturnType<typeof selectedMemoryProfile>;
      try { selected = selectedMemoryProfile(); } catch (e) { return fail((e as Error).message); } // an inactive split names the resume remedy
      const result = await checkMemoryProfiles(selected);
      console.log(args.includes("--json") ? JSON.stringify(result, null, 2) : formatMemoryProfileCheck(result));
      if (!result.ready) process.exitCode = 1;
      return;
    }
    // #1522: an agent shell runs this as itself; its peer id, not the person, is what amem records for a change.
    try {
      const output = await memoryCommand(args, cwd, { person: caller.role === "console", ...(caller.role === "tools" ? { agent: caller.peer } : {}) });
      console.log(output);
      if (args.find(arg => arg !== "--json") === "sync" && args.includes("--json")) {
        try {
          const result: unknown = JSON.parse(output);
          if (!result || typeof result !== "object" || Array.isArray(result) || (result as { ok?: unknown }).ok !== true) process.exitCode = 1;
        } catch { process.exitCode = 1; }
      }
    } catch (e) { fail((e as Error).message); }
  }
