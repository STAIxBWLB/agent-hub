import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import type { DaemonScope } from "../src/hub/control/scope.ts";
import { taskOpPart1 } from "../src/hub/control/task-ops.ts";
import { USER } from "../src/hub/envelope.ts";
import { loadRouting } from "../src/hub/routing.ts";
import { sdlcConfig, type SdlcGh } from "../src/hub/sdlc.ts";
import { Tasks } from "../src/hub/tasks.ts";
import { A, B, fakeGhWith, pr } from "./helpers/sdlc-fake-gh.ts";

const repo = "owner/repo", branch = "feat/high-change", paths = ["src/hub/sdlc-merge.ts"];
const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0)) close(); });

async function rig(autoMerge = false) {
  const dir = mkdtempSync(join(tmpdir(), "ahub-verifier-"));
  const board = new Board(join(dir, "hub.db")), bus = new Bus({ batchMs: 0 });
  cleanup.push(() => { bus.closeJournal(); board.close(); rmSync(dir, { recursive: true, force: true }); });
  const change = pr({ branch, paths, review: "APPROVED" });
  // A second PR on the same files would independently block the queue for manual ordering.
  const { run, merges } = fakeGhWith([], autoMerge ? { 1: change } : { 1: change, 2: pr({ ...change, branch: "feat/test" }) });
  const gh: SdlcGh = async args => {
    const query = args.find(arg => arg.startsWith("query=")) ?? "";
    if (!query.includes("object(expression:")) return run(args);
    const contexts = { nodes: [{ __typename: "CheckRun", name: "gate", status: "COMPLETED", conclusion: "SUCCESS" }], pageInfo: { hasNextPage: false } };
    return { code: 0, stdout: JSON.stringify({ data: { repository: { object: { oid: A, statusCheckRollup: { contexts } } } } }) };
  };
  const tasks = new Tasks({ board, bus, cwd: dir, project: "verifier", repository: repo, routing: () => loadRouting(dir),
    notify: () => {}, sdlc: { gh, config: () => sdlcConfig({ mode: "enforce", auto_merge: autoMerge ? "on" : "off", required_checks: ["gate"], risk: { high: paths } }) } });
  const scope = { board, tasks, citeMemory: () => {} } as unknown as DaemonScope;
  async function file(kind: "implement" | "test", opts: { owner?: string; branch?: string; pr?: number; repo?: string; plan?: string[]; base?: string } = {}) {
    const owner = opts.owner ?? (kind === "implement" ? "codex" : "claude");
    const refs = { branch: opts.branch ?? branch, commit: A, paths: kind === "test" ? ["test/verified.test.ts"] : paths };
    const row = board.propose(USER, { title: "verify change", class: kind, refs, plan: { base: opts.base ?? A, paths: opts.plan } });
    board.update(row.id, USER, "accepted", { state: "in_progress", owner, reviewer: USER });
    tasks.recordLifecycle(USER, row.id, { repo: opts.repo ?? repo, issue: 2, pr: opts.pr ?? 1, localHead: A, localResult: "passed", stage: "implement" });
    const filed = await taskOpPart1(scope, owner, "hub_task_done", { id: row.id, summary: "ran the focused suite", refs }, false, false, undefined, false);
    expect(filed).toContain("in_review");
    return row.id;
  }
  const id = await file("implement", { plan: paths });
  expect(board.get(id)?.sdlc?.risk?.tier).toBe("high");
  const approve = (task: number) => tasks.review(USER, task, "approved", undefined, undefined, A);
  const line = (task: number) => tasks.publicView(board.get(task)!).risk;
  return { id, file, approve, line, tasks, board, change, merges };
}

test("#2322 a no-change verification gets a review, then satisfies its high subject in enforce", async () => {
  const r = await rig(), card = await r.file("test");
  await expect(r.approve(r.id)).rejects.toThrow(/verifier card/);
  expect((await r.approve(card)).state).toBe("approved");
  expect(r.line(r.id)).toContain(`verifier card ${card} is approved`);
  expect((await r.approve(r.id)).state).toBe("approved");
});

