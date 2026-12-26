import { type MemorySymbolNodes } from "./memory-symbols.ts";
import { CodeFacts, type CodeFactResult, type CodeSymbol } from "./code-facts.ts";
import { join } from "node:path";
import { ExecutionBudget } from "./execution-budget.ts";
import { type AcpPeer } from "../adapters/acp.ts";
import { ModelOverrides, ModelOverrideLatches } from "./model-overrides.ts";
import { type Board } from "./board.ts";
import { HUB } from "./envelope.ts";
import { type InvocationLedger, type InvocationOutcome, type InvocationRow } from "./invocations.ts";
import { conductorPeer } from "./conductor.ts";
import { SupervisionFeed } from "./supervision.ts";
import { type Tasks } from "./tasks.ts";
import { type Bus } from "./bus.ts";
import { newEnvelope } from "./envelope.ts";
import { type PeerAdapter } from "./peers.ts";
import { type HubConfig } from "./config.ts";
import type { DaemonOptions } from "./daemon.ts";
import type { InstanceConfig } from "./instances.ts";
import type { ConductorHolds } from "./conductor.ts";

interface DaemonTaskStateScope {
  readonly leanMemory: boolean;
  readonly leanEvidence: import("./lean-evidence.ts").LeanObserver;
  readonly board: Board;
  readonly budgetFeedSeen: Map<string, string>;
  readonly bus: Bus;
  readonly conductorHolds: ConductorHolds;
  readonly config: HubConfig;
  readonly declarations: Readonly<Record<string, InstanceConfig>>;
  readonly finishInvocation: (row: InvocationRow, outcome: InvocationOutcome, input?: { body?: string; reason?: string; quarantine?: true; }) => void;
  readonly invocations: InvocationLedger;
  readonly opts: DaemonOptions;
  policyRoles: Record<string, string[]>;
  readonly recoveryActive: () => boolean;
  readonly settlePlanner: () => void;
  readonly startupCleanup: (() => void | Promise<void>)[];
  readonly stopping: boolean;
  readonly tasks: Tasks;
}

export function createDaemonTaskState(scope: DaemonTaskStateScope) {
  scope.startupCleanup.push(() => scope.invocations.close());
  scope.bus.canRetryInvocation = id => scope.invocations.get(id)?.class === "read" && !scope.invocations.relay(id);
  scope.bus.onInvocationUncertain = id => { const row = scope.invocations.get(id); if (row && (row.class !== "read" || scope.invocations.relay(id))) scope.finishInvocation(row, "needs_review", { reason: "delivery outcome is uncertain; check it by hand" }); };
  const codeFacts = new CodeFacts({ leanMemory: scope.leanMemory, evidence: scope.leanMemory ? scope.leanEvidence : undefined });
  const reviewSymbols = new Map<string, CodeFactResult<CodeSymbol[]>>();
  const memorySymbols = new Map<string, MemorySymbolNodes>();
  scope.startupCleanup.push(() => scope.board.close());
  const modelOverrides = new ModelOverrides(join(scope.opts.stateDir, "hub.db"));
  const modelLatches = new ModelOverrideLatches(modelOverrides);
  const modelManagedOwners = new WeakSet<PeerAdapter>();
  const modelAcpOwners = new WeakMap<PeerAdapter, AcpPeer>();
  const modelLaunchModels = new WeakMap<PeerAdapter, string>();
  scope.startupCleanup.push(() => modelOverrides.close());
  scope.startupCleanup.push(() => codeFacts.close());
  const supervision = new SupervisionFeed({
    conductor: () => conductorPeer(scope.config.roles) ?? undefined,
    scope: () => scope.config.conductor?.feed ?? "own",
    tasks: () => scope.board.list(), publicTitle: (task) => scope.tasks.publicTitle(task), isPrivate: (task) => scope.tasks.isPii(task),
    approvalAgeMs: () => (scope.config.conductor?.approval_wait_s ?? 30) * 1000,
    readRound: (peer) => scope.conductorHolds.readRound(peer), writeRound: (peer, signature) => scope.conductorHolds.writeRound(peer, signature),
    revision: () => scope.board.statusRevision(), task: (id) => scope.board.get(id), // #1738: the 1 s tick and every task change check the round
    emit: (notice) => {
      if (scope.stopping || scope.recoveryActive()) return false;
      return scope.bus.publish(newEnvelope(HUB, notice.body, { to: [notice.peer], kind: notice.kind, priority: notice.priority,
        refs: { supervision: true, supervisionKey: notice.key, ...(notice.task === undefined ? {} : { task: String(notice.task) }) } })).includes(notice.peer);
    },
  });
  const refreshConductorPolicy = () => {
    if (scope.opts.config) return; // explicit embedding/test configuration remains its authority
    const before = conductorPeer(scope.config.roles);
    const policy = { roles: scope.policyRoles, planner: scope.config.planner, conductor: scope.config.conductor };
    scope.policyRoles = structuredClone(policy.roles);
    scope.config.planner = policy.planner;
    scope.config.conductor = policy.conductor;
    scope.settlePlanner();
    const after = conductorPeer(scope.config.roles);
    if (before && (before !== after || scope.config.conductor.feed === "off")) { scope.bus.revokeSupervision(before); supervision.resetPending(before); scope.budgetFeedSeen.clear(); }
    if (scope.config.conductor.feed === "off" && after) scope.bus.revokeSupervision(after);
  };
  const executionBudget = new ExecutionBudget(join(scope.opts.stateDir, "hub.db"), scope.declarations);
  scope.startupCleanup.push(() => executionBudget.close());

  return {
    codeFacts,
    memorySymbols,
    reviewSymbols,
    executionBudget,
    supervision,
    modelOverrides,
    modelAcpOwners,
    modelManagedOwners,
    modelLaunchModels,
    modelLatches,
    refreshConductorPolicy,
  };
}
