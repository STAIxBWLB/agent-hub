import { MERGE_READBACK_INTERVAL_MS } from "./sdlc-merge.ts";
import { COMPAT, configuredCommands, hubPinnedVerified, isCompatId, type CompatId, type CompatPolicy } from "../adapters/compat.ts";
import { agentVersionsAsync } from "../cli/agents.ts";
import { agentOwnership, driftedAgents, driftSyncCause, driftSyncLogLine, noticeDrift, unsettledClis, withCurrentTrust, type DriftedAgent } from "./agent-drift.ts";
import { type Board } from "./board.ts";
import { HUB } from "./envelope.ts";
import { conductorPeer } from "./conductor.ts";
import { type Tasks } from "./tasks.ts";
import { type Bus } from "./bus.ts";
import { newEnvelope, sanitize } from "./envelope.ts";
import { launcherOf, orcaExecutable } from "../cli/terminal-recovery.ts";
import { OrcaPaneWatch, orcaAgentRunner } from "./orca-state.ts";
import { type HubConfig } from "./config.ts";
import type { DaemonOptions } from "./daemon.ts";

interface DaemonDriftRuntimeScope {
  readonly controlWriteTelemetry?: import("./control-write-trace.ts").ControlWriteTelemetry;
  readonly board: Board;
  readonly bus: Bus;
  readonly config: HubConfig;
  readonly instanceId: string;
  readonly log: (line: string) => void;
  readonly opts: DaemonOptions;
  readonly plannerPeers: () => string[];
  readonly queueRoadmapNotices: (id?: number) => void;
  readonly ready: boolean;
  readonly recoveryActive: () => boolean;
  readonly startupCleanup: (() => void | Promise<void>)[];
  readonly stopping: boolean;
  readonly tasks: Tasks;
  readonly writeStatus: () => void;
}

