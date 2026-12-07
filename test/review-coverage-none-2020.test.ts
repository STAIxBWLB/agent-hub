import { afterEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildReviewBrief } from "../src/hub/review-brief.ts";
import { Board } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import { BasePeer } from "../src/hub/peers.ts";
import { loadRouting } from "../src/hub/routing.ts";
import { sdlcConfig } from "../src/hub/sdlc.ts";
import { Tasks } from "../src/hub/tasks.ts";
import { inReview, reviewBriefFixture, reviewScratch } from "./helpers/review-fixture.ts";

// #2020: a code-task verdict that accounts for none of the review brief is refused in every lifecycle mode before any effect.
const cleanup: (() => void)[] = [];
afterEach(() => { for (const f of cleanup.splice(0).reverse()) f(); });
const scratch = reviewScratch(cleanup);
const policy = { privatePath: (path: string) => path === "private.txt", nameable: () => true };
class Idle extends BasePeer { async deliver() {} async start() { this.setState("idle"); } async stop() {} }

async function rig(mode: "advise" | "enforce", unavailable = false, reviewLedger?: ConstructorParameters<typeof Tasks>[0]["reviewLedger"]) {
  const { dir, head } = reviewBriefFixture(scratch, "brief");
  const board = new Board(join(scratch("ahub-none-board-"), "hub.db")); cleanup.push(() => board.close());
  const bus = new Bus({ batchMs: 0 });
  for (const id of ["codex", "claude"]) { const p = new Idle(id, 60_000); bus.add(p); await p.start(); }
  const records: unknown[] = [];
  const tasks = new Tasks({ board, bus, cwd: dir, project: "fixture", routing: () => loadRouting(dir), notify: () => {}, sdlc: { config: () => sdlcConfig({ mode }) },
    reviewBrief: task => unavailable ? { unavailable: "no default branch" } : buildReviewBrief(dir, task.refs.commit, policy),
    reviewLedger: reviewLedger ?? ((_task, input) => { records.push(input); return { kind: "recorded" } as never; }) });
  const t = inReview(board, head);
  return { tasks, board, t, records, history: () => board.get(t.id)!.history.length };
}
const message = /coverage: \d+ reviewable path\(s\) of the review brief are not accounted for: .*Pass coverage \{reviewed, skipped: \[\{path, reason\}\]\}\./;

for (const mode of ["advise", "enforce"] as const) for (const verdict of ["approved", "changes_requested"] as const)
  test(`${mode}: a ${verdict} verdict with no coverage is refused with the enforce message, and nothing is written`, async () => {
    const { tasks, t, records, history, board } = await rig(mode);
    const before = history();
    await expect(tasks.review("claude", t.id, verdict, "no coverage given")).rejects.toThrow(message);
    await expect(tasks.review("claude", t.id, verdict, "empty coverage", undefined, undefined, { reviewed: [] })).rejects.toThrow(message);
    expect(history()).toBe(before);
    expect(board.get(t.id)!.state).toBe("in_review");
    expect(records).toHaveLength(0);
  });

test("advise: partial coverage records as before, with the gap in the note and a ledger record", async () => {
  const { tasks, t, records } = await rig("advise");
  const done = await tasks.review("claude", t.id, "approved", "looks fine", undefined, undefined, { reviewed: ["src/a.ts"] });
  expect(done.history.findLast(h => h.event === "approved")!.note).toContain("Coverage gap (");
  expect(records).toHaveLength(1);
});

test("advise: partial coverage on a changes_requested verdict records too", async () => {
  const { tasks, t, records } = await rig("advise");
  const done = await tasks.review("claude", t.id, "changes_requested", "fix it", ["fix a"], undefined, { reviewed: ["src/a.ts"] });
  expect(records).toHaveLength(1);
  expect(done.history.findLast(h => h.event === "changes_requested")!.note ?? "").toContain("Coverage gap (");
});

test("advise: an unavailable brief keeps today's note and writes no ledger record with empty coverage", async () => {
  const { tasks, t, records } = await rig("advise", true);
  const done = await tasks.review("claude", t.id, "approved", "ok");
  expect(done.history.findLast(h => h.event === "approved")!.note).toContain("Coverage unknown: the review brief is unavailable");
  expect(records).toHaveLength(0);
});

test("a rejection pins the task's commit and lifecycle receipt: a receipt that moves during the privacy screen refuses the verdict", async () => {
  const { dir, head } = reviewBriefFixture(scratch, "brief");
  mkdirSync(join(dir, ".agenthub"), { recursive: true });
  writeFileSync(join(dir, ".agenthub", "routing.toml"), readFileSync(join(import.meta.dir, "../templates/routing.toml"), "utf8").replace('pii_screen = "off"', 'pii_screen = "local"'));
  const board = new Board(join(scratch("ahub-none-pin-"), "hub.db")); cleanup.push(() => board.close());
  const bus = new Bus({ batchMs: 0 });
  for (const id of ["codex", "claude"]) { const p = new Idle(id, 60_000); bus.add(p); await p.start(); }
  let t!: ReturnType<typeof inReview>;
  const tasks = new Tasks({ board, bus, cwd: dir, project: "fixture", routing: () => loadRouting(dir), notify: () => {}, sdlc: { config: () => sdlcConfig({ mode: "advise" }) },
    reviewBrief: task => buildReviewBrief(dir, task.refs.commit, policy),
    // the privacy screen runs after the coverage check: the receipt changes while the verdict waits on it
    piiScreen: async () => { board.update(t.id, "claude", "receipt moved", { sdlc: { ...(board.get(t.id)!.sdlc ?? {}), reviewedHead: "c".repeat(40) } as never }); return { label: "clear" as const, ms: 0 }; } });
  t = inReview(board, head);
  await expect(tasks.review("claude", t.id, "changes_requested", "Ask Alice Kim about the fix", ["fix a"], undefined, { reviewed: ["src/a.ts"] })).rejects.toThrow(/commit or lifecycle receipt changed during the verdict/);
});

test("an unknown-brief approval retries the failed prior head and omits the current head", async () => {
  const attempts: string[] = [];
  const { tasks, t, board } = await rig("advise", false, (_task, input) => {
    attempts.push(input.head);
    if (attempts.length === 1) throw new Error("ledger temporarily unavailable");
    return { kind: "recorded", id: "retried" };
  });
  const first = t.refs.commit!;
  await tasks.review("claude", t.id, "changes_requested", "revise", undefined, first, { reviewed: ["src/a.ts"] });
  expect(attempts).toEqual([first]);
  const nextHead = "b".repeat(40);
  board.update(t.id, "codex", "done", { state: "in_review", reviewer: "claude", refs: { commit: nextHead } });
  const done = await tasks.review("claude", t.id, "approved", "ok", undefined, nextHead);
  expect(done.state).toBe("approved");
  expect(done.history.findLast(entry => entry.event === "approved")?.note).toContain("Coverage unknown");
  expect(attempts).toEqual([first, first]);
});
