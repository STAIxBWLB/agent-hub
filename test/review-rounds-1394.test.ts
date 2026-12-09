import { afterEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import { USER } from "../src/hub/envelope.ts";
import { BasePeer } from "../src/hub/peers.ts";
import { loadRouting } from "../src/hub/routing.ts";
import { Tasks } from "../src/hub/tasks.ts";
import type { HubRounds, LedgerOutcome } from "../src/hub/review-ledger.ts";

// #1983 items 3 and 4: arev's round signal replaces moving the task to another peer.
class FakePeer extends BasePeer {
  async deliver() {}
  async start() { this.setState("idle"); }
  async stop() {}
}
const boards: Board[] = [];
afterEach(() => { for (const board of boards.splice(0)) board.close(); });
const HEAD = "a".repeat(40);

async function rig(rounds: () => HubRounds | undefined, escalateAfter = 2) {
  const dir = mkdtempSync(join(tmpdir(), "agenthub-rounds-"));
  const bus = new Bus({ batchMs: 0 });
  for (const id of ["claude", "codex", "local"]) { const p = new FakePeer(id); bus.add(p); await p.start(); }
  const board = new Board(join(dir, "hub.db")); boards.push(board);
  const notices: string[] = [];
  const tasks = new Tasks({
    escalateAfter: () => escalateAfter, board, bus, routing: () => loadRouting(dir), cwd: dir, project: "agent-hub", notify: line => notices.push(line),
    reviewLedger: (): LedgerOutcome => ({ kind: "recorded", id: "r1", ...(rounds() ? { rounds: rounds()! } : {}) }),
  });
  await tasks.propose("claude", { title: "fix the parser", class: "implement", refs: {} });
  await tasks.assignTo(1, "claude", USER, true, "reviewer");
  tasks.accept("local", 1);
  return { tasks, board, notices };
}
const reject = async (tasks: Tasks, n: number) => {
  await tasks.done("local", 1, `v${n}`, { commit: HEAD, branch: "b" } as never);
  return tasks.review("claude", 1, "changes_requested", `round ${n}`, undefined, HEAD);
};

test("AC3 a stop signal keeps the owner, asks the person with counts and paths only, and holds escalate_after", async () => {
  let stop = false;
  const signal = (): HubRounds => ({ round: 5, changesRequested: 5, stop, blockingIds: 7, paths: ["src/a.ts"] });
  const { tasks, board, notices } = await rig(signal);
  await reject(tasks, 1);
  stop = true;
  const second = await reject(tasks, 2); // escalate_after is 2, but the stop signal decides
  expect(second).toMatchObject({ owner: "local", state: "in_progress" });
  expect(board.get(1)!.history.map(h => h.event)).not.toContain("escalated");
  const ask = notices.find(n => n.includes("reason: rounds"))!;
  expect(ask).toContain("5 reviewed heads");
  expect(ask).toContain("7 blocking finding ids");
  expect(ask).toContain('"src/a.ts"');
  expect(ask).toContain("redesign, a narrower spec or a split");
  expect(ask).not.toContain("round 2"); // the reviewer's note never reaches it
  // held: a later rejection (signal no longer asked to stop) still does not move the task
  stop = false;
  expect(await reject(tasks, 3)).toMatchObject({ owner: "local" });
  expect(board.get(1)!.history.map(h => h.event)).not.toContain("escalated");
  // the person acts: escalate_after applies again
  await tasks.escalate(USER, 1, "person chose a split");
  expect(board.get(1)!.history.map(h => h.event)).toContain("escalated");
});

test("AC4 without the stop condition escalate_after moves the task as before", async () => {
  const { tasks, board, notices } = await rig(() => ({ round: 2, changesRequested: 2, stop: false, blockingIds: 2, paths: [] }));
  await reject(tasks, 1);
  const moved = await reject(tasks, 2);
  expect(moved).toMatchObject({ owner: "codex" });
  expect(board.get(1)!.history.map(h => h.event)).toContain("escalated");
  expect(notices.some(n => n.includes("reason: rounds"))).toBe(false);
});

test("no ledger round signal (no PR, skipped record) leaves escalate_after unchanged", async () => {
  const { tasks } = await rig(() => undefined);
  await reject(tasks, 1);
  expect(await reject(tasks, 2)).toMatchObject({ owner: "codex" });
});

// AC2b and the real ledger: the pin brings the round signal and Previous rounds.
import { writeFileSync, mkdirSync } from "node:fs";
import { buildPacket, packetBrief } from "@staix/agent-review/core";
import { recordHubReview, type HubReviewRecord } from "../src/hub/review-ledger.ts";
import { reviewGit, reviewScratch } from "./helpers/review-fixture.ts";

const cleanups: (() => void)[] = [];
const savedHome = process.env.AGENTHUB_HOME;
afterEach(() => { for (const f of cleanups.splice(0).reverse()) f(); if (savedHome === undefined) delete process.env.AGENTHUB_HOME; else process.env.AGENTHUB_HOME = savedHome; });

function repoWithHeads(stopAfter: number, count: number) {
  const scratch = reviewScratch(cleanups);
  process.env.AGENTHUB_HOME = scratch("ahub-rounds-home-");
  const dir = scratch("ahub-rounds-repo-");
  const git = reviewGit(dir, "throw");
  git("init", "-q", "-b", "main");
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "REVIEW.md"), `# Review\n\n[review]\nstop_after = ${stopAfter}\n`);
  writeFileSync(join(dir, "src/a.ts"), "export const a = 0;\n");
  git("add", "."); git("commit", "-qm", "base");
  git("update-ref", "refs/remotes/origin/main", "main");
  git("checkout", "-qb", "work");
  const heads: string[] = [];
  for (let i = 1; i <= count; i++) { writeFileSync(join(dir, "src/a.ts"), `export const a = ${i};\n`); git("add", "."); git("commit", "-qm", `c${i}`); heads.push(git("rev-parse", "HEAD")); }
  git("checkout", "-q", "main");
  return { dir, heads };
}
const record = (dir: string, head: string, ids: string[]): HubReviewRecord => ({
  task: 1, head, pr: 9, reviewer: "claude", family: "claude", implementer: "codex", implementerFamily: "codex", verdict: "changes_requested",
  findings: ids.map(id => ({ id, pass: "bugs" as const, severity: "important" as const, disposition: "open" as const, rationale: `${id} text`, path: "src/a.ts" })),
  unmet: [], coverage: { reviewed: ["src/a.ts"] }, person: false,
});

