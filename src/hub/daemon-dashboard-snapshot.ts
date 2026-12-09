import type { Budget } from "./budget.ts";
import type { BudgetPeerNote } from "./budget-notes.ts";
import type { TaskState } from "./board.ts";
import type { ContextWindows } from "./context-window.ts";
import type { QuestionRow, QuestionStore } from "./questions.ts";
import type { SupervisionProposal, SupervisionReceipt, SupervisionProposals } from "./supervision-proposals.ts";
import type { PeerState } from "./envelope.ts";
import type { ScheduleEntry, ScheduleStore } from "./schedules.ts";
import type { BusEvent } from "./bus.ts";
import type { UsageRollup } from "./usage-rollup.ts";
import type { VisualSummary } from "./visual.ts";
import { type NeedsInput } from "../ui/needs.ts";
import { loadPetConfig } from "../pet/config.ts";
import { createHash } from "node:crypto";
import { scheduleViews } from "./schedules.ts";
import { type RoleIdentity } from "./events.ts";
import { type RuntimeModelStatus } from "./model-overrides.ts";
import { Board, taskHasStarted } from "./board.ts";
import { Tasks } from "./tasks.ts";
import { type Routing } from "./routing.ts";
import { Bus } from "./bus.ts";
import { type TaskAttribution } from "./attribution.ts";
import { type DashboardSession } from "./ui.ts";
import { codeGroup } from "./task-code-group.ts";
import { USER, type PeerId } from "./envelope.ts";
import { type PeerAdapter } from "./peers.ts";
import { type HeadMoveCursor } from "./snapshots.ts";
import { SourceRegistry } from "./sources.ts";
import { type HubConfig } from "./config.ts";
import type { RoadmapDrift } from "./control/scope.ts";
import type { DaemonOptions } from "./daemon.ts";
import type { AdapterDefinition } from "../adapters/registry-types.ts";

