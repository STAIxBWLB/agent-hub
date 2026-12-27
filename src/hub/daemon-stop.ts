import type { Budget } from "./budget.ts";
import type { CodeFacts } from "./code-facts.ts";
import type { ExecutionBudget } from "./execution-budget.ts";
import type { FolderStore } from "./folder-trigger.ts";
import type { KimiUsage } from "./kimi-usage.ts";
import type { ModelOverrides } from "./model-overrides.ts";
import type { ModelRelay } from "../models/relay.ts";
import type { QuestionDesk } from "./question-desk.ts";
import type { QuotaEventFilter } from "./quota-events.ts";
import type { RoomCommands } from "../rooms/commands.ts";
import type { ScheduleStore } from "./schedules.ts";
import type { SpecsStatusRunner } from "./specs-status-worker.ts";
import type { TerminalLaunches } from "./terminal-launch.ts";
import type { VisualStore } from "./visual.ts";
import { GeneratedNoteRegistry } from "../memory/record-provenance.ts";
import { RecordCapture } from "../memory/records.ts";
import { InstructionReceipts } from "./instruction-receipt.ts";
import { ContainerRunner } from "./check-runner.ts";
import { ControlWriteTelemetry } from "./control-write-trace.ts";
import { ArevReviewer } from "./arev-review.ts";
import { type McpEndpoint } from "./mcp-endpoint.ts";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { type RoleIdentity } from "./events.ts";
import { PiToolReceipts } from "../pi/tool-receipts.ts";
import { type EgressProxy } from "../local/proxy.ts";
import { type HostShellWrapper } from "./claude-shell-wrapper.ts";
import { Board } from "./board.ts";
import { Tasks } from "./tasks.ts";
import { Bus } from "./bus.ts";
import { type TaskAttribution } from "./attribution.ts";
import { type Envelope, type PeerId } from "./envelope.ts";
import { type PeerAdapter } from "./peers.ts";
import { MemoryClient } from "../memory/client.ts";
import { removeSessions } from "./crash.ts";
import { Turns, type HeadMoveCursor } from "./snapshots.ts";
import { type CandidateStore } from "@staix/agent-mem";
import type { DaemonOptions } from "./daemon.ts";
import type { MemoryStore } from "@staix/agent-mem";
import type { ConductorHolds } from "./conductor.ts";

interface HubStore { close(): void }

