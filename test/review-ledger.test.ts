import { afterEach, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Refusal, appendPacketEvent, buildPacket, gateReport, ledgerPath, packetSettings, readLedger, recordReview, resolveFinding } from "@staix/agent-review/core";
import { Board } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import { loadRouting } from "../src/hub/routing.ts";
import { sdlcConfig } from "../src/hub/sdlc.ts";
import { Tasks } from "../src/hub/tasks.ts";
import { buildReviewBrief } from "../src/hub/review-brief.ts";
import { PreEffectToolRefusal } from "../src/hub/tool-refusal.ts";
import { recordHubReview, undescribedFindings, LedgerRefusal, type HubReviewRecord } from "../src/hub/review-ledger.ts";
import { inReview, legacyReviewWriter, reviewGit, reviewScratch } from "./helpers/review-fixture.ts";

// #1874 V4 step 5: a head-bound hub verdict is recorded in the AREV ledger and `arev gate` answers for it.
const cleanup: (() => void)[] = [];
const saved = process.env.AGENTHUB_HOME;
afterEach(() => { for (const f of cleanup.splice(0).reverse()) f(); if (saved === undefined) delete process.env.AGENTHUB_HOME; else process.env.AGENTHUB_HOME = saved; });
const scratch = reviewScratch(cleanup);
const privatePath = (path: string) => path === "private.txt";

function fixture({ threePaths = false } = {}) {
  const home = scratch("ahub-ledger-home-"); process.env.AGENTHUB_HOME = home;
  const dir = scratch("ahub-ledger-repo-");
  const git = reviewGit(dir, "throw");
  git("init", "-q", "-b", "main");
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "REVIEW.md"), "# Review\nRULES\n");
  writeFileSync(join(dir, "src/a.ts"), "export const a = 1;\n");
  git("add", "."); git("commit", "-qm", "base");
  git("update-ref", "refs/remotes/origin/main", "main");
  git("checkout", "-qb", "work");
  writeFileSync(join(dir, "src/a.ts"), "export const a = 2;\nexport const b = 3;\n");
  writeFileSync(join(dir, "src/b.ts"), "export const b = 1;\n");
  if (threePaths) writeFileSync(join(dir, "src/c.ts"), "export const c = 1;\n");
  git("add", "."); git("commit", "-qm", "work");
  const head = git("rev-parse", "HEAD");
  git("checkout", "-q", "main");
  const units = buildPacket(dir, { kind: "range", base: "origin/main", head }).packet.units.map(unit => unit.path);
  return { dir, home, head, units, git };
}

// These cases assert the pre-contract-4 split between an approval and its resolve events.
function legacyVerdict(review: HubReviewRecord, destination: Parameters<typeof recordHubReview>[1], contract = "3.1.2") {
  const writer = legacyReviewWriter();
  return recordHubReview(review, { record: writer.recordReview, resolve: writer.resolveFinding, ...destination }, contract);
}

const target = (dir: string) => ({ cwd: dir, base: "origin/main", privatePath });
const input = (head: string, units: string[], over: Partial<HubReviewRecord> = {}): HubReviewRecord => ({
  task: 7, head, reviewer: "claude", family: "claude", implementer: "codex", implementerFamily: "codex", verdict: "approved",
  findings: [], unmet: [], coverage: { reviewed: units }, person: false, ...over,
});
const finding = (id: string, over: Record<string, unknown> = {}) => ({ id, pass: "bugs" as const, severity: "important" as const, disposition: "open" as const, rationale: `${id} text`, ...over });

test("an approved head gates ok, naming the chosen peer and family in the record", () => {
  const { dir, head, units } = fixture();
  const out = recordHubReview(input(head, units), target(dir));
  expect(out.kind).toBe("recorded");
  const gate = gateReport(dir, { head });
  expect(gate.open).toEqual([]);
  expect(gate.ok).toBe(true);
  const record = readLedger(dir).findLast(event => event.type === "record");
  expect(record?.type === "record" && record.record.reviewer).toMatchObject({ id: "claude", modelFamily: "anthropic", started: "self", implementer: "codex", sameFamilyFallback: false });
});

test("a changes_requested head fails the gate until its blocking finding is resolved, by a later disposition", () => {
  const recordHubReview = legacyVerdict;
  const { dir, head, units } = fixture();
  recordHubReview(input(head, units, { verdict: "changes_requested", findings: [finding("bugs:off-by-one")] }), target(dir));
  expect(gateReport(dir, { head }).open.join("\n")).toContain("blocking findings are open: bugs:off-by-one");
  // The same head, the same finding, now fixed: a resolution is appended, never a second record.
  const events = () => readLedger(dir);
  const records = events().filter(event => event.type === "record").length;
  const out = recordHubReview(input(head, units, { findings: [finding("bugs:off-by-one", { disposition: "fixed" })] }), target(dir));
  expect(out).toEqual({ kind: "resolved", count: 1 });
  expect(events().filter(event => event.type === "record").length).toBe(records);
  expect(events().filter(event => event.type === "resolve").length).toBe(1);
  expect(gateReport(dir, { head }).ok).toBe(true);
  // The same disposition again changes nothing.
  expect(recordHubReview(input(head, units, { findings: [finding("bugs:off-by-one", { disposition: "fixed" })] }), target(dir))).toEqual({ kind: "unchanged" });
});

test("an unmet-only rejection becomes semantic blocking findings and fails the gate until each is resolved", () => {
  const { dir, head, units } = fixture();
  recordHubReview(input(head, units, { verdict: "changes_requested", unmet: ["Tests are missing for b.ts", "Docs not updated"] }), target(dir));
  const open = gateReport(dir, { head }).open.join("\n");
  expect(open).toContain("compliance:unmet-tests-are-missing-for-b-ts");
  expect(open).toContain("compliance:unmet-docs-not-updated");
  resolveFinding(dir, "compliance:unmet-tests-are-missing-for-b-ts", { as: "fixed", person: false, head });
  expect(gateReport(dir, { head }).ok).toBe(false);
  resolveFinding(dir, "compliance:unmet-docs-not-updated", { as: "fixed", person: false, head });
  expect(gateReport(dir, { head }).ok).toBe(true);
  // A rejection with no finding and no unmet item is still a rejection: the verdict itself is the finding.
  const other = fixture();
  recordHubReview(input(other.head, other.units, { verdict: "changes_requested" }), target(other.dir));
  expect(gateReport(other.dir, { head: other.head }).open.join("\n")).toContain("compliance:changes-requested");
});

test("a verdict that leaves a unit out of its coverage records it as skipped, so the gate names it", () => {
  const { dir, head, units } = fixture();
  recordHubReview(input(head, units, { coverage: { reviewed: [units[0]!] } }), target(dir));
  const gate = gateReport(dir, { head });
  expect(gate.ok).toBe(false);
  expect(gate.open.join("\n")).toContain(`coverage:${units[1]}`);
});

test("a subject that touches a withheld path is a skip that writes nothing", () => {
  const { dir, head, units, home } = fixture();
  expect(recordHubReview(input(head, units), { ...target(dir), privatePath: path => path === "src/b.ts" })).toMatchObject({ kind: "skipped", why: expect.stringContaining("no AREV record is written") });
  expect(readdirSync(home)).toEqual([]);
});

