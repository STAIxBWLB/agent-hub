import { exactForm, INSTRUCTION_CONTROL_TIMEOUT_MS, INSTRUCTION_IMPORT_CONTROL_TIMEOUT_MS } from "../../hub/instructed-exact.ts";
import type { CommandContext } from "../command-context.ts";

export async function run(context: CommandContext) {
    const { args, caller, connect, liveTest } = context;
    const fail: CommandContext["fail"] = context.fail;
    if (args[0] === "run") {
      const session = process.env.CLAUDE_CODE_SESSION_ID;
      if (caller.role !== "tools" || !session || liveTest) return fail("instruction requires the current managed Claude session");
      const hub = await connect();
      try {
        // #2254: only an applying import waits past the shared control bound, following its own longer child. The bare command carries
        // the person's typed exact form, which may be that import, so it cannot use the shorter bound; a passed operation answers for itself.
        const bound = args.length === 1 || exactForm(args.slice(1))?.importApply ? INSTRUCTION_IMPORT_CONTROL_TIMEOUT_MS : INSTRUCTION_CONTROL_TIMEOUT_MS;
        const result = await hub.request({ t: "instruction_execute", session, ...(args.length > 1 ? { argv: args.slice(1) } : {}) }, bound);
        if (typeof result.output === "string") process.stdout.write(result.output);
        if (result.ok !== true) fail(String(result.error ?? "instruction was not completed"));
      } finally { hub.close(); }
      return;
    }
    return fail("usage: ahub instructed run [<operation> <args...>]");
  }
