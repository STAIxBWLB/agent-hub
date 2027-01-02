import * as core from "@staix/agent-review/core";
import { arevContractOk } from "./arev-range.ts";
import type { ArevInstruction } from "./arev-command.ts";
import { instructedExecution } from "./instructed-exact.ts";
import { sha256Hex } from "../primitives.ts";
import type { Board } from "./board.ts";
import type { Task } from "./board-types.ts";
import type { PeerId } from "./envelope.ts";
import { parseAnswerInstruction } from "./questions.ts";
import { resolveReviewRange } from "./review-brief.ts";
import { activeReviewStop, HOST_REVIEW_CONTROL, reviewHistory, ReviewStopMismatch, type ReviewControl } from "./review-stop.ts";
import type { SdlcGh } from "./sdlc.ts";
import { PostEffectFailure, PreEffectToolRefusal } from "./tool-refusal.ts";
import { githubOriginRepository } from "./task-repository.ts";

/** Both bases use the same provider write. Only a matched transcript may use core 3.2. */
export function matchedCapable(api = core): boolean {
  return typeof api.conductorSnapshot === "function" && typeof api.applyConductorAction === "function"
    && arevContractOk(api.CORE_CONTRACT) && Bun.semver.satisfies(api.CORE_CONTRACT, ">=3.2.0 <5.0.0");
}

function applyDecision(cwd: string, action: core.ConductorAction, actor: PeerId, instruction: string, matched?: () => void) {
  const expected = JSON.stringify(action);
  return core.applyConductorAction(cwd, Object.freeze(action), (selected, digest) => {
    matched?.();
    if (JSON.stringify(selected) !== expected) return;
    return { actor, instruction, digest, ...(matched ? {} : { basis: "reported" as const }) };
  });
}

export async function liveReviewPr(gh: SdlcGh, repo: string, pr: number, failed: Error) {
  const result = await gh(["pr", "view", String(pr), "--repo", repo, "--json", "number,state,headRefOid,baseRefOid"]).catch(() => { throw failed; });
  let live;
  try { live = result.code === 0 && JSON.parse(result.stdout); } catch { throw failed; }
  if (live?.number !== pr || !["OPEN", "CLOSED", "MERGED"].includes(live.state)
    || typeof live.headRefOid !== "string" || !/^[a-f0-9]{40}$/.test(live.headRefOid)
    || typeof live.baseRefOid !== "string" || !/^[a-f0-9]{40}$/.test(live.baseRefOid)) throw failed;
  return { state: String(live.state), headRefOid: String(live.headRefOid), baseRefOid: String(live.baseRefOid) };
}

export function decisionCapable(api = core): boolean {
  return matchedCapable(api) && Bun.semver.satisfies(api.CORE_CONTRACT, ">=4.3.0 <5.0.0");
}

export function filedDecisionHead(task: Task): string | undefined {
  const head = task.refs.commit;
  return task.sdlc?.pr && head && /^[a-f0-9]{40}$/.test(head)
    && ["changes_requested", "in_review", "in_progress"].includes(task.state) ? head : undefined;
}

function parse(input: unknown, safe: (text: string) => boolean) {
  const invalid = () => new PreEffectToolRefusal("Ask the person for one task, decision, public reason and private quote, then retry hub_review_decide. Only accepted needs a finding id.");
  if (!input || typeof input !== "object" || Array.isArray(input)
    || Object.keys(input).some(k => !["id", "choice", "reason", "quote", "finding"].includes(k))) throw invalid();
  const { id, choice, reason, quote, finding } = input as Record<string, unknown>;
  const q = parseAnswerInstruction(quote), r = parseAnswerInstruction(reason);
  if (!q.ok) throw new PreEffectToolRefusal("The private quote must be nonempty, free of control characters and at most 500 characters. Correct it and retry hub_review_decide.");
  if (!r.ok) throw new PreEffectToolRefusal("The public reason must be nonempty, free of control characters and at most 500 characters. Correct it and retry hub_review_decide.");
  if (!safe(r.value)) throw new PreEffectToolRefusal("The public reason failed the privacy screen. Reword it without sensitive details and retry hub_review_decide.");
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1
    || choice !== "accepted" && choice !== "redesign" && choice !== "split" && choice !== "continue" && choice !== "narrow"
    || (choice === "accepted" ? typeof finding !== "string" || !finding.trim() : finding !== undefined)
    || typeof finding === "string" && (!safe(finding) || finding.includes(q.value))) throw invalid();
  if (q.value !== choice && r.value.includes(q.value)) throw new PreEffectToolRefusal("The public reason repeats the private quote. Reword the reason and retry hub_review_decide.");
  return { id, choice, reason: r.value, quote: q.value, finding: typeof finding === "string" ? finding : undefined } as const;
}

