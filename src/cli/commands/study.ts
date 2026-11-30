import { parseSynthesisManifest } from "../../hub/synthesis-readiness.ts";
import { parseStudyArgs } from "../study.ts";
import { renderStudyEvidence, renderSynthesisReadiness, renderExperiments, renderStudyList, renderStudyReceipt, renderStudyShow } from "../study-output.ts";
import { refuseSynthesisTaskMismatch } from "../commands/shared-refusals.ts";
import type { CommandContext } from "../command-context.ts";

export async function run(context: CommandContext) {
    const { args, contract, outputOptions, showToolText, splitPresentation, taskOp } = context;
    const fail: CommandContext["fail"] = context.fail;
    // #601: research campaigns. The hub keeps every campaign and decides every rule (Tasks.study*); this process parses argv, reads the contract file the person names and asks.
    // Person only for draft, revise, approve and close (a console control op the daemon refuses on any other connection, and `study` has no agent form in classifyPeerCommand besides the
    // read-only `show`); an agent drafts through the hub_study_* tools. `show` is a read: for a private campaign, task or source the hub sends ids, counts and states only.
    const split = splitPresentation(args, { edges: true });
    const present = outputOptions(split.flags); // before any request: an invalid --color must refuse before a mutation is sent
    const parsed = parseStudyArgs(split.operands);
    if ("usage" in parsed) return fail(parsed.usage);

    if (parsed.op === "evidence") return showToolText((data, _c, now, ascii) => renderStudyEvidence(data, present.columns, now, ascii), await taskOp("hub_evidence_read", { id: parsed.id, ...(parsed.revision === undefined ? {} : { revision: parsed.revision }) }), present);
    if (parsed.op === "evidence_inventory") return showToolText((data, _c, now, ascii) => renderStudyEvidence(data, present.columns, now, ascii), await taskOp("study_evidence", { taskId: parsed.taskId }), present);
    if (parsed.op === "check") {
      const manifest = parseSynthesisManifest(contract(parsed.file, "manifest"));
      if (manifest.taskId !== parsed.taskId) return refuseSynthesisTaskMismatch(fail);
      const text = await taskOp("study_check", { taskId: parsed.taskId, manifest });
      showToolText((data, _c, now, ascii) => renderSynthesisReadiness(data, present.columns, now, ascii), text, present);
      if (JSON.parse(text).status !== "ready") process.exitCode = 1;
      return;
    }
    if (parsed.op === "experiments") {
      // A read of the records Tasks keeps (hub_experiment_show): it runs no command and reads no file, and the hub blanks a private record itself.
      const args = parsed.attempt ? { attemptId: parsed.attempt, ...(parsed.eventsAfter === undefined ? {} : { eventAfter: parsed.eventsAfter }) } : parsed.plan ? { planHash: parsed.plan, baselineAttemptId: parsed.baseline, variantAttemptId: parsed.variant } : { campaignId: parsed.campaign, ...(parsed.after === undefined ? {} : { after: parsed.after }) };
      return showToolText((data, _c, now, ascii) => renderExperiments(data, present.columns, now, ascii), await taskOp("hub_experiment_show", args), present);
    }
    if (parsed.op === "show") return showToolText((data, _c, now, ascii) => parsed.id ? renderStudyShow(data, present.columns, now, ascii) : renderStudyList(data, present.columns, now, ascii), await taskOp("hub_study_show", parsed.id ? { id: parsed.id } : parsed.after ? { after: parsed.after } : {}), present);
    const request = parsed.op === "draft" ? { parentTaskId: parsed.parentTaskId, contract: contract(parsed.file) }
      : parsed.op === "revise" ? { id: parsed.id, revision: parsed.revision, contract: contract(parsed.file) }
      : parsed.op === "approve_protocol" ? { hash: parsed.hash }
      : parsed.op === "approve" ? { id: parsed.id, revision: parsed.revision } : { id: parsed.id, revision: parsed.revision, reason: parsed.reason };
    return showToolText((data, _c, now, ascii) => renderStudyReceipt(parsed.op, data, present.columns, now, ascii), await taskOp(`study_${parsed.op}`, request, false, undefined, parsed.op === "approve" ? 90_000 : undefined), present);
  }
