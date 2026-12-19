import type { QuestionStore } from "./questions.ts";
import type { OrcaPaneWatch } from "./orca-state.ts";
import type { Budget } from "./budget.ts";
import { needs, type NeedsInput } from "../ui/needs.ts";
import { buildHubCheck, expectedHubLink } from "./hub-check.ts";
import { type Task, type TaskStall } from "./board.ts";
import { Bus } from "./bus.ts";
import { HUB, USER, type PeerId } from "./envelope.ts";
import { VERSION } from "../version.ts";
import { type StartMode } from "./start-mode.ts";
import type { AdapterDefinition } from "../adapters/registry-types.ts";

interface StatusScope {
  readonly bus: Bus;
  readonly permissions: Map<string, { push: string; peer: string; tool?: string; createdAt: number; expiresAt: number; done: (optionId: string | undefined, surface?: "console" | "dashboard" | "terminal", reason?: "expired" | "cancelled") => boolean; }>;
  readonly pendingPermissionDefaults: Map<string, string>;
  readonly taskPortsRuntime: { questionStore: QuestionStore };
  readonly recoveryOperationId: string | undefined;
  readonly unreadResults: () => readonly { id: string; peer: string; settledAt: number }[];
  /** Status sources without a task board have no escalation facts. */
  readonly escalationNeeds?: () => readonly { id: number }[];
  readonly paneWatch: OrcaPaneWatch;
  readonly budget: Budget;
  readonly windowRow: (peer: string, row: ReturnType<Budget["status"]>[string]) => { warnings?: readonly { window: string; at: number }[] };
  readonly server: { readonly port?: number };
  readonly definitionOf: (peer: string) => AdapterDefinition | undefined;
  readonly jcodeDetached: Map<string, { cause: string; command: string; }>;
  readonly kimiSessionMode: "tui" | "headless" | undefined;
  readonly startMode: (peer: string) => StartMode;
  readonly startCommand: (peer: string) => string;
  readonly starting: Map<string, Promise<Record<string, unknown>>>;
}

export function createDaemonStatus(scope: StatusScope) {
  return function finishStatus<T extends { peers: NonNullable<NeedsInput["peers"]> }>(view: T, taskNeeds: Pick<Task, "reviewer" | "state" | "id" | "owner">[], taskStalls: TaskStall[], pendingTaskOffers: { task: number; peer: PeerId; envelopeId: string; assignmentFlowRevision: number; pullOnly?: boolean; }[], includeAttentionItems: boolean, includeAttentionInput: boolean, peerIds: string[]) {
    const peerNeeds: Record<string, NonNullable<NeedsInput["peers"]>[string]> = Object.fromEntries(Object.entries(view.peers).map(([peer, row]) => [peer, { state: row.state, attached: row.attached, needsReview: row.needsReview, heldBy: row.heldBy }]));
    // Lazy legacy peer lists need not contain a persisted owner that is now offline.
    for (const task of taskNeeds) if (task.owner && task.owner !== USER && task.owner !== HUB && !Object.hasOwn(peerNeeds, task.owner)) {
      const state = scope.bus.stateOf(task.owner);
      peerNeeds[task.owner] = { state, attached: !!scope.bus.peers.get(task.owner) && ["idle", "busy", "paused"].includes(state) };
    }
    const attentionInput: NeedsInput = {
      approvals: [...scope.permissions].map(([id, row]) => ({ id, peer: row.peer, expiresAt: row.expiresAt, since: row.createdAt })),
      defaults: [...scope.pendingPermissionDefaults.keys()].map(peer => ({ peer })),
      // #1053 T4: an open question is a need until it settles; the model gets the set id, the asking peer and the time, never a prompt or an option.
      questions: scope.taskPortsRuntime.questionStore.list({ state: "open" }, 64).map(row => ({ set: row.set, peer: row.peer, since: row.created })),
      peers: peerNeeds,
      storageBlocked: !!scope.bus.storageError,
      recovery: scope.recoveryOperationId ? { id: scope.recoveryOperationId, running: true } : undefined,
      tasks: taskNeeds,
      escalations: scope.escalationNeeds?.(),
      results: scope.unreadResults().map(result => ({ id: result.id, peer: result.peer, since: result.settledAt })),
      panes: scope.paneWatch.blocked().map(pane => ({ peer: pane.peer, handle: pane.handle, since: pane.since })),
      facts: [...taskStalls.map(stall => ({ kind: "stall" as const, id: stall.task })), ...pendingTaskOffers.map(offer => ({ kind: "offer" as const, id: offer.task, peer: offer.peer }))],
      budget: Object.fromEntries(Object.entries(scope.budget.status()).map(([peer, row]) => [peer, row.paused
        ? { paused: { since: row.paused.since, resetsAt: row.paused.resetsAt } }
        : includeAttentionItems || includeAttentionInput ? { warnings: scope.windowRow(peer, row).warnings } : {}])),
    };
    const attention = needs(attentionInput, Date.now());
    // #1798: the one hub check, built from the finished peer rows; every surface renders this result.
    const hubCheck = buildHubCheck({ version: VERSION, controlPort: scope.server.port ?? 0, peers: peerIds.map(id => {
      const row = view.peers[id] as Record<string, any> | undefined, def = scope.definitionOf(id);
      const attached = !!scope.bus.peers.get(id) && ["idle", "busy", "paused"].includes(scope.bus.stateOf(id)) && row?.attached !== false;
      const detached = scope.jcodeDetached.get(id);
      // The expected link comes from the adapter definition and the form the peer is started in, never from the observed link: a push peer that
      // drops to pull-only must still be expected to push. Pull-only by design: a ws-pull transport (agy), and a form the definition lists in
      // attach.pullOnlyForms (the Kimi TUI). The hub keeps no launch form for any other peer, so those are expected to push.
      const form = def?.attach?.admission ? (scope.kimiSessionMode ?? scope.startMode(id)) : scope.startMode(id); // a definition with native admission keeps its pending launch form
      const expected = expectedHubLink(def, form);
      const nextStep = detached?.command ?? scope.startCommand(id);
      return { id, expected, attached, starting: scope.starting.has(id), pullOnly: row?.pullOnly === true,
        ...(typeof row?.attachEvidence === "string" ? { evidence: row.attachEvidence } : {}), detached: !!detached, queued: Number(row?.queued ?? 0), nextStep };
    }) });
    return { ...view, hubCheck, ...(includeAttentionInput ? { attentionInput } : {}), needs: { act: attention.act, watch: attention.watch, state: attention.state, ...(attention.items[0] ? { first: attention.items[0] } : {}) },
      ...(includeAttentionItems ? { attentionItems: attention.items } : {}) };
  };
}