export async function reportDecision(board: Board, by: PeerId, input: unknown, root: (task: Task) => string | undefined,
  gh: SdlcGh, safe: (text: string) => boolean): Promise<string> {
  const { id, choice, reason, quote, finding } = parse(input, safe);
  if (!decisionCapable()) throw new PreEffectToolRefusal("Reported decisions require agent-review core 4.3.0 or later in major 4. Update both tools together before retrying hub_review_decide.");
  const task = board.get(id), cwd = task && root(task);
  const repo = task?.sdlc?.repo ?? task?.refs.repo, pr = task?.sdlc?.pr, head = task && filedDecisionHead(task);
  if (!task || !repo || !pr || !head) throw new PreEffectToolRefusal("Use hub_task_list to select an open public task with its filed PR and head.");
  if (!cwd) throw new PreEffectToolRefusal("Review checkout unavailable. Restore the task owner's execution root before retrying hub_review_decide.");
  if (githubOriginRepository(cwd)?.toLowerCase() !== repo.toLowerCase())
    throw new PreEffectToolRefusal("The review checkout's origin does not identify the filed repository. Check the local Git remote before retrying hub_review_decide.");
  // Only synchronous read-only calls can prove that the decision has not been written.
  const preflight = <T>(read: () => T): T => {
    try { return read(); }
    catch (error) {
      if (error instanceof core.Refusal) {
        const detail = [error.message, error.next].join(" ");
        if (!detail.includes(quote) && safe(detail))
          throw new PreEffectToolRefusal(`AREV refused the review lookup for hub_review_decide. ${detail}`);
      }
      throw new PreEffectToolRefusal("AREV review lookup failed. Check the local checkout and ledger before retrying hub_review_decide.");
    }
  };
  const snapshot = () => {
    const value = preflight(() => core.conductorSnapshot(cwd));
    const last = value.events.findLast(e => e.type === "record" && e.record.packet.subject.pr === pr);
    return { ...value, latest: last?.type === "record" ? last : undefined };
  };
  const { project, events, revision, latest } = snapshot();
  let state = "unknown", publicHead = head;
  const changed = (cause: string, record = snapshot().latest?.id) =>
    new PreEffectToolRefusal(`${cause}. PR #${pr} ${state} head ${publicHead} record ${record ?? "none"}. Read hub_task_show for the current review and confirm the decision again.`);
  const current = () => {
    const row = board.get(id);
    if (!row || root(row) !== cwd || row.updated !== task.updated || row.history.length !== task.history.length
      || row.created !== task.created || githubOriginRepository(cwd)?.toLowerCase() !== repo.toLowerCase()) throw changed("Task or checkout changed");
  };
  const pins = async () => {
    current();
    const failed = new PreEffectToolRefusal("GitHub PR lookup failed. Check gh access and connectivity, then retry hub_review_decide.");
    const live = await liveReviewPr(gh, repo, pr, failed);
    state = live.state;
    publicHead = live.headRefOid;
    current();
    if (state !== "OPEN") throw changed("PR is no longer open");
    if (publicHead !== head) throw changed("PR head changed");
    const now = snapshot();
    if (now.revision !== revision) throw changed(now.latest?.id !== latest?.id ? "Review record changed" : "Ledger changed", now.latest?.id);
    return String(live.baseRefOid);
  };
  const base = await pins();
  if (!latest) throw changed("No current review record");
  const range = resolveReviewRange(cwd, head, base);
  const subject = latest.record.packet.subject, record = subject.head === head ? latest.id : null;
  if ("unavailable" in range) throw new PreEffectToolRefusal("Review commits or merge base unavailable locally. Fetch the PR head and base, then retry hub_review_decide.");
  if (record && range.mergeBase !== (subject.mergeBase ?? subject.base)) throw changed("Review merge base changed");
  if (!record && finding) throw changed("Latest review is for a different head");
  const hold = activeReviewStop(task);
  const priorFinding = finding && task.history.findLast(entry => entry.reviewFindings?.items.some(item => item.id === finding))?.reviewFindings;
  const control: ReviewControl | undefined = finding
    ? priorFinding && priorFinding.head === head && priorFinding.items.some(item => item.id === finding && item.disposition === "open")
      ? { authority: HOST_REVIEW_CONTROL, acceptance: { head, record: latest.id, id: finding, reason } } : undefined
    : hold ? { authority: HOST_REVIEW_CONTROL, release: hold, reported: true } : undefined;
  if (control) {
    // A refile keeps the first stop. Validate its target and the newest filing, not the first record id.
    try {
      reviewHistory(task, by, "release" in control ? "review released" : "review decision", {}, task.history.length, control, {});
    } catch (error) {
      if (error instanceof ReviewStopMismatch) throw changed("Review stop belongs to another PR or head");
      throw error;
    }
  }
  // Bind the retry to the same public operands. Neither the quote nor a hash of it leaves the database.
  const key = (actor: string, decision: string, rationale: string, item?: string) =>
    sha256Hex(JSON.stringify([actor, id, task.created, repo, pr, head, latest.id, decision, rationale, item]));
  // AREV frames apparent hub headers in public text. Derive the same key from a stored rationale.
  const instruction = key(by, choice, core.sanitize(reason), finding);
  if (board.hasReviewDecision(instruction)) throw changed("This decision is already recorded");
  const since = events.slice(events.lastIndexOf(latest) + 1);
  const prior = since.findLast(e => (e.type === "decision" || e.type === "resolve") && e.delegation?.instruction === instruction);
  const retry = prior && (prior.type === "decision" || prior.type === "resolve") ? prior.delegation : undefined;
  if (finding) {
    // A PR's finding follows the thread across heads. Only the interrupted write itself may be replayed.
    const settled = since.findLast(e => e.type === "resolve" && e.pr === pr && e.finding === finding);
    const item = latest.record.findings.find(f => f.id === finding);
    const open = item ? item.disposition === "open" : preflight(() =>
      core.coverageState(latest.record, events.filter(e => e !== prior))).open.some(skip => core.COVERAGE_PREFIX + skip.path === finding);
    if (!open || settled !== prior) throw new PreEffectToolRefusal("Select one open finding or coverage skip on the latest review and retry hub_review_decide.");
  } else if (retry && since.findLast(e => e.type === "decision" && e.pr === pr) !== prior) {
    throw changed("A newer decision superseded this stop request");
  } else if (control && !retry && since.some(e => e.type === "decision" && e.pr === pr && e.head === head && e.actor
    && e.delegation?.basis === "reported" && e.delegation.instruction === key(e.actor, e.as, e.rationale)
    && !board.hasReviewDecision(e.delegation.instruction))) {
    throw changed("AREV already recorded this stop decision. Retry the original choice and reason to complete the board write");
  }
  const settings = preflight(() => core.packetSettings(cwd, core.buildPacket(cwd, { kind: "range", base, head, pr })));
  const latched = preflight(() => core.roundSignal(events, pr, settings.stopAfter)).latched;
  if (!latched && !control && !finding && !retry) throw changed("This PR has no active review stop");
  if (await pins() !== base) throw changed("PR base changed");
  current();
  if (snapshot().revision !== revision) throw changed("Ledger changed");
  const target = { project, revision: retry?.revision ?? revision, pr, head, rationale: reason };
  const action: core.ConductorAction = choice === "accepted"
    ? { ...target, kind: "resolve", as: choice, record: latest.id, finding: finding! }
    : { ...target, kind: "decide", as: choice, ...(record ? { record } : { record: null, base: retry?.base ?? base }) };
  const ledger = !!(latched || finding || retry);
  if (ledger) {
    try {
      applyDecision(cwd, action, by, instruction);
    } catch (error) {
      if (error instanceof core.Refusal) {
        const detail = `${error.message} ${error.next}`;
        if (!detail.includes(quote) && safe(detail)) throw new Error(detail);
      }
      throw new Error("AREV could not record the decision. Check ledger access and the latest record before retrying.");
    }
  }
  const note = `Reported the person's decision for ${repo}#${pr} at ${head}: ${choice}${finding ? " " + finding : ""}`;
  try { board.recordReviewDecision(instruction, quote, task, by, ledger ? note : `${note}. Reason: ${reason}`, control); }
  catch {
    if (ledger) throw new PostEffectFailure("review-board-write-failed");
    throw new Error("Board update failed. Check the hold before retrying.");
  }
  return JSON.stringify({ task: id, repo, pr, head, record, actor: by, choice, finding, reason, ledger, released: !!control && "release" in control,
    next: "Update the spec if needed and check the review gate. This decision grants no approval." });
}

