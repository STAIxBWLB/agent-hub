import { afterEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { appendPacketEvent, buildPacket, packetSettings, readLedger, recordReview } from "@staix/agent-review/core";
import { ArevReviewer, arevApproval, type ArevReviewDeps } from "../src/hub/arev-review.ts";
import { Board } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import { HUB } from "../src/hub/envelope.ts";
import { BasePeer } from "../src/hub/peers.ts";
import { loadRouting } from "../src/hub/routing.ts";
import { sdlcConfig } from "../src/hub/sdlc.ts";
import { Tasks } from "../src/hub/tasks.ts";
import { reviewGit, reviewScratch } from "./helpers/review-fixture.ts";

// #2595: whose change a run reviews when a verifier card shares the PR. Offline: the injected `run` writes its record through the AREV core.
class FakePeer extends BasePeer {
  async deliver() {}
  async start() { this.setState("idle"); }
  async stop() {}
}
const cleanups: (() => void)[] = [];
const savedHome = process.env.AGENTHUB_HOME;
afterEach(() => {
  for (const close of cleanups.splice(0).reverse()) close();
  if (savedHome === undefined) delete process.env.AGENTHUB_HOME; else process.env.AGENTHUB_HOME = savedHome;
});

/** One filed task at a two-commit repository's head, and a reviewer whose run and verdict the test supplies. */
async function rig(over: Pick<ArevReviewDeps, "run" | "apply" | "headOf"> & Pick<Partial<ArevReviewDeps>, "slot" | "gh">, review = "# Review\n") {
  const scratch = reviewScratch(cleanups);
  process.env.AGENTHUB_HOME = scratch("ahub-arev-home-");
  const dir = scratch("ahub-arev-repo-"), git = reviewGit(dir, "throw");
  git("init", "-q", "-b", "main");
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "REVIEW.md"), review);
  writeFileSync(join(dir, "src/a.ts"), "export const a = 0;\n");
  git("add", "."); git("commit", "-qm", "base");
  git("update-ref", "refs/remotes/origin/main", "main");
  git("checkout", "-qb", "work");
  writeFileSync(join(dir, "src/a.ts"), "export const a = 1;\n");
  git("add", "."); git("commit", "-qm", "work");
  const head = git("rev-parse", "HEAD"), bus = new Bus({ batchMs: 0 });
  for (const id of ["claude", "codex", "local"]) { const peer = new FakePeer(id); bus.add(peer); await peer.start(); }
  const board = new Board(join(scratch("ahub-arev-db-"), "hub.db")), notices: string[] = [], routing = loadRouting(dir);
  cleanups.push(() => board.close());
  const tasks = new Tasks({ board, bus, routing: () => routing, cwd: dir, project: "agent-hub", notify: line => notices.push(line) });
  await tasks.propose("claude", { title: "fix the parser", class: "implement", refs: {} });
  await tasks.assignTo(1, "claude", "user", true, "reviewer");
  tasks.accept("local", 1);
  await tasks.done("local", 1, "v1", { commit: head, branch: "work" } as never);
  const reviewer = new ArevReviewer({
    tasks: () => board.list("in_review"), filed: at => board.riskSubjects(at), get: id => board.get(id), root: () => dir, isPrivate: task => tasks.isPii(task), privatePath: () => false,
    notice: (task, text, notifyOwner) => tasks.tellArev(task, text, notifyOwner), log: () => {}, executable: () => process.execPath,
    outRoot: () => scratch("ahub-arev-out-"), slot: async () => () => {}, baseOf: async () => git("rev-parse", "origin/main"), ...over,
  });
  cleanups.push(() => { void reviewer.stop(); });
  const settle = async () => { for (let i = 0; i < 400 && reviewer.pending(); i++) await Bun.sleep(25); expect(reviewer.pending()).toBe(0); };
  return { tasks, board, reviewer, settle, notices, dir, head };
}

