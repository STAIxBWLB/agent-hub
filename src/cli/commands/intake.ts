import { renderIntake, renderIntakeChange } from "../intake-output.ts";
import type { CommandContext } from "../command-context.ts";

export async function run(context: CommandContext) {
  const { args, outputOptions, showToolText, splitPresentation, taskOp } = context;
  const fail: CommandContext["fail"] = context.fail;
  // #334 (#511a): natural-language intake. Person only, except approve (#933: the configured conductor too, admitted and audited by the daemon).
  // The request is a draft backlog card that nothing offers until `approve`; the hub, not this process, splits it.
  const split = splitPresentation(args, { valueFlags: ["--source"] });
  const present = outputOptions(split.flags); // before any request: an invalid --color must refuse before a mutation is sent
  const usage = "usage: ahub intake \"<text>\" [--source <id>...] | approve <id> | discard <id> [--json] [--color=auto|always|never]";
  const sources: string[] = [], words: string[] = [];
  for (let i = 0; i < split.operands.length; i++) {
    const arg = split.operands[i]!;
    if (arg === "--source") { const id = split.operands[++i]; if (!id) return fail("--source needs a source id"); sources.push(id); } else words.push(arg);
  }
  const [sub, id] = words;
  if ((sub === "approve" || sub === "discard") && words.length === 2 && !sources.length) {
    if (!/^[1-9]\d*$/.test(id!)) return fail(usage);
    return showToolText((data, _c, now, ascii) => renderIntakeChange(sub, data, present.columns, now, ascii), await taskOp(sub === "approve" ? "intake_approve" : "intake_discard", { id: Number(id) }), present);
  }
  if (words.length !== 1 || !words[0]!.trim()) return fail(usage);
  return showToolText((data, _c, now, ascii) => renderIntake(data, present.columns, now, ascii), await taskOp("intake", { text: words[0], ...(sources.length ? { sources } : {}) }, false, undefined, 90_000), present);
}
