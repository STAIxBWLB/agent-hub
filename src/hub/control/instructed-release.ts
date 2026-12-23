import { conductorPeer } from "../conductor-peer.ts";
import type { Sock } from "../daemon.ts";
import { instructedExecution, type ExactForm, type InstructedExecution, type ReleaseInstruction } from "../instructed-exact.ts";
import type { Release } from "../planning.ts";
import { PreEffectToolRefusal } from "../tool-refusal.ts";
import { InstructionRefusal } from "./instructed-screen.ts";
import type { taskInstructionOrigin } from "./instructed-task.ts";
import type { DaemonScope } from "./scope.ts";

export function publicReleaseRow(scope: DaemonScope, release: Release) {
  const shown = scope.tasks.publicRelease(release);
  return { id: shown.id, name: scope.publicReadValue(shown.name), goal: scope.publicReadValue(shown.goal), order: shown.order, state: shown.state,
    plannedStart: shown.plannedStart, cut: shown.cut, ship: shown.ship, activatedAt: shown.activatedAt, frozenAt: shown.frozenAt,
    shippedAt: shown.shippedAt, created: shown.created, updated: shown.updated, revision: shown.revision,
    public: true, complete: false, withheld: ["train", "tasks", "afterCut", "afterCutUnknown", "planner"] };
}

// Only the daemon constructs this binding. Never forward a release write to the console child.
export function bindRelease(scope: DaemonScope, sock: Sock, peer: string, origin: ReturnType<typeof taskInstructionOrigin>,
  receipt: { args: string; id: string }, typedExact: boolean, argv: string[] | undefined, form: ExactForm | undefined) {
  if (argv?.[0] !== "release" && !/^\s*run\s+release(?:\s|$)/u.test(receipt.args)) return;
  const operation = typedExact ? form?.release : undefined;
  if (!operation) throw new InstructionRefusal("Invalid board release instruction. Check ahub release --help for exact names, revisions and dates. For a public list use ahub release list.");
  return {
    screenRefusal: "Release text did not clear privacy screening. Review it in a terminal.",
    refuse() {
      if (!scope.instructionReceipts.consumeExact(receipt.id, Date.now())) return;
      scope.instructionReceipts.finishExact(receipt.id);
      scope.event({ type: "agent_cli", peer, command: "release " + operation.op, refused: true, instructed: true, instructionReceipt: receipt.id });
    },
    execute: (guarded: () => void) => executeInstructedRelease(scope, sock, peer, operation, origin, receipt.id, guarded),
  };
}

async function executeInstructedRelease(scope: DaemonScope, sock: Sock, peer: string, operation: ReleaseInstruction,
  origin: ReturnType<typeof taskInstructionOrigin>, receipt: string, guarded: () => void) {
  const receipts = scope.instructionReceipts, command = "release " + operation.op;
  const refused = "Release instruction unavailable. Check ahub release list and type a fresh exact instruction in the configured conductor session.";
  if (!receipts.consumeExact(receipt, Date.now())) return { ok: false, error: refused };
  let admitted: (() => void) | undefined, binding: InstructedExecution | undefined;
  const current = () => {
    guarded();
    admitted?.();
    if (origin.board !== scope.board || origin.project !== scope.projectId || origin.root !== scope.opts.cwd || origin.stateDir !== scope.opts.stateDir
      || scope.reviewObserverInput(peer) || origin.conductor !== peer || conductorPeer(scope.config.roles) !== peer || sock.data.externalOwner || sock.data.toolsOwner
      || scope.instructionReceipts !== receipts || !receipts.exactCurrent(receipt, Date.now())) throw new PreEffectToolRefusal("Release instruction expired or authority changed. Check ahub release list and type a fresh instruction.");
  };
  try {
    current();
    admitted = scope.admitOperational(sock, command, receipt);
    const row = operation.op === "new" ? undefined : scope.board.releases().find(r => r.name === operation.name);
    if (operation.op === "new" ? !scope.tasks.publicMetadataText(operation.name) || !scope.tasks.publicMetadataText(operation.input.goal)
      : !row || !scope.tasks.publicMetadataText(row.name) || !scope.tasks.publicMetadataText(row.goal))
      throw new PreEffectToolRefusal("Release unavailable. Check ahub release list or ask the person to review the plan in a terminal.");
    const input = operation.op === "new" ? operation.input : { id: row!.id, revision: operation.revision, ...operation.fields };
    binding = { active: true, peer, receipt, current, releaseInput: input };
    const output = await instructedExecution.run(binding, () => scope.taskOp(peer, "goal" in input ? "release_new" : "release_change", input));
    current();
    return { ok: true, exitCode: 0, output: output + "\n" };
  } catch (error) {
    if (!admitted) scope.event({ type: "agent_cli", peer, command, refused: true, instructed: true, instructionReceipt: receipt });
    if (!admitted) return { ok: false, error: refused };
    const safe = error instanceof PreEffectToolRefusal && scope.tasks.publicMetadataText(error.message);
    return { ok: false, error: safe ? error.message : "Release operation could not be confirmed. Check ahub release list before issuing another instruction." };
  } finally {
    if (binding) binding.active = false;
    receipts.finishExact(receipt);
  }
}