/** #2595: task 1 (owner codex) is the change and task 2 (owner claude) its verifier card, both at one PR head. Only the ids in `filed` are in review at first. */
async function verifierRig(reviewerId: string, filed: number[], over: { slot?: ArevReviewDeps["slot"]; policy?: string; live?: boolean } = {}) {
  const jobs: string[] = [], applied: [number, string][] = [];
  let dir = "";
  const record = (implementer: string, reviewer = reviewerId, more: object = {}) => {
    const head = reviewGit(dir, "throw")("rev-parse", "HEAD");
    const { finding, base, ...shown } = more as { finding?: boolean; base?: string };
    const bundle = buildPacket(dir, { kind: "range", base: base ?? "origin/main", head, pr: 7 });
    appendPacketEvent(dir, bundle, packetSettings(dir, bundle));
    const findings = finding ? [{ id: "bugs:parser", term: "bugs", severity: "blocking", text: "src/a.ts: the parser drops a case", disposition: "open", origin: "introduced", path: "src/a.ts" }] : [];
    recordReview(dir, {
      v: 1, packet: { id: bundle.packet.id, subject: { head, pr: 7 } },
      reviewer: { id: reviewer, modelFamily: reviewer, started: "self", sameFamilyFallback: false, implementer, ...shown },
      coverage: { reviewed: bundle.packet.units.map(u => u.path), skipped: [] }, findings, verdict: findings.length ? "changes_requested" : "approved", call: { ok: true },
    } as never, { label: "test", implementer });
  };
  const r = await rig({
    headOf: () => r.head,
    run: async job => { const implementer = job.argv[job.argv.indexOf("--implementer") + 1]!; jobs.push(implementer); record(implementer); return { code: 0, stderr: "" }; },
    apply: async verdict => { applied.push([verdict.task, verdict.record]); return r.board.get(verdict.task)!; },
    ...(over.slot ? { slot: over.slot } : {}),
    ...(over.live ? { gh: async () => ({ code: 0, stdout: JSON.stringify({ number: 7, state: "OPEN", headRefOid: r.head, baseRefOid: reviewGit(dir, "throw")("rev-parse", "origin/main") }) }) } : {}),
  }, over.policy ? "# Review\n\n[gate] same_family = \"" + over.policy + "\"\n" : undefined);
  dir = r.dir;
  await r.tasks.propose("codex", { title: "verify the parser", class: "test", refs: {} });
  const link = { repo: "example/repo", pr: 7, risk: { tier: "high", head: r.head, matched: 1 } };
  const step = (id: number, event: string, patch: object) => r.board.update(id, HUB, event, patch as never);
  step(1, "linked", { owner: "codex", sdlc: link });
  // What hub_task_done stores: the owner as the actor and the head it filed.
  const done = (id: number, commit = r.head) => r.board.update(id, r.board.get(id)!.owner!, "done", { state: "in_review", refs: { commit } } as never, undefined, { requestHead: commit });
  if (filed.includes(1)) done(1);
  else { step(1, "changes_requested", { state: "changes_requested" }); step(1, "accepted", { state: "in_progress", refs: { commit: undefined } }); }
  step(2, "accepted", { owner: "claude", state: "in_progress", refs: { commit: undefined }, sdlc: link });
  if (filed.includes(2)) done(2);
  const file = (id: number) => { done(id); r.reviewer.request(r.board.get(id)!); };
  return { ...r, jobs, applied, record, file, step, done };
}

test("#2595 the change filed first: one run names its owner, and the same record serves the verifier card", async () => {
  const { reviewer, settle, jobs, applied, file } = await verifierRig("kimi", []);
  file(1); await settle();
  file(2); await settle();
  expect(jobs).toEqual(["codex"]);
  expect(applied.map(row => row[0])).toEqual([1, 2]);
  expect(applied[0]![1]).toBe(applied[1]![1]);
  reviewer.pass(); await settle();
  expect(jobs).toEqual(["codex"]);
});

