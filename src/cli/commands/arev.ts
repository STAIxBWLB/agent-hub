import type { CommandContext } from "../command-context.ts";
import { Report, type Span } from "../console-state.ts";
import { parseArevArgs } from "../../hub/arev-command.ts";
import { INSTRUCTION_CONTROL_TIMEOUT_MS } from "../../hub/instructed-exact.ts";

function render(data: Record<string, unknown>, columns?: number, _now?: number, ascii = false): Span[][] {
  const rows: [string, unknown][] = Object.entries(data).map(([key, value]) =>
    [key, Array.isArray(value) ? value.join(", ") || "none" : value ?? "none"]);
  return new Report(columns, ascii).titled("ahub", "AREV").section("Review").kv(rows).lines();
}

export async function run(context: CommandContext): Promise<void> {
  const { args, caller, connect, taskOp, showToolText, outputOptions, liveTest } = context;
  const fail: CommandContext["fail"] = context.fail;
  const input = parseArevArgs(args);
  if (!input) return fail("Use ahub help arev for the task, operation and required pins.");
  if (input.op === "resolve" || input.op === "decide") {
    const session = process.env.CLAUDE_CODE_SESSION_ID;
    if (caller.role !== "tools" || !session || liveTest)
      return fail("Confirm the exact command in the managed Claude conductor session. See ahub help arev.");
    const hub = await connect();
    try {
      const reply = await hub.request({ t: "instruction_execute", session, arev: input.id + ":" + input.op }, INSTRUCTION_CONTROL_TIMEOUT_MS);
      if (!reply.ok || typeof reply.output !== "string") return fail(`${reply.error ?? "Instruction outcome unknown."} Check ahub arev ${input.id} show before retrying.`);
      showToolText(render, reply.output, outputOptions());
    } finally { hub.close(); }
    return;
  }
  const result = await taskOp("arev", input, false, undefined, 60_000);
  showToolText(render, result, outputOptions());
  if (input.op === "gate" && JSON.parse(result).gate !== "passed") process.exitCode = 1;
}
