import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import { Tasks, type TasksDeps } from "../src/hub/tasks.ts";
import { BasePeer } from "../src/hub/peers.ts";
import { parseRouting } from "../src/hub/routing.ts";
import type { Envelope } from "../src/hub/envelope.ts";

const close: (() => void)[] = [];
afterEach(async () => { for (const cleanup of close.splice(0).reverse()) cleanup(); });
class Reviewer extends BasePeer {
  readonly seen: Envelope[] = [];
  async start() { this.setState("idle"); }
  async stop() { this.setState("offline"); }
  async deliver(envs: Envelope[]) { this.seen.push(...envs); }
}
async function rig(extra: Partial<TasksDeps> = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "ahub-review-pool-tasks-")), board = new Board(join(cwd, "hub.db")), bus = new Bus({ batchMs: 0 });
  const instances = { "claude-review": { kind: "claude", roles: ["reviewer"], start_mode: "headless" as const }, "claude-two": { kind: "claude", roles: ["reviewer"], start_mode: "headless" as const }, "codex-review": { kind: "codex", roles: ["reviewer"], start_mode: "headless" as const, review_mode: "fresh" as const } };
  const tasks = new Tasks({ cwd, board, bus, project: "fixture", instances: () => instances, roles: { "claude-review": ["reviewer"], "claude-two": ["reviewer"], "codex-review": ["reviewer"] }, notify: () => {}, review: { adaptive: false, min_reviews: 5, pool: ["claude", "codex"] }, routing: () => parseRouting('[local]\nfixed_model="fixture"\n[classes.summarize]\npeers=["codex"]\n[classes.review]\npeers=["claude", "codex"]\n'), reviewOnly: () => true, ...extra });
  const peers = Object.fromEntries(await Promise.all(["codex", "claude-review", "claude-two", "codex-review"].map(async id => { const peer = new Reviewer(id); bus.add(peer); await peer.start(); return [id, peer] as const; })));
  const task = board.propose("user", { title: "Review implementation", class: "summarize" });
  board.update(task.id, "codex", "accepted", { owner: "codex", state: "in_progress", refs: { commit: "a".repeat(40) } });
  close.push(() => { bus.closeJournal(); board.close(); rmSync(cwd, { recursive: true, force: true }); });
  return { tasks, board, bus, task, peers };
}

test("done keeps the named reviewer and binds its request revision", async () => {
  const { tasks, board, task, peers } = await rig();
  await tasks.assignTo(task.id, "claude-review", "user", false, "reviewer");
  const done = await tasks.done("codex", task.id, "BUILDER-NARRATIVE");
  expect(done).toMatchObject({ state: "in_review", reviewer: "claude-review" });
  expect(done.history.at(-1)).not.toHaveProperty("reviewerReason");
  await Bun.sleep(1);
  const request = peers["claude-review"]!.seen.find(env => env.kind === "review");
  expect(request?.refs?.reviewRevision).toBe(String(board.get(task.id)!.history.length));
  expect(request?.body).not.toContain("BUILDER-NARRATIVE");
  expect(tasks.explain(task.id).some(line => line.includes("reviewer pool"))).toBe(false);
});

test("done retains the manually named reviewer", async () => {
  const { tasks, task } = await rig();
  await tasks.assignTo(task.id, "claude-two", "user", true, "reviewer");
  expect((await tasks.done("codex", task.id, "ready")).reviewer).toBe("claude-two");
});

test("a current manually named no-verdict reviewer escalates only to the person and confirms the offer", async () => {
  const { tasks, task } = await rig();
  await tasks.assignTo(task.id, "claude-review", "user", false, "reviewer");
  const named = await tasks.done("codex", task.id, "ready");
  let confirmed = false;
  const moved = await tasks.retryReviewer(task.id, "claude-review", { head: named.refs.commit, flowRevision: named.history.length, cause: "no_verdict" }, () => true, () => { confirmed = true; });
  expect(moved).toMatchObject({ state: "in_review", reviewer: "user" });
  expect(moved.history.at(-1)).toMatchObject({ reviewBlocked: true, reviewerFailure: { peer: "claude-review", cause: "no_verdict" } });
  expect(confirmed).toBe(true);
});

