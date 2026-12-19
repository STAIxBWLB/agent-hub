// #2299: keep the output of a failed or voided `arev run` so the reviewer's transcript outlives the scratch directory.
// The hub's state holds at most KEEP_FAILED_RUNS per task, oldest removed first; successful runs and private tasks never reach here.
import { existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { realPath } from "./project.ts";

/** How many failed runs of one task stay on disk. */
// used-by: test/arev-output-2299.test.ts
export const KEEP_FAILED_RUNS = 3;

// A task number can be reused (a board reset), so the creation time is part of the name: another task that took the number is a different task.
const name = (taskId: number, createdAt: number) => new RegExp(`^${taskId}-${createdAt}-(\\d{13})-[a-f0-9]{8}$`);

// Check each component beneath hubHome separately. A real parent can have a redirected child.
function directory(dir: string, create = false): string {
  if (create && !existsSync(dir)) {
    try { mkdirSync(dir, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  }
  if (!lstatSync(dir).isDirectory() || realPath(dir) !== join(realPath(dirname(dir)), basename(dir)))
    throw new Error("invalid AREV output directory");
  return dir;
}

export function reviewOutputRoot(home: string): string {
  return directory(join(home, "arev-runs"), true);
}

function archive(failedRoot: string, create = false): void {
  directory(dirname(dirname(failedRoot)));
  directory(dirname(failedRoot), create);
  directory(failedRoot, create);
}

// Only a real run tree belongs in the archive. Check file types without reading reviewer content.
function wroteOutput(out: string): boolean {
  directory(dirname(out));
  directory(out);
  if (readdirSync(out).some(entry => entry !== "run")) return false;
  const pending = [directory(join(out, "run"))];
  let wrote = false;
  while (pending.length) {
    const dir = pending.pop()!;
    for (const entry of readdirSync(dir)) {
      const child = join(dir, entry), info = lstatSync(child);
      if (info.isDirectory()) pending.push(directory(child));
      else if (info.isFile() && info.nlink === 1) wrote = true;
      else return false;
    }
  }
  return wrote;
}

export function retainFailedRun(failedRoot: string, taskId: number, createdAt: number, out: string,
  keep = KEEP_FAILED_RUNS, now = Date.now(), warn?: (message: string) => void): string | undefined {
  const target = join(failedRoot, `${taskId}-${createdAt}-${String(now).padStart(13, "0")}-${randomBytes(4).toString("hex")}`);
  try {
    if (!wroteOutput(out)) return undefined;
    archive(failedRoot, true);
    renameSync(out, target);
  } catch { return undefined; }
  // A failed listing or deletion cannot undo the move. Report it separately and retry pruning on the next failure.
  try { pruneFailedRuns(failedRoot, taskId, createdAt, keep); }
  catch { warn?.("could not prune older AREV runs. Check the archive permissions and available file descriptors."); }
  return target;
}

// used-by: test/arev-output-2299.test.ts
export function pruneFailedRuns(failedRoot: string, taskId: number, createdAt: number, keep = KEEP_FAILED_RUNS): void {
  if (!existsSync(failedRoot)) return;
  archive(failedRoot);
  const pattern = name(taskId, createdAt);
  const mine = readdirSync(failedRoot).filter(entry => pattern.test(entry)).sort();
  for (const old of mine.slice(0, Math.max(0, mine.length - keep))) {
    archive(failedRoot);
    rmSync(directory(join(failedRoot, old)), { recursive: true });
  }
}
