import type { TextProjections } from "./text-projection.ts";
import { join } from "node:path";
import { ScheduleStore, type ScheduleEntry } from "./schedules.ts";
import { MEMORY_REVIEW_DEFAULTS, memoryReviewEntry } from "./memory-review.ts";
import { FolderStore, registerScanned, scanFolder, type FolderPolicy } from "./folder-trigger.ts";
import { sourceId } from "./sources.ts";
import type { ScannedFile } from "./schedules.ts";
import { type Tasks } from "./tasks.ts";
import { type Routing } from "./routing.ts";
import { sanitize } from "./envelope.ts";
import { type SourceRegistry } from "./sources.ts";
import { type HubConfig } from "./config.ts";
import type { DaemonOptions } from "./daemon.ts";

interface DaemonScheduleRuntimeScope {
  readonly activeRouting: () => Routing;
  readonly config: HubConfig;
  readonly intervals: NodeJS.Timeout[];
  readonly log: (line: string) => void;
  readonly opts: DaemonOptions;
  readonly projections: TextProjections;
  readonly sourceRegistry: SourceRegistry;
  readonly startupCleanup: (() => void | Promise<void>)[];
  readonly stopping: boolean;
  readonly tasks: Tasks;
  readonly writeStatus: () => void;
}

export function createDaemonScheduleRuntime(scope: DaemonScheduleRuntimeScope) {
  // #512a: the schedules timer is its own interval, started whenever `schedules` is configured, whatever `task_sweep.enabled` says, and re-armed on reload.
  // It runs no task sweep. Held while stopping or recovering (inside `proposeFromSchedules`), where a due schedule counts the skip and coalesces.
  const schedulesStore = new ScheduleStore(join(scope.opts.stateDir, "hub.db"));
  scope.startupCleanup.push(() => schedulesStore.close());
  const folderStore = new FolderStore(join(scope.opts.stateDir, "hub.db"));
  scope.startupCleanup.push(() => folderStore.close());
  let schedulesTimer: ReturnType<typeof setInterval> | undefined;
  const scheduleNow = () => scope.opts.schedulesNow?.() ?? Date.now();
  /**
   * #1329 part 1: the configured schedules plus the one the machine-local memory.review switch stands for. Read live from
   * the config at every call, so a reload that flips the switch adds or drops the entry with no copy to re-derive, and every
   * schedule path (`proposeFromSchedules`, `scheduleViews`, `setSchedulePaused`, `runScheduleNow`) takes its list from here.
   */
  const scheduleEntries = (): ScheduleEntry[] => {
    const review = memoryReviewEntry(scope.config.memory.review ?? MEMORY_REVIEW_DEFAULTS, scope.opts.cwd);
    return review ? [...scope.config.schedules, review] : scope.config.schedules;
  };
  /** The pass in flight, so a stop can wait for it before the board and the store close. */
  let schedulesPass: Promise<void> | undefined;
  /** #335: `ahub schedule run` calls in flight. They are not the timer's pass, but `stopOnce` waits for them just the same. */
  const manualSchedulePasses = new Set<Promise<void>>();
  const runSchedules = (): Promise<void> => {
    if (scope.stopping || schedulesPass) return Promise.resolve();
    schedulesPass = runSchedulesOnce().finally(() => { schedulesPass = undefined; });
    return schedulesPass;
  };
  const runSchedulesOnce = async () => {
    try {
      for (const run of await scope.tasks.proposeFromSchedules(schedulesStore, scheduleEntries(), scheduleNow(), () => scope.opts.schedulesHeld?.() === true)) {
        if (run.outcome === "ran") scope.log(`schedule ${run.id}: proposed task #${run.task}`);
        else if (run.outcome === "failed") scope.log(`schedule ${run.id}: could not propose; see ahub status`);
      }
      if (scope.config.folder_triggers.length) {
        const policy: FolderPolicy = { cwd: scope.opts.cwd, dataPaths: scope.config.data?.readonly ?? [], piiPaths: scope.config.pii?.paths ?? [], deny: scope.config.local.deny };
        // Stage the content-addressed id before the proposal fence, then persist only after screened owner admission passes. The commit rereads and verifies the file as
        // `ahub source add` does, so a changed file is refused without a source entry. A file under pii.paths or matching a PII pattern is registered as private.
        const stageSource = (file: ScannedFile) => ({ id: sourceId(file.sha256), commit: () => { registerScanned(file, { registry: scope.sourceRegistry, cwd: scope.opts.cwd, piiPaths: scope.config.pii?.paths ?? [], piiPatterns: () => scope.activeRouting().signals.pii_patterns,
          project: (extension, data) => scope.projections.projectBytes(join(scope.opts.cwd, `source${extension}`), data) }); } });
        for (const run of await scope.tasks.runFolderTriggers(folderStore, scope.config.folder_triggers, entry => scanFolder(entry, policy, (real, size, mtime) => folderStore.known(entry.id, real, size, mtime)), stageSource, scheduleNow(), () => scope.opts.schedulesHeld?.() === true)) {
          if (run.outcome === "ran") scope.log(`folder trigger ${run.id}: proposed ${run.tasks.map(id => `task #${id}`).join(", ")}`);
          else if (run.outcome === "failed" || run.outcome === "refused") scope.log(`folder trigger ${run.id}: ${run.outcome}: ${sanitize(run.reason ?? "").slice(0, 160)}`);
        }
      }
      if (!scope.stopping) scope.writeStatus(); // a pass that ends during shutdown must not republish the status file shutdown is about to remove
    } catch (error) { scope.log(`schedules pass failed: ${sanitize((error as Error).message).slice(0, 160)}`); }
  };
  const rescheduleSchedules = () => {
    if (schedulesTimer) clearInterval(schedulesTimer);
    schedulesTimer = undefined;
    const entries = scheduleEntries();
    if (!scope.config.folder_triggers.length) { try { folderStore.prune([]); } catch { /* the store is closed while stopping */ } }
    if (!entries.length && !scope.config.folder_triggers.length) { try { schedulesStore.prune([]); } catch { /* the store is closed while stopping */ } return; }
    if (!entries.length) { try { schedulesStore.prune([]); } catch { /* the store is closed while stopping */ } }
    schedulesTimer = setInterval(() => { void runSchedules(); }, scope.opts.schedulesEveryMs ?? 60_000);
    schedulesTimer.unref?.();
  };
  rescheduleSchedules();
  scope.startupCleanup.push(() => clearInterval(schedulesTimer));
  for (const i of scope.intervals) i.unref?.();
  scope.startupCleanup.push(() => { for (const i of scope.intervals) clearInterval(i); });


  return {
    manualSchedulePasses,
    scheduleEntries,
    scheduleNow,
    schedulesStore,
    rescheduleSchedules,
    get schedulesTimer() { return schedulesTimer; },
    set schedulesTimer(value: typeof schedulesTimer) { schedulesTimer = value; },
    get schedulesPass() { return schedulesPass; },
    set schedulesPass(value: typeof schedulesPass) { schedulesPass = value; },
    folderStore,
  };
}
