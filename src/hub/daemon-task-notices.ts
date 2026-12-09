import { type StartupTimings } from "./startup-timing.ts";
import { type ContainerRunner, type RunReceipt } from "./check-runner.ts";
import { type Board } from "./board.ts";
import { HUB } from "./envelope.ts";
import { conductorPeer } from "./conductor.ts";
import { type SupervisionFeed, holdNoticeDelivery } from "./supervision.ts";
import { type SupervisionProposals } from "./supervision-proposals.ts";
import { type Tasks } from "./tasks.ts";
import { type Bus } from "./bus.ts";
import { type Envelope, type PeerId } from "./envelope.ts";
import { type HubConfig } from "./config.ts";

interface DaemonTaskNoticesScope {
  readonly board: Board;
  readonly boundedSafe: (text: string) => boolean;
  readonly bus: Bus;
  readonly checkBindings: Map<string, Pick<RunReceipt, "task" | "owner" | "generation" | "updated" | "revision">>;
  readonly checkRunner: Pick<ContainerRunner, "available" | "start" | "result" | "consumeOutput" | "cancel" | "sweep" | "stopAll" | "markStale"> & Partial<Pick<ContainerRunner, "unknownReceipts" | "maintenanceUnavailable" | "compactTask">>;
  readonly config: HubConfig;
  readonly currentCheck: (receipt: { task: number; owner: string; updated: number | string; generation: number | string; revision?: number; }) => boolean;
  readonly log: (line: string) => void;
  readonly orphanSweep: Promise<void>;
  readonly permissions: Map<string, { push: string; peer: string; tool?: string; createdAt: number; expiresAt: number; done: (optionId: string | undefined, surface?: "console" | "dashboard" | "terminal", reason?: "expired" | "cancelled") => boolean; }>;
  relevantNotice: (peer: PeerId, env: Envelope) => boolean;
  readonly runnerClosed: boolean;
  readonly startupTimings: StartupTimings;
  readonly supervision: SupervisionFeed;
  readonly supervisionProposals: SupervisionProposals;
  readonly tasks: Tasks;
}

export function createDaemonTaskNotices(scope: DaemonTaskNoticesScope) {
  scope.relevantNotice = (peer, env) => {
    if (env.from === HUB && env.refs?.boundedCheck) {
      const run = env.refs.boundedCheck, binding = scope.checkBindings.get(run);
      let outputSafe = false;
      try {
        const value = JSON.parse(env.body) as { tail?: unknown; error?: unknown };
        outputSafe = typeof value.tail === "string" && scope.boundedSafe(value.tail)
          && (value.error === undefined || typeof value.error === "string" && scope.boundedSafe(value.error));
      } catch { /* An unknown projection never reaches a model. */ }
      if (!binding || binding.owner !== peer || !scope.currentCheck(binding) || !outputSafe) {
        scope.checkBindings.delete(run);
        void scope.orphanSweep.then(() => scope.runnerClosed ? undefined : scope.checkRunner.markStale(run)).catch(() => {});
        return false;
      }
      return true;
    }
    if (env.from !== HUB || !env.refs?.supervision) return scope.tasks.relevant(peer, env);
    if (conductorPeer(scope.config.roles) !== peer || scope.config.conductor.feed === "off") return false;
    const key = env.refs.supervisionKey ?? "";
    const approval = key.match(/:approval:([^:]+)$/)?.[1];
    if (approval) { const pending = scope.permissions.get(approval); return !!pending && pending.expiresAt > Date.now(); }
    const delivery = holdNoticeDelivery(key);
    if (delivery) return scope.bus.queueShow(delivery)?.state === "needs_review";
    if (env.refs.task && scope.config.conductor.feed === "own") { const task = scope.board.get(Number(env.refs.task)); return !!task && scope.supervision.includes(task); }
    return true;
  };
  scope.tasks.recoverIntegrations();
  scope.startupTimings.mark("task_recovery");
  // #1221 T2 AC6: a restart keeps the dedupe keys, the dispositions and an action outcome the hub never observed. A
  // pending proposal whose task moved or closed expires here, once, with nothing replayed.
  void scope.supervisionProposals.recover().catch((error: Error) => scope.log(`supervision reconcile failed: ${error.message}`));
  /** Peers told, at their first attach, what the cohorts lost in the restart held for them (issue #107). */
  const replayed = new Set<PeerId>();

  return {
    replayed,
  };
}