test("no-verdict without a declared pool offers the review to the person", async () => {
  let instances = { "claude-review": { kind: "claude", roles: ["reviewer"], start_mode: "headless" as const }, "claude-two": { kind: "claude", roles: ["reviewer"], start_mode: "headless" as const }, "codex-review": { kind: "codex", roles: ["reviewer"], start_mode: "headless" as const, review_mode: "fresh" as const } };
  const { tasks, task } = await rig({ instances: () => instances, review: { adaptive: false, min_reviews: 5 } });
  await tasks.assignTo(task.id, "claude-review", "user", false, "reviewer");
  const done = await tasks.done("codex", task.id, "ready");
  instances = {} as typeof instances;
  let confirmed = false;
  const moved = await tasks.retryReviewer(task.id, done.reviewer!, { head: done.refs.commit, flowRevision: done.history.length, cause: "no_verdict" }, () => true, () => { confirmed = true; });
  expect(moved).toMatchObject({ state: "in_review", reviewer: "user" });
  expect(confirmed).toBe(true);
});

test("a saved fallback with failed publication remains unconfirmed", async () => {
  const { tasks, task, board } = await rig({ notify: line => { if (line.includes("reviewer unavailable:")) throw new Error("fixture notification unavailable"); } });
  await tasks.assignTo(task.id, "claude-review", "user", false, "reviewer");
  const done = await tasks.done("codex", task.id, "ready");
  let confirmed = false;
  const moved = await tasks.retryReviewer(task.id, done.reviewer!, { head: done.refs.commit, flowRevision: done.history.length, cause: "no_verdict" }, () => true, () => { confirmed = true; });
  expect(moved.reviewer).toBe("user"); expect(board.get(task.id)?.reviewer).toBe("user");
  expect(confirmed).toBe(false);
});

test("a changed binding during fallback publication cannot confirm the old request", async () => {
  let changeHead = () => {};
  const { tasks, task, board } = await rig({ notify: line => { if (line.includes("reviewer unavailable:")) changeHead(); } });
  await tasks.assignTo(task.id, "claude-review", "user", false, "reviewer");
  const done = await tasks.done("codex", task.id, "ready");
  changeHead = () => { board.update(task.id, "user", "fixture head changed", { refs: { commit: "b".repeat(40) } }); };
  let confirmed = false;
  await tasks.retryReviewer(task.id, done.reviewer!, { head: done.refs.commit, flowRevision: done.history.length, cause: "no_verdict" }, () => true, () => { confirmed = true; });
  expect(board.get(task.id)?.refs.commit).toBe("b".repeat(40));
  expect(confirmed).toBe(false);
});

test("current same-head reviewer failure records evidence and reroutes once without approving", async () => {
  const { tasks, board, task } = await rig();
  await tasks.assignTo(task.id, "claude-review", "user", false, "reviewer");
  const done = await tasks.done("codex", task.id, "ready");
  const failure = { head: done.refs.commit, flowRevision: done.history.length, cause: "no_verdict" as const };
  const moved = await tasks.retryReviewer(task.id, "claude-review", failure, () => true);
  expect(moved).toMatchObject({ state: "in_review", owner: "codex", reviewer: "user" });
  expect(moved.history.at(-1)?.reviewerFailure).toMatchObject({ peer: "claude-review", cause: "no_verdict", head: done.refs.commit });
  const before = board.get(task.id);
  await expect(tasks.retryReviewer(task.id, "claude-review", failure, () => true)).rejects.toThrow();
  expect(board.get(task.id)).toEqual(before);
});

