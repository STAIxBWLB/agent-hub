import { ensureMlx } from "../../models/mlx.ts";
import { SCREEN_TIMEOUT_MS, screenPii } from "../inference.ts";
import type { DaemonScope } from "./scope.ts";

export class InstructionRefusal extends Error {}

/** Recheck the live session and the original instruction after screening each input. */
export async function screenInstruction(
  scope: DaemonScope, peer: string, receipt: { session: string; id: string; args: string }, screenedInputs: readonly string[],
  guarded: () => void, screenRefusal: string, receiptRefusal: string,
): Promise<void> {
  const screen = scope.opts.piiScreen ?? ((text: string) => screenPii(text, {
    ...(scope.config.mlx.enabled === false ? {} : { device: () => ensureMlx(scope.config.mlx) }),
    onCampus: scope.onCampus, omni: scope.omni, fixedModel: () => scope.activeRouting().local.fixed_model,
  }));
  for (const input of screenedInputs) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const verdict = await Promise.race([
      screen(input).catch(() => undefined),
      new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), SCREEN_TIMEOUT_MS); }),
    ]).finally(() => clearTimeout(timer));
    guarded();
    if (verdict?.label !== "clear") throw new InstructionRefusal(screenRefusal);
    const fresh = await scope.instructionReceipts.forPeer(peer).confirmIntent(receipt.session, Date.now());
    guarded();
    if (!fresh || fresh.id !== receipt.id || fresh.args !== receipt.args) throw new InstructionRefusal(receiptRefusal);
  }
}
