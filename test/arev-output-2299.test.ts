import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KEEP_FAILED_RUNS, outputScreens, pruneFailedRuns, retainFailedRun } from "../src/hub/arev-retention.ts";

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

test("output is kept only when it can be read, is small, holds no symlink and screens clear", async () => {
  const root = tmp();
  const ok = scratch(root, "plain transcript");
  expect(await outputScreens(ok, async () => true)).toBe(true);
  expect(await outputScreens(ok, async text => text === "plain transcript")).toBe(true);
  expect(await outputScreens(ok, async () => false)).toBe(false);
  expect(await outputScreens(ok, undefined)).toBe(false);
  expect(await outputScreens(ok, async () => { throw new Error("screen down"); })).toBe(false);
  const big = scratch(root, "x".repeat(300 * 1024));
  expect(await outputScreens(big, async () => true)).toBe(false);
  const linked = scratch(root);
  symlinkSync("/etc/hosts", join(linked, "run", "link"));
  expect(await outputScreens(linked, async () => true)).toBe(false);
});