test("#2595 the verifier card filed first starts no paid run and names the card it needs, then the change's own run serves both", async () => {
  const { reviewer, settle, jobs, applied, notices, file } = await verifierRig("kimi", []);
  file(2); await settle();
  expect(jobs).toEqual([]);
  expect(notices.join("\n")).toContain("files the implementation task for PR #7");
  file(1); await settle();
  reviewer.pass(); await settle();
  expect(jobs).toEqual(["codex"]);
  expect(new Set(applied.map(row => row[0]))).toEqual(new Set([1, 2]));
});

test("#2595 a verifier card that starts the run passes the owner of the change", async () => {
  const { board, reviewer, settle, jobs } = await verifierRig("kimi", [1, 2]);
  reviewer.request(board.get(2)!); await settle();
  expect(jobs).toEqual(["codex"]);
});

test("#2595 both cards waiting for the slot pay for one run", async () => {
  let held: Promise<unknown> = Promise.resolve();
  const slot = async () => { const before = held; let free!: () => void; held = new Promise<void>(resolve => { free = resolve; }); await before; return free; };
  const { board, reviewer, settle, jobs, applied } = await verifierRig("kimi", [1, 2], { slot });
  reviewer.request(board.get(2)!); reviewer.request(board.get(1)!); await settle();
  expect(jobs).toEqual(["codex"]);
  expect(applied.map(row => row[0]).sort()).toEqual([1, 2]);
});

test("#2595 a record that names the verifier is not applied to the change when its reviewer is of the change's family", async () => {
  const { board, reviewer, settle, jobs, applied, record, dir, head } = await verifierRig("kimi", [1]);
  record("claude", "codex");
  const old = readLedger(dir).findLast(event => event.type === "record")!.id;
  reviewer.request(board.get(1)!); await settle();
  expect(jobs).toEqual(["codex"]);
  expect(applied).toHaveLength(1);
  expect(applied[0]![1]).not.toBe(old);
  expect(head).toBe(board.get(1)!.refs.commit!);
});

test("#2595 an independent record that names the verifier still serves the change without a second run", async () => {
  const { board, reviewer, settle, jobs, applied, record } = await verifierRig("kimi", [1]);
  record("claude");
  reviewer.request(board.get(1)!); await settle();
  expect(jobs).toEqual([]);
  expect(applied.map(row => row[0])).toEqual([1]);
});

test("#2595 a record that names the verifier itself is not applied to a verifier card whose change is unknown", async () => {
  const { board, reviewer, settle, jobs, applied, record } = await verifierRig("kimi", [2]);
  record("claude");
  reviewer.request(board.get(2)!); await settle();
  expect(jobs).toEqual([]);
  expect(applied).toEqual([]);
});

test("#2595 the GitHub approval substitute refuses a record whose reviewer is of the change's family", async () => {
  const { dir, head, record } = await verifierRig("kimi", []);
  const git = reviewGit(dir, "throw"), base = git("rev-parse", "origin/main");
  git("remote", "add", "origin", "https://github.com/example/repo.git");
  record("claude", "codex");
  expect(arevApproval(dir, "example/repo", head, 7, base)).toBe(true);
  expect(arevApproval(dir, "example/repo", head, 7, base, "codex")).toBe(false);
  expect(arevApproval(dir, "example/repo", head, 7, base, "local")).toBe(true);
});

test("#2595 a rejected change still names the implementer, and a change filed at another head does not", async () => {
  const { board, reviewer, settle, jobs, step, done } = await verifierRig("kimi", [1, 2]);
  done(1, "f".repeat(40));
  reviewer.request(board.get(2)!); await settle();
  expect(jobs).toEqual([]);
  done(1);
  step(1, "changes_requested", { state: "changes_requested" });
  reviewer.request(board.get(2)!); await settle();
  expect(jobs).toEqual(["codex"]);
});