function tasksFor(dir: string, over: Record<string, unknown> = {}) {
  const board = new Board(join(scratch("ahub-ledger-board-"), "hub.db")); cleanup.push(() => board.close());
  const notices: string[] = [];
  const tasks = new Tasks({ board, bus: new Bus({ batchMs: 0 }), cwd: dir, project: "fixture", routing: () => loadRouting(dir), notify: line => { notices.push(line); },
    sdlc: { config: () => sdlcConfig({ mode: "off" }) }, ...over });
  return { board, tasks, notices };
}
test("hub_review records its verdict through the daemon's hook, and the gate agrees", async () => {
  const { dir, head, units } = fixture();
  const { board, tasks } = tasksFor(dir, { reviewLedger: (_t: unknown, i: HubReviewRecord) => recordHubReview(i, target(dir)) });
  const t = inReview(board, head);
  await tasks.review("claude", t.id, "approved", "fine", undefined, undefined, { reviewed: units });
  expect(board.get(t.id)!.state).toBe("approved");
  const gate = gateReport(dir, { head });
  expect(gate.open).toEqual([]);
  expect(gate.ok).toBe(true);
});

test("arev show lists a hub review under its PR (#1983)", async () => {
  const { dir, head, units, home } = fixture();
  const { board, tasks } = tasksFor(dir, { reviewLedger: (_t: unknown, i: HubReviewRecord) => recordHubReview(i, target(dir)) });
  const t = inReview(board, head);
  board.update(t.id, "user", "fixture PR receipt", { sdlc: { stage: "review", pr: 42 } });
  await tasks.review("claude", t.id, "approved", "fine", undefined, undefined, { reviewed: units });
  const event = readLedger(dir).findLast(row => row.type === "record");
  expect(event?.type === "record" && event.record.packet.subject).toMatchObject({ head, pr: 42 });

  const bin = new URL("../bin/arev.js", import.meta.resolve("@staix/agent-review/core"));
  const show = Bun.spawnSync([process.execPath, "--no-env-file", Bun.fileURLToPath(bin), "show", "--pr", "42", "--json"], { cwd: dir, env: { ...process.env, AGENTHUB_HOME: home } });
  expect(show.exitCode).toBe(0);
  expect(JSON.parse(show.stdout.toString())).toMatchObject({ head, pr: 42, verdict: "approved" });
});

test("a PII task and a private turn write nothing under the review home, whatever the verdict says", async () => {
  const { dir, head, units, home } = fixture();
  let calls = 0;
  const hook = (_t: unknown, i: HubReviewRecord) => { calls++; return recordHubReview(i, target(dir)); };
  const pii = tasksFor(dir, { reviewLedger: hook });
  const t = pii.board.propose("local", { title: "private fixture", class: "implement", signals: ["pii_path"], refs: { commit: head } });
  pii.board.update(t.id, "local", "accepted", { state: "in_progress", owner: "local", reviewer: "claude" });
  pii.board.update(t.id, "local", "done", { state: "in_review", reviewer: "claude" }, "done");
  await pii.tasks.review("claude", t.id, "changes_requested", "CANARY-7f3a note", ["CANARY-7f3a unmet"], undefined, { reviewed: units }, [finding("bugs:canary", { rationale: "CANARY-7f3a" })]).catch((e: Error) => e);
  // The verdicts did land on the board (or were refused for another reason, which the assertion names); only the ledger stayed empty.
  expect(pii.board.get(t.id)!.history.some(h => h.event === "changes_requested")).toBe(true);
  const turn = tasksFor(dir, { reviewLedger: hook, privateTurn: () => true });
  const u = inReview(turn.board, head);
  await turn.tasks.review("claude", u.id, "approved", "CANARY-7f3a", undefined, undefined, { reviewed: units });
  expect(turn.board.get(u.id)!.state).toBe("approved");
  expect(calls).toBe(0);
  expect(readdirSync(home)).toEqual([]);
  expect(() => readFileSync(ledgerPath(dir))).toThrow();
});

test("a failed ledger write leaves the verdict on the board, is reported with its cause, and the next verdict records once", async () => {
  const recordHubReview = legacyVerdict;
  const { dir, head, units } = fixture();
  let fail = true;
  const { board, tasks, notices } = tasksFor(dir, { reviewLedger: (_t: unknown, i: HubReviewRecord) => {
    if (fail) throw new Error("the AREV ledger refused the record (disk full); next: free space and retry");
    return recordHubReview(i, target(dir));
  } });
  const t = inReview(board, head);
  await tasks.review("claude", t.id, "changes_requested", "no", undefined, undefined, { reviewed: units }, [finding("bugs:x")]);
  expect(board.get(t.id)!.history.some(h => h.event === "changes_requested")).toBe(true);
  expect(notices.join("\n")).toContain("review saved but the AREV record for");
  expect(notices.join("\n")).toContain("disk full");
  expect(() => readFileSync(ledgerPath(dir))).toThrow();
  // The owner files the same head again and the reviewer disposes of the finding: the pending verdict is written first, once.
  fail = false;
  board.update(t.id, "codex", "done", { state: "in_review", reviewer: "claude" }, "done");
  await tasks.review("claude", t.id, "approved", "ok", undefined, undefined, { reviewed: units }, [finding("bugs:x", { disposition: "fixed" })]);
  const events = readLedger(dir);
  expect(events.filter(event => event.type === "record").length).toBe(1);
  expect(events.filter(event => event.type === "resolve").length).toBe(1);
  expect(gateReport(dir, { head }).ok).toBe(true);
});

test("#2315: a contract-4 refusal of today's verdict keeps an earlier retry queued for the next one", async () => {
  const recordHubReview = legacyVerdict;
  const { dir, head, units } = fixture();
  let mode: "fail" | "refuse" | "write" = "fail";
  const { board, tasks } = tasksFor(dir, { reviewLedger: (_t: unknown, i: HubReviewRecord) => {
    if (mode === "refuse" && i.verdict === "approved")
      throw new LedgerRefusal("the AREV ledger refused the record (contract 4 refuses an approval while these blocking findings of PR 42 are open: bugs:x); next: answer each in the verdict with a disposition and its evidence",
        "answer each in the verdict with a disposition and its evidence");
    if (mode !== "write") throw new Error("the AREV ledger refused the record (disk full); next: free space and retry");
    return recordHubReview(i, target(dir));
  } });
  const t = inReview(board, head);
  await tasks.review("claude", t.id, "changes_requested", "no", undefined, undefined, { reviewed: units }, [finding("bugs:x")]);
  // Today's approval is refused by the core while the rejection's own write is still failing: the refusal must not take the queued verdict with it.
  mode = "refuse";
  board.update(t.id, "codex", "done", { state: "in_review", reviewer: "claude" }, "done");
  const error = await tasks.review("claude", t.id, "approved", "ok", undefined, undefined, { reviewed: units }).catch((e: Error) => e);
  expect(error).toBeInstanceOf(PreEffectToolRefusal);
  expect(board.get(t.id)!.state).toBe("in_review");
  expect(readLedger(dir).filter(event => event.type === "record")).toEqual([]);
  // The next verdict retries the rejection first, so its recorded verdict is what the ledger now holds before the approval's own answer.
  mode = "write";
  await tasks.review("claude", t.id, "approved", "ok", undefined, undefined, { reviewed: units }, [finding("bugs:x", { disposition: "fixed" })]);
  const events = readLedger(dir);
  expect(events.filter(event => event.type === "record").map(event => event.type === "record" ? event.record.verdict : "")).toEqual(["changes_requested"]);
  expect(events.filter(event => event.type === "resolve").map(event => event.type === "resolve" ? [event.finding, event.as] : [])).toEqual([["bugs:x", "fixed"]]);
  expect(gateReport(dir, { head }).ok).toBe(true);
});