test("failure callbacks cannot mutate a changed head, revision, authority or private task", async () => {
  for (const change of ["head", "revision", "authority", "private", "after-await"] as const) {
    const { tasks, board, task } = await rig();
    await tasks.assignTo(task.id, "claude-review", "user", false, "reviewer");
    const done = await tasks.done("codex", task.id, "ready");
    if (change === "head") board.update(task.id, "user", "lifecycle", { refs: { commit: "b".repeat(40) } });
    if (change === "revision") board.update(task.id, "user", "reviewer changed", { reviewer: done.reviewer });
    if (change === "private") board.update(task.id, "user", "screened", { signals: ["pii"] });
    let calls = 0;
    const current = () => change !== "authority" && (change !== "after-await" || ++calls === 1);
    const before = board.get(task.id);
    await expect(tasks.retryReviewer(task.id, "claude-review", { head: done.refs.commit, flowRevision: done.history.length, cause: "start_failed" }, current)).rejects.toThrow();
    expect(board.get(task.id)).toEqual(before);
  }
});

test("verdict records the named reviewer and fresh context", async () => {
  const { tasks, task } = await rig({ reviewContext: () => "fresh" });
  await tasks.assignTo(task.id, "claude-review", "user", false, "reviewer");
  await tasks.done("codex", task.id, "ready");
  const approved = await tasks.review("claude-review", task.id, "approved", "checked");
  expect(approved.history.findLast(row => row.event === "approved")).toMatchObject({ by: "claude-review", reviewContext: "fresh", reviewedHead: "a".repeat(40) });
});

test("a new same-head review round may retry a recovered reviewer", async () => {
  const { tasks, task } = await rig();
  await tasks.assignTo(task.id, "claude-review", "user", false, "reviewer");
  const done = await tasks.done("codex", task.id, "ready");
  await tasks.retryReviewer(task.id, "claude-review", { head: done.refs.commit, flowRevision: done.history.length, cause: "start_failed" }, () => true);
  await tasks.review("user", task.id, "changes_requested", "fix the item", ["fix the item"]);
  await tasks.assignTo(task.id, "claude-review", "user", false, "reviewer");
  expect((await tasks.done("codex", task.id, "fixed")).reviewer).toBe("claude-review");
});

test("public history exposes bounded host selection data and private tasks omit it", async () => {
  const { tasks, board, task } = await rig();
  await tasks.assignTo(task.id, "claude-review", "user", false, "reviewer");
  const done = await tasks.done("codex", task.id, "ready");
  const legacy = board.update(done.id, "user", "answer", {}, undefined, { reviewerFamily: "claude" });
  expect((tasks.publicView(legacy).history as { reviewerFamily?: string }[]).at(-1)?.reviewerFamily).toBe("claude");
  const before = board.get(task.id);
  expect(() => board.update(task.id, "user", "invalid", {}, undefined, { reviewerFamily: "a".repeat(65) })).toThrow("reviewer metadata");
  expect(board.get(task.id)).toEqual(before);
  const privateTask = board.update(task.id, "user", "screened", { signals: ["pii"] });
  expect(tasks.publicView(privateTask).history).toBeUndefined();
});

test("retry accepts bounded free-text commit refs and ignores unrelated bookkeeping", async () => {
  const { tasks, board, task } = await rig();
  await tasks.assignTo(task.id, "claude-review", "user", false, "reviewer");
  const done = await tasks.done("codex", task.id, "ready", { commit: "release candidate for review" });
  board.update(task.id, "user", "answer", {}, "bookkeeping");
  const moved = await tasks.retryReviewer(task.id, "claude-review", { head: done.refs.commit, flowRevision: done.history.length, cause: "no_verdict" }, () => true);
  expect(moved).toMatchObject({ reviewer: "user", state: "in_review" });
  expect(moved.history.at(-1)?.reviewerFailure?.head).toBe("release candidate for review");
});

test("retry is bound to its actual review request even when the reviewer and head are unchanged", async () => {
  const { tasks, board, task } = await rig();
  await tasks.assignTo(task.id, "claude-review", "user", false, "reviewer");
  const done = await tasks.done("codex", task.id, "ready");
  board.update(task.id, "user", "reviewer changed", { reviewer: done.reviewer });
  const before = board.get(task.id);
  await expect(tasks.retryReviewer(task.id, "claude-review", { head: done.refs.commit, flowRevision: done.history.length, cause: "start_failed" }, () => true)).rejects.toThrow();
  expect(board.get(task.id)).toEqual(before);
});