/** A transcript selects the exact snapshot. Only the most recent event can repair an
 * interrupted board commit. An ordinary task request has no such host binding. */
export function matchedDecision(board: Board, task: Task, cwd: string, input: ArevInstruction, current: () => void) {
  const grant = instructedExecution.getStore();
  const stale = () => new PreEffectToolRefusal(`The AREV instruction or its target is no longer current. Check ahub arev ${task.id} show and confirm the exact action again.`);
  const check = () => {
    const op = grant?.taskOperation;
    if (!grant?.active || op?.op !== "arev" || op.board !== board || op.input !== input
      || op.taskId !== task.id || op.revision !== task.history.length || input.id !== task.id
      || input.head !== task.refs.commit || input.pr !== (task.sdlc?.pr ?? "none")) throw stale();
    grant.current();
    current();
  };
  check();
  if (!grant || !matchedCapable()) throw stale();
  const { peer, receipt } = grant;
  const { head, base, record, revision, pr, rationale } = input;
  const { project, revision: now, events } = core.conductorSnapshot(cwd);
  const last = events.findLast(e => e.type === "record" && (pr === "none"
    ? e.record.packet.subject.pr === undefined && e.record.packet.subject.head === head
    : e.record.packet.subject.pr === pr));
  if (last?.type !== "record" || (last.record.packet.subject.head === head ? last.id : null) !== record
    // #2693: one PR record serves every card at its head, whoever it names. Without a PR it belongs to one owner.
    || record && pr === "none" && last.record.reviewer.implementer !== task.owner) throw stale();
  // The receipt itself is single-use. A fresh confirmation of the same snapshot after a lost
  // reply recovers its result. AREV also compares the actor and digest of every operand.
  const instruction = sha256Hex(JSON.stringify(["arev", project, task.id, task.created, pr, head, base, revision]));
  const previous = events.at(-1);
  const retry = previous && (previous.type === "resolve" || previous.type === "decision")
    && previous.delegation?.instruction === instruction;
  if (now !== revision && !retry) throw stale();
  const hold = activeReviewStop(task);
  let control: ReviewControl | undefined;
  const target = { project, revision, head, rationale };
  let action: core.ConductorAction;
  if (input.op === "resolve") {
    const finding = input.finding;
    const item = last.record.findings.find(f => f.id === finding);
    const open = item ? item.disposition === "open" : typeof core.coverageState === "function"
      && core.coverageState(last.record, retry ? events.slice(0, -1) : events).open.some(s => core.COVERAGE_PREFIX + s.path === finding);
    if (!open || events.slice(events.lastIndexOf(last) + 1, retry ? -1 : undefined).some(e =>
      e.type === "resolve" && (e.pr ?? "none") === pr && e.finding === finding && (pr !== "none" || e.head === head)))
      throw new PreEffectToolRefusal(`Select an open finding from ahub arev ${task.id} show. An omitted ID requires a separate authorized disposition.`);
    const prior = task.history.findLast(h => h.reviewFindings?.items.some(i => i.id === finding))?.reviewFindings;
    if (prior?.head === head && prior.items.some(i => i.id === finding && i.disposition === "open"))
      control = { authority: HOST_REVIEW_CONTROL, acceptance: { head, record: input.record, id: finding, reason: rationale } };
    action = { ...target, kind: "resolve", pr, record: input.record, finding, as: input.as };
  } else {
    const settings = core.packetSettings(cwd, core.buildPacket(cwd, { kind: "range", base, head, pr: input.pr }));
    if (!retry && !core.roundSignal(events, input.pr, settings.stopAfter).latched) throw stale();
    if (hold) control = { authority: HOST_REVIEW_CONTROL, release: hold, reported: true };
    action = { ...target, kind: "decide", pr: input.pr, as: input.as, ...(record ? { record } : { record: null, base }) };
  }
  const recorded = board.hasReviewDecision(instruction);
  if (recorded && !retry) throw stale();
  if (!recorded && control) reviewHistory(task, peer, "release" in control ? "review released" : "review decision", {}, task.history.length, control, {});
  const { status } = applyDecision(cwd, action, peer, instruction, check);
  if (!recorded) {
    try {
      board.recordReviewDecision(instruction, receipt, task, peer, "Matched AREV " + input.op + " at " + head + " (" + input.as + ")", control);
    } catch { throw new PostEffectFailure("review-board-write-failed"); }
  }
  return status;
}