test("hub_task_show says arev gate will not pass a private task's head", () => {
  const { dir, head } = fixture();
  const { board, tasks } = tasksFor(dir);
  const t = board.propose("local", { title: "private fixture", class: "implement", signals: ["pii_path"], refs: { commit: head } });
  expect(tasks.publicView(board.get(t.id)!).arevGate).toContain("arev gate will not pass its head");
});

test("an approval at a head the hub rejected before settles the rejection's blocking findings, so the gate agrees with the board", () => {
  const recordHubReview = legacyVerdict;
  const { dir, head, units } = fixture();
  recordHubReview(input(head, units, { verdict: "changes_requested", unmet: ["Tests are missing"] }), target(dir));
  expect(gateReport(dir, { head }).ok).toBe(false);
  expect(recordHubReview(input(head, units), target(dir))).toEqual({ kind: "resolved", count: 1 });
  expect(gateReport(dir, { head }).ok).toBe(true);
  // A rejection with no finding at all: its compliance:changes-requested finding is settled the same way.
  const other = fixture();
  recordHubReview(input(other.head, other.units, { verdict: "changes_requested" }), target(other.dir));
  recordHubReview(input(other.head, other.units), target(other.dir));
  expect(gateReport(other.dir, { head: other.head }).ok).toBe(true);
  // A finding the approval still carries open stays open.
  const third = fixture();
  recordHubReview(input(third.head, third.units, { verdict: "changes_requested", findings: [finding("bugs:still")] }), target(third.dir));
  recordHubReview(input(third.head, third.units, { findings: [finding("bugs:still")] }), target(third.dir));
  expect(gateReport(third.dir, { head: third.head }).open.join("\n")).toContain("bugs:still");
});

test("a withheld-path subject is not queued for a retry, and the reader is told once", async () => {
  const { dir, head, units } = fixture();
  let calls = 0;
  const { board, tasks, notices } = tasksFor(dir, { reviewLedger: (_t: unknown, i: HubReviewRecord) => { calls++; return recordHubReview(i, { ...target(dir), privatePath: path => path === "src/b.ts" }); } });
  const t = inReview(board, head);
  await tasks.review("claude", t.id, "changes_requested", "no", undefined, undefined, { reviewed: units }, [finding("bugs:x")]);
  board.update(t.id, "codex", "done", { state: "in_review", reviewer: "claude" }, "done");
  await tasks.review("claude", t.id, "approved", "ok", undefined, undefined, { reviewed: units });
  // One call per verdict: the first was a skip, so nothing was pending when the second ran.
  expect(calls).toBe(2);
  expect(notices.filter(line => line.includes("no AREV record for")).length).toBe(2);
  expect(notices.join("\n")).not.toContain("was not written");
});

function adviseCoverageFixture(ledger = true) {
  const { dir, head, units } = fixture({ threePaths: true });
  const { board, tasks } = tasksFor(dir, {
    sdlc: { config: () => sdlcConfig({ mode: "advise" }) },
    reviewBrief: () => buildReviewBrief(dir, head, { privatePath, nameable: () => true }),
    ...(ledger ? { reviewLedger: (_task: unknown, review: HubReviewRecord) => recordHubReview(review, target(dir)) } : {}),
  });
  const task = inReview(board, head);
  expect(units).toEqual(["src/a.ts", "src/b.ts", "src/c.ts"]);
  return { dir, head, units, board, tasks, task, partial: { reviewed: units.slice(0, 2) } };
}

test("#2013 AC1: advise refuses a ledger-bound coverage gap before effects", async () => {
  const { dir, board, tasks, task, partial } = adviseCoverageFixture();
  const before = board.get(task.id);
  const verdict = tasks.review("claude", task.id, "approved", "fine", undefined, undefined, partial, []);
  await expect(verdict).rejects.toBeInstanceOf(PreEffectToolRefusal);
  await expect(verdict).rejects.toThrow("coverage: 1 reviewable path(s) of the review brief are not accounted for: src/c.ts");
  expect(board.get(task.id)).toEqual(before);
  expect(() => readFileSync(ledgerPath(dir))).toThrow();
  expect(tasks.briefText(task)).toContain("This is required for an approval recorded in the AREV ledger.");
});

test("#2013 AC2: complete advise coverage records an approval that passes the gate", async () => {
  const { dir, head, units, board, tasks, task } = adviseCoverageFixture();
  await tasks.review("claude", task.id, "approved", "fine", undefined, undefined, { reviewed: units }, []);
  expect(board.get(task.id)?.state).toBe("approved");
  expect(readLedger(dir).filter(event => event.type === "record")).toHaveLength(1);
  expect(gateReport(dir, { head })).toMatchObject({ ok: true, open: [] });
});

test("#2013 AC3: advise changes requested still records the gap as skipped", async () => {
  const { dir, head, board, tasks, task, partial } = adviseCoverageFixture();
  await tasks.review("claude", task.id, "changes_requested", "needs work", undefined, undefined, partial, []);
  expect(board.get(task.id)?.history.some(row => row.event === "changes_requested")).toBe(true);
  const event = readLedger(dir).findLast(row => row.type === "record");
  expect(event?.type === "record" && event.record.coverage.skipped).toContainEqual({
    path: "src/c.ts", reason: "not accounted for in the verdict's coverage",
  });
  expect(gateReport(dir, { head }).open.join("\n")).toContain("coverage:src/c.ts");
});

test("#2013 AC4: advise without AREV still records the approval and notes the gap", async () => {
  const { dir, board, tasks, task, partial } = adviseCoverageFixture(false);
  await tasks.review("claude", task.id, "approved", "fine", undefined, undefined, partial, []);
  expect(board.get(task.id)).toMatchObject({ state: "approved" });
  expect(board.get(task.id)?.history.findLast(row => row.event === "approved")?.note).toContain("Coverage gap (1): src/c.ts");
  expect(() => readFileSync(ledgerPath(dir))).toThrow();
});

for (const hiddenBy of ["text pattern", "private path"] as const) {
  test(`#2013 distinguishes brief and ledger path privacy: ${hiddenBy}`, async () => {
    const { dir, head, units } = fixture({ threePaths: true });
    const hidden = "src/b.ts";
    const policyPrivatePath = (path: string) => hiddenBy === "private path" && path === hidden;
    const routing = loadRouting(dir);
    routing.signals.pii_patterns = hiddenBy === "text pattern" ? ["src/b[.]ts"] : [];
    const { tasks, board } = tasksFor(dir, {
      sdlc: { config: () => sdlcConfig({ mode: "advise" }) },
      routing: () => routing,
      reviewBrief: () => buildReviewBrief(dir, head, { privatePath: policyPrivatePath, nameable: tasks.nameable }),
      reviewLedger: (_task: unknown, review: HubReviewRecord) => recordHubReview(review, { ...target(dir), privatePath: policyPrivatePath }),
    });
    const task = inReview(board, head);
    const brief = tasks.briefText(task);
    expect(brief).toContain("1 withheld by the privacy policy");
    expect(brief).not.toContain(hidden);
    const verdict = tasks.review("claude", task.id, "approved", "fine", undefined, undefined, { reviewed: [units[0]] }, []);
    if (hiddenBy === "text pattern") {
      await expect(verdict).rejects.toThrow("1 reviewable path(s) of the review brief are not accounted for: src/c.ts.");
      expect(board.get(task.id)?.state).toBe("in_review");
    } else {
      await verdict;
      expect(board.get(task.id)?.state).toBe("approved");
    }
    expect(() => readFileSync(ledgerPath(dir))).toThrow();
  });
}

