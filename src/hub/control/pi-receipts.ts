import { isPiPeer, type PiPeer } from "../../adapters/pi.ts";
import { toolWriteUnknownReply } from "../tool-request.ts";
import type { ControlMessage, DaemonScope } from "./scope.ts";

const replacementRefusal = "Pi replacement requires an existing offline, settled owner with no live/unknown process, tools, receipts or approvals";

function approvalPending(scope: DaemonScope, peer: string): boolean {
  return [...scope.permissions.values()].some(p => p.peer === peer);
}

function effectsPending(scope: DaemonScope, peer: string): boolean {
  return !!scope.piReceiptLedgers.get(peer)?.unsettled || approvalPending(scope, peer);
}

/** The current start owns its own starting slot. The separate console operation must see it released. */
function canAbandon(scope: DaemonScope, peer: string, owner: PiPeer): boolean {
  const definition = scope.definitionOf(peer);
  return definition?.start.daemonPort === "pi-rpc" && definition.kind === peer && owner.mode === "tui" && owner.replacementReady && !approvalPending(scope, peer)
    && !scope.stopping && !scope.recoveryActive() && scope.membershipAllowed(peer)
    && scope.rosterChanging !== peer && !scope.requestedPeerStops.has(peer) && !scope.permissionChanges.has(peer)
    && !scope.piReceiptLedgers.get(peer)?.inFlight;
}

function receiptAdvice(scope: DaemonScope, peer: string, owner: PiPeer): string | undefined {
  const ledger = scope.piReceiptLedgers.get(peer);
  if (!ledger || !canAbandon(scope, peer, owner)) return;
  try {
    const { count } = ledger.previewAbandonment();
    if (count) return `Pi tool receipts include ${count} unsettled call${count === 1 ? "" : "s"}. A person can inspect them with ahub pi --abandon-receipts`;
  } catch { /* unreadable or unknown states must not lead to an unusable command */ }
}

export function piReceiptRefusal(scope: DaemonScope, peer: string, owner?: PiPeer): string | undefined {
  const refusal = owner?.terminalStartRefusal;
  if (!refusal || owner?.mode !== "tui") return refusal;
  if (owner.replacementReady && !effectsPending(scope, peer)) return refusal;
  return receiptAdvice(scope, peer, owner) ??
    "Pi source session is offline and has no verified persisted resume state. Owner exit or settlement is unverified. Inspect the original terminal and preserved history.";
}

export function checkPiReplacement(scope: DaemonScope, peer: string, owner: PiPeer | undefined, args: { sessionFile?: string; sessionId?: string; fresh?: boolean }) {
  if (scope.recoveryActive()) return { ok: false, error: "recovery is holding session replacement" } as const;
  if (!args.sessionFile || args.sessionId || args.fresh) return { ok: false, error: "Pi replacement requires --replace-session --session-file <managed-file>, without --session-id or fresh" } as const;
  if (!owner?.replacementReady) return { ok: false, error: replacementRefusal } as const;
  if (effectsPending(scope, peer)) return { ok: false, error: receiptAdvice(scope, peer, owner) ?? replacementRefusal } as const;
  return { ok: true, owner, sessionFile: args.sessionFile } as const;
}

export function settlePiTerminal(scope: DaemonScope, peer: string, owner: PiPeer) {
  owner.refreshTerminalOwner();
  if (owner.state !== "offline") return;
  if (effectsPending(scope, peer)) return { ok: false, error: "Pi has unsettled receipts or approvals; inspect prior work and settle pending effects before retrying" };
  if (!owner.settleExitedTerminal()) return { ok: false, error: "Pi TUI terminal exit or tool settlement is unverified; inspect the terminal and ahub status before retrying" };
  return { ok: true, state: "offline" };
}

export function piReceiptsMessage(scope: DaemonScope, { c, msg, reply }: ControlMessage): void {
  const refuse = (error: string) => reply({ ok: false, error });
  if (!c.authed || c.role !== "console" || c.instructed) return refuse("Only a person at the console can manage Pi receipts");
  const { peer, confirm } = msg;
  if (typeof peer !== "string" || Object.keys(msg).some(k => !["t", "peer", "rid", "confirm"].includes(k))
    || confirm !== undefined && (typeof confirm !== "string" || !/^[a-f0-9]{64}$/.test(confirm))) return refuse("Invalid Pi receipt request");
  const owner = scope.bus.peers.get(peer), ledger = scope.piReceiptLedgers.get(peer);
  if (!ledger || !isPiPeer(owner) || scope.starting.has(peer) || !canAbandon(scope, peer, owner)) {
    return refuse("Pi receipts require an offline TUI with a verified owner exit, no active tools or approvals, and no lifecycle change in progress");
  }
  // Synchronous through commit. The actor comes from console admission, never the request.
  let result: Record<string, unknown>;
  try {
    if (confirm === undefined) result = { ok: true, ...ledger.previewAbandonment(), abandoned: false };
    else {
      const sessions = ledger.abandon(confirm, "user", Date.now());
      result = { ok: true, count: sessions.reduce((n, row) => n + row.count, 0), sessions, abandoned: true };
    }
  } catch {
    return refuse("Pi receipt selection changed or storage is unavailable. Inspect the ledger and list the pending receipts again.");
  }
  if (confirm === undefined) return reply(result);
  // The audit already committed. Never turn a failed send into a storage refusal.
  try { reply(result); }
  catch {
    try { reply(toolWriteUnknownReply(msg)); }
    catch { /* A lost connection or a timeout gives the client the same unknown outcome. */ }
  }
}
