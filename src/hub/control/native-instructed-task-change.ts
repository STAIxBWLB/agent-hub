import { conductorPeer } from "../conductor-peer.ts";
import { USER } from "../envelope.ts";
import type { InstructedTaskOperation } from "../instructed-exact.ts";
import { literalInstructionIds } from "../instructed-intent.ts";
import { InstructionRefusal } from "./instructed-screen.ts";
import { TaskInstructionRefusal } from "./instructed-task.ts";
import type { DaemonScope } from "./scope.ts";

export function requireNativeTaskChangeConductor(peer: string, conductor: string | null): void {
  if (conductor !== peer)
    throw new TaskInstructionRefusal("this exact task command requires the configured conductor in its own session");
}

/** A role change must never redirect a peer instruction to the console child or vice versa. */
export function checkNativeTaskInstruction(scope: DaemonScope, operation: InstructedTaskOperation | undefined, conductor: string | null, prompt: string): void {
  if (operation?.op !== "review" && operation?.op !== "assign" && operation?.op !== "unassign") return;
  if (conductorPeer(scope.config.roles) !== conductor)
    throw new InstructionRefusal("the configured conductor changed during the task instruction. Check ahub status and type a fresh instruction");
  if (operation.op !== "review") return;
  if (scope.board.get(operation.taskId)?.reviewer !== USER)
    throw new InstructionRefusal("only a task assigned to the person as reviewer can receive this verdict; run the command in a terminal");
  if (conductor && (!operation.head || !literalInstructionIds(prompt, [operation.verdict, operation.head])
    || literalInstructionIds(prompt, [operation.verdict === "approved" ? "changes_requested" : "approved"])))
    throw new InstructionRefusal("name one verdict (approved or changes_requested), the task ID and its full commit in a fresh instruction. Supply that commit with --head");
}

export function taskChangeScreenRefusal(taskId: number | undefined): string {
  return "cancellation text did not clear privacy screening. Check ahub task show " + taskId + " and type a fresh instruction";
}

export function retireRefusedNativeOperation(scope: DaemonScope, operation: InstructedTaskOperation | undefined, receipt: string, singleUse: boolean): void {
  // A rejected change must not become actionable after a hold is lifted or private work changes.
  if (!operation) return;
  const receipts = scope.instructionReceipts;
  const consumed = singleUse ? receipts.consumeExact(receipt, Date.now()) : receipts.consumeIntent(receipt, Date.now());
  if (consumed) receipts.finishExact(receipt);
}