// #2015: a same-head approval after changes_requested.
const recordCount = (dir: string) => readLedger(dir).filter(event => event.type === "record").length;

test("#2015 AC1: a rejection with a coverage gap, then a same-head approval with full coverage: the gate shows no coverage item", () => {
  const { dir, head, units } = fixture();
  expect(recordHubReview(input(head, units, { verdict: "changes_requested", coverage: { reviewed: [units[0]!] } }), target(dir)).kind).toBe("recorded");
  expect(gateReport(dir, { head }).open.join("\n")).toContain(`coverage:${units[1]}`);
  const out = recordHubReview(input(head, units), target(dir));
  expect(out.kind).toBe("recorded");
  const gate = gateReport(dir, { head });
  expect(gate.open.join("\n")).not.toContain("coverage:");
  expect(gate.ok).toBe(true);
});

test("#2015 AC2: a same-head approval that keeps an unmet item does not resolve that item", () => {
  const { dir, head, units } = fixture();
  recordHubReview(input(head, units, { verdict: "changes_requested", coverage: { reviewed: [units[0]!] }, unmet: ["Tests are missing", "Docs not updated"] }), target(dir));
  recordHubReview(input(head, units, { unmet: ["Tests are missing"] }), target(dir)); // full coverage, still lists one unmet item
  const open = gateReport(dir, { head }).open.join("\n");
  expect(open).toContain("compliance:unmet-tests-are-missing");
  expect(open).not.toContain("docs-not-updated");
  // the same holds on the resolve branch (equal coverage)
  const other = fixture();
  recordHubReview(input(other.head, other.units, { verdict: "changes_requested", unmet: ["Tests are missing", "Docs not updated"] }), target(other.dir));
  recordHubReview(input(other.head, other.units, { unmet: ["Tests are missing"] }), target(other.dir));
  expect(gateReport(other.dir, { head: other.head }).open.join("\n")).toContain("compliance:unmet-tests-are-missing");
});

test("#2015 AC3: a failure after the record write is finished by retrying the same verdict, and the gate reflects every resolve", () => {
  const recordHubReview = legacyVerdict;
  const { dir, head, units } = fixture();
  recordHubReview(input(head, units, { verdict: "changes_requested", coverage: { reviewed: [units[0]!] }, unmet: ["Tests are missing", "Docs not updated"] }), target(dir));
  const approval = input(head, units);
  const before = recordCount(dir);
  // the first resolve write fails: the approval record is already written, its resolves are not
  let calls = 0;
  const failing = (...args: Parameters<typeof resolveFinding>) => { if (++calls === 2) throw new Error("injected ledger write failure"); return legacyReviewWriter().resolveFinding(...args); };
  expect(() => recordHubReview(approval, { ...target(dir), resolve: failing })).toThrow("injected ledger write failure");
  expect(recordCount(dir)).toBe(before + 1);
  expect(gateReport(dir, { head }).ok).toBe(false); // half settled: one rejection blocker is still open
  // the retry finishes the resolves and writes no second record
  expect(recordHubReview(approval, target(dir))).toEqual({ kind: "resolved", count: 1 });
  expect(recordCount(dir)).toBe(before + 1);
  expect(gateReport(dir, { head }).ok).toBe(true);
  const resolved = readLedger(dir).filter(event => event.type === "resolve").map(event => event.type === "resolve" ? event.finding : "");
  expect(resolved.sort()).toEqual(["compliance:unmet-docs-not-updated", "compliance:unmet-tests-are-missing"]);
  expect(recordHubReview(approval, target(dir))).toEqual({ kind: "unchanged" });
});

test("#2015 AC4: retrying an identical approval whose coverage has surrounding whitespace writes no second record", () => {
  const { dir, head, units } = fixture();
  recordHubReview(input(head, units, { verdict: "changes_requested", coverage: { reviewed: [units[0]!] } }), target(dir));
  const padded = input(head, units, { coverage: { reviewed: units.map(unit => `  ${unit}\n`) } });
  expect(recordHubReview(padded, target(dir)).kind).toBe("recorded");
  const records = recordCount(dir);
  expect(recordHubReview(padded, target(dir))).toEqual({ kind: "unchanged" });
  expect(recordCount(dir)).toBe(records);
  expect(gateReport(dir, { head }).ok).toBe(true);
});

test("#2015 review: a blocker the replacing approval marks false_positive stays false_positive, never fixed", () => {
  const recordHubReview = legacyVerdict;
  const { dir, head, units } = fixture();
  recordHubReview(input(head, units, { verdict: "changes_requested", coverage: { reviewed: [units[0]!] }, findings: [finding("bugs:x")] }), target(dir));
  recordHubReview(input(head, units, { findings: [finding("bugs:x", { disposition: "false_positive" })] }), target(dir));
  const resolves = readLedger(dir).filter(e => e.type === "resolve" && e.finding === "bugs:x");
  expect(resolves.map(e => e.type === "resolve" && e.as)).toEqual(["false_positive"]);
  expect(gateReport(dir, { head }).ok).toBe(true);
});

test("#2015 review: same coverage plus a new nit still settles the rejection's dropped blockers", () => {
  const { dir, head, units } = fixture();
  recordHubReview(input(head, units, { verdict: "changes_requested", findings: [finding("bugs:x")] }), target(dir));
  recordHubReview(input(head, units, { findings: [finding("bugs:new", { severity: "nit" })] }), target(dir));
  expect(gateReport(dir, { head }).open.join("\n")).not.toContain("bugs:x");
  expect(gateReport(dir, { head }).ok).toBe(true);
});

test("#2015 review: reject, approve, reject, approve settles the blocker again", () => {
  const { dir, head, units } = fixture();
  const reject = () => recordHubReview(input(head, units, { verdict: "changes_requested", findings: [finding("bugs:x")] }), target(dir));
  reject();
  recordHubReview(input(head, units, { findings: [finding("bugs:first-nit", { severity: "nit" })] }), target(dir));
  reject();
  recordHubReview(input(head, units, { findings: [finding("bugs:second-nit", { severity: "nit" })] }), target(dir));
  expect(gateReport(dir, { head }).open.join("\n")).not.toContain("bugs:x");
});

test("#2015 review: framed coverage paths still match the packet units", () => {
  const { dir, head, units } = fixture();
  recordHubReview(input(head, units, { coverage: { reviewed: units.map(u => ` ${u} `) } }), target(dir));
  expect(gateReport(dir, { head }).open.join("\n")).not.toContain("coverage:");
});

test("#2015 review: equal coverage plus a new finding, a failed resolve is finished by the retry", () => {
  const recordHubReview = legacyVerdict;
  const { dir, head, units } = fixture();
  recordHubReview(input(head, units, { verdict: "changes_requested", findings: [finding("bugs:x")] }), target(dir));
  const approval = input(head, units, { findings: [finding("bugs:later-nit", { severity: "nit" })] });
  const failing = () => { throw new Error("injected ledger write failure"); };
  expect(() => recordHubReview(approval, { ...target(dir), resolve: failing })).toThrow("injected ledger write failure");
  expect(gateReport(dir, { head }).ok).toBe(false);
  expect(recordHubReview(approval, target(dir))).toEqual({ kind: "resolved", count: 1 });
  expect(gateReport(dir, { head }).ok).toBe(true);
  expect(recordHubReview(approval, target(dir))).toEqual({ kind: "unchanged" });
});

