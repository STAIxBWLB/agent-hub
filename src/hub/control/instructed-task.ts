import { taskClaimIdentity } from "../board-types.ts";
import { conductorPeer, peerId } from "../conductor-peer.ts";
import type { Sock } from "../daemon.ts";
import { instructedExecution, instructedTaskOperation, type InstructedExecution, type InstructedTaskOperation } from "../instructed-exact.ts";
import { PreEffectToolRefusal } from "../tool-refusal.ts";
import type { DaemonScope } from "./scope.ts";

export class TaskInstructionRefusal extends Error {}

/** The target is unknown until the transcript read completes. Refuse a concurrent board change
 * over that read, then use the named row's own revision through the synchronous write. */
export function taskInstructionOrigin(scope: DaemonScope) {
  const conductor = conductorPeer(scope.config.roles);
  return { conductor, project: scope.projectId, root: scope.opts.cwd, board: scope.board,
    revision: conductor ? scope.board.statusRevision?.() : undefined };
}

/** A delegated task runs directly as the verified peer. It never enters the console child. */
export async function executeInstructedTask(
  scope: DaemonScope, sock: Sock, peer: string, argv: readonly string[], origin: ReturnType<typeof taskInstructionOrigin>,
  receipt: string, guarded: () => void, receiptRefusal: string, typedExact: boolean,
) {
  const operation = instructedTaskOperation(argv);
  if (!operation || (!typedExact && operation.op !== "assign")) return;
  // No-conductor projects keep the installed CLI for pre-existing forms. Never fall back for escalation.
  if (!origin.conductor && !conductorPeer(scope.config.roles) && operation.op !== "escalate") return;
  if (!typedExact && operation.op === "assign" && operation.role === "planner")
    throw new TaskInstructionRefusal("type an exact task assign command to name a planner");
  // A confirmed exact command is single-use even in intent mode. Retire it before
  // checking the target so a rejected decision cannot be retried against different work.
  const receipts = scope.instructionReceipts;
  if (!(typedExact ? receipts.consumeExact(receipt, Date.now()) : receipts.consumeIntent(receipt, Date.now())))
    return { ok: false, error: receiptRefusal };
  try {
    const output = await dispatch(scope, sock, peer, operation, origin, receipt, () => {
      guarded();
      if (receipts !== scope.instructionReceipts || !receipts.exactCurrent(receipt, Date.now())) throw new TaskInstructionRefusal(receiptRefusal);
    });
    return { ok: true, exitCode: 0, output };
  } catch (error) {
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
      throw new TaskInstructionRefusal("this task command requires the configured conductor in its own session");
    if ((operation.op === "assign" || operation.op === "escalate") && !scope.may(peer, "assign"))
      throw new TaskInstructionRefusal("this task command requires the assign capability");
    if (scope.board !== origin.board || scope.projectId !== origin.project || scope.opts.cwd !== origin.root) throw changed();
  };
  guard();
  authority();
  if (origin.revision !== scope.board.statusRevision()) throw changed();
  const read = () => {
    const row = scope.board.get(taskId);
    if (!row || row.signals.includes("pii") || row.signals.includes("pii_path") || scope.tasks.isPii(row)
      || claim && (row.owner === peer || claim.slot > (row.plan?.claims?.length ?? 0))) throw changed();
    return row;
  };
  const task = read(), revision = task.history.length, identity = claim && taskClaimIdentity(task, claim.slot);
  if ("expected" in operation && operation.expected !== undefined && operation.expected !== revision) throw changed();
  const command = claim ? "task claim" : "task " + operation.op;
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
      if (row.created !== task.created || row.history.length !== revision || row.refs.commit !== task.refs.commit
        || claim && identity && taskClaimIdentity(row, claim.slot).claimRevision !== identity.claimRevision) throw changed();
    },
  };
  try {
    return await instructedExecution.run(binding, async () => {
      if (operation.op === "claim_verdict") {
        const { slot, verdict } = operation;
        scope.tasks.recordClaimVerdict(peer, taskId, { slot, verdict });
        return `task #${taskId}: claim ${slot} recorded as ${verdict} by ${peer} (instructed)`;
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