interface DaemonDashboardSnapshotScope {
  readonly accountOf: (peer: string) => string;
  readonly activeRouting: () => Routing;
  readonly allPendingRestart: () => { key: string; reason: string; }[];
  readonly benchView: () => object;
  readonly board: Board;
  readonly budget: Budget;
  readonly budgetPeerNotes: () => BudgetPeerNote[];
  readonly bus: Bus;
  readonly config: HubConfig;
  readonly CONFLICT_STATES: TaskState[];
  readonly consoleRuntime: { readonly uiSequence: number };
  readonly contexts: ContextWindows;
  readonly contextSession: (peer: PeerId) => string | undefined;
  readonly definitionOf: (peer: string) => AdapterDefinition | undefined;
  readonly holderReasons: (view: Record<string, unknown>) => { reviewerReason?: string | undefined; ownerReason?: string | undefined; plannerReason?: string | undefined; };
  readonly instanceId: string;
  readonly instructedQuestionViews: () => (Omit<QuestionRow, "instruction"> & { provenance?: string; })[];
  readonly log: (line: string) => void;
  readonly memoryProfileStatus: (person?: boolean) => { sync: ReturnType<typeof import("./memory-sync-state.ts").memorySyncView> };
  readonly memoryView: (raw: unknown) => object;
  readonly opts: DaemonOptions;
  readonly overviewSnapshot: () => ReturnType<typeof import("../ui/overview-model.ts").overviewModel>;
  readonly permissionDisplay: (id: string, peer: PeerAdapter | undefined) => string;
  readonly permissions: Map<string, { push: string; peer: string; tool?: string; createdAt: number; expiresAt: number; done: (optionId: string | undefined, surface?: "console" | "dashboard" | "terminal", reason?: "expired" | "cancelled") => boolean; }>;
  readonly privateSnapshotWindow: () => boolean;
  readonly projectId: string;
  readonly proposalView: (proposal: SupervisionProposal) => { receipt?: SupervisionReceipt | undefined; decided?: number | undefined; actor?: string | undefined; id: string; task: number; rule: "repeated_failure" | "deliverable_invalidated_check" | "declared_overlap_without_integration" | "unverified_shell_write" | "cascading_edit_after_failed_check"; version: number; revision: string; trigger: string; refs: string[]; limits: { records: number; truncated: boolean; }; action: "escalate" | "recheck" | "request_integration"; reason: "repeated_failure" | "unverified_shell_write" | "cascading_edit_after_failed_check" | "stale_check" | "unintegrated_overlap"; state: "expired" | "accepted" | "pending" | "dismissed"; created: number; };
  readonly recentConflicts: { tasks: [number, number]; peers: string[]; }[];
  readonly resultsView: (session?: DashboardSession) => { unread: Record<string, unknown>[]; moreUnread: number; canUnread: boolean; } | undefined;
  readonly retainedConfig: { key: string; reason: string; }[];
  readonly roadmapDrift: RoadmapDrift | undefined;
  readonly roadmapSnapshot: (session?: DashboardSession) => object;
  readonly rosterView: () => { peer: string; on: boolean; startMode: "tui" | "headless"; state: PeerState; queued: number; tasks: number; }[];
  readonly runtimeModelProjection: () => { runtimeModels: RuntimeModelStatus[]; runtimeModelsUnavailable?: undefined; } | { runtimeModels: RuntimeModelStatus[]; runtimeModelsUnavailable: true; };
  readonly scheduleEntries: () => ScheduleEntry[];
  readonly scheduleNow: () => number;
  readonly schedulesStore: ScheduleStore;
  readonly settingsSnapshot: (session?: DashboardSession) => { settings?: Record<string, unknown>; };
  readonly sourceRegistry: SourceRegistry;
  readonly startPlans: () => ({ via: string; peer: string; mode: "tui" | "headless"; attached: boolean; command: string; } | { why: string; peer: string; mode: "tui" | "headless"; attached: boolean; command: string; } | { peer: string; mode: "tui" | "headless"; attached: boolean; command: string; })[];
  readonly status: (includeAttentionItems: boolean, includeAttentionInput: boolean, includeDoing: boolean, includeIncomingLabels: boolean) => {
    peers: Record<string, { state: PeerState; permissionNote?: string }>;
    rooms: unknown;
    attentionInput?: NeedsInput;
    taskWip: ReturnType<Tasks["wipBreakdown"]>;
    roleInfo: unknown;
    ownerIsolation: unknown;
    ownerIsolationNotes: unknown;
  };
  readonly supervisionMode: () => "advisory" | "off" | "shadow";
  readonly supervisionProposals: SupervisionProposals;
  readonly taskPortsRuntime: { readonly questionStore: QuestionStore };
  readonly tasks: Tasks;
  readonly turns: Map<string, { capture?: boolean; id: string; start: number; tokens: number; tree?: string; head?: string | null; commit?: string | null; branches?: string; writeScope?: boolean; reflog?: HeadMoveCursor; snapshotMs?: number; private?: boolean; deliveryTask?: number; attribution: TaskAttribution; preparedRoles: RoleIdentity[] | null; writeTasks: { id: number; acceptance: number; }[]; taskEffect?: boolean; effectsPending?: number; }>;
  readonly uiEvents: { seq: number; event: BusEvent; }[];
  readonly usageRollup: UsageRollup;
  readonly visualList: (task?: number) => VisualSummary[];
  readonly windowRow: (peer: string, row: ReturnType<Budget["status"]>[string]) => object;
  readonly worktreesView: (wanted: boolean) => Record<string, unknown> | undefined;
}