test("#2015 review: a skipped entry with a blank reason is recorded as skipped by the hub, not dropped from coverage", () => {
  const { dir, head, units } = fixture();
  const out = recordHubReview(input(head, units, { coverage: { reviewed: [units[0]!], skipped: [{ path: units[1]!, reason: "" }] } }), target(dir));
  expect(out.kind).toBe("recorded");
});

test("#2015 review: reject, approve, reject with the same ids writes a new rejection record and the gate fails again", () => {
  const { dir, head, units } = fixture();
  const reject = () => recordHubReview(input(head, units, { verdict: "changes_requested", findings: [finding("bugs:x")] }), target(dir));
  reject();
  recordHubReview(input(head, units), target(dir));
  expect(gateReport(dir, { head }).ok).toBe(true);
  const before = recordCount(dir);
  reject();
  expect(recordCount(dir)).toBe(before + 1);
  expect(gateReport(dir, { head }).ok).toBe(false);
  reject(); // a retry of the newest rejection writes nothing more
  expect(recordCount(dir)).toBe(before + 1);
});

test("#2024: a first approval with an unmet item and no earlier record still fails the gate", () => {
  const { dir, head, units } = fixture();
  const out = recordHubReview(input(head, units, { unmet: ["Tests are missing"] }), target(dir));
  expect(out.kind).toBe("recorded");
  const gate = gateReport(dir, { head });
  expect(gate.ok).toBe(false);
  expect(gate.open.join("\n")).toContain("compliance:unmet-tests-are-missing");
});

test("#2024: an approval with five advisory findings plus an unmet item is recorded at the advisory cap", () => {
  const { dir, head, units } = fixture();
  const nits = ["a", "b", "c", "d", "e"].map(x => finding(`bugs:nit-${x}`, { severity: "nit" }));
  const out = recordHubReview(input(head, units, { findings: nits, unmet: ["Docs not updated"] }), target(dir));
  expect(out.kind).toBe("recorded");
  expect(gateReport(dir, { head }).ok).toBe(false);
});

test("#2024: a person's approval that accepts a new important finding writes to the ledger", () => {
  const { dir, head, units } = fixture();
  const out = recordHubReview(input(head, units, { person: true, findings: [finding("bugs:accepted-risk", { disposition: "accepted", rationale: "accepted risk" })] }), target(dir));
  expect(out.kind).toBe("recorded");
  const written = readLedger(dir).findLast(e => e.type === "record");
  expect(written?.type === "record" && written.record.verdict).toBe("changes_requested");
  expect(written?.type === "record" && written.record.findings.find(f => f.id === "bugs:accepted-risk")?.disposition).toBe("open");
  const resolve = readLedger(dir).findLast(e => e.type === "resolve" && e.finding === "bugs:accepted-risk");
  expect(resolve?.type === "resolve" && resolve.as).toBe("accepted");
  expect(gateReport(dir, { head }).ok).toBe(true);
});

test("#2024: an approval with an open important structured finding and no unmet item records and fails the gate", () => {
  const { dir, head, units } = fixture();
  const out = recordHubReview(input(head, units, { findings: [finding("bugs:still-open")] }), target(dir));
  expect(out.kind).toBe("recorded");
  expect(gateReport(dir, { head }).ok).toBe(false);
});

const lastFindings = (dir: string) => { const e = readLedger(dir).findLast(row => row.type === "record"); return e?.type === "record" ? e.record.findings : []; };
const bare = (id: string, over: Record<string, unknown> = {}) => { const { rationale: _, ...rest } = finding(id, over); return rest; };
/** What `arev run` leaves for a PR: a record with the reviewer's text, path and anchor. */
function arevRecord(dir: string, head: string, units: string[], pr: number, path = "src/a.ts", origin: "introduced" | "pre_existing" = "introduced") {
  const bundle = buildPacket(dir, { kind: "range", base: "origin/main", head, pr });
  appendPacketEvent(dir, bundle, packetSettings(dir, bundle));
  const anchor = { path, side: "head" as const, selectors: [{ kind: "lineRange" as const, startLine: 1, endLine: 2 }] };
  recordReview(dir, {
    v: 1, packet: { id: bundle.packet.id, subject: { head, pr } },
    reviewer: { id: "kimi", modelFamily: "kimi", model: "k2-test", started: "self", sameFamilyFallback: false, implementer: "codex" },
    coverage: { reviewed: units, skipped: [] }, verdict: "changes_requested", call: { ok: true },
    findings: [{ id: "bugs:off-by-one", term: "bugs", severity: "blocking", path, anchor, text: "The loop reads one past the end.", disposition: "open", origin }],
  }, { label: "arev run", implementer: "codex" });
  return anchor;
}
const hooks = (dir: string) => ({
  reviewLedger: (_t: unknown, i: HubReviewRecord) => recordHubReview(i, target(dir)),
  undescribedFindings: (_t: unknown, i: Pick<HubReviewRecord, "head" | "pr" | "findings">) => undescribedFindings(dir, i),
});

test("#2143: a verdict that repeats an earlier finding by id keeps its recorded text, path and anchor", async () => {
  const { dir, head, units } = fixture();
  const anchor = arevRecord(dir, head, units, 42);
  const { board, tasks } = tasksFor(dir, hooks(dir));
  const t = inReview(board, head);
  board.update(t.id, "user", "fixture PR receipt", { sdlc: { stage: "review", pr: 42 } });
  await tasks.review("claude", t.id, "changes_requested", "still open", undefined, undefined, { reviewed: units }, [bare("bugs:off-by-one"), finding("bugs:new")]);
  expect(board.get(t.id)!.history.some(h => h.event === "changes_requested")).toBe(true);
  expect(lastFindings(dir).find(f => f.id === "bugs:off-by-one")).toMatchObject({ text: "The loop reads one past the end.", path: "src/a.ts", anchor });
  expect(lastFindings(dir).find(f => f.id === "bugs:new")).toMatchObject({ text: "bugs:new text", rationale: "bugs:new text" });
});

test("#2143: an open finding nothing describes is refused by id, and neither the board nor the ledger changes", async () => {
  const { dir, head, units } = fixture();
  arevRecord(dir, head, units, 41); // Another PR's description does not count.
  const { board, tasks } = tasksFor(dir, hooks(dir));
  const t = inReview(board, head);
  board.update(t.id, "user", "fixture PR receipt", { sdlc: { stage: "review", pr: 42 } });
  const before = JSON.stringify(board.get(t.id)), ledger = readFileSync(ledgerPath(dir), "utf8");
  for (const verdict of ["changes_requested", "approved"] as const) {
    const error = await tasks.review("claude", t.id, verdict, "no", undefined, undefined, { reviewed: units }, [bare("bugs:off-by-one", { severity: "nit" }), finding("bugs:told")]).catch((e: Error) => e);
    expect(error).toBeInstanceOf(PreEffectToolRefusal);
    expect((error as Error).message).toContain("bugs:off-by-one");
    expect((error as Error).message).not.toContain("bugs:told");
  }
  expect(JSON.stringify(board.get(t.id))).toBe(before);
  expect(readFileSync(ledgerPath(dir), "utf8")).toBe(ledger);
  // The writer itself never files the placeholder either.
  expect(() => recordHubReview(input(head, units, { findings: [bare("bugs:off-by-one")] }), target(dir))).toThrow("bugs:off-by-one");
  expect(readFileSync(ledgerPath(dir), "utf8")).toBe(ledger);
});

