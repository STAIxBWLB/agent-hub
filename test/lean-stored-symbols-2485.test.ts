import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board, type Task } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import type { CodeFactResult, CodeSymbol } from "../src/hub/code-facts.ts";
import { LeanReview } from "../src/hub/lean-review.ts";
import { loadRouting } from "../src/hub/routing.ts";
import { Tasks } from "../src/hub/tasks.ts";
import type { ReviewBrief } from "../src/hub/review-brief.ts";
import { renderReviewBrief, withCodeSymbols } from "../src/hub/review-brief.ts";
import { buildTaskCodeSymbols } from "../src/hub/task-code-symbols.ts";

const HEAD = "a".repeat(40), BASE = "b".repeat(40), REPO = "repo:fixture", accept = () => true;
const base = (): ReviewBrief => ({ head: HEAD, base: "origin/main", mergeBase: BASE, reviewable: [{ path: "a.ts", status: "M" }], excluded: [], withheld: 0, rules: [], rulesMissing: [], ruleGroups: [], unlisted: [] } as ReviewBrief);
const symbol = (name: string) => ({ name, kind: "fn", path: "a.ts", line: 1, ambiguous: false, change: "unknown" as const });

test("stored symbols come from the alean reader, and an unknown alean answer never falls back to ripwire", () => {
  const ripwire = withCodeSymbols(base(), { state: "known", value: [symbol("fromRipwire")] }, undefined, accept);
  const both = withCodeSymbols(ripwire, { state: "known", value: [symbol("fromAlean")], provider: "alean", complete: true, version: "0.6.0" }, undefined, accept);
  expect(buildTaskCodeSymbols(both, REPO, accept)?.symbols.map(s => s.name)).toEqual(["fromAlean"]);
  const lost = withCodeSymbols(ripwire, { state: "unknown", provider: "alean" }, undefined, accept);
  expect(buildTaskCodeSymbols(lost, REPO, accept)).toMatchObject({ state: "unknown", symbols: [] });
  // Off mode has no alean slot: the ripwire symbols are stored as before.
  expect(buildTaskCodeSymbols(ripwire, REPO, accept)?.symbols.map(s => s.name)).toEqual(["fromRipwire"]);
  expect(buildTaskCodeSymbols(both, REPO, accept, true)).toBeUndefined();
});

test("a ripwire failure shows one fixed reason and nothing from the producer", () => {
  for (const reason of ["unsupported version", "shortened answer", "tree too large"] as const) {
    const brief = withCodeSymbols(base(), { state: "unknown", reason }, undefined, accept);
    expect(brief.symbols).toMatchObject({ state: "unknown", reason });
    const text = renderReviewBrief(brief);
    expect(text).toContain(`Changed symbols: unknown (ripwire code facts: ${reason}).`);
  }
  const plain = renderReviewBrief(withCodeSymbols(base(), { state: "unknown" }, undefined, accept));
  expect(plain).toContain("optional code facts unavailable");
  expect(plain).not.toContain("ripwire code facts:");
});

const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });
const NEW = "c".repeat(40), OLD = "d".repeat(40);

// The Tasks side of the daemon wiring: prepareReviewBrief runs the alean read for the staged head, reviewBrief joins lookup(..., staged).
function rig(mode: "advise" | "off", options: { pii?: boolean } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "ahub-lean-stored-")), board = new Board(join(cwd, "hub.db")), bus = new Bus({ batchMs: 0 });
  cleanup.push(() => { bus.closeJournal(); board.close(); rmSync(cwd, { recursive: true, force: true }); });
  const counts = { alean: 0, ripwire: 0 };
  const observations = new Map<string, CodeFactResult<CodeSymbol[]>>();
  const lean = mode === "advise" ? new LeanReview({
    get: id => board.get(id), observations, policy: () => 1, eligible: task => !task.signals.includes("pii") && !task.signals.includes("pii_path"), allowed: accept,
    facts: { leanIdentity: () => "v1", changedSymbolsLean: async () => { counts.alean++; return { provider: "alean", state: "known", value: [symbol("fromAlean")], complete: true }; } },
  }) : undefined;
  const ripwire = new Map<string, CodeFactResult<CodeSymbol[]>>();
  const stage = (task: Task): ReviewBrief => ({ ...base(), head: task.refs.commit! });
  const tasks = new Tasks({
    cwd, board, bus, project: "fixture", notify: () => {}, routing: () => loadRouting(cwd),
    prepareReviewBrief: async task => {
      if (tasks.isPii(task) || !task.refs.commit) return;
      const brief = stage(task);
      if (lean) { await lean.prepare(task, cwd, brief); return; }
      if (ripwire.has(brief.head)) return; // the daemon shares one pass per range
      counts.ripwire++; ripwire.set(brief.head, { state: "known", value: [symbol("fromRipwire")] });
    },
    reviewBrief: (task, staged) => {
      const brief = withCodeSymbols(stage(task), ripwire.get(task.refs.commit!) ?? { state: "unknown" }, undefined, accept);
      return lean ? withCodeSymbols(brief, lean.lookup(task, cwd, brief, staged), undefined, accept) : brief;
    },
  });
  const t = board.propose("user", { title: "fixture", class: "implement", ...(options.pii ? { signals: ["pii_path"] } : {}), refs: { paths: ["a.ts"], commit: OLD } });
  board.update(t.id, "codex", "accepted", { state: "in_progress", owner: "codex", reviewer: "claude" });
  return { tasks, board, counts, id: t.id, lean, cwd, stage };
}

