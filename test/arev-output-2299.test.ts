import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KEEP_FAILED_RUNS, pruneFailedRuns, retainFailedRun, reviewOutputRoot } from "../src/hub/arev-retention.ts";

// #2299: the output of a failed or voided `arev run` outlives the scratch directory; at most three per task stay, oldest first.
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "ahub-2299-")); dirs.push(d); return d; };
const scratch = (root: string, body = "transcript") => { const out = mkdtempSync(join(root, "arev-1-")); mkdirSync(join(out, "run")); writeFileSync(join(out, "run", "reviewer.stdout"), body); return out; };

test("a run that wrote output moves under the failed root and keeps its files", () => {
  const root = tmp(), failed = join(tmp(), "failed");
  const out = scratch(root, "what the reviewer did");
  const kept = retainFailedRun(failed, 7, 5, out)!;
  expect(kept.startsWith(failed)).toBe(true);
  expect(existsSync(out)).toBe(false);
  expect(readdirSync(join(kept, "run"))).toEqual(["reviewer.stdout"]);
});

test("a run that wrote nothing is not kept and is left for the caller to remove", () => {
  const root = tmp(), failed = join(tmp(), "failed");
  const out = mkdtempSync(join(root, "arev-1-"));
  expect(retainFailedRun(failed, 7, 5, out)).toBeUndefined();
  expect(existsSync(out)).toBe(true);
  expect(existsSync(failed)).toBe(false);
});

test("the fourth failed run of a task removes the oldest, and other tasks are untouched", () => {
  const root = tmp(), failed = join(tmp(), "failed");
  const paths = [1, 2, 3, 4].map(n => retainFailedRun(failed, 7, 5, scratch(root), KEEP_FAILED_RUNS, 1_000_000_000_000 + n)!);
  const other = retainFailedRun(failed, 8, 5, scratch(root), KEEP_FAILED_RUNS, 1_000_000_000_000)!;
  expect(KEEP_FAILED_RUNS).toBe(3);
  expect(existsSync(paths[0]!)).toBe(false);
  for (const p of paths.slice(1)) expect(existsSync(p)).toBe(true);
  expect(existsSync(other)).toBe(true);
});

test("pruning never touches entries it did not write", () => {
  const failed = join(tmp(), "failed");
  mkdirSync(join(failed, "7-notes"), { recursive: true });
  mkdirSync(join(failed, "70-5-1000000000001-aaaaaaaa"), { recursive: true });
  pruneFailedRuns(failed, 7, 5, 0);
  expect(existsSync(join(failed, "7-notes"))).toBe(true);
  expect(existsSync(join(failed, "70-5-1000000000001-aaaaaaaa"))).toBe(true);
});

test("a reused task number is a different task: its runs are never pruned by the new one", () => {
  const root = tmp(), failed = join(tmp(), "failed");
  const old = [1, 2, 3].map(n => retainFailedRun(failed, 7, 100, scratch(root), KEEP_FAILED_RUNS, 1_000_000_000_000 + n)!);
  const fresh = retainFailedRun(failed, 7, 200, scratch(root), KEEP_FAILED_RUNS, 1_000_000_000_010)!;
  for (const p of [...old, fresh]) expect(existsSync(p)).toBe(true);
});

test("redirected run, failed parent, project and output file cannot move or prune outside the archive", () => {
  for (const target of ["run", "failed", "project", "file"]) {
    const root = tmp(), other = tmp(), failed = join(root, "failed", "project"), out = scratch(root);
    const link = target === "file" ? join(out, "run", "redirect") : target === "run" ? join(out, "run")
      : target === "failed" ? join(root, "failed") : failed;
    if (target === "project") mkdirSync(join(root, "failed"));
    if (target === "run") rmSync(link, { recursive: true });
    symlinkSync(other, link);
    const outside = target === "failed" ? join(other, "project") : other;
    const sentinel = join(outside, "7-5-1000000000001-aaaaaaaa");
    mkdirSync(sentinel, { recursive: true });
    expect(retainFailedRun(failed, 7, 5, out), target).toBeUndefined();
    expect(existsSync(out)).toBe(true);
    if (target === "failed" || target === "project") {
      expect(() => pruneFailedRuns(failed, 7, 5, 0)).toThrow();
    }
    expect(readdirSync(outside)).toEqual(["7-5-1000000000001-aaaaaaaa"]);
  }
});

test("the same task id and creation timestamp in another project keep separate histories", () => {
  const root = tmp(), left = join(root, "failed", "a"), right = join(root, "failed", "b");
  const retained = retainFailedRun(left, 7, 5, scratch(root))!;
  for (let n = 0; n < 4; n++) retainFailedRun(right, 7, 5, scratch(root), 3, 1_000_000_000_000 + n);
  expect(existsSync(retained)).toBe(true);
  expect(readdirSync(right)).toHaveLength(3);
});

test("redirecting the shared scratch parent is refused before launch", () => {
  const home = tmp(), outside = tmp();
  symlinkSync(outside, join(home, "arev-runs"));
  expect(() => reviewOutputRoot(home)).toThrow();
  expect(readdirSync(outside)).toEqual([]);
});

test("a failed prune warns separately and preserves the new run location", () => {
  const root = tmp(), failed = join(root, "failed"), outside = tmp();
  mkdirSync(failed);
  const redirected = join(failed, "7-5-1000000000001-aaaaaaaa");
  symlinkSync(outside, redirected);
  const warnings: string[] = [];
  const kept = retainFailedRun(failed, 7, 5, scratch(root), 1, 1_000_000_000_002, line => warnings.push(line));
  expect(kept).toBeDefined();
  expect(existsSync(join(kept!, "run", "reviewer.stdout"))).toBe(true);
  expect(existsSync(redirected)).toBe(true);
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain("prune");
});
