import { attestedClaude } from "./conductor-session.ts";
import { shellQuote } from "../../primitives.ts";
import { taskClaimIdentity } from "../board-types.ts";
import { conductorPeer, peerId } from "../conductor-peer.ts";
import type { Sock } from "../daemon.ts";
import { USER } from "../envelope.ts";
import { instructedExecution, type InstructedExecution, type InstructedTaskOperation } from "../instructed-exact.ts";
import { AssignmentUndeliveredError, EscalationAccountingError } from "../tasks.ts";
import { appendInstructedLabel, canCancelInstructed } from "./instructed-task-change.ts";
import { PostEffectFailure, PreEffectToolRefusal } from "../tool-refusal.ts";
import type { DaemonScope } from "./scope.ts";

export class TaskInstructionRefusal extends Error {}

/** The target is unknown until the transcript read completes. Refuse a concurrent board change
 * over that read, then use the named row's own revision through the synchronous write. */
export function taskInstructionOrigin(scope: DaemonScope) {
  const conductor = conductorPeer(scope.config.roles);
  return { conductor, project: scope.projectId, root: scope.opts.cwd, stateDir: scope.opts.stateDir, board: scope.board,
    revision: conductor ? scope.board.statusRevision?.() : undefined };
}

/** A delegated task runs directly as the verified peer. It never enters the console child. */
export async function executeInstructedTask(
  scope: DaemonScope, sock: Sock, peer: string, operation: InstructedTaskOperation, origin: ReturnType<typeof taskInstructionOrigin>,
  receipt: string, guarded: () => void, receiptRefusal: string, singleUse: boolean,
) {
  if (!singleUse && operation.op !== "assign") return;
  const conductor = conductorPeer(scope.config.roles);
  // The verified person's existing assignment path uses the installed CLI in other sessions.
  if ((operation.op === "assign" || operation.op === "unassign") && conductor === origin.conductor && peer !== conductor) return;
  if (operation.op === "claim_verdict" && !origin.conductor && !conductor) return;
  if (!singleUse && operation.op === "assign" && operation.role === "planner")
    throw new TaskInstructionRefusal("type an exact task assign command to name a planner");
  // Exact commands and delegated review verdicts require an unused receipt. Retire it before
  // checking the target so a rejected decision cannot be retried against different work.
  const receipts = scope.instructionReceipts;
  if (!(singleUse ? receipts.consumeExact(receipt, Date.now()) : receipts.consumeIntent(receipt, Date.now())))
    return { ok: false, error: receiptRefusal };
  try {
    const output = await dispatch(scope, sock, peer, operation, origin, receipt, () => {
      guarded();
      if (receipts !== scope.instructionReceipts || !receipts.exactCurrent(receipt, Date.now())) throw new TaskInstructionRefusal(receiptRefusal);
    });
    return { ok: true, exitCode: 0, output };
  } catch (error) {
    if (error instanceof AssignmentUndeliveredError || error instanceof EscalationAccountingError) {
      const { id, owner, state } = error.task;
      const delivery = error instanceof AssignmentUndeliveredError;
      const causes: string[] = [];
      if (delivery) causes.push("delivery is not confirmed");
      if (!delivery || error.escalationAccountingIncomplete) causes.push("escalation accounting is incomplete");
      const queue = delivery && owner ? ` and ahub queue list --peer ${owner}` : "";
      return { ok: false, error: `task #${id}: the move is saved (${state}, owner ${owner ?? "none"}), but ${causes.join(" and ")}. Check ahub task show ${id}${queue} before issuing another instruction` };
    }
    if (operation.op === "arev" && error instanceof PostEffectFailure && error.cause === "review-board-write-failed")
      throw new TaskInstructionRefusal(error.message);
    if (error instanceof PreEffectToolRefusal)
      throw new TaskInstructionRefusal(scope.tasks.publicMetadataText(error.message) ? error.message
        : `task change refused before writing. Check ahub task show ${operation.taskId} before issuing a fresh instruction`);
    throw error;
  } finally { receipts.finishExact(receipt); }
}

