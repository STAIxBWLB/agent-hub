import { shellQuote } from "../../cli/terminal-recovery.ts";
import type { ExactForm } from "../instructed-exact.ts";
import { ensureMlx } from "../../models/mlx.ts";
import { SCREEN_TIMEOUT_MS, screenPii } from "../inference.ts";
import type { DaemonScope } from "./scope.ts";

export class InstructionRefusal extends Error {}

export function commandScreenRefusal(cwd: string, argv: string[]) {
  return `instruction privacy screening did not clear the command. The person runs it in a terminal:\n\n\`\`\`sh\ncd ${shellQuote(cwd)} && ahub ${argv.map(shellQuote).join(" ")}\n\`\`\`\n\nSuccess: the command reports its result in that terminal.`;
}

export function screenInputs(args: string, form: ExactForm, context?: string) {
  const inputs = [args, JSON.stringify(form.argv)];
  if (form.goal?.op === "new") inputs.push([form.goal.title, ...form.goal.milestones].join("\n"));
  if (context) inputs.push(context);
  return inputs;
}

/** Shared time bound for each public instruction input. An unavailable verdict never clears it. */
export async function clearInstructionInput(scope: DaemonScope, input: string): Promise<boolean | undefined> {
  const screen = scope.opts.piiScreen ?? ((text: string) => screenPii(text, {
    ...(scope.config.mlx.enabled === false ? {} : { device: () => ensureMlx(scope.config.mlx) }),
    onCampus: scope.onCampus, omni: scope.omni, fixedModel: () => scope.activeRouting().local.fixed_model,
  }));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const verdict = await Promise.race([
    screen(input).catch(() => undefined),
    new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), SCREEN_TIMEOUT_MS); }),
  ]).finally(() => clearTimeout(timer));
  return verdict?.label === "clear" ? true : verdict?.label === "pii" ? false : undefined;
}

/** Recheck the live session and the original instruction after screening each input. */
export async function screenInstruction(
  scope: DaemonScope, peer: string, receipt: { session: string; id: string; args: string }, screenedInputs: readonly string[],
  guarded: () => void, screenRefusal: string, receiptRefusal: string,
): Promise<void> {
  for (const input of screenedInputs) {
    const clear = await clearInstructionInput(scope, input);
    guarded();
    if (!clear) throw new InstructionRefusal(screenRefusal);
    const fresh = await scope.instructionReceipts.forPeer(peer).confirmIntent(receipt.session, Date.now());
    guarded();
    if (!fresh || fresh.id !== receipt.id || fresh.args !== receipt.args) throw new InstructionRefusal(receiptRefusal);
  }
}