export function createDaemonDashboardSnapshot(scope: DaemonDashboardSnapshotScope) {
  function uiSnapshot(after: number, input?: Record<string, unknown>, session?: DashboardSession) {
    const quota = scope.budget.status();
    const peers = [...new Set([...Object.keys(quota), ...scope.bus.knownPeers()])];
    const budgetNoteOf = new Map(scope.budgetPeerNotes().map(note => [note.peer, note] as const));
    // #264 (phase 3): turn, checking and links are additive optional fields that older pages ignore,
    // so PROTOCOL and EVENTS_SCHEMA stay unchanged. They carry ids and enums only.
    const turnView = (peer: PeerId) => {
      const turn = scope.turns.get(peer);
      if (!turn) return {};
      const task = turn.attribution.task === undefined ? undefined : scope.board.get(turn.attribution.task);
      const pii = turn.private === true || turn.attribution.pii === true || (turn.attribution.task !== undefined && (!task || scope.tasks.isPii(task)));
      return { turn: { since: turn.start, attribution: turn.attribution.attribution, ...(!pii && turn.attribution.task !== undefined ? { task: turn.attribution.task } : {}) } };
    };
    const links = [
      ...scope.tasks.overlapLinks().map((link) => ({ kind: "overlap" as const, ...link })),
      ...scope.tasks.cohortLinks().map((link) => ({ kind: "cohort" as const, ...link })),
      ...scope.recentConflicts.flatMap((conflict) => {
        const [a, b] = conflict.tasks;
        const ta = scope.board.get(a), tb = scope.board.get(b);
        return ta && tb && scope.CONFLICT_STATES.includes(ta.state) && scope.CONFLICT_STATES.includes(tb.state) ? [{ kind: "conflict" as const, tasks: conflict.tasks, peers: conflict.peers }] : [];
      }),
    ];
    const attentionStatus = scope.status(false, true, true, true);
    let pet; try { const config = loadPetConfig(scope.opts.cwd); pet = { enabled: config.enabled, character: config.character ?? "stai", blink: config.blink }; } catch { pet = { enabled: false }; }
    const peerView = Object.fromEntries(Object.entries(attentionStatus.peers).map(([id, peer]) => [id, { ...peer, ...turnView(id as PeerId) }])), boardTasks = scope.board.list();
    const reviewPrivacyKey = createHash("sha256").update(JSON.stringify([scope.config.pii?.paths ?? [], scope.config.local.deny, scope.activeRouting().signals.pii_patterns, scope.privateSnapshotWindow()])).digest("hex");
    const usageView = (open: boolean) => {
      // #683 U4: the roll-up runs only while the Agents view that shows it is open, never on a hidden view's 1 s poll.
      if (!open) return undefined;
      try {
        const caught = scope.usageRollup.catchUp(100);
        const status = scope.budget.status();
        const live = new Set(Object.entries(status).filter(([, v]) => v.paused).map(([peer]) => peer));
        const limits = scope.usageRollup.limits(undefined, { limit: 100, live });
        const total = scope.usageRollup.total();
        const daily = scope.usageRollup.daily(14);
        const taskUsage = scope.usageRollup.query({ by: "task" });
        return {
          // `behind`: the roll-up has not folded the whole log, so every figure below is a lower bound, never the whole (unknown is not 0).
          behind: !caught,
          daily,
          limits,
          total,
          tasks: taskUsage.rows.map(r => ({
            id: r.key === "unattributed" ? 0 : Number(r.key.replace(/^#/, "")),
            pii: r.pii === true,
            records: r.records,
            input: r.input,
            output: r.output,
            cacheRead: r.cacheRead,
            cacheWrite: r.cacheWrite,
            reasoning: r.reasoning,
            total: r.total,
            counted: r.counted,
            totalWithoutCache: r.totalWithoutCache,
          })),
        };
      } catch (e) {
        scope.log(`dashboard usage view failed: ${(e as Error).message}`);
        // The page keeps the last figures for `undefined` (a hidden view), so a failed read says so explicitly instead.
        return { unavailable: true };
      }
    };
    return {
      ok: true,
      projectId: scope.projectId,
      instanceId: scope.instanceId,
      attention: attentionStatus.attentionInput,
      ...scope.runtimeModelProjection(),
      rooms: attentionStatus.rooms,
      pet,
      status: { peers: peerView, pendingRestart: scope.allPendingRestart(), retainedConfig: scope.retainedConfig, taskWip: attentionStatus.taskWip, roleInfo: attentionStatus.roleInfo, ownerIsolation: attentionStatus.ownerIsolation, ownerIsolationNotes: attentionStatus.ownerIsolationNotes },
      boardCapabilities: { backlog: true },
      planningCapabilities: { enabled: true, wipPull: true, split: true },
      visuals: scope.visualList(),
      // #1144: source metadata only, including private records; never expose origins or stored text.
      sources: scope.sourceRegistry.list().map(({ id, kind, bytes, sha256, added_at }) => ({ id, kind, bytes, hashPrefix: sha256.slice(0, 12), added_at })),
      releases: scope.tasks.releaseList(USER),
      // #1483 R5: the roadmap block is the read that computes spec freshness, so it rides only the view that shows it and
      // never another view's 1 s poll. The board's Milestone filter reads the same rows here, and its placement is the
      // explicit task link only (the projection above also places a task through the issue it came from).
      // #1514: the Overview figures are computed only for the view that shows them, so no other view's 1 s poll pays for them.
      ...(input?.view === "overview" ? { overview: scope.overviewSnapshot() } : {}),
      ...(input?.view === "roadmap" ? { roadmap: { ...scope.roadmapSnapshot(session), drift: scope.roadmapDrift } } : {}),
      milestones: scope.board.milestones().map(row => ({ id: row.id, title: row.title, horizon: row.horizon, state: row.state, order: row.order })),
      milestoneOfTask: Object.fromEntries(scope.board.milestoneLinks().filter(link => link.kind === "task").map(link => [link.ref, link.milestone] as const)),
      // #335: each schedule's next run, ids and times only (a title or detail is task text). Absent when none is configured, so an older page and an unconfigured project see no change.
      ...(scope.scheduleEntries().length ? { schedules: scheduleViews(scope.scheduleEntries(), scope.schedulesStore.rows(), scope.scheduleNow(), scope.tasks.openScheduled(), scope.tasks.schedulesHeld() || scope.opts.schedulesHeld?.() === true) } : {}),
      boardLegend: Object.entries(peerView).map(([id, peer]) => ({
        peer: id, state: peer.state,
        permissionMode: "permissionNote" in peer && peer.permissionNote ? "unmanaged" : scope.permissionDisplay(id, scope.bus.peers.get(id)),
        // #784 AC3: the breakdown the status snapshot above already read (one grouped query); a peer it does not list reads as its own count.
        ...(attentionStatus.taskWip[id] ? { wip: attentionStatus.taskWip[id]!.wip, wipLimit: attentionStatus.taskWip[id]!.wipLimit, wipBreakdown: { active: attentionStatus.taskWip[id]!.active, reviewWait: attentionStatus.taskWip[id]!.reviewWait, reserved: attentionStatus.taskWip[id]!.reserved } } : { wip: scope.tasks.wip(id), wipLimit: scope.tasks.wipLimit(id) }),
        activeTasks: boardTasks.filter(task => task.owner === id && ["in_progress", "changes_requested"].includes(task.state)).map(task => task.id),
      })),
      // #1221 T2 AC5: the advisory row set for the console's existing inbox. Codes and ids only, never a title or a note;
      // a private task's proposal is not in the list at all, and `off` or `shadow` adds no field, so an older page and a
      // console that never opted in see exactly what they saw before.
      ...(scope.supervisionMode() === "advisory" ? { supervision: { mode: "advisory" as const, proposals: scope.supervisionProposals.awaiting(USER).map(scope.proposalView) } } : {}),
      tasks: boardTasks.map((task) => {
        const view = scope.tasks.publicView(task);
        // Refs and history can themselves quote private text. The dashboard needs neither.
        const reviewHead = task.refs.commit ?? task.sdlc?.head ?? task.sdlc?.localHead;
        const reviewStateKey = createHash("sha256").update(JSON.stringify([
          task.id, task.created, reviewHead ?? null, scope.tasks.isPii(task), task.signals.includes("pii"), task.signals.includes("pii_path"), task.owner, task.history.length,
          reviewPrivacyKey,
        ])).digest("hex");
        return { id: task.id, title: view.title, detail: view.detail, class: task.class, ...(task.profile ? { profile: task.profile, profileClass: task.profileClass } : {}), ...(task.role ? { role: task.role } : {}), state: task.state, owner: task.owner, planner: view.planner ?? null, reviewer: task.reviewer, ...scope.holderReasons(view), deps: view.deps ?? [], ...(task.reserved ? { reserved: task.reserved } : {}), planningRevision: task.planningRevision ?? 0, rank: task.rank ?? null, priority: task.priority ?? null, release: task.release ?? null, plannedStart: task.plannedStart ?? null, due: task.due ?? null, pinned: task.pinned === true, actualDates: view.actualDates, ...(view.codeSymbols ? { codeSymbols: view.codeSymbols } : {}), ...(() => { const group = codeGroup(task, view.codeSymbols, task.plan?.symbols, scope.tasks.publicMetadataText, scope.tasks.isPii(task)); return group ? { codeGroup: group } : {}; })(), ...(view.cancelled ? { cancelled: view.cancelled } : {}), ...(view.external ? { external: view.external } : {}), started: taskHasStarted(task), urgent: task.signals.includes("urgent"), updated: task.updated, flowRevision: task.history.length, reviewStateKey, reworkRound: task.history.filter(entry => entry.event === "changes_requested").length, checking: scope.tasks.isChecking(task.id), ...(view.lifecycle ? { lifecycle: view.lifecycle } : {}), ...(() => { const deliverables = scope.tasks.deliverableBadge(task); return deliverables ? { deliverables } : {}; })() };
      }),
      links: links.filter(link => link.tasks.every(id => { const task = scope.board.get(id); return task && !scope.tasks.isPii(task); })),
      budget: Object.fromEntries(peers.map((id) => [id, { ...(quota[scope.accountOf(id)] ? scope.windowRow(scope.accountOf(id), quota[scope.accountOf(id)]!) : { windows: [] }), ...(budgetNoteOf.get(id) ? { note: budgetNoteOf.get(id)!.note, noteKind: budgetNoteOf.get(id)!.kind } : {}), context: scope.contexts.view(id, scope.contextSession(id), scope.bus.peers.has(id) && ["idle", "busy", "paused"].includes(scope.bus.stateOf(id))) }])),
      permissions: [...scope.permissions.values()].map(({ push }) => {
        const req = JSON.parse(push);
        // Local tool titles quote file contents and commands, including those of PII turns.
        return scope.definitionOf(req.peer)?.trust.hubSandboxed === true
          ? { id: req.id, peer: req.peer, title: "Private tool details: review with ahub tail and answer with ahub permit", terminalOnly: true,
              options: req.options.filter((o: { kind: string }) => o.kind === "reject_once").map((o: { optionId: string; kind: string }) => ({ ...o, name: "Deny" })) }
          : req;
      }),
      // #1053 T4: the open questions, for the person's surfaces (the panel and the acon inbox). A live-test dashboard never gets the text.
      questions: session?.liveTest ? [] : scope.taskPortsRuntime.questionStore.list({ state: "open" }, 64).map(row => ({ set: row.set, peer: row.peer, created: row.created, private: row.private, questions: row.questions })),
      answeredQuestions: session?.liveTest ? [] : scope.instructedQuestionViews(),
      // #1054 T6: unread results for the person's surfaces (the panel and the acon inbox), only for the Agents view the inbox and the Results section read.
      ...(input?.view === "agents" ? { results: scope.resultsView(session) } : {}),
      events: scope.uiEvents.filter((e) => e.seq > after),
      cursor: scope.consoleRuntime.uiSequence,
      memorySync: scope.memoryProfileStatus(true).sync,
      ...scope.settingsSnapshot(session),
      starts: scope.startPlans(),
      roster: scope.rosterView(),
      ...scope.benchView(),
      ...scope.memoryView(input?.memory),
      usage: usageView(input?.view === "agents"),
      worktrees: scope.worktreesView(input?.view === "agents"),
    };
  }

  return {
    uiSnapshot,
  };
}