test("#2143: the hub's own old placeholder is not a description, and a path withheld since is not carried", () => {
  const { dir, head, units } = fixture();
  arevRecord(dir, head, units, 42, "src/old.ts");
  const item = { head, pr: 42, findings: [bare("bugs:off-by-one"), finding("bugs:second")] };
  recordHubReview(input(head, units, { ...item, verdict: "changes_requested", reviewer: "pi" }), { ...target(dir), privatePath: path => path === "src/old.ts" });
  const kept = lastFindings(dir)[0]!;
  expect(kept.text).toBe("The loop reads one past the end.");
  expect(kept.path).toBeUndefined();
  expect(kept.anchor).toBeUndefined();
  recordHubReview(input(head, units, { findings: [finding("bugs:x", { rationale: "bugs finding bugs:x" })], pr: 42, verdict: "changes_requested" }), target(dir));
  expect(undescribedFindings(dir, { head, pr: 42, findings: [bare("bugs:x"), bare("bugs:off-by-one")] })).toEqual(["bugs:x"]);
});

/** A second head on the fixture's PR, and the packet units that head changes. */
function secondHead(dir: string, git: (...args: string[]) => string) {
  git("checkout", "-q", "work");
  writeFileSync(join(dir, "src/b.ts"), "export const b = 2;\n");
  git("commit", "-qam", "address the review");
  const next = git("rev-parse", "HEAD");
  git("checkout", "-q", "main");
  const units = buildPacket(dir, { kind: "range", base: "origin/main", head: next, pr: 42 }).packet.units.map(unit => unit.path);
  return { next, units };
}

/**
 * Stand-in for the pre-append guard agent-review 4.0.0 publishes: an approval for a numbered PR is refused, before any record is appended, while a
 * blocking finding of that PR's thread is still open and the report does not answer it. Contract 4 is not published yet, so the hub meets that rule
 * through the `record` seam.
 */
function contract4Target(dir: string, seen: { refused: string[] } = { refused: [] }) {
  type Report = { packet: { subject: { pr?: number } }; verdict: string; findings: { id: string; severity: string; disposition: string }[] };
  const record = (cwd: string, raw: unknown, options: Parameters<typeof recordReview>[2]) => {
    const report = raw as Report;
    const pr = report.packet.subject.pr;
    if (report.verdict === "approved" && pr !== undefined) {
      const open = new Map<string, boolean>();
      for (const event of readLedger(cwd)) {
        if (event.type === "record" && event.record.packet.subject.pr === pr)
          for (const f of event.record.findings) if (f.severity === "blocking") open.set(f.id, f.disposition === "open");
        if (event.type === "resolve" && event.pr === pr) open.delete(event.finding);
      }
      for (const f of report.findings) if (f.disposition !== "open") open.delete(f.id);
      const unanswered = [...open.entries()].filter(([, still]) => still).map(([id]) => id).sort();
      if (unanswered.length) {
        seen.refused.push(...unanswered);
        throw new Refusal(`contract 4 refuses an approval while these blocking findings of PR ${pr} are open: ${unanswered.join(", ")}`,
          `answer each in the verdict with a disposition and its evidence, or file them by hand with arev record`);
      }
    }
    return recordReview(cwd, raw, options);
  };
  return { ...target(dir), record: record as typeof recordReview };
}

test("#2315 contract 4: an approval that drops a still-open PR blocker answers it in its own report, so the record lands and the gate passes", () => {
  const { dir, head, units, git } = fixture();
  arevRecord(dir, head, units, 42); // an independent reviewer's blocker at the PR's first head, still open
  const { next, units: nextUnits } = secondHead(dir, git);
  const seen = { refused: [] as string[] };
  const out = recordHubReview(input(next, nextUnits, { pr: 42 }), contract4Target(dir, seen), "4.0.0");
  expect(out.kind).toBe("recorded");
  // The guard the next core installs sees every thread blocker answered by the approval's own report.
  expect(seen.refused).toEqual([]);
  const recorded = readLedger(dir).filter(event => event.type === "record").at(-1);
  const dropped = recorded?.type === "record" ? recorded.record.findings.find(f => f.id === "bugs:off-by-one") : undefined;
  expect(dropped).toMatchObject({
    id: "bugs:off-by-one", severity: "blocking", disposition: "fixed", text: "The loop reads one past the end.", path: "src/a.ts",
    evidence: ["hub task 7 review by claude"],
  });
  expect(gateReport(dir, { head: next }).ok).toBe(true);
});

test("#2315 contract 4: a resolution stated outside the PR's thread answers none of its blockers", () => {
  const { dir, head, units, git } = fixture();
  arevRecord(dir, head, units, 42); // a blocker in PR 42's thread, still open
  // A resolve with no PR at the same head: the shape a head reviewed in two threads carries. The core's `inThread` keeps it out of PR 42's replay,
  // so it never answers this blocker.
  appendFileSync(ledgerPath(dir), `${JSON.stringify({ v: 1, type: "resolve", at: new Date(0).toISOString(), head, finding: "bugs:off-by-one", as: "fixed", by: "agent" })}\n`);
  const { next, units: nextUnits } = secondHead(dir, git);
  const seen = { refused: [] as string[] };
  const out = recordHubReview(input(next, nextUnits, { pr: 42 }), contract4Target(dir, seen), "4.0.0");
  expect(out.kind).toBe("recorded");
  // The approval answered the blocker itself, with its evidence: the report is not withheld and the guard sees nothing open.
  expect(seen.refused).toEqual([]);
  expect(lastFindings(dir).find(f => f.id === "bugs:off-by-one")).toMatchObject({ disposition: "fixed", evidence: ["hub task 7 review by claude"] });
  expect(gateReport(dir, { head: next }).ok).toBe(true);
});

test("#2315: the contract major decides, so the same approval under major 3 keeps today's record — the blocker stays open", () => {
  const recordHubReview = legacyVerdict;
  const { dir, head, units, git } = fixture();
  arevRecord(dir, head, units, 42);
  const { next, units: nextUnits } = secondHead(dir, git);
  expect(recordHubReview(input(next, nextUnits, { pr: 42 }), target(dir), "3.1.2").kind).toBe("recorded");
  expect(lastFindings(dir).some(f => f.id === "bugs:off-by-one")).toBe(false);
  expect(gateReport(dir, { head: next }).open.join("\n")).toContain("blocking findings are open: bugs:off-by-one");
});

test("#2315 contract 4: a same-head approval that replaces the rejection leaves the carried blocker to its own record, not a second resolution", () => {
  const { dir, head, units } = fixture();
  recordHubReview(input(head, units, { pr: 42, verdict: "changes_requested", findings: [finding("bugs:off-by-one")], coverage: { reviewed: [units[0]!] } }), target(dir));
  expect(recordHubReview(input(head, units, { pr: 42 }), target(dir), "4.0.0").kind).toBe("recorded");
  expect(lastFindings(dir).find(f => f.id === "bugs:off-by-one")).toMatchObject({ disposition: "fixed", evidence: ["hub task 7 review by claude"] });
  // The record's own `fixed` is the answer: no second resolution is appended for it.
  expect(readLedger(dir).filter(event => event.type === "resolve")).toEqual([]);
  expect(gateReport(dir, { head }).ok).toBe(true);
});

