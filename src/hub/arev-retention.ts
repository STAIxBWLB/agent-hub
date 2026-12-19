// #2299: keep the output of a failed or voided `arev run` so the reviewer's transcript outlives the scratch directory.
// The hub's state holds at most KEEP_FAILED_RUNS per task, oldest removed first; successful runs and private tasks never reach here.
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";

/** How many failed runs of one task stay on disk. */
// used-by: test/arev-output-2299.test.ts
export const KEEP_FAILED_RUNS = 3;

// A task number can be reused (a board reset), so the creation time is part of the name: another task that took the number is a different task.
const name = (taskId: number, createdAt: number) => new RegExp(`^${taskId}-${createdAt}-(\\d{13})-[a-f0-9]{8}$`);

/** Does the run directory hold anything the reviewer wrote? An empty one (the executable never started) is not worth keeping. */
function wroteOutput(out: string): boolean {
  try { return readdirSync(join(out, "run")).length > 0; } catch { return false; }
}

/**
 * Move a failed run's scratch directory into `failedRoot` as `<task>-<created>-<ms>-<rand>` and drop all but the newest `keep` of that task.
 * Returns the kept path, or undefined when nothing was kept (no output, or the move failed): the caller then removes `out` as before.
 * Only directories of this task whose names this module wrote are pruned.
 */
export function retainFailedRun(failedRoot: string, taskId: number, createdAt: number, out: string, keep = KEEP_FAILED_RUNS, now = Date.now()): string | undefined {
  if (!wroteOutput(out)) return undefined;
  try {
    mkdirSync(failedRoot, { recursive: true, mode: 0o700 });
    const target = join(failedRoot, `${taskId}-${createdAt}-${String(now).padStart(13, "0")}-${randomBytes(4).toString("hex")}`);
    renameSync(out, target);
    pruneFailedRuns(failedRoot, taskId, createdAt, keep);
    return target;
  } catch { return undefined; }
}

// used-by: test/arev-output-2299.test.ts
export function pruneFailedRuns(failedRoot: string, taskId: number, createdAt: number, keep = KEEP_FAILED_RUNS): void {
  if (!existsSync(failedRoot)) return;
  const pattern = name(taskId, createdAt);
  const mine = readdirSync(failedRoot).filter(entry => pattern.test(entry)).sort();
  for (const old of mine.slice(0, Math.max(0, mine.length - keep))) {
    try { rmSync(join(failedRoot, old), { recursive: true, force: true }); } catch { /* best effort, next failure prunes again */ }
  }
}