interface DaemonStopScope {
  readonly arevReviewer: ArevReviewer | undefined;
  readonly arevTimer: NodeJS.Timeout | undefined;
  readonly board: Board;
  readonly boardStartupRuntime: { readonly guidanceProbeStore: { close(): void } };
  readonly boundedChecksRuntime: { runnerClosed: boolean; readonly refreshingRunner: Promise<void> | undefined };
  readonly budget: Budget;
  readonly bus: Bus;
  readonly candidates: CandidateStore | undefined;
  readonly checkpointOwnershipRefusals: Map<string, { requestId: string; reason: "quota" | "context"; current: () => boolean; cause: string; timer: ReturnType<typeof setTimeout>; }>;
  readonly checkpointWaits: Map<string, { reason: "quota" | "context"; requestId: string; session: string | undefined; valid: () => boolean; ownershipFailure?: () => string | undefined; done: (summary: string | undefined) => void; }>;
  readonly checkRunner: Pick<ContainerRunner, "available" | "start" | "result" | "consumeOutput" | "cancel" | "sweep" | "stopAll" | "markStale"> & Partial<Pick<ContainerRunner, "unknownReceipts" | "maintenanceUnavailable" | "compactTask">>;
  readonly clearMemorySyncTimers: () => void;
  readonly closeRecordFrame: (peer: PeerId) => void;
  readonly codeFacts: CodeFacts;
  readonly collectClaudeUsage: () => void;
  readonly completionStore: HubStore;
  readonly conductorHolds: ConductorHolds;
  readonly consoleRuntime: { readonly dashboard: { stop(): void } | undefined };
  readonly controlWriteTelemetry: ControlWriteTelemetry | undefined;
  readonly detecting: Set<Promise<void>>;
  readonly driftRuntime: { readonly mergeReadbackPass: Promise<void> | undefined };
  readonly egress: EgressProxy | undefined;
  readonly executionBudget: ExecutionBudget;
  readonly folderStore: FolderStore;
  readonly generatedRecordNotes: GeneratedNoteRegistry;
  readonly implementerShellStart: Promise<HostShellWrapper> | undefined;
  readonly instanceId: string;
  readonly instructionReceipts: InstructionReceipts;
  readonly intervals: NodeJS.Timeout[];
  readonly invocationRuntime: Pick<ReturnType<typeof import("./daemon-invocation.ts").createDaemonInvocation>, "checksClosed" | "specProbe" | "stopAnswers">;
  readonly invocations: HubStore;
  readonly kimiUsage: KimiUsage;
  readonly log: (line: string) => void;
  readonly manualSchedulePasses: Set<Promise<void>>;
  readonly mcpEndpoint: McpEndpoint | undefined;
  readonly memory: MemoryClient;
  readonly memoryStartup: { readonly syncRun: Promise<void> | undefined };
  readonly memoryStore: MemoryStore | undefined;
  readonly modelOverrides: ModelOverrides;
  readonly modelPreviews: { clear(): void };
  readonly modelRelays: Map<string, ModelRelay>;
  readonly opts: DaemonOptions;
  readonly orphanSweep: Promise<void>;
  readonly permissions: Map<string, { push: string; peer: string; tool?: string; createdAt: number; expiresAt: number; done: (optionId: string | undefined, surface?: "console" | "dashboard" | "terminal", reason?: "expired" | "cancelled") => boolean; }>;
  readonly piReceiptLedgers: Map<string, PiToolReceipts>;
  readonly proposalStore: HubStore;
  readonly questionDesk: QuestionDesk;
  readonly questionStore: HubStore;
  readonly quotaEvents: QuotaEventFilter;
  readonly recordFrames: Map<string, { owner: PeerAdapter; turn: NonNullable<ReturnType<(key: string) => { capture?: boolean; id: string; start: number; tokens: number; tree?: string; head?: string | null; commit?: string | null; branches?: string; writeScope?: boolean; reflog?: HeadMoveCursor; snapshotMs?: number; private?: boolean; deliveryTask?: number; attribution: TaskAttribution; preparedRoles: RoleIdentity[] | null; writeTasks: { id: number; acceptance: number; }[]; taskEffect?: boolean; effectsPending?: number; } | undefined>>; capture: RecordCapture; }>;
  readonly recordInputs: Map<string, { owner: PeerAdapter | undefined; originals: readonly Envelope[]; tainted?: true; }>;
  readonly researchPending: Map<number, { since: number; timer: ReturnType<typeof setTimeout>; }>;
  readonly roomCommands: RoomCommands;
  readonly runnerRefreshAbort: AbortController;
  readonly runningChecks: Set<() => void>;
  readonly scheduleRuntime: { readonly schedulesTimer: NodeJS.Timeout | undefined; readonly schedulesPass: Promise<void> | undefined };
  readonly schedulesStore: ScheduleStore;
  readonly server: { stop(closeActiveConnections?: boolean): void };
  readonly specsStatus: Pick<SpecsStatusRunner, "stop">;
  readonly starting: Map<string, Promise<Record<string, unknown>>>;
  readonly stopConfigWatch: () => void;
  readonly stopMergeReadbackSchedule: () => void;
  stopping: boolean;
  readonly sweepTimer: NodeJS.Timeout | undefined;
  readonly syncStop: AbortController;
  readonly tasks: Tasks;
  readonly terminalLaunches: TerminalLaunches;
  readonly terminalReads: { stop(): Promise<void> };
  readonly turnLog: Turns | undefined;
  readonly usageRollup: HubStore;
  readonly visuals: VisualStore;
  readonly webEgress: EgressProxy | undefined;
  readonly writeResearch: (taskId: number) => void;
  readonly writeStatus: () => void;
}