test("#2315: filing the same approval again after the carry writes no second record and no second resolution", () => {
  const { dir, head, units, git } = fixture();
  arevRecord(dir, head, units, 42);
  const { next, units: nextUnits } = secondHead(dir, git);
  const c4 = contract4Target(dir);
  expect(recordHubReview(input(next, nextUnits, { pr: 42 }), c4, "4.0.0").kind).toBe("recorded");
  const count = (type: "record" | "resolve") => readLedger(dir).filter(event => event.type === type).length;
  const records = count("record"), resolves = count("resolve");
  expect(recordHubReview(input(next, nextUnits, { pr: 42 }), c4, "4.0.0")).toEqual({ kind: "unchanged" });
  expect(count("record")).toBe(records);
  expect(count("resolve")).toBe(resolves);
  expect(gateReport(dir, { head: next }).ok).toBe(true);
});

test("#2315 contract 4: refiling the same-head replacement writes no second record and no second resolution", () => {
  const { dir, head, units } = fixture();
  recordHubReview(input(head, units, { pr: 42, verdict: "changes_requested", findings: [finding("bugs:off-by-one")] }), target(dir));
  const c4 = contract4Target(dir);
  expect(recordHubReview(input(head, units, { pr: 42 }), c4, "4.0.0").kind).toBe("recorded");
  const count = (type: "record" | "resolve") => readLedger(dir).filter(event => event.type === type).length;
  const records = count("record"), resolves = count("resolve");
  // The standing record already carries the answer, so the retry reports nothing new: no second `approved` record and no resolve behind it.
  expect(recordHubReview(input(head, units, { pr: 42 }), c4, "4.0.0")).toEqual({ kind: "unchanged" });
  expect(count("record")).toBe(records);
  expect(count("resolve")).toBe(resolves);
  expect(lastFindings(dir).find(f => f.id === "bugs:off-by-one")).toMatchObject({ disposition: "fixed", evidence: ["hub task 7 review by claude"] });
});

test("#2315 contract 4: a reviewer's own fixed for the carried blocker reaches the record with its evidence, never a resolve", () => {
  const { dir, head, units } = fixture();
  recordHubReview(input(head, units, { pr: 42, verdict: "changes_requested", findings: [finding("bugs:off-by-one")] }), target(dir));
  const seen = { refused: [] as string[] };
  const out = recordHubReview(input(head, units, { pr: 42, findings: [finding("bugs:off-by-one", { disposition: "fixed" })] }), contract4Target(dir, seen), "4.0.0");
  expect(out.kind).toBe("recorded");
  expect(seen.refused).toEqual([]);
  expect(lastFindings(dir).find(f => f.id === "bugs:off-by-one")).toMatchObject({ disposition: "fixed", evidence: ["hub task 7 review by claude"] });
  expect(readLedger(dir).filter(event => event.type === "resolve")).toEqual([]);
  expect(gateReport(dir, { head }).ok).toBe(true);
});

test("#2315 contract 4: a same-head approval's own false_positive reaches the record with its evidence, never a resolve", () => {
  const { dir, head, units } = fixture();
  recordHubReview(input(head, units, { pr: 42, verdict: "changes_requested", findings: [finding("bugs:off-by-one")] }), target(dir));
  const seen = { refused: [] as string[] };
  const out = recordHubReview(input(head, units, { pr: 42, findings: [finding("bugs:off-by-one", { disposition: "false_positive", rationale: "the loop stops on the sentinel here" })] }), contract4Target(dir, seen), "4.0.0");
  expect(out.kind).toBe("recorded");
  expect(seen.refused).toEqual([]);
  expect(lastFindings(dir).find(f => f.id === "bugs:off-by-one")).toMatchObject({ disposition: "false_positive", evidence: ["hub task 7 review by claude"] });
  expect(readLedger(dir).filter(event => event.type === "resolve")).toEqual([]);
  expect(gateReport(dir, { head }).ok).toBe(true);
});

test("#2315: an approval never settles pre-existing debt the change did not introduce", () => {
  const { dir, head, units, git } = fixture();
  arevRecord(dir, head, units, 42, "src/a.ts", "pre_existing");
  const { next, units: nextUnits } = secondHead(dir, git);
  const statements = () => readLedger(dir).flatMap(event => event.type === "record" ? event.record.findings.filter(f => f.id === "bugs:off-by-one") : []);
  // A new head: the approval records, and neither its report nor a resolve answers the debt.
  expect(recordHubReview(input(next, nextUnits, { pr: 42 }), target(dir), "4.0.0").kind).toBe("recorded");
  expect(lastFindings(dir).some(f => f.id === "bugs:off-by-one")).toBe(false);
  expect(readLedger(dir).filter(event => event.type === "resolve")).toEqual([]);
  expect(statements().map(f => f.disposition)).toEqual(["open"]);
  expect(gateReport(dir, { head: next }).ok).toBe(true);
  // The same head: the replacing record leaves it open too, and its own blocker still gates.
  const same = fixture();
  arevRecord(same.dir, same.head, same.units, 42, "src/a.ts", "pre_existing");
  expect(recordHubReview(input(same.head, same.units, { pr: 42 }), target(same.dir), "4.0.0").kind).toBe("recorded");
  expect(readLedger(same.dir).flatMap(event => event.type === "record" ? event.record.findings.filter(f => f.id === "bugs:off-by-one") : []).map(f => f.disposition)).toEqual(["open"]);
  expect(readLedger(same.dir).filter(event => event.type === "resolve")).toEqual([]);
});

test("#2315: a core refusal reaches the caller with the ids and the next step, never the finding text, and appends no record", () => {
  const { dir, head, units, git } = fixture();
  arevRecord(dir, head, units, 42); // the thread blocker whose text must not reach the refusal
  const { next, units: nextUnits } = secondHead(dir, git);
  const records = () => readLedger(dir).filter(event => event.type === "record").length;
  const before = records();
  const refusing = {
    ...target(dir),
    record: (() => { throw new Refusal("contract 4 refuses an approval while these blocking findings of PR 42 are open: bugs:off-by-one",
      "answer each in the verdict with a disposition and its evidence"); }) as typeof recordReview,
  };
  const outcome = (() => { try { return recordHubReview(input(next, nextUnits, { pr: 42 }), refusing, "4.0.0"); } catch (e) { return e as Error; } })();
  expect(outcome).toBeInstanceOf(Error);
  const message = (outcome as Error).message;
  expect(message).toContain("bugs:off-by-one");
  expect(message).toContain("next: answer each in the verdict with a disposition and its evidence");
  expect(message).not.toContain("one past the end");
  expect(records()).toBe(before);
});

test("#2315 contract 4: a core refusal keeps the board in review and tells the reviewer the ids and what to file", async () => {
  const { dir, head, units } = fixture();
  const { board, tasks } = tasksFor(dir, { reviewLedger: (_t: unknown, i: HubReviewRecord) => {
    expect(i.verdict).toBe("approved");
    throw new LedgerRefusal("the AREV ledger refused the record (contract 4 refuses an approval while these blocking findings of PR 42 are open: bugs:off-by-one); next: answer each in the verdict with a disposition and its evidence",
      "answer each in the verdict with a disposition and its evidence");
  } });
  const t = inReview(board, head);
  board.update(t.id, "user", "fixture PR receipt", { sdlc: { stage: "review", pr: 42 } });
  const before = JSON.stringify(board.get(t.id));
  const error = await tasks.review("claude", t.id, "approved", "fine", undefined, undefined, { reviewed: units }).catch((e: Error) => e);
  expect(error).toBeInstanceOf(PreEffectToolRefusal);
  expect((error as Error).message).toContain("bugs:off-by-one");
  expect((error as Error).message).toContain("hub_review");
  // Nothing was written before the refusal: the board never says approved and no verdict was appended.
  expect(JSON.stringify(board.get(t.id))).toBe(before);
  expect(board.get(t.id)!.state).toBe("in_review");
  expect(readLedger(dir).filter(event => event.type === "record")).toEqual([]);
});