// The rule gate.ts of @staix/agent-review applies to its own recorded implementer, here for a peer the record does not name.
for (const [name, peer, more, policy, served] of [
  ["a gpt reviewer", "gpt-5", {}, "", false],
  ["a recorded gpt family", "someone", { modelFamily: "gpt" }, "", false],
  ["a same-family fallback the policy denies", "codex", { sameFamilyFallback: true }, "", false],
  ["a same-family fallback the policy allows", "codex", { sameFamilyFallback: true }, "allow", true],
  ["a same-family review without a fallback, even when allowed", "codex", {}, "allow", false],
  ["an unknown reviewer family", "someone", {}, "", false],
  ["an unknown reviewer family the policy allows", "someone", {}, "allow", true],
] as const) test(`#2595 ${name} ${served ? "serves" : "does not serve"} a change codex wrote`, async () => {
  const { board, reviewer, settle, jobs, record } = await verifierRig("kimi", [1], { policy });
  record("local", peer, more);
  reviewer.request(board.get(1)!); await settle();
  expect(jobs).toEqual(served ? [] : ["codex"]);
});

test("#2595 the approval substitute on a verifier card answers for the change's implementer", async () => {
  const { tasks, board, dir, head, record, step } = await verifierRig("kimi", [1, 2]);
  const git = reviewGit(dir, "throw"), baseHead = git("rev-parse", "origin/main");
  git("remote", "add", "origin", "https://github.com/example/repo.git");
  const approved = () => tasks["arevApproved"](board.get(2)!, sdlcConfig({ mode: "enforce", github_review: "arev" }),
    { repo: "example/repo", pr: 7, reviewedHead: head } as never, { head, baseHead, reviewAbsent: true } as never);
  record("claude", "codex");
  expect(approved()).toBe(false);
  record("claude");
  expect(approved()).toBe(true);
  step(1, "withdrawn", { state: "cancelled" });
  expect(approved()).toBe(false);
});

test("#2595 show, record and a pinned disposition work on the record the other card's run wrote", async () => {
  const { board, reviewer, dir, head, record } = await verifierRig("kimi", [1, 2], { live: true });
  const git = reviewGit(dir, "throw"), base = git("rev-parse", "origin/main");
  git("remote", "add", "origin", "https://github.com/example/repo.git");
  record("claude", "kimi", { finding: true });
  const { conductorSnapshot } = await import("@staix/agent-review/core");
  const { instructedExecution } = await import("../src/hub/instructed-exact.ts");
  const snapshot = conductorSnapshot(dir), id = snapshot.events.findLast(event => event.type === "record")!.id;
  for (const card of [1, 2]) expect(await reviewer.command({ op: "show", id: card }, board, () => {}, () => true)).toMatchObject({ record: id });
  const input = { id: 1, op: "resolve" as const, head, base, record: id, revision: snapshot.revision, pr: 7, finding: "bugs:parser", as: "accepted" as const, rationale: "Known limit" };
  const result = await instructedExecution.run({ current: () => {}, receipt: "fixture", taskId: 1, active: true, peer: "claude",
    taskOperation: { op: "arev", input, taskId: 1, revision: board.get(1)!.history.length, board } } as never, () => reviewer.command(input, board, () => {}, () => true));
  expect(result).toMatchObject({ status: "applied", record: id });
});

/** A third card for the same PR head, accepted by `local` and not filed: it names the commit and the PR, and has no risk tier yet. */
async function thirdCard(r: Awaited<ReturnType<typeof verifierRig>>, kind: string) {
  await r.tasks.propose("claude", { title: "another card for the parser", class: kind, refs: {} });
  const { risk: _risk, ...sdlc } = r.board.get(1)!.sdlc as unknown as Record<string, unknown>;
  r.step(3, "accepted", { owner: "local", state: "in_progress", refs: { commit: r.head }, sdlc });
}

for (const kind of ["test", "implement"]) test(`#2595 an accepted ${kind} card that only names the commit is not the change`, async () => {
  const alone = await verifierRig("kimi", [2]);
  await thirdCard(alone, kind);
  alone.reviewer.request(alone.board.get(2)!); await alone.settle();
  expect(alone.jobs).toEqual([]);
  const filed = await verifierRig("kimi", [1, 2]);
  await thirdCard(filed, kind);
  filed.reviewer.request(filed.board.get(2)!); await filed.settle();
  expect(filed.jobs).toEqual(["codex"]);
});

