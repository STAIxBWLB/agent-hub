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
  readonly taskAttribution: (peer: PeerId, delivery?: number | undefined) => TaskAttribution;
}

export function createDaemonAuditRuntime(scope: DaemonAuditRuntimeScope) {
  const retainedCliAudits = new Set<string>();
  /**
   * The period of the sweep that drains the CLI audit outbox (the interval below runs `drainCliAuditsNow` on it). A row is attributed to the peer's task only when it is at most this many
   * periods old at the drain: an ordinary row is drained within one period, so fifteen leaves room for a slow sweep, while a row left by a stalled hub or an unreadable outbox is not matched to
   * whatever task is open when it is finally read. The bound is derived from the period, so the two cannot drift apart.
   */
  const CLI_AUDIT_SWEEP_MS = 1000;
  const CLI_AUDIT_FRESH_MS = 15 * CLI_AUDIT_SWEEP_MS;
  // A drained row may follow its originating turn; only timestamp proof can associate the currently open turn.
  const withoutTurn = ({ turn: _turn, ...rest }: TaskAttribution): TaskAttribution => rest;
  function drainCliAuditsNow(): void {
    for (const audit of drainCliAudits(scope.opts.stateDir)) {
      const delegated = audit.outcome === "delegated";
      const refused = audit.outcome !== "run" && !delegated;
      // #1278: the audit row is written when the command runs and read here on a later sweep, so the peer's open tasks now may not be the ones then. A row older than the drain's own
      // freshness bound is `unattributed` (what is known), never matched to whatever is open at drain time; a fresh one uses the rule `turn_end` uses.
      const fresh = Date.now() - audit.at <= CLI_AUDIT_FRESH_MS && Date.now() >= audit.at;
      const attribution = fresh ? withoutTurn(scope.taskAttribution(audit.peer)) : { attribution: "unattributed" as const };
      const openTurn = fresh ? scope.openTurn(audit.peer) : undefined;
      const turn = eventTurnId(openTurn, openTurn, audit.at);
      if (turn) attribution.turn = turn;
      else if (attribution.attribution === "launch_env") {
        delete attribution.task;
        attribution.attribution = "unattributed";
      }
      if (!scope.event({ type: "agent_cli", peer: audit.peer, command: audit.command, refused, ...(delegated ? { delegated: true } : {}), ...(audit.instructed ? { instructed: true } : {}), ...attribution })) {
        throw new Error("CLI audit event was not retained");
      }
      retainedCliAudits.add(audit.id); // Only after the event append succeeded.
      // ponytail: 4096 live-instance acknowledgements; eviction or restart fails closed. Durable keyed receipts can extend this window.
      if (retainedCliAudits.size > 4096) retainedCliAudits.delete(retainedCliAudits.values().next().value!);
      try {
        scope.notify(refused ? `${audit.peer} refused ahub ${audit.command}` : delegated
          ? `${audit.peer} ran ahub ${audit.command} with delegated live-test console authority`
          : `${audit.peer} ran ahub ${audit.command} as ${audit.peer}`);
      } catch { /* The audit event is retained even if its advisory notice cannot be delivered. */ }
    }
  }

  return {
    drainCliAuditsNow,
    CLI_AUDIT_SWEEP_MS,
    retainedCliAudits,
  };
}