test("#2322 a test change with its own files still owes plan conformance and an independent verifier", async () => {
  const r = await rig();
  const own = await r.file("test", { branch: "feat/test", pr: 2, plan: paths });
  await expect(r.approve(own)).rejects.toThrow(/verifier card/);
  const changed = await r.file("test", { plan: ["test/own.test.ts"] });
  await expect(r.approve(changed)).rejects.toThrow(/plan conformance/);
});

test("#2322 foreign, stale or same-owner cards cannot take the no-change path", async () => {
  const r = await rig();
  for (const options of [{ owner: "codex" }, { repo: "other/project" }, { branch: "other" }, { pr: 2 }, { base: B }]) {
    const card = await r.file("test", options);
    await expect(r.approve(card)).rejects.toThrow(/plan conformance|verifier card/);
    expect(r.board.get(card)?.state).toBe("in_review");
  }
  const withdrawn = await r.file("test");
  await r.tasks.review(USER, r.id, "changes_requested", "amend the change");
  await expect(r.approve(withdrawn)).rejects.toThrow(/plan conformance|verifier card/);
});

// The fake's reads, comment mirror and merge all settle on the microtask queue.
const flush = () => new Promise<void>(resolve => setImmediate(() => resolve()));

test("#2322 auto_merge on waits for the implementation verdict, even with the same PR and head", async () => {
  const r = await rig(true), card = await r.file("test");
  expect((await r.approve(card)).state).toBe("approved");
  await flush();
  expect(r.board.get(r.id)?.state).toBe("in_review");
  expect(r.merges()).toEqual([]);
  expect(r.change.state).toBe("OPEN");
  expect(r.board.get(card)?.sdlc?.merge).toBeUndefined();
  expect((await r.approve(r.id)).state).toBe("approved");
  await flush();
  expect(r.merges()).toEqual([["pr", "merge", "1", "--repo", repo, "--squash", "--match-head-commit", A]]);
  expect(r.line(card)).not.toContain("plus a verifier card");
});

test("#2322 a reviewed verifier still shows one review and never authorizes a command merge", async () => {
  const r = await rig(true), card = await r.file("test");
  await r.approve(card);
  await flush();
  expect(r.line(card)).toContain("minimum one reviewer");
  expect(r.line(card)).not.toContain("plus a verifier card");
  expect((await r.tasks.lifecycleStatus(card)).planConformance?.state).toBe("covered");
  const preview = await r.tasks.guardedMerge(USER, card, { dryRun: true });
  expect(preview.decision).toBe("refused");
  await r.tasks.review(USER, r.id, "changes_requested", "withdraw for corrections");
  const result = await r.tasks.guardedMerge(USER, card, { trigger: "command" });
  expect(result.ran).toBe(false);
  expect(result.refused?.join(" ")).toContain("verification card only");
  expect(r.merges()).toEqual([]);
});

test("#2322 an outstanding second verifier can finish after the original change receives approval", async () => {
  const r = await rig();
  const first = await r.file("test"), second = await r.file("test", { owner: "kimi" });
  expect((await r.approve(first)).state).toBe("approved");
  expect((await r.approve(r.id)).state).toBe("approved");
  expect(r.board.get(second)?.state).toBe("in_review");
  expect((await r.approve(second)).state).toBe("approved");
  expect(r.line(second)).not.toContain("plus a verifier card");
  expect((await r.tasks.lifecycleStatus(second)).planConformance?.state).toBe("covered");
  expect(r.merges()).toEqual([]);
});

test("#2322 an approved change cannot exempt a test first filed afterwards", async () => {
  const r = await rig(), first = await r.file("test");
  await r.approve(first);
  const approval = await r.approve(r.id);
  const now = Date.now;
  try {
    Date.now = () => approval.history.at(-1)!.at + 1;
    const late = await r.file("test", { owner: "kimi" });
    await expect(r.approve(late)).rejects.toThrow(/plan conformance|verifier card/);
    expect(r.board.get(late)?.state).toBe("in_review");
  } finally { Date.now = now; }
});
