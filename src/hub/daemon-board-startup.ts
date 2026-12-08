import { GuidanceProbeStore } from "./guidance-probe-store.ts";
import { GuidanceProbeError } from "./guidance-probes.ts";
import { VisualStore } from "./visual.ts";
import { type StartupTimings } from "./startup-timing.ts";
import { join } from "node:path";
import { Board } from "./board.ts";
import { type Bus } from "./bus.ts";
import { type HubConfig } from "./config.ts";
import type { DaemonOptions } from "./daemon.ts";
import type { RestartSnapshot } from "./restart.ts";

interface DaemonBoardStartupScope {
  readonly bus: Bus;
  readonly config: HubConfig;
  readonly log: (line: string) => void;
  readonly opts: DaemonOptions;
  readonly recoveryActive: () => boolean;
  readonly restored: RestartSnapshot | undefined;
  readonly startupCleanup: (() => void | Promise<void>)[];
  readonly startupTimings: StartupTimings;
}

export function createDaemonBoardStartup(scope: DaemonBoardStartupScope) {
  const board = new Board(join(scope.opts.stateDir, "hub.db"));
  let guidanceProbeStore: GuidanceProbeStore;
  try { guidanceProbeStore = new GuidanceProbeStore(join(scope.opts.stateDir, "hub.db")); }
  catch { board.close(); throw new Error("guidance probe storage is unavailable; inspect retained probe state and hub.db before restarting"); }
  try {
    const retainedExecutionReferences = board.executionReferencesIntegrity(), expected = scope.restored?.integrity?.executionReferences;
    if (scope.restored?.integrity && (expected ? expected.count !== retainedExecutionReferences.count || expected.digest !== retainedExecutionReferences.digest : retainedExecutionReferences.count !== 0)) throw new Error("changed recovery binding");
  } catch {
    guidanceProbeStore.close(); board.close(); throw new Error("execution reference state or recovery binding is unavailable; restore trusted project state and choose a compatible recovery target before retrying");
  }
  try {
    const retained = board.roadmapIntegrity(), expected = scope.restored?.integrity?.roadmap;
    if (scope.restored && (expected ? expected.milestones !== retained.milestones || expected.links !== retained.links || expected.digest !== retained.digest
      : retained.milestones !== 0 || retained.links !== 0)) throw new Error("changed recovery binding");
  } catch {
    guidanceProbeStore.close(); board.close(); throw new Error("roadmap state or recovery binding is unavailable; restore trusted project state and choose a roadmap-compatible target before retrying");
  }
  try {
    const retainedGuidance = board.guidanceVariantsIntegrity(), expected = scope.restored?.integrity?.guidanceVariants;
    if (scope.restored?.integrity && (expected ? expected.experiments !== retainedGuidance.experiments || expected.variants !== retainedGuidance.variants
      || expected.digest !== retainedGuidance.digest : retainedGuidance.experiments !== 0 || retainedGuidance.variants !== 0)) throw new Error("changed recovery binding");
  } catch {
    guidanceProbeStore.close(); board.close(); throw new Error("guidance variant state or recovery binding is unavailable; restore trusted project state and choose a supporting target before retrying");
  }
  try {
    const retained = guidanceProbeStore.integrity(), expected = scope.restored?.integrity?.guidanceProbes;
    if (scope.restored && (expected ? expected.experiments !== retained.experiments || expected.sessions !== retained.sessions || expected.digest !== retained.digest
      : retained.experiments !== 0 || retained.sessions !== 0)) throw new Error("changed recovery binding");
  } catch {
    guidanceProbeStore.close(); board.close(); throw new Error("guidance probe state or recovery binding is unavailable; restore trusted project state and choose a compatible target before retrying");
  }
  try {
    const retained = board.surveyIntegrity(), expected = scope.restored?.integrity?.advisorSurveys;
    if (scope.restored && (expected ? expected.surveys !== retained.surveys || expected.findings !== retained.findings || expected.considered !== retained.considered || expected.digest !== retained.digest
      : retained.surveys !== 0 || retained.findings !== 0 || retained.considered !== 0)) throw new Error("changed recovery binding");
  } catch {
    guidanceProbeStore.close(); board.close(); throw new Error("advisor survey state or recovery binding is unavailable; restore trusted project state and choose a supporting target before retrying");
  }
  try {
    const retained = board.specReadbackIntegrity(), expected = scope.restored?.integrity?.specReadbacks;
    if (scope.restored && (expected ? expected.readbacks !== retained.readbacks || expected.digest !== retained.digest
      : retained.readbacks !== 0)) throw new Error("changed recovery binding");
  } catch {
    guidanceProbeStore.close(); board.close(); throw new Error("spec read-back state or recovery binding is unavailable; restore trusted project state and choose a supporting target before retrying");
  }
  scope.startupCleanup.push(() => guidanceProbeStore.close());
  // #1226 T3: the one explicit crash reconcile. A fresh process has no probe in flight, so a session still `reserved` or `running` belongs to a previous process
  // and is recorded as unknown with an unknown receipt (never launched, retried or turned into a success). It runs after the integrity comparison above, never
  // while a recovery holds the stores (the release path calls it again), and a failure is logged and leaves the rows untouched for the next start.
  const reconcileGuidanceProbes = (): void => {
    try {
      // Every experiment is tried even when one fails; each failure is logged with its reason class and experiment id, never its content.
      const { reconciled, failed } = guidanceProbeStore.reconcile(undefined, (key, error) =>
        scope.log(`guidance probe reconcile failed for ${key ? `experiment ${key.id.slice(0, 12)}` : "an unreadable experiment key"} (${error instanceof Error ? error.constructor.name : "error"}${error instanceof GuidanceProbeError ? `: ${error.reason}` : ""}); its sessions stay as stored and are retried at the next start`));
      if (reconciled > 0) scope.log(`guidance probe reconcile: ${reconciled} session${reconciled === 1 ? "" : "s"} left by a previous process recorded as unknown`);
      if (failed > 0) scope.log(`guidance probe reconcile: ${failed} experiment${failed === 1 ? "" : "s"} could not be reconciled`);
    } catch (error) { scope.log(`guidance probe reconcile failed (${error instanceof GuidanceProbeError ? error.reason : "error"}); the sessions stay as stored and are retried at the next start`); }
  };
  if (!scope.recoveryActive()) reconcileGuidanceProbes();
  const visuals = new VisualStore(join(scope.opts.stateDir, "hub.db"));
  scope.startupCleanup.push(() => visuals.close());
  // Held recovery must compare the source's exact rows before any retention mutation.
  if (!scope.recoveryActive() && !scope.bus.isRecoveryHeld) visuals.prune(scope.config.visuals.retention_days, Date.now(), task => !!board.get(task));
  scope.startupTimings.mark("board");

  return {
    board,
    get guidanceProbeStore() { return guidanceProbeStore; },
    set guidanceProbeStore(value: typeof guidanceProbeStore) { guidanceProbeStore = value; },
    visuals,
    reconcileGuidanceProbes,
  };
}