test("AC2b with the 0.20.0 pin the brief of a PR with an earlier record carries Previous rounds", () => {
  const { dir, heads } = repoWithHeads(2, 2);
  const target = { cwd: dir, base: "origin/main", privatePath: () => false };
  expect(recordHubReview(record(dir, heads[0]!, ["bugs:one"]), target).kind).toBe("recorded");
  const bundle = buildPacket(dir, { kind: "range", base: "origin/main", head: heads[1]!, pr: 9 });
  const brief = packetBrief(bundle, "inline");
  expect(brief).toContain("Previous rounds:");
  expect(brief).toContain("bugs:one");
});

test("AC3 recordHubReview returns arev's round signal with stop_after read from the merge base REVIEW.md", () => {
  const { dir, heads } = repoWithHeads(2, 3);
  const target = { cwd: dir, base: "origin/main", privatePath: () => false };
  const first = recordHubReview(record(dir, heads[0]!, ["bugs:one"]), target);
  expect(first).toMatchObject({ kind: "recorded", rounds: { round: 1, changesRequested: 1, stop: false } });
  const second = recordHubReview(record(dir, heads[1]!, ["bugs:two"]), target);
  expect(second).toMatchObject({ kind: "recorded", rounds: { round: 2, changesRequested: 2, stop: true, blockingIds: 2, paths: ["src/a.ts"] } });
  // the same head naming only an old id is not a new blocking id: no stop on a third head that repeats
  const third = recordHubReview(record(dir, heads[2]!, ["bugs:two"]), target);
  expect(third).toMatchObject({ kind: "recorded", rounds: { stop: false } });
});