test("#2595 a new owner does not become the author of a head another peer filed, until that owner files", async () => {
  const { board, reviewer, settle, jobs, applied, record, step, done } = await verifierRig("kimi", [1, 2]);
  step(1, "assigned", { owner: "local" });
  record("local", "codex"); // of codex's own family: no verdict on the change codex filed
  for (const id of [1, 2]) { reviewer.request(board.get(id)!); await settle(); }
  expect(jobs).toEqual(["codex"]);
  expect(applied.map(row => row[0]).sort()).toEqual([1, 2]);
  done(1);
  const { implementerOf } = await import("../src/hub/risk-tier.ts");
  for (const id of [1, 2]) expect(implementerOf(board.get(id)!, board.get(1)!.refs.commit!, at => board.riskSubjects(at))).toBe("local");
});

test("#2595 a verifier card takes no record while two filed cards name different implementers", async () => {
  const r = await verifierRig("kimi", [1, 2]);
  await thirdCard(r, "implement");
  r.done(3);
  r.record("codex");
  r.reviewer.request(r.board.get(2)!); await r.settle();
  r.reviewer.pass(); await r.settle();
  expect(r.applied.filter(row => row[0] === 2)).toEqual([]);
  expect(r.notices.filter(line => line.includes("do not name exactly one implementer"))).toHaveLength(1);
});

test("#2595 a dependent reviewer's record stays inspectable and decidable, and passes no gate for the change", async () => {
  const { board, reviewer, dir, head, record } = await verifierRig("kimi", [1, 2], { live: true });
  const git = reviewGit(dir, "throw"), base = git("rev-parse", "origin/main");
  git("remote", "add", "origin", "https://github.com/example/repo.git");
  record("claude", "codex", { finding: true });
  const { conductorSnapshot } = await import("@staix/agent-review/core");
  const { instructedExecution } = await import("../src/hub/instructed-exact.ts");
  const snapshot = conductorSnapshot(dir), id = snapshot.events.findLast(event => event.type === "record")!.id;
  const shown = await reviewer.command({ op: "show", id: 1 }, board, () => {}, () => true) as { causes: string[] };
  expect(shown).toMatchObject({ record: id, gate: "open" });
  expect(shown.causes).toContain("the reviewer is not independent of the implementer");
  await expect(reviewer.command({ op: "record", id: 1, head, base, record: id }, board, () => {}, () => true)).rejects.toThrow();
  const input = { id: 1, op: "resolve" as const, head, base, record: id, revision: snapshot.revision, pr: 7, finding: "bugs:parser", as: "accepted" as const, rationale: "Known limit" };
  const result = await instructedExecution.run({ current: () => {}, receipt: "fixture", taskId: 1, active: true, peer: "claude",
    taskOperation: { op: "arev", input, taskId: 1, revision: board.get(1)!.history.length, board } } as never, () => reviewer.command(input, board, () => {}, () => true));
  expect(result).toMatchObject({ status: "applied", record: id });
});

test("#2595 a verifier card whose change is unknown can be shown, and only a run, a record or a host needs the implementer", async () => {
  const { board, reviewer, dir, head, record } = await verifierRig("kimi", [2], { live: true });
  const git = reviewGit(dir, "throw"), base = git("rev-parse", "origin/main");
  git("remote", "add", "origin", "https://github.com/example/repo.git");
  record("claude");
  const id = readLedger(dir).findLast(event => event.type === "record")!.id;
  expect(await reviewer.command({ op: "show", id: 2 }, board, () => {}, () => true)).toMatchObject({ record: id, gate: "open", causes: ["no filed task names the one implementer"] });
  await expect(reviewer.command({ op: "run", id: 2, head, base }, board, () => {}, () => true)).rejects.toThrow("do not name exactly one implementer");
});

