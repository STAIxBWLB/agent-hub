import type { InstructedTaskOperation } from "../instructed-exact.ts";
import { TaskInstructionRefusal } from "./instructed-task.ts";
import type { DaemonScope } from "./scope.ts";

export function requireNativeTaskChangeConductor(peer: string, conductor: string | null): void {
  if (conductor !== peer)
    throw new TaskInstructionRefusal("this exact task command requires the configured conductor in its own session");
}

export function taskChangeScreenRefusal(taskId: number | undefined): string {
  return "cancellation text did not clear privacy screening. Check ahub task show " + taskId + " and type a fresh instruction";
}

export function retireRefusedNativeOperation(scope: DaemonScope, operation: InstructedTaskOperation | undefined, receipt: string, typedExact: boolean): void {
  // A rejected change must not become actionable after a hold is lifted or private work changes.
  if (!operation) return;
  const receipts = scope.instructionReceipts;
  const consumed = typedExact ? receipts.consumeExact(receipt, Date.now()) : receipts.consumeIntent(receipt, Date.now());
  if (consumed) receipts.finishExact(receipt);
}