test("#2315 contract 4: a same-head approval that answers the blocker itself with another coverage writes one record and no resolve", () => {
  const { dir, head, units } = fixture();
  recordHubReview(input(head, units, { pr: 42, verdict: "changes_requested", coverage: { reviewed: [units[0]!] }, findings: [finding("bugs:off-by-one")] }), target(dir));
  const c4 = contract4Target(dir);
  const verdict = () => input(head, units, { pr: 42, findings: [finding("bugs:off-by-one", { disposition: "fixed" })] });
  expect(recordHubReview(verdict(), c4, "4.0.0").kind).toBe("recorded");
  expect(readLedger(dir).filter(event => event.type === "resolve")).toEqual([]);
  // The retry states the same answer: the standing record's own `fixed` settles it, so no second record and no second resolution.
  expect(recordHubReview(verdict(), c4, "4.0.0")).toEqual({ kind: "unchanged" });
  expect(readLedger(dir).filter(event => event.type === "resolve")).toEqual([]);
  expect(readLedger(dir).filter(event => event.type === "record" && event.record.verdict === "approved").length).toBe(1);
  expect(lastFindings(dir).find(f => f.id === "bugs:off-by-one")).toMatchObject({ disposition: "fixed", evidence: ["hub task 7 review by claude"] });
  expect(gateReport(dir, { head }).ok).toBe(true);
});

test("#2315 contract 4: a reviewer's fixed retried at a new head writes no second resolution", () => {
  const { dir, head, units, git } = fixture();
  arevRecord(dir, head, units, 42); // the blocker, at the PR's first head
  const { next, units: nextUnits } = secondHead(dir, git);
  const c4 = contract4Target(dir);
  // The new head's packet holds no rejection, so neither filing takes the replacing-record branch: the standing approval's own `fixed` is the answer.
  const verdict = () => input(next, nextUnits, { pr: 42, findings: [finding("bugs:off-by-one", { disposition: "fixed" })] });
  expect(recordHubReview(verdict(), c4, "4.0.0").kind).toBe("recorded");
  expect(readLedger(dir).filter(event => event.type === "resolve")).toEqual([]);
  expect(recordHubReview(verdict(), c4, "4.0.0")).toEqual({ kind: "unchanged" });
  expect(readLedger(dir).filter(event => event.type === "resolve")).toEqual([]);
  expect(lastFindings(dir).find(f => f.id === "bugs:off-by-one")).toMatchObject({ disposition: "fixed", evidence: ["hub task 7 review by claude"] });
  expect(gateReport(dir, { head: next }).ok).toBe(true);
});

for (const partial of [true, false]) test(`#2465 contract 4 resumes a head-only approval after a failed resolve, partial coverage=${partial}`, () => {
  const { dir, head, units } = fixture();
  const ids = partial ? ["compliance:unmet-tests-are-missing", "compliance:unmet-docs-not-updated"] : ["bugs:x"];
  recordHubReview(input(head, units, { verdict: "changes_requested", ...(partial
    ? { coverage: { reviewed: [units[0]!] }, unmet: ["Tests are missing", "Docs not updated"] }
    : { findings: [finding("bugs:x")] }) }), target(dir));
  const approval = input(head, units, partial ? {} : { findings: [finding("bugs:later-nit", { severity: "nit" })] });
  let calls = 0;
  expect(() => recordHubReview(approval, { ...target(dir), resolve: (...args) => {
    if (++calls === ids.length) throw new Error("interrupted settlement");
    return resolveFinding(...args);
  } })).toThrow("interrupted settlement");
  expect(gateReport(dir, { head }).ok).toBe(false);
  expect(recordCount(dir)).toBe(2);
  expect(recordHubReview(approval, target(dir))).toEqual({ kind: "resolved", count: 1 });
  expect(gateReport(dir, { head }).ok).toBe(true);
  const events = readLedger(dir);
  expect(recordCount(dir)).toBe(2);
  expect(events.filter(e => e.type === "resolve").map(e => [e.finding, e.as, e.evidence]))
    .toEqual(ids.map(id => [id, "fixed", ["hub task 7 review by claude"]]));
  expect(recordHubReview(approval, target(dir))).toEqual({ kind: "unchanged" });
  expect(readLedger(dir)).toEqual(events);
});

for (const refusal of [false, true]) test(`#2465 contract 4 retries a queued rejection before approval, intervening refusal=${refusal}`, async () => {
  const { dir, head, units } = fixture();
  let writable = false, approval: HubReviewRecord | undefined;
  const { board, tasks } = tasksFor(dir, { reviewLedger: (_task: unknown, review: HubReviewRecord) => {
    if (!writable) {
      if (review.verdict === "approved") throw new LedgerRefusal("the AREV ledger refused the record", "answer each blocking finding");
      throw new Error("disk full");
    }
    if (review.verdict === "approved") approval = review;
    return recordHubReview(review, target(dir));
  } });
  const t = inReview(board, head);
  await tasks.review("claude", t.id, "changes_requested", "no", undefined, undefined, { reviewed: units }, [finding("bugs:x")]);
  expect(board.get(t.id)!.history.some(h => h.event === "changes_requested")).toBe(true);
  board.update(t.id, "codex", "done", { state: "in_review", reviewer: "claude" }, "done");
  if (refusal) {
    await expect(tasks.review("claude", t.id, "approved", "ok", undefined, undefined, { reviewed: units })).rejects.toThrow(PreEffectToolRefusal);
    expect(board.get(t.id)!.state).toBe("in_review");
  }
  expect(recordCount(dir)).toBe(0);
  writable = true;
  await tasks.review("claude", t.id, "approved", "ok", undefined, undefined, { reviewed: units }, [finding("bugs:x", { disposition: "fixed" })]);
  const events = readLedger(dir);
  expect(events.filter(e => e.type === "record").map(e => e.record.verdict)).toEqual(["changes_requested", "approved"]);
  expect(lastFindings(dir)).toMatchObject([{ id: "bugs:x", disposition: "fixed", evidence: [`hub task ${t.id} review by claude`] }]);
  expect(events.some(e => e.type === "resolve")).toBe(false);
  expect(gateReport(dir, { head }).ok).toBe(true);
  expect(recordHubReview(approval!, target(dir))).toEqual({ kind: "unchanged" });
  expect(readLedger(dir)).toEqual(events);
});

for (const unmet of [[], ["Tests are missing"]]) test(`#2465 contract 4 settles a generated rejection once, unmet count=${unmet.length}`, () => {
  const { dir, head, units } = fixture();
  recordHubReview(input(head, units, { verdict: "changes_requested", unmet }), target(dir));
  expect(gateReport(dir, { head }).ok).toBe(false);
  const approval = input(head, units);
  expect(recordHubReview(approval, target(dir)).kind).toBe("recorded");
  const events = readLedger(dir);
  expect(events.filter(e => e.type === "resolve")).toMatchObject([{
    finding: unmet.length ? "compliance:unmet-tests-are-missing" : "compliance:changes-requested",
    as: "fixed", evidence: ["hub task 7 review by claude"],
  }]);
  expect(gateReport(dir, { head }).ok).toBe(true);
  expect(recordHubReview(approval, target(dir))).toEqual({ kind: "unchanged" });
  expect(readLedger(dir)).toEqual(events);
});