test("#2595 a requested run reports the record that the other card's run wrote while it waited for the slot", async () => {
  let open!: () => void, waiting!: () => void;
  const gate = new Promise<void>(resolve => { open = resolve; }), asked = new Promise<void>(resolve => { waiting = resolve; });
  const r = await verifierRig("kimi", [1, 2], { live: true, slot: async () => { waiting(); await gate; return () => {}; } });
  const base = reviewGit(r.dir, "throw")("rev-parse", "origin/main");
  reviewGit(r.dir, "throw")("remote", "add", "origin", "https://github.com/example/repo.git");
  const answer = r.reviewer.command({ op: "run", id: 2, head: r.head, base }, r.board, () => {}, () => true);
  await asked;
  r.record("codex");
  open();
  expect(await answer).toMatchObject({ status: "recorded" });
  await r.settle();
  expect(r.jobs).toEqual([]);
});

test("#2595 a denied same-family fallback that names the implementer approves neither card, as with one card", async () => {
  for (const filed of [[1], [1, 2]]) {
    const r = await verifierRig("kimi", filed), verdicts: [number, string, string[] | undefined][] = [];
    r.reviewer["d"].apply = async verdict => { verdicts.push([verdict.task, verdict.verdict, verdict.gateOpen]); return r.board.get(verdict.task)!; };
    r.record("codex", "codex", { sameFamilyFallback: true });
    for (const id of filed) r.reviewer.request(r.board.get(id)!);
    await r.settle();
    expect(verdicts).toEqual(filed.map(id => [id, "changes_requested", ["the reviewer is not independent of the implementer"]]));
    expect(r.jobs).toEqual([]);
  }
});

test("#2595 a dependent record that names the verifier leaves the change the usual two attempts", async () => {
  const r = await verifierRig("kimi", [1]);
  let runs = 0;
  r.record("claude", "codex");
  r.reviewer["d"].run = async () => { runs++; return { code: 1, stderr: "the reviewer failed" }; };
  for (let i = 0; i < 4; i++) { r.reviewer.request(r.board.get(1)!); await r.settle(); }
  expect(runs).toBe(2);
  expect(r.applied).toEqual([]);
});

test("#2595 a rejected change that was unassigned, then given to another peer, still names its filer", async () => {
  const r = await verifierRig("kimi", [1, 2]);
  r.step(1, "changes_requested", { state: "changes_requested" });
  r.step(1, "reopened", { state: "in_progress" });
  await r.tasks.unassign(1);
  expect(r.board.get(1)).toMatchObject({ state: "proposed", owner: null });
  r.reviewer.request(r.board.get(2)!); await r.settle();
  expect(r.jobs).toEqual(["codex"]);
  r.step(1, "reassigned", { owner: "local" });
  const { implementerOf } = await import("../src/hub/risk-tier.ts");
  expect(implementerOf(r.board.get(2)!, r.head, head => r.board.riskSubjects(head))).toBe("codex");
});

test("#2595 a proposed card that only names the head and PR, and was never filed, names nobody", async () => {
  const r = await verifierRig("kimi", [1, 2]);
  const task = await r.tasks.propose("claude", { title: "follow-up", class: "implement", refs: { commit: r.head } });
  r.step(task.id, "linked", { owner: "local", sdlc: r.board.get(1)!.sdlc });
  expect(r.board.get(task.id)!.state).toBe("proposed");
  expect(r.board.riskSubjects(r.head).map(t => t.id)).toContain(task.id);
  r.reviewer.request(r.board.get(2)!); await r.settle();
  expect(r.jobs).toEqual(["codex"]);
});

test("#2595 a requested run does not report a record against another base as its own", async () => {
  let open!: () => void, waiting!: () => void;
  const gate = new Promise<void>(resolve => { open = resolve; }), asked = new Promise<void>(resolve => { waiting = resolve; });
  const r = await verifierRig("kimi", [1, 2], { live: true, slot: async () => { waiting(); await gate; return () => {}; } });
  const git = reviewGit(r.dir, "throw"), base = git("rev-parse", "origin/main");
  git("remote", "add", "origin", "https://github.com/example/repo.git");
  const answer = r.reviewer.command({ op: "run", id: 2, head: r.head, base }, r.board, () => {}, () => true);
  await asked;
  r.record("codex", "kimi", { base: git("commit-tree", "origin/main^{tree}", "-p", "origin/main", "-m", "other base") });
  open();
  await expect(answer).rejects.toThrow("AREV did not start");
  await r.settle();
  expect(r.jobs).toEqual([]);
});