async function dispatch(
  scope: DaemonScope, sock: Sock, peer: string, operation: InstructedTaskOperation,
  origin: ReturnType<typeof taskInstructionOrigin>, receipt: string, guard: () => void,
): Promise<string> {
  const { taskId } = operation;
  const claim = operation.op === "claim_verdict" ? operation : undefined;
  const changed = () => new TaskInstructionRefusal("the task or its project changed or is unavailable. Inspect the task in a terminal and type a fresh instruction");
  const authority = () => {
    if (origin.conductor !== peer || conductorPeer(scope.config.roles) !== peer)
      throw new TaskInstructionRefusal(operation.op === "escalate"
        ? `Only the configured conductor can escalate in its own session. The person can run cd ${shellQuote(scope.opts.cwd)} && ahub task escalate ${taskId} in a terminal.`
        : "this task command requires the configured conductor in its own session");
    if ((operation.op === "assign" || operation.op === "escalate") && !scope.may(peer, "assign"))
      throw new TaskInstructionRefusal(`${peer} lacks the assign capability in this project. Check ahub task show ${taskId} in a terminal before issuing a new instruction or assigning it there`);
    if (scope.board !== origin.board || scope.projectId !== origin.project || scope.opts.cwd !== origin.root || scope.opts.stateDir !== origin.stateDir) throw changed();
  };
  guard();
  authority();
  if (origin.revision !== scope.board.statusRevision()) throw changed();
  const read = () => {
    const row = scope.board.get(taskId);
    if (!row || row.signals.includes("pii") || row.signals.includes("pii_path") || scope.tasks.isPii(row)
      || claim && (row.owner === peer || claim.slot > (row.plan?.claims?.length ?? 0))) throw changed();
    if ((operation.op === "cancel" || operation.op === "label") && (!row.owner || row.owner === peer || scope.bus.storageError)) throw changed();
    if (operation.op === "arev" && (!scope.arevReviewer || scope.bus.storageError || scope.reviewObserverInput(peer)
      || scope.reviewObserverHeld(peer) || scope.childToolAuthority.getStore() || scope.definitionOf(peer)?.transport !== "claude-channel"
      || !sock.data.claudeSessionId || attestedClaude(scope, peer, scope.bus.peers.get(peer), sock.data.claudeSessionId) !== sock.data.claudeSessionId))
      throw new TaskInstructionRefusal("AREV requires a public attested Claude conductor session. Check ahub status and confirm again in that session.");
    if (operation.op === "review" && (row.state !== "in_review" || row.reviewer !== USER || !row.owner || row.owner === peer
      || row.owner === USER || !operation.head || row.refs.commit !== operation.head || scope.bus.storageError))
      throw new TaskInstructionRefusal("review requires another peer's task assigned to the person for review at its filed commit. Check ahub task show " + taskId);
    if (operation.op === "cancel" && !canCancelInstructed(scope, row, peer))
      throw new TaskInstructionRefusal("cancellation requires unheld work without execution evidence or a PR. Check ahub task show " + taskId + " and ahub budget");
    if (operation.op === "label" && (row.state !== "approved" || !scope.config.research.enabled))
      throw new TaskInstructionRefusal("a label requires an approved task and enabled research records. Check ahub task show " + taskId);
    return row;
  };
  const task = read(), revision = task.history.length, identity = claim && taskClaimIdentity(task, claim.slot);
  if ("expected" in operation && operation.expected !== undefined && operation.expected !== revision) throw changed();
  const command = operation.op === "arev" ? "arev " + operation.input.op : operation.op === "review" ? "review" : claim ? "task claim" : "task " + operation.op;
  let admitted: () => void;
  try { admitted = scope.admitOperational(sock, command, receipt); }
  catch { throw new TaskInstructionRefusal("conductor authority or the audit log is unavailable. Check hub status and type a fresh instruction"); }
  const binding: InstructedExecution = {
    peer, receipt, taskId, active: true, taskOperation: { ...operation, revision, board: origin.board },
    current() {
      guard();
      admitted();
      authority();
      const row = read();
      if (row.created !== task.created || row.owner !== task.owner || row.history.length !== revision || row.refs.commit !== task.refs.commit
        || claim && identity && taskClaimIdentity(row, claim.slot).claimRevision !== identity.claimRevision) throw changed();
    },
  };
  try {
    return await instructedExecution.run(binding, async () => {
      if (operation.op === "arev") {
        binding.current();
        const result = await scope.arevReviewer!.command(operation.input, scope.board, binding.current, scope.tasks.publicMetadataText);
        return JSON.stringify(result);
      }
      if (operation.op === "review") {
        await scope.tasks.review(peer, taskId, operation.verdict, undefined, undefined, operation.head);
        return `task #${taskId}: ${operation.verdict} at ${operation.head} by ${peer} (instructed)`;
      }
      if (operation.op === "claim_verdict") {
        const { slot, verdict } = operation;
        scope.tasks.recordClaimVerdict(peer, taskId, { slot, verdict });
        return `task #${taskId}: claim ${slot} recorded as ${verdict} by ${peer} (instructed)`;
      }
      if (operation.op === "cancel") {
        await scope.tasks.cancel(taskId, peer, { reason: operation.reason, supersededBy: operation.supersededBy, expectedFlowRevision: revision });
        return `task #${taskId}: cancelled by ${peer} (instructed)`;
      }
      if (operation.op === "label") {
        if (!appendInstructedLabel(scope, task))
          throw new TaskInstructionRefusal("no matching public approval record for this task. Check ahub research export before issuing a fresh instruction");
        return `task #${taskId}: labelled ${operation.label} by ${peer} (instructed)`;
      }
      const result = operation.op === "assign"
        ? await scope.tasks.assignTo(taskId, peerId(operation.target, true), peer, true, operation.role, revision)
        : operation.op === "unassign"
          ? await scope.tasks.unassign(taskId, peer, true, operation.role, revision)
          : await scope.tasks.escalate(peer, taskId, undefined, undefined, true);
      return `task #${taskId}: ${command} by ${peer} (instructed), ${result.state}, owner ${result.owner ?? "none"}, reviewer ${result.reviewer ?? "none"}, planner ${result.planner ?? "none"}`;
    });
  } finally { binding.active = false; }
}
