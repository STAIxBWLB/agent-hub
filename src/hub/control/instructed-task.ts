import { taskClaimIdentity } from "../board-types.ts";
import { conductorPeer } from "../conductor-peer.ts";
import type { Sock } from "../daemon.ts";
import { instructedExecution, instructedTaskOperation, type InstructedExecution, type InstructedTaskOperation } from "../instructed-exact.ts";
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
export function executeInstructedTask(
  scope: DaemonScope, sock: Sock, peer: string, argv: readonly string[], origin: ReturnType<typeof taskInstructionOrigin>,
  receipt: string, guarded: () => void, receiptRefusal: string,
) {
  const operation = instructedTaskOperation(argv);
  if (!operation || (!origin.conductor && !conductorPeer(scope.config.roles))) return;
  // A confirmed exact command is single-use even in intent mode. Retire it before
  // checking the target so a rejected decision cannot be retried against different work.
  if (!scope.instructionReceipts.consumeExact(receipt, Date.now())) return { ok: false, error: receiptRefusal };
  try {
    const output = dispatch(scope, sock, peer, operation, origin, receipt, () => {
      guarded();
      if (!scope.instructionReceipts.exactCurrent(receipt, Date.now())) throw new TaskInstructionRefusal(receiptRefusal);
    });
    return { ok: true, exitCode: 0, output };
  } finally { scope.instructionReceipts.finishExact(receipt); }
}

function dispatch(
  scope: DaemonScope, sock: Sock, peer: string, operation: InstructedTaskOperation,
  origin: ReturnType<typeof taskInstructionOrigin>, receipt: string, guard: () => void,
): string {
  const { taskId, slot, verdict } = operation;
  const changed = () => new TaskInstructionRefusal("the task or its project changed or is unavailable. Inspect the task in a terminal and type a fresh instruction");
  const authority = () => {
    if (origin.conductor !== peer || conductorPeer(scope.config.roles) !== peer)
      throw new TaskInstructionRefusal("this exact task command requires the configured conductor in its own session");
    if (scope.board !== origin.board || scope.projectId !== origin.project || scope.opts.cwd !== origin.root) throw changed();
  };
  guard();
  authority();
  if (origin.revision !== scope.board.statusRevision()) throw changed();
  const read = () => {
    const row = scope.board.get(taskId);
    if (!row || row.owner === peer || row.signals.includes("pii") || row.signals.includes("pii_path") || scope.tasks.isPii(row)
      || slot > (row.plan?.claims?.length ?? 0)) throw changed();
    return row;
  };
  const task = read(), revision = task.history.length, identity = taskClaimIdentity(task, slot);
  let admitted: () => void;
  try { admitted = scope.admitOperational(sock, "task claim", receipt); }
  catch { throw new TaskInstructionRefusal("conductor authority or the audit log is unavailable. Check hub status and type a fresh instruction"); }
  const binding: InstructedExecution = {
    peer, receipt, taskId, active: true, taskOperation: { ...operation, revision, board: origin.board },
    current() {
      guard();
      admitted();
      authority();
      const row = read();
      if (row.created !== task.created || row.history.length !== revision || row.refs.commit !== task.refs.commit
        || taskClaimIdentity(row, slot).claimRevision !== identity.claimRevision) throw changed();
    },
  };
  try {
    instructedExecution.run(binding, () => scope.tasks.recordClaimVerdict(peer, taskId, { slot, verdict }));
    return `task #${taskId}: claim ${slot} recorded as ${verdict} by ${peer} (instructed)`;
  } finally { binding.active = false; }
}
