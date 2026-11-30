import { renderLearnChange, renderLearnList } from "../learn-output.ts";
import type { CommandContext } from "../command-context.ts";

export async function run(context: CommandContext) {
  const { args, outputOptions, showToolText, splitPresentation, taskOp } = context;
  const fail: CommandContext["fail"] = context.fail;
  // #514b: the person's verdict on a recurring-criterion candidate (#514a). Person only, end to end: `learn` is a `console` command for an agent shell (classifyPeerCommand has no entry for it, so the
  // identity layer refuses it before this runs), and the daemon refuses any caller but the person again. `accept` writes ONE key (profile_overrides.review_checklist) to the machine-local
  // config through the settings writer; nothing in a card's text is written.
  const split = splitPresentation(args);
  const present = outputOptions(split.flags); // before any request: an invalid --color must refuse before a mutation is sent
  const usage = "usage: ahub learn list [--all] [--accepted] | accept <id> | reject <id> [--json] [--color=auto|always|never]";
  const [sub, ...rest] = split.operands;
  if (sub === "list" && rest.every(arg => arg === "--all" || arg === "--accepted")) {
    const all = rest.includes("--all"), accepted = rest.includes("--accepted");
    // #1642 T2: `--accepted` is the outcome view of the lines already accepted, so --all (the decided candidates) has nothing to add there.
    if (all && accepted) return fail("usage: ahub learn list [--all] [--accepted] (pass one of them)");
    return showToolText((data, _c, _now, ascii) => renderLearnList(data, present.columns, all, accepted, ascii), await taskOp("learn_list", { ...(all ? { all: true } : {}), ...(accepted ? { accepted: true } : {}) }), present);
  }
  const [id, ...extra] = rest;
  if ((sub !== "accept" && sub !== "reject") || !id || extra.length || !/^[1-9]\d*$/.test(id)) return fail(usage);
  return showToolText((data, _c, now, ascii) => renderLearnChange(sub, data, present.columns, now, ascii), await taskOp(sub === "accept" ? "learn_accept" : "learn_reject", { id: Number(id) }), present);
}
