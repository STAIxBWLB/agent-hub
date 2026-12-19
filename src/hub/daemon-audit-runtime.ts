import { type HubEvent } from "./events.ts";
import { drainCliAudits } from "../cli/identity-audit.ts";
import { type TaskAttribution } from "./attribution.ts";
import { type PeerId } from "./envelope.ts";
import { eventTurnId, type OpenHubTurn } from "./turn-attribution.ts";
import type { DaemonOptions } from "./daemon.ts";

interface DaemonAuditRuntimeScope {
  readonly event: (e: HubEvent) => boolean;
  readonly notify: (line: string) => void;
  readonly openTurn: (peer: PeerId) => OpenHubTurn | undefined;
  readonly opts: DaemonOptions;
  readonly taskAttribution: (peer: PeerId, inTurn: boolean) => TaskAttribution;
}

export function createDaemonAuditRuntime(scope: DaemonAuditRuntimeScope) {
  const retainedCliAudits = new Set<string>();
  // These IDs must never acknowledge a live-test delegation.
  const retainedOperations = new Set<string>();
  /**
   * The period of the sweep that drains the CLI audit outbox (the interval below runs `drainCliAuditsNow` on it). A row is attributed to the peer's task only when it is at most this many
   * periods old at the drain: an ordinary row is drained within one period, so fifteen leaves room for a slow sweep, while a row left by a stalled hub or an unreadable outbox is not matched to
   * whatever task is open when it is finally read. The bound is derived from the period, so the two cannot drift apart.
   */
  const CLI_AUDIT_RETAINED = 4096;
  const CLI_AUDIT_SWEEP_MS = 1000;
  const CLI_AUDIT_FRESH_MS = 15 * CLI_AUDIT_SWEEP_MS;
  // A drained row may follow its originating turn; only timestamp proof can associate the currently open turn.
  const withoutTurn = ({ turn: _turn, ...rest }: TaskAttribution): TaskAttribution => rest;
  function drainCliAuditsNow(): void {
    drainCliAudits(scope.opts.stateDir, audit => {
      if (audit.personOp) {
        if (retainedOperations.has(audit.id)) return;
        // A stopped daemon can drain the spool in a later reporting interval.
        const at = new Date(audit.at);
        if (!Number.isFinite(at.getTime())) return;
        const operation = { type: "person_op" as const, at: at.toISOString(), op: audit.personOp.op,
          actor: audit.personOp.actor, ...(audit.personOp.target ? { target: audit.personOp.target } : {}) };
        if (!scope.event(operation)) {
          throw new Error("person operation audit event was not retained");
        }
        retainedOperations.add(audit.id);
        if (retainedOperations.size > CLI_AUDIT_RETAINED) retainedOperations.delete(retainedOperations.values().next().value!);
        return;
      }
      if (retainedCliAudits.has(audit.id)) return;
      const delegated = audit.outcome === "delegated";
      const refused = audit.outcome !== "run" && !delegated;
      // #1278: only a fresh audit can use the board or turn at drain time.
      const fresh = Date.now() - audit.at <= CLI_AUDIT_FRESH_MS && Date.now() >= audit.at;
      const openTurn = fresh ? scope.openTurn(audit.peer) : undefined;
      const turn = eventTurnId(openTurn, openTurn, audit.at);
      // A command before this turn may match the board, never this turn's delivery or launch.
      const attribution = fresh ? withoutTurn(scope.taskAttribution(audit.peer, turn !== undefined)) : { attribution: "unattributed" as const };
      if (turn) attribution.turn = turn;
      if (!scope.event({ type: "agent_cli", peer: audit.peer, command: audit.command, refused, ...(delegated ? { delegated: true } : {}), ...(audit.instructed ? { instructed: true } : {}), ...attribution })) {
        throw new Error("CLI audit event was not retained");
      }
      retainedCliAudits.add(audit.id); // Only after the event append succeeded.
      // ponytail: 4096 live-instance acknowledgements; eviction or restart fails closed. Durable keyed receipts can extend this window.
      if (retainedCliAudits.size > CLI_AUDIT_RETAINED) retainedCliAudits.delete(retainedCliAudits.values().next().value!);
      try {
        scope.notify(refused ? `${audit.peer} refused ahub ${audit.command}` : delegated
          ? `${audit.peer} ran ahub ${audit.command} with delegated live-test console authority`
          : `${audit.peer} ran ahub ${audit.command} as ${audit.peer}`);
      } catch { /* The audit event is retained even if its advisory notice cannot be delivered. */ }
    });
  }

  return {
    drainCliAuditsNow,
    CLI_AUDIT_SWEEP_MS,
    retainedCliAudits,
  };
}
