import type { CommandContext } from "../command-context.ts";

export async function run(context: CommandContext) {
  const { args, takeFlags, taskOp } = context;
  const fail: CommandContext["fail"] = context.fail;
  // #520: the review brief a reviewer gets, for a person or an outside tool.
  if (args[0] === "brief") {
    if (args.length !== 2 || !/^\d+$/.test(args[1]!)) fail("usage: ahub review brief <task id>");
    return console.log(await taskOp("review_brief", { id: Number(args[1]) }));
  }
  const { one, many, rest } = takeFlags(args, ["--head", "--findings", "--security-pass"], ["--unmet"]);
  const [id, verdict, ...note] = rest;
  if (!id || !verdict) fail("usage: ahub review <id> approved|changes_requested [note...] [--unmet <item>]... [--head <sha>] [--findings <json>] [--security-pass <json>] | ahub review brief <id>");
  let securityPass: unknown;
  if (one["--security-pass"] !== undefined) {
    try { securityPass = JSON.parse(one["--security-pass"]); } catch { fail("--security-pass must be a JSON object like {\"covered\":[\"unit\"],\"not_covered\":[]}"); }
  }
  let findings: unknown;
  if (one["--findings"] !== undefined) {
    try { findings = JSON.parse(one["--findings"]); } catch { fail("--findings must be a JSON array"); }
    if (!Array.isArray(findings)) fail("--findings must be a JSON array");
  }
  console.log(await taskOp("hub_review", { id: Number(id), verdict, ...(one["--head"] ? { head: one["--head"] } : {}), note: note.join(" "), ...(findings === undefined ? {} : { findings }), ...(securityPass === undefined ? {} : { security_pass: securityPass }), ...(many["--unmet"]?.length ? { unmet: many["--unmet"] } : {}) }));
}
