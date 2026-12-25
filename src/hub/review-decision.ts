import * as core from "@staix/agent-review/core";
import { sha256Hex } from "../primitives.ts";
import type { Board } from "./board.ts";
import type { Task } from "./board-types.ts";
import type { PeerId } from "./envelope.ts";
import { parseAnswerInstruction } from "./questions.ts";
import { resolveReviewRange } from "./review-brief.ts";
import { activeReviewStop, HOST_REVIEW_CONTROL, reviewHistory, type ReviewControl } from "./review-stop.ts";
import type { SdlcGh } from "./sdlc.ts";
import { githubOriginRepository } from "./task-repository.ts";

export function decisionCapable(api = core): boolean {
  return typeof api.conductorSnapshot === "function" && typeof api.applyConductorAction === "function"
    && Bun.semver.satisfies(api.CORE_CONTRACT, ">=4.3.0 <5.0.0");
}

function parse(input: unknown, safe: (text: string) => boolean) {
  const invalid = "Ask the person for one task, decision, public reason and private quote. Only accepted needs a finding id.";
  if (!input || typeof input !== "object" || Array.isArray(input)
    || Object.keys(input).some(k => !["id", "choice", "reason", "quote", "finding"].includes(k))) throw new Error(invalid);
  const { id, choice, reason, quote, finding } = input as Record<string, unknown>;
  const q = parseAnswerInstruction(quote), r = parseAnswerInstruction(reason);
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1 || !q.ok || !r.ok
    || choice !== "accepted" && choice !== "redesign" && choice !== "split" && choice !== "continue" && choice !== "narrow"
    || (choice === "accepted" ? typeof finding !== "string" || !finding.trim() : finding !== undefined)
    || !safe(r.value) || r.value.includes(q.value)
    || typeof finding === "string" && (!safe(finding) || finding.includes(q.value))) throw new Error(invalid);
  return { id, choice, reason: r.value, quote: q.value, finding: typeof finding === "string" ? finding : undefined } as const;
}

export async function reportDecision(board: Board, by: PeerId, input: unknown, root: (task: Task) => string | undefined,
  gh: SdlcGh, safe: (text: string) => boolean): Promise<string> {
  const { id, choice, reason, quote, finding } = parse(input, safe);
  if (!decisionCapable()) throw new Error("Reported decisions require agent-review core 4.3.0 or later in major 4. Update arev and ahub together.");
  const task = board.get(id), cwd = task && root(task);
  const repo = task?.sdlc?.repo ?? task?.refs.repo, pr = task?.sdlc?.pr, head = task?.refs.commit;
  if (!task || !cwd || !repo || !pr || !head || !/^[a-f0-9]{40}$/.test(head)
    || !["changes_requested", "in_review", "in_progress"].includes(task.state)
    || githubOriginRepository(cwd)?.toLowerCase() !== repo.toLowerCase()) throw new Error("Select an open public task with its filed PR and local review checkout.");
  const stale = "The task, review or PR changed. Read the latest task and ask the person again.";
  const current = () => {
    const row = board.get(id);
    if (!row || root(row) !== cwd || row.updated !== task.updated || row.history.length !== task.history.length
      || row.created !== task.created || githubOriginRepository(cwd)?.toLowerCase() !== repo.toLowerCase()) throw new Error(stale);
  };
  const pins = async () => {
    current();
    const result = await gh(["pr", "view", String(pr), "--repo", repo, "--json", "number,state,headRefOid,baseRefOid"]);
    current();
    const live = result.code === 0 && JSON.parse(result.stdout);
    if (live?.state !== "OPEN" || live.number !== pr || live.headRefOid !== head || !/^[a-f0-9]{40}$/.test(live.baseRefOid)) throw new Error(stale);
    return String(live.baseRefOid);
  };
  const { project, events, revision } = core.conductorSnapshot(cwd);
  const latest = events.findLast(e => e.type === "record" && e.record.packet.subject.pr === pr);
  if (latest?.type !== "record") throw new Error("No current review record for this PR.");
  const base = await pins(), range = resolveReviewRange(cwd, head, base);
  const subject = latest.record.packet.subject, record = subject.head === head ? latest.id : null;
  if ("unavailable" in range || (record && range.mergeBase !== (subject.mergeBase ?? subject.base)) || (!record && finding)) throw new Error(stale);
  const hold = activeReviewStop(task);
  const control: ReviewControl | undefined = !finding && hold ? { authority: HOST_REVIEW_CONTROL, release: hold, reported: true } : undefined;
  if (control) {
    if (hold?.record && hold.record !== latest.id) throw new Error(stale);
    reviewHistory(task, by, "review released", {}, task.history.length, control, {});
  }
  // Bind the retry to the same public operands. Neither the quote nor a hash of it leaves the database.
  const instruction = sha256Hex(JSON.stringify([by, id, task.created, repo, pr, head, base, latest.id, choice, reason, finding]));
  const prior = events.findLast(e => (e.type === "decision" || e.type === "resolve") && e.delegation?.instruction === instruction);
  const retry = prior && (prior.type === "decision" || prior.type === "resolve") ? prior.delegation : undefined;
  if (board.hasReviewDecision(instruction)) throw new Error("This decision is already recorded.");
  if (finding && !retry) {
    const item = latest.record.findings.find(f => f.id === finding);
    const open = item ? item.disposition === "open" && !events.slice(events.lastIndexOf(latest) + 1)
      .some(e => e.type === "resolve" && e.pr === pr && e.head === head && e.finding === finding)
      : core.coverageState(latest.record, events).open.some(skip => core.COVERAGE_PREFIX + skip.path === finding);
    if (!open) throw new Error("Select one open finding or coverage skip on the latest review.");
  }
  const settings = core.packetSettings(cwd, core.buildPacket(cwd, { kind: "range", base, head, pr }));
  const latched = core.roundSignal(events, pr, settings.stopAfter).latched;
  if (!latched && !control && !finding && !retry) throw new Error("This PR has no active review stop.");
  if (await pins() !== base || core.conductorSnapshot(cwd).revision !== revision) throw new Error(stale);
  const target = { project, revision: retry?.revision ?? revision, pr, head, rationale: reason };
  const action: core.ConductorAction = choice === "accepted"
    ? { ...target, kind: "resolve", as: choice, record: latest.id, finding: finding! }
    : { ...target, kind: "decide", as: choice, ...(record ? { record } : { record: null, base }) };
  const ledger = !!(latched || finding || retry);
  if (ledger) {
    try {
      core.applyConductorAction(cwd, action, (_, digest) => ({ actor: by, instruction, digest, basis: "reported" }));
    } catch { throw new Error("AREV refused the decision. Check the latest review, open finding and stop before retrying."); }
  }
  const note = `Reported the person's decision for ${repo}#${pr} at ${head}: ${choice}${finding ? " " + finding : ""}`;
  try { board.recordReviewDecision(instruction, quote, task, by, note, control); }
  catch { throw new Error(ledger ? "AREV recorded the decision. Board update failed. Retry the same request to finish it." : "Board update failed. Check the hold before retrying."); }
  return JSON.stringify({ task: id, repo, pr, head, record, actor: by, choice, finding, reason, ledger, released: !!control,
    next: "Update the spec if needed and check the review gate. This decision grants no approval." });
}