test("#2595 a change filed by another peer while the verdict waits is judged again", async () => {
  const r = await verifierRig("kimi", [1, 2]);
  const verdicts: string[] = [];
  let moved = false;
  const apply = r.reviewer["d"].apply;
  r.reviewer["d"].run = async job => {
    const implementer = job.argv[job.argv.indexOf("--implementer") + 1]!;
    r.jobs.push(implementer); r.record(implementer, implementer === "codex" ? "local" : "kimi");
    if (!moved) { moved = true; r.step(1, "assigned", { owner: "local" }); r.done(1); }
    return { code: 0, stderr: "" };
  };
  r.reviewer["d"].apply = async verdict => { verdicts.push(verdict.record); return apply(verdict); };
  r.reviewer.request(r.board.get(2)!); await r.settle();
  const first = readLedger(r.dir).find(event => event.type === "record")!.id;
  expect(verdicts).not.toContain(first);
});

test("#2595 a rejected verifier card accepted again with planned paths still filed evidence, not the change", async () => {
  const r = await verifierRig("kimi", [1, 2]);
  const other = await r.tasks.propose("claude", { title: "verify the parser again", class: "test", refs: {} });
  r.step(other.id, "linked", { owner: "local", state: "in_progress", sdlc: r.board.get(1)!.sdlc });
  r.done(other.id);
  r.step(other.id, "changes_requested", { state: "changes_requested" });
  r.step(other.id, "accepted", { state: "in_progress", plan: { paths: ["src/a.ts"] } });
  expect(r.board.get(other.id)).toMatchObject({ refs: { commit: r.head }, plan: { paths: ["src/a.ts"] } });
  r.reviewer.request(r.board.get(2)!); await r.settle();
  expect(r.jobs).toEqual(["codex"]);
  r.done(other.id); // filed again under the new plan, it is a second change and nobody is the one implementer
  const { implementerOf } = await import("../src/hub/risk-tier.ts");
  expect(implementerOf(r.board.get(2)!, r.head, head => r.board.riskSubjects(head))).toBeUndefined();
});

test("#2595 a rejected test-class change accepted again without planned paths still names its filer", async () => {
  const r = await verifierRig("kimi", []);
  const change = await r.tasks.propose("claude", { title: "extend the parser tests", class: "test", refs: {} });
  r.step(change.id, "linked", { owner: "local", state: "in_progress", plan: { paths: ["src/a.ts"] }, sdlc: r.board.get(1)!.sdlc });
  r.done(change.id);
  r.step(change.id, "changes_requested", { state: "changes_requested" });
  r.step(change.id, "accepted", { state: "in_progress", plan: undefined });
  r.file(2); await r.settle();
  expect(r.jobs).toEqual(["local"]);
});

test("#2595 a change filed by another peer while the note is screened leaves the verdict unwritten", async () => {
  const r = await verifierRig("kimi", [1, 2]);
  const { commitArevReview } = await import("../src/hub/arev-review.ts");
  const answers: (boolean | undefined)[] = [];
  let written = 0;
  r.reviewer["d"].apply = async verdict => {
    answers.push(verdict.currentRecord?.());
    if (answers.length === 1) { r.step(1, "assigned", { owner: "local" }); r.done(1); }
    return commitArevReview(r.tasks, verdict, () => false, () => { written++; return r.board.get(verdict.task)!; });
  };
  r.reviewer.request(r.board.get(2)!); await r.settle();
  expect(answers).toEqual([true]);
  expect(written).toBe(0);
  r.reviewer.pass(); await r.settle();
  expect(written).toBeGreaterThan(0);
});