export function createDaemonDriftRuntime(scope: DaemonDriftRuntimeScope) {
  // #843 AC3: local agent CLI drift. One probe path (`agentVersionsAsync`, the one `ahub agents` shares), no network, no install.
  let agentDrift: DriftedAgent[] = [];
  let agentDriftRunning = false;
  let commandGeneration = 0;
  // Keep the private probe target off the public status and notice rows.
  const probedPins = new Map<CompatId, string>();
  // The first probe is owed until one has run: a daemon that starts in recovery skips it, and the tick runs it once the hold releases.
  let agentDriftOwed = true;
  const currentAgentDrift = () => withCurrentTrust(agentDrift, undefined, id => {
    // Installing a pin changes the selection without a config reload. A mismatch from the current pin is still drift.
    const executable = probedPins.get(id);
    return executable ? configuredCommands(scope.config)[id]?.[0] !== executable : hubPinnedVerified(id, scope.config);
  });
  // #2633: one closed log line for a failed card sync, before the probe or after it.
  const logSyncFailure = (error: unknown) => scope.log(driftSyncLogLine(driftSyncCause(error, scope.bus)));
  // #2646: the first early withdrawal of this hub start is owed until one attempt ends without a host hold, or a sweep finds the source project or cannot tell. It only decides
  // whether planner notices are held and whether the tick retries; every sweep outside the source project still withdraws before its own probe.
  let earlyWithdrawalOwed = true;
  let earlyWithdrawalInFlight: Promise<void> | undefined;
  const hostHeld = () => scope.stopping || scope.recoveryActive() || scope.bus.isRecoveryHeld || !!scope.bus.storageError;
  const causeIsHold = (error: unknown) => { const cause = driftSyncCause(error, scope.bus); return cause === "recovery" || cause === "storage"; };
  /** True while a planner must not be told about untouched drift cards: drift sweeps are on, the first early withdrawal is owed and this project is not the source project. */
  const holdUntouchedDriftNotices = () => !!scope.opts.agentDrift && earlyWithdrawalOwed && agentOwnership(scope.opts.cwd) === "other";
  /**
   * The early withdrawal. A sweep runs it before its probe (`everySweep`) and the main tick retries it only while the first one is owed, so a hold or a newer command generation never
   * strands it behind a probe that has not returned, and a retry starts no second probe. One attempt runs at a time and every caller gets that attempt's promise, so a sweep waits for
   * a withdrawal the tick started. A held or empty sync returns empty arrays, so completion is judged here, not from them: a hold before or after the await, a stale generation or a
   * hold-caused failure leaves the first one owed, while a real failed cancellation in a current, unheld attempt releases the notices (the card is announced once).
   */
  const earlyWithdrawal = (everySweep = false): Promise<void> => {
    if (earlyWithdrawalInFlight) return earlyWithdrawalInFlight;
    if (!scope.opts.agentDrift || !(earlyWithdrawalOwed || everySweep)) return Promise.resolve();
    if (agentOwnership(scope.opts.cwd) !== "other") { earlyWithdrawalOwed = false; return Promise.resolve(); }
    if (hostHeld()) return Promise.resolve();
    const generation = commandGeneration;
    const attempt = (async () => {
      let failure: { error: unknown } | undefined;
      try {
        const result = await observe(() => scope.tasks.syncAgentDriftCards([], false, new Set(), "other"));
        if (result.failure !== undefined) failure = { error: result.failure };
      } catch (error) { failure = { error }; }
      if (failure) logSyncFailure(failure.error);
      if (hostHeld() || generation !== commandGeneration || (failure && causeIsHold(failure.error))) return;
      earlyWithdrawalOwed = false;
    })().finally(() => { earlyWithdrawalInFlight = undefined; });
    earlyWithdrawalInFlight = attempt;
    return attempt;
  };
  // The tick offers pending notices when the planner enters the bus audience.
  const observe = <T>(work: () => T): T => scope.controlWriteTelemetry
    ? scope.controlWriteTelemetry.observe("drift-tick", () => !scope.stopping, work) : work();
  const offerAgentDrift = () => observe(() => noticeDrift(currentAgentDrift(), {
    recorded: marker => scope.board.hasAgentDriftNotice(marker),
    record: marker => scope.board.recordAgentDriftNotice(marker), forget: marker => scope.board.forgetAgentDriftNotice(marker),
    planners: scope.plannerPeers, isRostered: peer => scope.bus.isRostered(peer),
    reachable: planners => scope.bus.audience(newEnvelope(HUB, "", { to: planners, kind: "task" })),
    publish: env => scope.bus.publish(env),
  }));
  const sweepAgentDrift = async () => {
    const probe = scope.opts.agentDrift;
    if (!probe || agentDriftRunning || scope.stopping || scope.recoveryActive()) return;
    agentDriftRunning = true;
    agentDriftOwed = false;
    const generation = commandGeneration;
    try {
      // #2646: outside the source project the old untouched cards are withdrawn before the probe, which can be slow. A hold or a newer command generation leaves it owed for the tick.
      await earlyWithdrawal(true);
      if (scope.stopping) return;
      // Recovery that began during the awaited cancellation must not see a new probe, and a newer command generation owes its own sweep: the tick pays either one afterwards.
      // A storage hold does not stop the sweep: the probe is read-only and the tick retries the withdrawal.
      if (scope.recoveryActive() || generation !== commandGeneration) { agentDriftOwed = true; return; }
      // Observe the probe separately so its async wait never encloses the later notice or card work.
      const { pinned, pending } = observe(() => {
        const commands = configuredCommands(scope.config);
        const pinned = new Set(Object.keys(commands).filter(isCompatId).filter(id => hubPinnedVerified(id, scope.config)));
        return { pinned, pending: probe === true ? agentVersionsAsync(commands) : probe() };
      });
      const rows = await pending;
      if (scope.stopping || generation !== commandGeneration) return;
      agentDrift = driftedAgents(rows);
      probedPins.clear();
      for (const { id, executable } of rows) if (executable && pinned.has(id)) probedPins.set(id, executable);
      offerAgentDrift();
      // #2466 T5: one backlog card per upstream CLI beside the notice, from the same current rows and only through Tasks. A failure leaves the notice and the next sweep tries again.
      // The tick's retry can still be running: wait for it so the sync below never cancels the same card a second time, then look again, because the wait is asynchronous.
      if (earlyWithdrawalInFlight) {
        await earlyWithdrawalInFlight;
        if (scope.stopping || generation !== commandGeneration) return;
      }
      try {
        const ownership = agentOwnership(scope.opts.cwd);
        // Outside the source project the sync withdraws every untouched card whatever the rows say, so it is the same attempt as the early one: one place for the log, the
        // in-flight sharing, the hold and the generation rules, and a real failure or a success ends the notice hold whoever started it.
        if (ownership === "other") await earlyWithdrawal(true);
        else {
          const result = await observe(() => scope.tasks.syncAgentDriftCards(currentAgentDrift(),
            scope.plannerPeers().some(peer => scope.bus.isRostered(peer)), unsettledClis(rows), ownership));
          if (result.failure !== undefined) logSyncFailure(result.failure);   // a failed withdrawal, after the other cards were tried
        }
      } catch (error) { logSyncFailure(error); }
      observe(() => scope.writeStatus());
    } catch { scope.log("agent CLI drift sweep failed; run ahub agents"); } finally { agentDriftRunning = false; }
  };
  const resweepAgentDrift = (changedKeys: readonly string[]) => {
    commandGeneration++;
    // One command can feed several compatibility checks. A change anywhere in its argv invalidates them all.
    agentDrift = agentDrift.filter(({ id }) => {
      const { config } = COMPAT[id] as CompatPolicy;
      return !config || !changedKeys.includes(config);
    });
    // If a previous sweep still owns the slot, the main tick pays this after its obsolete result is discarded.
    agentDriftOwed = true;
    void sweepAgentDrift();
  };
  const sweepAcceptedChannelDeliveries = () => {
    if (!scope.ready || scope.stopping || scope.recoveryActive()) return;
    const expired = scope.bus.expireAcceptedDeliveries(scope.opts.acceptedSettlementNow?.() ?? Date.now());
    const conductor = conductorPeer(scope.config.roles);
    if (!conductor || scope.config.conductor.feed === "off") return;
    for (const row of expired) {
      if (!row.notifyConductor) continue;
      // Preserve a configured, rostered conductor destination even before its adapter starts.
      try {
        scope.bus.ensureKnownRecipientQueue(conductor);
        const deliveryId = sanitize(row.id), peerId = sanitize(row.peer);
        const targets = scope.bus.publish(newEnvelope(HUB, `Accepted delivery ${deliveryId} for ${peerId} timed out at revision ${row.revision}; inspect it with ahub queue show ${deliveryId} before resolving.`, {
          to: [conductor], kind: "status", priority: "status", refs: { supervision: true, supervisionKey: `accepted-timeout:${row.id}:${row.revision}` },
        }));
        if (!targets.includes(conductor)) scope.log(`accepted delivery timeout notice publication unconfirmed; inspect ahub queue list --peer ${sanitize(conductor)} and ahub queue show ${deliveryId}`);
      } catch { scope.log(`accepted delivery timeout notice publication unconfirmed; inspect ahub queue list --peer ${sanitize(conductor)} and ahub queue show ${sanitize(row.id)}`); }
    }
  };
  let mergeReadbackPass: Promise<void> | undefined;
  const mergeReadbackTick = () => {
    scope.queueRoadmapNotices();
    if (!mergeReadbackPass) mergeReadbackPass = scope.tasks.settleMergeReadbacks(Date.now()).catch(() => {}).finally(() => { mergeReadbackPass = undefined; });
  };
  const stopMergeReadbacks = scope.opts.mergeReadbackTrigger?.(mergeReadbackTick);
  const mergeReadbackTimer = stopMergeReadbacks ? undefined : setInterval(mergeReadbackTick, MERGE_READBACK_INTERVAL_MS);
  mergeReadbackTimer?.unref();
  let mergeReadbackStopped = false;
  const stopMergeReadbackSchedule = () => {
    if (mergeReadbackStopped) return;
    mergeReadbackStopped = true; stopMergeReadbacks?.();
    if (mergeReadbackTimer) clearInterval(mergeReadbackTimer);
  };
  scope.startupCleanup.push(async () => { stopMergeReadbackSchedule(); await mergeReadbackPass; });
  // #1811 T2: a delivery unaccepted for two minutes in a peer's recorded Orca pane asks Orca for that pane's state, at most once a minute per peer.
  const paneWatch = new OrcaPaneWatch({ run: orcaAgentRunner(orcaExecutable) });
  const paneTick = async () => {
    if (scope.stopping || scope.recoveryActive()) return;
    const before = JSON.stringify(paneWatch.blocked());
    for (const id of [...scope.bus.peers.keys()]) {
      const oldest = scope.bus.queueSummary(id).oldestQueuedAt;
      let pane: { handle: string; paneKey: string; worktreeId: string } | undefined;
      if (scope.stopping || scope.recoveryActive()) return;
      if (paneWatch.due(oldest)) {
        const found = await launcherOf(id, scope.opts.cwd, { stateDir: scope.opts.stateDir, instanceId: scope.instanceId }).catch(() => undefined);
        const record = found?.state === "live" ? found.record : undefined;
        if (record?.paneKey) pane = { handle: record.handle, paneKey: record.paneKey, worktreeId: record.worktreeId };
      }
      await paneWatch.check(id, oldest, pane);
    }
    if (before !== JSON.stringify(paneWatch.blocked())) scope.writeStatus();
  };

  return {
    paneTick,
    sweepAcceptedChannelDeliveries,
    sweepAgentDrift,
    holdUntouchedDriftNotices,
    earlyWithdrawal,
    resweepAgentDrift,
    get agentDriftOwed() { return agentDriftOwed; },
    set agentDriftOwed(value: typeof agentDriftOwed) { agentDriftOwed = value; },
    get agentDrift() { return agentDrift; },
    set agentDrift(value: typeof agentDrift) { agentDrift = value; },
    offerAgentDrift,
    currentAgentDrift,
    get mergeReadbackPass() { return mergeReadbackPass; },
    set mergeReadbackPass(value: typeof mergeReadbackPass) { mergeReadbackPass = value; },
    paneWatch,
    stopMergeReadbackSchedule,
  };
}