test("done in advise mode stores alean symbols for a new commit without any ripwire read", async () => {
  const f = rig("advise");
  const done = await f.tasks.done("codex", f.id, "done", { commit: NEW });
  expect(done.codeSymbols).toMatchObject({ head: NEW, state: "known", symbols: [{ name: "fromAlean" }] });
  expect(f.counts).toEqual({ alean: 1, ripwire: 0 });
});

test("done in off mode reads ripwire once and stores its symbols", async () => {
  const f = rig("off");
  const done = await f.tasks.done("codex", f.id, "done", { commit: NEW });
  expect(done.codeSymbols).toMatchObject({ head: NEW, state: "known", symbols: [{ name: "fromRipwire" }] });
  expect(f.counts).toEqual({ alean: 0, ripwire: 1 });
});

test("a private task starts no alean read and stores nothing", async () => {
  const f = rig("advise", { pii: true });
  const done = await f.tasks.done("codex", f.id, "done", { commit: NEW });
  expect(f.counts).toEqual({ alean: 0, ripwire: 0 });
  expect(done.codeSymbols).toBeUndefined();
});

test("the daemon passes the staged flag only on the storage path", () => {
  const source = readFileSync(new URL("../src/hub/daemon.ts", import.meta.url), "utf8");
  expect(source).toContain("leanReview.lookup(task, root, brief, staged)");
  // The memory candidates are read for the head a done is about to store, so they take the staged rule too.
  expect(source).toContain("tasks.memorySymbolCandidates(task, true)");
});

test("the prepared read survives the admitted done that replaces the board head, but not an unrelated change", async () => {
  const f = rig("advise");
  const before = f.board.get(f.id)!, staged = { ...before, refs: { ...before.refs, commit: NEW } }, brief = f.stage(staged);
  const current = await f.lean!.prepare(staged, f.cwd, brief);
  expect(current()).toBe(true);
  f.board.update(f.id, "codex", "done (checking)", { refs: { ...before.refs, commit: NEW } });
  f.board.update(f.id, "codex", "done", { state: "in_review" });
  expect(current()).toBe(true);
  expect(f.lean!.lookup(staged, f.cwd, brief, true)).toMatchObject({ state: "known", provider: "alean" });
  const other = rig("advise"), o = other.board.get(other.id)!, os = { ...o, refs: { ...o.refs, commit: NEW } }, ob = other.stage(os);
  const oc = await other.lean!.prepare(os, other.cwd, ob);
  other.board.update(other.id, "claude", "reassigned", { owner: "claude" });
  expect(oc()).toBe(false);
  expect(other.lean!.lookup(os, other.cwd, ob, true)).toMatchObject({ state: "unknown" });
});

test("the prepared read survives the first acceptance that the done itself makes, but not a later re-acceptance", async () => {
  const f = rig("advise");
  const fresh = f.board.propose("user", { title: "offered", class: "implement", refs: { paths: ["a.ts"], commit: OLD } });
  f.board.update(fresh.id, "hub", "assigned", { owner: "codex", reviewer: "claude" });
  const before = f.board.get(fresh.id)!, staged = { ...before, refs: { ...before.refs, commit: NEW } }, brief = f.stage(staged);
  const current = await f.lean!.prepare(staged, f.cwd, brief);
  expect(current()).toBe(true);
  f.board.update(fresh.id, "codex", "accepted", { state: "in_progress" });
  f.board.update(fresh.id, "codex", "done (checking)", { refs: { ...before.refs, commit: NEW } });
  f.board.update(fresh.id, "codex", "done", { state: "in_review" });
  expect(current()).toBe(true);
  expect(f.lean!.lookup(staged, f.cwd, brief, true)).toMatchObject({ state: "known", provider: "alean" });
  // A task released and accepted again is a different subject.
  const again = f.board.get(f.id)!, as = { ...again, refs: { ...again.refs, commit: NEW } }, ab = f.stage(as);
  const ac = await f.lean!.prepare(as, f.cwd, ab);
  f.board.update(f.id, "codex", "accepted", { state: "in_progress" });
  expect(ac()).toBe(false);
});
