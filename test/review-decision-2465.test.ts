import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { gateReport, readLedger, roundSignal } from "@staix/agent-review/core";
import { Board } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import { reviewCaptureExcluded } from "../src/hub/memory-policy.ts";
import { recordHubReview } from "../src/hub/review-ledger.ts";
import { activeReviewStop, stopDecision } from "../src/hub/review-stop.ts";
import { loadRouting } from "../src/hub/routing.ts";
import { sdlcConfig } from "../src/hub/sdlc.ts";
import { Tasks } from "../src/hub/tasks.ts";
import { reviewGit, reviewScratch } from "./helpers/review-fixture.ts";

const cleanup: (() => void)[] = [], scratch = reviewScratch(cleanup);
const saved = process.env.AGENTHUB_HOME;
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close();
  if (saved === undefined) delete process.env.AGENTHUB_HOME; else process.env.AGENTHUB_HOME = saved;
});
const quote = "private-choice-canary", reason = "Keep the parser scope small";
const decision = { id: 1, choice: "narrow", reason, quote };
function fixture(count = 1, hold = false) {
  const dir = scratch("decision-repo-"), home = scratch("decision-home-");
  process.env.AGENTHUB_HOME = home;
  const git = reviewGit(dir, "throw");
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", "https://github.com/owner/repo.git");
  git("commit", "--allow-empty", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", base);
  let head = base;
  const add = (i: number) => {
    writeFileSync(join(dir, "a.ts"), `export const a = ${i};\n`);
    git("add", "."); git("commit", "-qm", "change");
    head = git("rev-parse", "HEAD");
    return recordHubReview({ task: 1, head, reviewer: "claude", family: "claude", implementer: "codex",
      implementerFamily: "codex", pr: 7, verdict: "changes_requested", unmet: [], person: false,
      coverage: { reviewed: ["a.ts"] }, findings: [{ id: "bugs:missing-parser-case-" + i, pass: "bugs", severity: "important",
        disposition: "open", rationale: "missing case" }] }, { cwd: dir, base, privatePath: () => false });
  };
  for (let i = 1; i <= count; i++) add(i);
  const dbPath = join(home, "hub.db"), board = new Board(dbPath);
  cleanup.push(() => board.close());
  const row = board.propose("user", { title: "case", class: "implement", refs: { commit: head } });
  board.update(row.id, "codex", "accepted", { owner: "codex", state: "in_progress" });
  const task = board.update(row.id, "codex", "done", { owner: "codex", reviewer: "claude", state: "in_review", sdlc: { stage: "review", repo: "owner/repo", pr: 7, head } });
  const latest = readLedger(dir).findLast(e => e.type === "record");
  const control = hold ? stopDecision(task, { ...roundSignal(readLedger(dir), 7, 5), stop: true, record: latest?.id }) : undefined;
  board.update(1, "claude", "changes_requested", { state: "changes_requested" }, "check", {}, task.history.length, undefined, undefined, control);
  const live = { headRefOid: head, baseRefOid: base, state: "OPEN", number: 7 };
  const state = { reads: 0, private: false, roster: true, during: () => {} };
  const bus = new Bus({ batchMs: 0, rostered: () => state.roster });
  const tasks = new Tasks({ board, bus, roles: { codex: ["conductor"] }, routing: () => loadRouting(dir),
    cwd: dir, project: "fixture", privateTurn: () => state.private, notify: () => {},
    sdlc: { config: () => sdlcConfig({ mode: "advise" }), gh: async () => {
      state.reads++; state.during(); return { code: 0, stdout: JSON.stringify(live) };
    } } });
  const decide = (input: unknown = decision, peer = "codex") => tasks.reviewDecide(peer, input, () => {});
  return { dir, head, dbPath, board, tasks, decide, live, state, add, row: () => board.get(1)! };
}

test("#2465 one reported decision releases both holds without reassignment, approval or quote projection", async () => {
  const f = fixture(5, true);
  expect(roundSignal(readLedger(f.dir), 7, 5).latched).toBe(true);
  expect(activeReviewStop(f.row())).toBeDefined();
  const reply = await f.decide();
  expect(reply).toContain(reason);
  const { renderReviewDecision } = await import("../src/cli/task-output.ts");
  const { paint } = await import("../src/cli/console-state.ts");
  const shown = renderReviewDecision(JSON.parse(reply), 100).map(line => paint(line, false)).join(" ");
  for (const value of ["codex", "narrow", "owner/repo#7", reason]) expect(shown).toContain(value);
  expect(shown).not.toContain(quote);
  expect(activeReviewStop(f.row())).toBeUndefined();
  expect(f.row()).toMatchObject({ owner: "codex", state: "changes_requested" });
  expect(f.row().history.at(-1)).toMatchObject({ by: "codex", note: expect.stringContaining("person") });
  const events = readLedger(f.dir);
  expect(events.at(-1)).toMatchObject({ type: "decision", as: "narrow", by: "agent", actor: "codex", delegation: { basis: "reported" } });
  expect(roundSignal(events, 7, 5).latched).toBe(false);
  expect(gateReport(f.dir, { head: f.head, pr: 7 }).ok).toBe(false);
  expect(JSON.stringify([events, f.row(), reply])).not.toContain(quote);
  const db = new Database(f.dbPath, { readonly: true });
  try { expect(db.query("SELECT quote FROM review_decisions").all()).toEqual([{ quote }]); } finally { db.close(); }
  await expect(f.decide()).rejects.toThrow();
  expect(readLedger(f.dir)).toEqual(events);
}, 60000);

test("#2465 accept only a named current finding and reject stale heads and missing reasons", async () => {
  const f = fixture(), before = readLedger(f.dir);
  const input = { ...decision, choice: "accepted", finding: "bugs:missing-parser-case-1" };
  for (const bad of [{ ...input, reason: "" }, { ...input, finding: "bugs:unknown" }, { ...input, head: f.head }])
    await expect(f.decide(bad)).rejects.toThrow();
  f.live.headRefOid = "f".repeat(40);
  await expect(f.decide(input)).rejects.toThrow();
  expect(readLedger(f.dir)).toEqual(before);
  f.live.headRefOid = f.head;
  await f.decide(input);
  expect(readLedger(f.dir).at(-1)).toMatchObject({ type: "resolve", finding: input.finding, as: "accepted", actor: "codex", delegation: { basis: "reported" } });
  await expect(f.decide(input)).rejects.toThrow();
  await expect(f.decide({ ...input, reason: "different reason" })).rejects.toThrow();
  expect(f.row().state).toBe("changes_requested");
});

test("#2465 authority and quote checks precede discovery and observer capture", async () => {
  const f = fixture(), before = f.row();
  for (const peer of ["user", "claude", "codex~other", "hub"]) await expect(f.decide(decision, peer)).rejects.toThrow();
  for (const q of [undefined, "", "  "]) await expect(f.decide({ ...decision, quote: q })).rejects.toThrow();
  f.state.roster = false; await expect(f.decide()).rejects.toThrow();
  f.state.roster = true; f.state.private = true; await expect(f.decide()).rejects.toThrow();
  expect(f.state.reads).toBe(0);
  expect(f.row()).toEqual(before);
  expect(reviewCaptureExcluded("hub_review_decide", JSON.stringify(decision))).toBe(true);
});

test("#2465 retry after interrupted board write uses the original ledger receipt exactly once", async () => {
  const f = fixture(5, true);
  const save = f.board.recordReviewDecision.bind(f.board);
  f.board.recordReviewDecision = () => { throw new Error(quote); };
  await expect(f.decide()).rejects.toThrow("AREV recorded the decision. Board update failed");
  expect(activeReviewStop(f.row())).toBeDefined();
  const events = readLedger(f.dir);
  expect(events.filter(e => e.type === "decision")).toHaveLength(1);
  f.board.recordReviewDecision = save;
  await f.decide();
  expect(readLedger(f.dir)).toEqual(events);
  expect(activeReviewStop(f.row())).toBeUndefined();
}, 60000);

test("#2465 board alone and ledger alone each need only one decision", async () => {
  const f = fixture(1, true);
  const events = readLedger(f.dir);
  await f.decide();
  expect(readLedger(f.dir)).toEqual(events);
  expect(activeReviewStop(f.row())).toBeUndefined();
  const g = fixture(5);
  await g.decide();
  expect(readLedger(g.dir).at(-1)?.type).toBe("decision");
  expect(g.row().history.at(-1)?.reviewRelease).toBeUndefined();
}, 60000);

test("#2465 newer record, changed PR and lost authority during discovery each prevent writes", async () => {
  const f = fixture(1, true);
  const before = f.row(), events = readLedger(f.dir);
  f.state.during = () => { if (f.state.reads === 2) f.live.state = "CLOSED"; };
  await expect(f.decide()).rejects.toThrow();
  f.live.state = "OPEN";
  f.state.during = () => { f.state.roster = false; };
  await expect(f.decide()).rejects.toThrow();
  expect(readLedger(f.dir)).toEqual(events);
  f.state.roster = true;
  f.state.during = () => { f.state.during = () => {}; f.add(2); };
  await expect(f.decide()).rejects.toThrow();
  expect(readLedger(f.dir).map(e => e.type)).toEqual(["packet", "record", "packet", "record"]);
  expect(f.row()).toEqual(before);
});

test("#2465 only the supported contract offers reported decisions and conversational notices", async () => {
  const core = await import("@staix/agent-review/core");
  const { decisionCapable } = await import("../src/hub/review-decision.ts");
  const { roundsAction } = await import("../src/hub/review-stop.ts");
  expect(decisionCapable()).toBe(true);
  expect(decisionCapable({ ...core, CORE_CONTRACT: "4.2.0" } as unknown as typeof core)).toBe(false);
  const f = fixture(1, true);
  const advice = roundsAction(f.row(), true, f.dir, true);
  expect(advice).toContain("hub_review_decide");
  expect(advice).not.toMatch(/arev decide|ahub task escalate/);
  expect(roundsAction(f.row(), true, f.dir)).toContain("arev decide");
});

test("#2465 only the current direct conductor transport reaches the decision writer", async () => {
  const { taskOpBody } = await import("../src/hub/control/hub-tools.ts");
  const { classifyPeerCommand, liveTestRefusal } = await import("../src/cli/identity.ts");
  expect(classifyPeerCommand("task", ["review-decide", "1"])).toBe("conductor");
  expect(liveTestRefusal("task", ["review-decide", "1"])).toBe(true);
  const data = { peer: "codex", role: "tools", closed: false, externalOwner: undefined as unknown };
  const socket = { data, readyState: WebSocket.OPEN } as unknown as Parameters<typeof taskOpBody>[6];
  let delegated = true, writes = 0;
  const no = () => false;
  const scope = {
    startupSpecPending: no, reviewObserverHeld: no, reviewObserverInput: no, contextPii: no, recoveryActive: no,
    config: { roles: { codex: ["conductor"] } }, turns: new Map(), membershipAllowed: () => true,
    bus: { peers: new Map([["codex", { state: "idle" }]]), lastDeliveredTo: () => [] },
    childToolAuthority: { getStore: () => delegated },
    tasks: { reviewDecide: () => { writes++; return "recorded"; } },
  } as unknown as Parameters<typeof taskOpBody>[0];
  const run = () => taskOpBody(scope, "codex", "hub_review_decide", decision, false, false, socket);
  await expect(run()).rejects.toThrow();
  delegated = false; data.externalOwner = {};
  await expect(run()).rejects.toThrow();
  data.externalOwner = undefined; data.closed = true;
  await expect(run()).rejects.toThrow();
  data.closed = false;
  expect(await run()).toBe("recorded");
  expect(writes).toBe(1);
});