export function createDaemonStop(scope: DaemonStopScope) {
  let shutdown: Promise<void> | undefined;
  function stop(): Promise<void> {
    if (shutdown) return shutdown;
    scope.opts.onShutdownStart?.();
    shutdown = stopOnce().catch((error) => { shutdown = undefined; throw error; });
    return shutdown;
  }
  function closeFailed(name: string, error: unknown): void {
    // A native error message may include a path, SQL or private data.
    const code = (error as { code?: unknown } | null)?.code;
    const cause = typeof code === "string" && /^(SQLITE_(BUSY|LOCKED|IOERR|READONLY|FULL|CORRUPT|CANTOPEN|MISUSE)|EIO|EBUSY|EACCES|EPERM|ENOSPC)$/.test(code)
      ? code : "unexpected close error";
    scope.log(`${name} close failed during shutdown (${cause}). Check locks and permissions before restarting.`);
  }
  async function closeService(name: string, service: { close(): Promise<void> } | undefined): Promise<void> {
    try { await service?.close(); } catch (error) { closeFailed(name, error); }
  }
  function closeStores(...stores: (HubStore | undefined)[]): void {
    for (const store of stores) {
      if (!store) continue;
      try { store.close(); }
      catch (error) { closeFailed(store.constructor.name, error); }
    }
  }
  async function stopOnce(): Promise<void> {
    scope.stopping = true; scope.boundedChecksRuntime.runnerClosed = true;
    // A failed bounded probe drain must return before teardown/finalization. The retained DB, owned fixture handles and retryable shutdown remain available.
    await scope.tasks.stopGuidanceProbes();
    await scope.invocationRuntime.stopAnswers();
    scope.kimiUsage.stop();
    scope.controlWriteTelemetry?.stop();
    const roomsStopped = scope.roomCommands.stop().catch(() => { scope.log("room shutdown failed; inspect ahub room status after restart"); });
    scope.tasks.stopQueuePressureRechecks();
    scope.tasks.stopMemorySettlement();
    const studiesStopped = scope.tasks.stopStudies();
    const reviewCommentsStopped = scope.tasks.stopReviewComments();
    let implementerShellCleanupFailed = false;
    const implementerShellStopped = scope.implementerShellStart?.then(wrapper => wrapper.close()).catch(() => { implementerShellCleanupFailed = true; scope.log("host shell cleanup failed during shutdown"); });
    scope.terminalLaunches.clear();
    // Start cancellation immediately; a failed read cleanup must not strand the other owned peers or finalization.
    const codeFactsStopped = scope.codeFacts.close().catch(() => { scope.log("code facts cleanup failed during shutdown"); });
    const terminalReadsStopped = scope.terminalReads.stop().catch(() => { scope.log("terminal owner query cleanup failed during shutdown"); });
    scope.runnerRefreshAbort.abort();
    // A stop someone asked for is not a crash, even if it then runs past the shutdown deadline: forget the sessions now.
    try { removeSessions(scope.opts.stateDir, scope.instanceId); } catch { /* the state dir is gone */ }
    scope.invocationRuntime.checksClosed = true;
    for (const kill of scope.runningChecks) kill();
    scope.log("hub stopping");
    scope.writeStatus();
    scope.consoleRuntime.dashboard?.stop();
    scope.stopConfigWatch();
    scope.stopMergeReadbackSchedule();
    clearInterval(scope.sweepTimer);
    scope.clearMemorySyncTimers();
    clearInterval(scope.scheduleRuntime.schedulesTimer);
    scope.tasks.stopCiWatchers(); // #785 P1b: no per-head CI watcher outlives the hub
    if (scope.arevTimer) clearInterval(scope.arevTimer);
    await scope.arevReviewer?.stop(); // #2004: a run in flight ends before the board closes
    for (const i of scope.intervals) clearInterval(i);
    for (const pending of scope.checkpointWaits.values()) pending.done(undefined);
    for (const refusal of scope.checkpointOwnershipRefusals.values()) clearTimeout(refusal.timer);
    scope.checkpointOwnershipRefusals.clear();
    for (const p of scope.permissions.values()) p.done(undefined);
    scope.questionDesk.close(); // #1053: waiting calls end `pending`; every row stays open for the late path after the restart
    try {
      // A schedule or study admission may be inside its PII screen: `stopping` is set, so its fence refuses the write when the screen returns. Wait for it (bounded, the screen has
      // its own timeout) before the peers stop, the board closes and the store closes, so no admission runs against a closed database.
      if (scope.scheduleRuntime.schedulesPass || scope.manualSchedulePasses.size || scope.tasks.studiesPending() !== 0 || scope.tasks.reviewCommentsPending() !== 0) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([Promise.all([scope.scheduleRuntime.schedulesPass?.catch(() => undefined), ...scope.manualSchedulePasses, studiesStopped, reviewCommentsStopped]), new Promise<void>(resolve => { timer = setTimeout(resolve, 5_000); timer.unref?.(); })]);
        clearTimeout(timer);
      }
      await Promise.all([terminalReadsStopped, codeFactsStopped, implementerShellStopped, roomsStopped]);
      await scope.terminalLaunches.settled();
      // A peer can still be inside memory recall or its native handshake when kill arrives.
      // Drain those starts before taking the final owned-process snapshot.
      // Fence/abort the runner now, but slow container teardown must not consume the peer-stop deadline.
      const specsStatusStopped = scope.specsStatus.stop();
      const runnerStopped = Promise.allSettled([scope.checkRunner.stopAll(), scope.boundedChecksRuntime.refreshingRunner, scope.orphanSweep, scope.invocationRuntime.specProbe, specsStatusStopped]);
      await Promise.allSettled([...scope.starting.values()]);
      // A fingerprint still being detected belongs in the research records written below; its peer must still be
      // attached when it settles, so this comes before the peers stop (each detection is bounded by its probe deadline).
      await Promise.allSettled([...scope.detecting]);
      const exits = await Promise.allSettled([...scope.bus.peers.values()].map((p) => p.stop()));
      // A peer whose stop rejects must not strand the daemon (issue #56): its failure is
      // logged and shutdown finishes anyway, or the process ignores SIGTERM forever.
      for (const exit of exits) if (exit.status === "rejected") scope.log(`peer stop failed during shutdown: ${(exit.reason as Error)?.message ?? exit.reason}`);
      await runnerStopped;
      // #2369: a stopped hub leaves no live inspection; a worker that outlives terminate is named here, never hidden.
      await specsStatusStopped.catch((error: Error) => scope.log(`specs status worker stop is unconfirmed: ${error.message}`));
      await scope.driftRuntime.mergeReadbackPass;
      await Promise.all([...scope.modelRelays.values()].map(relay => closeService("Model relay", relay)));
      await closeService("Egress proxy", scope.egress);
      await closeService("Web egress proxy", scope.webEgress);
      await Promise.all([...scope.piReceiptLedgers.values()].map(ledger => closeService("Pi receipt ledger", ledger)));
      scope.collectClaudeUsage();
      scope.quotaEvents.flush();
      for (const id of [...scope.researchPending.keys()]) scope.writeResearch(id); // the peers have stopped, so their turns have ended
      closeStores(scope.budget, scope.schedulesStore, scope.folderStore, scope.conductorHolds, scope.executionBudget);
      scope.syncStop.abort(); // a sync in flight kills its git step and ends before the store closes
      await scope.memoryStartup.syncRun?.catch(() => undefined);
      for (const peer of scope.recordFrames.keys()) scope.closeRecordFrame(peer); scope.recordInputs.clear(); scope.generatedRecordNotes.clear();
      closeStores(scope.memory, scope.candidates, scope.memoryStore);
      scope.modelPreviews.clear();
      closeStores(scope.modelOverrides, scope.visuals, scope.boardStartupRuntime.guidanceProbeStore,
        scope.instructionReceipts, scope.board, scope.turnLog);
      scope.server.stop(true);
      try { await scope.mcpEndpoint?.stop(); } catch { /* the socket is gone with the directory */ }
      try { scope.bus.closeJournal(); } catch { /* the state dir is gone; the journal went with it */ }
      // Peer teardown can still settle runs and deliveries. Keep these stores through the final
      // usage and research writes and control shutdown, then release the last hub.db handles here.
      closeStores(scope.completionStore, scope.invocations, scope.questionStore, scope.proposalStore, scope.usageRollup);
    } finally {
      // State removal and the stopped notification run no matter what failed above,
      // or daemon.stopped never resolves and the daemon outlives its project.
      try {
        const current = JSON.parse(readFileSync(join(scope.opts.stateDir, "status.json"), "utf8"));
        if (current.instanceId === scope.instanceId) for (const f of ["hub.pid", "status.json", "control-token"]) rmSync(join(scope.opts.stateDir, f), { force: true });
      } catch { /* another owner or no published state: never remove it */ }
      onStop?.();
    }
    if (implementerShellCleanupFailed) throw new Error("host shell cleanup unconfirmed");
  }
  let onStop: (() => void) | undefined;

  return {
    stop,
    get onStop() { return onStop; },
    set onStop(value: typeof onStop) { onStop = value; },
  };
}
