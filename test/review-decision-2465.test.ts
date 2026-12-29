import { normalizeClaudeObservation, normalizeCodexObservation } from "../src/hub/progress.ts";
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { coverageState, gateReport, ledgerPath, readLedger, resolveFinding, roundSignal } from "@staix/agent-review/core";
import { reportDecision } from "../src/hub/review-decision.ts";
import { Board } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import { reviewCaptureExcluded } from "../src/hub/memory-policy.ts";
import { recordHubReview } from "../src/hub/review-ledger.ts";
import { activeReviewStop, stopDecision } from "../src/hub/review-stop.ts";
import { loadRouting } from "../src/hub/routing.ts";
import { sdlcConfig } from "../src/hub/sdlc.ts";
import { Tasks } from "../src/hub/tasks.ts";
import { Peer } from "./helpers/guidance-probe-tasks.ts";
import { reviewGit, reviewScratch } from "./helpers/review-fixture.ts";

const cleanup: (() => void)[] = [], scratch = reviewScratch(cleanup);
const saved = process.env.AGENTHUB_HOME;
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close();
  if (saved === undefined) delete process.env.AGENTHUB_HOME; else process.env.AGENTHUB_HOME = saved;
});
const quote = "private-choice-canary", reason = "Keep the parser scope small";
const decision = { id: 1, choice: "narrow", reason, quote };
function fixture(count = 1, hold = false, conductor = "claude", skip = false, reviewSessionAttested?: (peer: string) => boolean) {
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
    if (skip) writeFileSync(join(dir, "b.ts"), "export const b = true;\n");
    git("add", "."); git("commit", "-qm", "change");
    head = git("rev-parse", "HEAD");
    return recordHubReview({ task: 1, head, reviewer: "claude", family: "claude", implementer: "codex",
      implementerFamily: "codex", pr: 7, verdict: "changes_requested", unmet: [], person: false,
      coverage: skip ? { reviewed: ["b.ts"], skipped: [{ path: "a.ts", reason: "no fixture" }] } : { reviewed: ["a.ts"] }, findings: [{ id: "bugs:missing-parser-case-" + i, pass: "bugs", severity: "important",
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
  board.update(1, "claude", "changes_requested", { state: "changes_requested" }, "check", {
    reviewFindings: { head, items: [{ id: "bugs:missing-parser-case-" + count, pass: "bugs", severity: "important", disposition: "open" }] },
  }, task.history.length, undefined, undefined, control);
  const live = { headRefOid: head, baseRefOid: base, state: "OPEN", number: 7 };
  const state = { reads: 0, code: 0, private: false, roster: true, during: () => {} };
  const bus = new Bus({ batchMs: 0, rostered: () => state.roster });
  const tasks = new Tasks({ board, bus, roles: { [conductor]: ["conductor"] }, routing: () => loadRouting(dir),
    cwd: dir, project: "fixture", reviewSessionAttested, privateTurn: () => state.private, notify: () => {},
    sdlc: { config: () => sdlcConfig({ mode: "advise" }), gh: async () => {
      state.reads++; state.during(); return { code: state.code, stdout: JSON.stringify(live) };
    } } });
  const decide = (input: unknown = decision, peer = conductor) => tasks.reviewDecide(peer, input, () => {});
  return { dir, head, dbPath, board, bus, tasks, decide, live, state, add, row: () => board.get(1)! };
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
  for (const value of ["claude", "narrow", "owner/repo#7", reason]) expect(shown).toContain(value);
  expect(shown).not.toContain(quote);
  expect(activeReviewStop(f.row())).toBeUndefined();
  expect(f.row()).toMatchObject({ owner: "codex", state: "changes_requested" });
  expect(f.row().history.at(-1)).toMatchObject({ by: "claude", note: expect.stringContaining("person") });
  const events = readLedger(f.dir);
  expect(events.at(-1)).toMatchObject({ type: "decision", as: "narrow", by: "agent", actor: "claude", delegation: { basis: "reported" } });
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
  expect(readLedger(f.dir).at(-1)).toMatchObject({ type: "resolve", finding: input.finding, as: "accepted", actor: "claude", delegation: { basis: "reported" } });
  await expect(f.decide(input)).rejects.toThrow();
  await expect(f.decide({ ...input, reason: "different reason" })).rejects.toThrow();
  expect(f.row().state).toBe("changes_requested");
});

test("#2465 authority and quote checks precede discovery and observer capture", async () => {
  const f = fixture(), before = f.row();
  for (const peer of ["user", "codex", "claude~other", "hub"]) await expect(f.decide(decision, peer)).rejects.toThrow();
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

test("#2465 D7 a Codex shell cannot act as the conductor even with a current session", async () => {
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
    definitionOf: () => ({ transport: "codex" }),
    bus: { peers: new Map([["codex", { state: "idle", sessionGeneration: 1, nativeSession: "thread" }]]), lastDeliveredTo: () => [] },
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
  await expect(run()).rejects.toThrow(/ahub task escalate.*arev decide.*#2579/);
  expect(writes).toBe(0);
});

test("#2465 release the original hold against the latest reviewed filing, never a bare refs edit", async () => {
  const f = fixture(4, true);
  f.add(5);
  const latest = readLedger(f.dir).findLast(e => e.type === "record")!;
  if (latest.type !== "record") throw new Error("expected a record");
  const head = latest.record.packet.subject.head;
  f.live.headRefOid = head;
  const refs = { ...f.row().refs, commit: head };
  f.board.update(1, "codex", "accepted", { refs, state: "in_progress" });
  await expect(f.decide()).rejects.toThrow("Review stop belongs to another PR or head");
  expect(activeReviewStop(f.row())).toBeDefined();
  f.board.update(1, "codex", "done", { refs, state: "in_review", sdlc: { ...f.row().sdlc!, head } },
    "refile", { requestHead: head }, f.row().history.length);
  f.board.update(1, "claude", "changes_requested", { state: "changes_requested" });
  expect(JSON.parse(await f.decide())).toMatchObject({ head, record: latest.id, released: true, ledger: true });
  expect(activeReviewStop(f.row())).toBeUndefined();
  expect(readLedger(f.dir).at(-1)).toMatchObject({ type: "decision", delegation: { record: latest.id } });
}, 60000);

test("#2465 refusals distinguish discovery, local range, public PR drift and settled state", async () => {
  const f = fixture(1, true), base = f.live.baseRefOid;
  const latest = readLedger(f.dir).findLast(e => e.type === "record")!;
  f.state.code = 1;
  await expect(f.decide()).rejects.toThrow("GitHub");
  f.state.code = 0;
  f.live.baseRefOid = "a".repeat(40);
  await expect(f.decide()).rejects.toThrow("Fetch");
  f.live.baseRefOid = base;
  f.live.headRefOid = "b".repeat(40);
  await expect(f.decide()).rejects.toThrow(`PR #7 OPEN head ${f.live.headRefOid} record ${latest.id}`);
  f.live.headRefOid = f.head;
  f.state.during = () => { f.live.state = "CLOSED"; };
  await expect(f.decide()).rejects.toThrow(`PR #7 CLOSED head ${f.head} record ${latest.id}`);
  f.state.during = () => {};
  f.live.state = "OPEN";
  await f.decide();
  await expect(f.decide()).rejects.toThrow(`already recorded. PR #7 OPEN head ${f.head} record ${latest.id}`);
  await expect(f.decide({ ...decision, reason: "new reason" })).rejects.toThrow("no active review stop. PR #7 OPEN");
  expect(readLedger(f.dir).at(-1)).toEqual(latest);
});

test("#2465 report the new record observed during discovery without releasing the hold", async () => {
  const f = fixture(1, true);
  f.state.during = () => { f.state.during = () => {}; f.add(2); };
  const refusal = await f.decide().catch(e => e.message);
  expect(refusal).toContain(`record ${readLedger(f.dir).findLast(e => e.type === "record")!.id}`);
  expect(activeReviewStop(f.row())).toBeDefined();
});

test("#2465 retry after the base advances retains the one reported decision", async () => {
  const f = fixture(5, true), git = reviewGit(f.dir, "throw");
  const save = f.board.recordReviewDecision.bind(f.board);
  f.board.recordReviewDecision = () => { throw new Error(quote); };
  await expect(f.decide()).rejects.toThrow("Board update failed");
  f.board.recordReviewDecision = save;
  git("checkout", "--detach", f.live.baseRefOid);
  git("commit", "--allow-empty", "-qm", "advance base");
  f.live.baseRefOid = git("rev-parse", "HEAD");
  const ledger = readLedger(f.dir);
  expect(JSON.parse(await f.decide())).toMatchObject({ released: true, ledger: true });
  expect(readLedger(f.dir)).toEqual(ledger);
}, 60000);

test("#2465 observers exclude decision pipes and heredocs before capture", () => {
  for (const command of [`echo '${quote}' | ahub task review-decide 1`, `ahub task  review-decide 1 <<'END'\n${quote}\nEND`]) {
    expect(reviewCaptureExcluded("Bash", JSON.stringify({ command }))).toBe(true);
    expect(normalizeClaudeObservation("Bash", { command })).toBeUndefined();
    expect(normalizeCodexObservation({ type: "commandExecution", command, aggregatedOutput: quote })).toBeUndefined();
  }
  expect(reviewCaptureExcluded("Bash", JSON.stringify({ command: "ahub task show 1" }))).toBe(false);
});

test("#2465 a public choice word may occur in the reason, a private quote may not", async () => {
  const f = fixture(1, true);
  await expect(f.decide({ ...decision, reason: "because " + quote })).rejects.toThrow("Reword");
  await f.decide({ ...decision, quote: "narrow", reason: "narrow the spec to a closed list" });
  expect(activeReviewStop(f.row())).toBeUndefined();
});

test("#2465 acceptance retry survives a base advance and a later approval cannot call it fixed", async () => {
  const f = fixture(), git = reviewGit(f.dir, "throw");
  const input = { ...decision, choice: "accepted", finding: "bugs:missing-parser-case-1" };
  const save = f.board.recordReviewDecision.bind(f.board);
  f.board.recordReviewDecision = () => { throw new Error(quote); };
  await expect(f.decide(input)).rejects.toThrow("Board update failed");
  f.board.recordReviewDecision = save;
  git("checkout", "--detach", f.live.baseRefOid);
  git("commit", "--allow-empty", "-qm", "advance base");
  f.live.baseRefOid = git("rev-parse", "HEAD");
  const ledger = readLedger(f.dir);
  await f.decide(input);
  expect(readLedger(f.dir)).toEqual(ledger);
  git("checkout", "--detach", f.head);
  writeFileSync(join(f.dir, "a.ts"), "export const a = 2;\n");
  git("commit", "-am", "follow up");
  // Contract 4 requires a fresh answer for a new record. An earlier delegation cannot supply it.
  expect(() => recordHubReview({ task: 1, head: git("rev-parse", "HEAD"), reviewer: "claude", family: "claude",
    implementer: "codex", implementerFamily: "codex", pr: 7, verdict: "approved", unmet: [], person: false,
    coverage: { reviewed: ["a.ts"] }, findings: [] }, { cwd: f.dir, base: f.live.baseRefOid, privatePath: () => false }))
    .toThrow("abandons");
  expect(readLedger(f.dir).filter(e => e.type === "resolve").map(e => e.as)).toEqual(["accepted"]);
});

test("#2465 core refusal gives its reason and remedy without the private quote", async () => {
  const f = fixture(), before = readLedger(f.dir);
  const input = { ...decision, choice: "accepted", finding: "bugs:missing-parser-case-1",
    reason: ["https://", "fixture:example", "@example.invalid"].join("") };
  // Exercise the independent core check, even when the host allows the public metadata.
  const error = await reportDecision(f.board, "claude", input, () => f.dir,
    async () => ({ code: 0, stdout: JSON.stringify(f.live) }), () => true).catch(e => e.message);
  expect(error).toContain("The action matches a secret pattern.");
  expect(error).toContain("Refresh the review snapshot");
  expect(error).not.toContain(quote);
  expect(readLedger(f.dir)).toEqual(before);
});

async function channelFixture() {
  const f = fixture(5, true);
  const { taskOpBody } = await import("../src/hub/control/hub-tools.ts");
  const no = () => false;
  const data = { role: "peer", peer: "claude", closed: false, peerGeneration: "current", detachedByPerson: false, standbyId: "", claudeSessionId: "native" };
  const socket = { data, readyState: WebSocket.OPEN } as unknown as Parameters<typeof taskOpBody>[6];
  const owner = { state: "idle", attached: true, nativeSession: "native", sessionGeneration: "current", managedLaunchId: "launch",
    ownsSocket: (s: unknown) => s === socket && !data.standbyId };
  const peers = new Map([["claude", owner]]);
  const call = { delegated: false };
  const scope = {
    startupSpecPending: no, reviewObserverHeld: no, reviewObserverInput: no, contextPii: no, recoveryActive: no,
    config: { roles: { claude: ["conductor"] } }, turns: new Map(), membershipAllowed: () => true,
    bus: { peers, lastDeliveredTo: () => [] }, childToolAuthority: { getStore: () => call.delegated }, tasks: f.tasks,
    definitionOf: () => ({ transport: "claude-channel" }),
    claudeLaunchProof: { owner: () => peers.get("claude"), attestedSession: (_: string, launch: string, id: string) =>
      launch === "launch" && id === "native" ? id : undefined },
  } as unknown as Parameters<typeof taskOpBody>[0];
  return { ...f, data, owner, peers, scope, socket, call, run: () => taskOpBody(scope, "claude", "hub_review_decide", decision, false, false, socket) };
}

test("#2465 only the attached owner channel settles both holds", async () => {
  const f = await channelFixture();
  f.call.delegated = true;
  await expect(f.run()).rejects.toThrow();
  f.call.delegated = false;
  Object.assign(f.data, { externalOwner: {} });
  await expect(f.run()).rejects.toThrow();
  Object.assign(f.data, { externalOwner: undefined });
  f.owner.attached = false;
  await expect(f.run()).rejects.toThrow();
  f.owner.attached = true;
  f.data.detachedByPerson = true;
  await expect(f.run()).rejects.toThrow();
  f.data.detachedByPerson = false; f.data.standbyId = "other";
  await expect(f.run()).rejects.toThrow();
  f.data.standbyId = ""; f.data.peerGeneration = "old";
  await expect(f.run()).rejects.toThrow();
  expect(f.state.reads).toBe(0);
  f.data.peerGeneration = "current";
  expect(JSON.parse(await f.run())).toMatchObject({ ledger: true, released: true });
  expect(activeReviewStop(f.row())).toBeUndefined();
  expect(roundSignal(readLedger(f.dir), 7, 5).latched).toBe(false);
}, 60000);

test("#2465 tools session must be attested even when another shell names the same peer", async () => {
  const f = await channelFixture(), before = readLedger(f.dir);
  f.data.role = "tools"; f.data.claudeSessionId = "other";
  await expect(f.run()).rejects.toThrow();
  expect(f.state.reads).toBe(0);
  expect(readLedger(f.dir)).toEqual(before);
  f.data.claudeSessionId = "native";
  f.state.during = () => { f.owner.managedLaunchId = "replaced"; };
  await expect(f.run()).rejects.toThrow();
  expect(readLedger(f.dir)).toEqual(before);
  f.state.during = () => {};
  f.owner.managedLaunchId = "launch";
  expect(JSON.parse(await f.run())).toMatchObject({ ledger: true, released: true });
}, 60000);

test("#2465 owner replacement or generation change during discovery cannot settle either hold", async () => {
  const f = await channelFixture(), before = readLedger(f.dir);
  f.state.during = () => { if (f.state.reads === 2) f.peers.set("claude", { ...f.owner }); };
  await expect(f.run()).rejects.toThrow();
  expect(f.state.reads).toBe(2);
  f.peers.set("claude", f.owner);
  f.data.role = "tools";
  f.state.during = () => { f.owner.sessionGeneration = "next"; };
  await expect(f.run()).rejects.toThrow();
  expect(readLedger(f.dir)).toEqual(before);
  expect(activeReviewStop(f.row())).toBeDefined();
}, 60000);

test("#2465 accepted board finding keeps its record, head and actual recorder", async () => {
  const f = fixture(), finding = "bugs:missing-parser-case-1";
  const record = readLedger(f.dir).findLast(e => e.type === "record")!;
  const answer = JSON.parse(await f.decide({ ...decision, choice: "accepted", finding }));
  expect(answer.record).toBe(record.id);
  expect(f.row().history.at(-1)).toMatchObject({ by: "claude", reportedAcceptance: record.id,
    reviewFindings: { head: f.head, items: [{ id: finding, disposition: "accepted", rationale: reason }] } });
  expect(f.row().state).toBe("changes_requested");
});

test("#2465 unbound ACP conductors retain both terminal routes and refuse before effects", async () => {
  const { roundsAction } = await import("../src/hub/review-stop.ts");
  const { taskOpBody } = await import("../src/hub/control/hub-tools.ts");
  const { definitionOf } = await import("../src/adapters/registry.ts");
  for (const peer of ["kimi", "qwen"]) {
    const f = fixture(1, true, peer), no = () => false;
    const adapter = { state: "idle", nativeSession: peer === "kimi" ? "session" : undefined };
    f.bus.peers.set(peer, adapter as Parameters<typeof f.bus.peers.set>[1]);
    const available = f.tasks.reviewDecisionAvailable(f.row());
    const advice = roundsAction(f.row(), true, f.dir, available);
    expect(advice).toContain("ahub task escalate 1");
    expect(advice).toContain("arev decide --pr 7");
    expect(advice).not.toContain("hub_review_decide");
    const socket = { data: { role: "tools", peer }, readyState: WebSocket.OPEN } as unknown as Parameters<typeof taskOpBody>[6];
    const scope = {
      startupSpecPending: no, reviewObserverHeld: no, reviewObserverInput: no, contextPii: no, recoveryActive: no,
      config: { roles: { [peer]: ["conductor"] } }, turns: new Map(), membershipAllowed: () => true,
      bus: f.bus, childToolAuthority: { getStore: no }, tasks: f.tasks, definitionOf,
    } as unknown as Parameters<typeof taskOpBody>[0];
    await expect(taskOpBody(scope, peer, "hub_review_decide", decision, false, false, socket))
      .rejects.toThrow(/ahub task escalate.*arev decide/);
    expect(f.state.reads).toBe(0);
    expect(activeReviewStop(f.row())).toBeDefined();
  }
});

test("#2465 D7 even a current Jcode launch and session cannot report a decision", async () => {
  const f = fixture(1, true);
  const { taskOpBody } = await import("../src/hub/control/hub-tools.ts");
  const no = () => false;
  const owner = { state: "idle", nativeSession: "session", ownsLaunch: (id: unknown) => id === "current" };
  const data = { role: "tools", peer: "codex", launchId: "old" };
  const socket = { data, readyState: WebSocket.OPEN } as unknown as Parameters<typeof taskOpBody>[6];
  const scope = {
    startupSpecPending: no, reviewObserverHeld: no, reviewObserverInput: no, contextPii: no, recoveryActive: no,
    config: { roles: { codex: ["conductor"] } }, turns: new Map(), membershipAllowed: () => true,
    bus: { peers: new Map([["codex", owner]]), lastDeliveredTo: () => [] }, childToolAuthority: { getStore: no },
    tasks: f.tasks, definitionOf: () => ({ kind: "jcode", start: { daemonPort: "owned-acp" } }),
  } as unknown as Parameters<typeof taskOpBody>[0];
  const run = () => taskOpBody(scope, "codex", "hub_review_decide", decision, false, false, socket);
  await expect(run()).rejects.toThrow();
  expect(f.state.reads).toBe(0);
  data.launchId = "current";
  f.state.during = () => { owner.nativeSession = "replaced"; };
  await expect(run()).rejects.toThrow();
  expect(activeReviewStop(f.row())).toBeDefined();
  f.state.during = () => {};
  await expect(run()).rejects.toThrow("#2579");
  expect(f.state.reads).toBe(0);
  expect(activeReviewStop(f.row())).toBeDefined();
}, 60000);

// Exercise receipt classification in isolation with a Claude decision. The Pi adapter rejects this tool before its ledger.
test("#2465 Pi receipt classification settles refused decisions with the guard reason and keeps uncertain writes pending", async () => {
  const { PiToolReceipts } = await import("../src/pi/tool-receipts.ts");
  const f = fixture(1, true);
  const receipts = new PiToolReceipts(f.dbPath, { warn: () => {} });
  receipts.setRegistered(name => name === "hub_review_decide");
  const call = (key: string, input: unknown = decision) =>
    receipts.execute("session", key, "hub_review_decide", input, () => f.decide(input));
  try {
    expect(await call("missing", { ...decision, quote: "" })).toContain("private quote");
    f.state.roster = false;
    expect(await call("roster")).toContain("current conductor session");
    f.state.roster = true;
    f.state.code = 1;
    expect(await call("lookup")).toContain("GitHub PR lookup failed");
    f.state.code = 0;
    expect(await call("lookup")).toContain("GitHub PR lookup failed");
    f.live.headRefOid = "a".repeat(40);
    expect(await call("drift")).toContain("PR head changed");
    f.live.headRefOid = f.head;
    expect(await call("unknown", { ...decision, choice: "accepted", finding: "bugs:unknown" })).toContain("open finding");
    expect(receipts.unsettledCount).toBe(0);
    f.board.recordReviewDecision = () => { throw new Error(quote); };
    expect(await call("write")).not.toContain(quote);
    expect(receipts.unsettledCount).toBe(1);
  } finally { await receipts.close(); }
}, 60000);

test("#2465 board-only release records the screened public reason without the private quote", async () => {
  const f = fixture(1, true);
  await f.decide();
  const note = f.row().history.at(-1)?.note;
  expect(note).toContain(reason);
  expect(note).not.toContain(quote);
}, 60000);

test("#2465 word-internal continuations hide decision input from raw and JSON observers", () => {
  for (const newline of ["\n", "\r\n"]) for (const parts of [["ahub task review-", "decide 1"], ["ahub ta", "sk review-decide 1"]]) {
    const command = parts.join("\\" + newline) + " <<'END'\n" + quote + "\nEND";
    expect(reviewCaptureExcluded("exec_command", command)).toBe(true);
    expect(reviewCaptureExcluded("Bash", JSON.stringify({ command }))).toBe(true);
    expect(normalizeClaudeObservation("Bash", { command })).toBeUndefined();
    expect(normalizeCodexObservation({ type: "commandExecution", command, aggregatedOutput: quote })).toBeUndefined();
  }
});

test("#2465 continued commands never reach raw or serialized observers", () => {
  for (const newline of ["\n", "\r\n"]) for (const prefix of ["ahub task ", "ahub task"]) {
    const command = [prefix, "review-decide 1"].join("\\" + newline) + " <<'END'\n" + quote + "\nEND";
    expect(reviewCaptureExcluded("exec_command", command)).toBe(true);
    expect(reviewCaptureExcluded("Bash", JSON.stringify({ command }))).toBe(true);
    expect(normalizeClaudeObservation("Bash", { command })).toBeUndefined();
    expect(normalizeCodexObservation({ type: "commandExecution", command, aggregatedOutput: quote })).toBeUndefined();
  }
});

test("#2465 decision text errors identify the unsafe or overlong field without echoing it", async () => {
  const f = fixture(1, true);
  for (const field of ["quote", "reason"]) {
    const error = await f.decide({ ...decision, [field]: "x".repeat(501) }).catch(e => e.message);
    expect(error).toContain(field);
    expect(error).toContain("500");
    expect(error).not.toContain("x".repeat(20));
  }
  const unsafe = "secret fixture value";
  const error = await reportDecision(f.board, "claude", { ...decision, reason: unsafe }, () => f.dir,
    async () => ({ code: 1, stdout: "" }), text => text !== unsafe).catch(e => e.message);
  expect(error).toContain("public reason");
  expect(error).toContain("Reword");
  expect(error).not.toContain(unsafe);
  expect(f.state.reads).toBe(0);
});

test("#2465 receipt classification for a missing ledger gives a settled preflight refusal and remedy", async () => {
  const { PiToolReceipts } = await import("../src/pi/tool-receipts.ts");
  const f = fixture(0);
  const receipts = new PiToolReceipts(f.dbPath, { warn: () => {} });
  try {
    const answer = await receipts.execute("session", "missing-ledger", "hub_review_decide", decision, () => f.decide());
    expect(answer).toContain("No review ledger exists");
    expect(answer).toContain("Record a review before requesting an action.");
    expect(receipts.unsettledCount).toBe(0);
  } finally { await receipts.close(); }
});

test("#2465 conductor guidance requires a filed state and full commit", async () => {
  const f = fixture(1, true, "claude", false, peer => peer === "claude");
  const peer = new Peer("claude");
  f.bus.add(peer);
  await peer.start();
  const row = f.row();
  expect(f.tasks.reviewDecisionAvailable(row)).toBe(true);
  expect(f.tasks.reviewDecisionAvailable({ ...row, state: "proposed" })).toBe(false);
  expect(f.tasks.reviewDecisionAvailable({ ...row, refs: {} })).toBe(false);
});

test("#2465 receipt classification identifies ledger success and board failure without settling the receipt", async () => {
  const { PiToolReceipts } = await import("../src/pi/tool-receipts.ts");
  const f = fixture(5, true);
  const receipts = new PiToolReceipts(f.dbPath, { warn: () => {} });
  try {
    f.board.recordReviewDecision = () => { throw new Error(quote); };
    const answer = await receipts.execute("session", "partial", "hub_review_decide", decision, () => f.decide());
    expect(answer).toContain("PostEffectFailure: AREV recorded the decision. Board update failed");
    expect(answer).not.toContain(quote);
    expect(receipts.unsettledCount).toBe(1);
    expect(readLedger(f.dir).filter(e => e.type === "decision")).toHaveLength(1);
  } finally { await receipts.close(); }
});

test("#2465 D7 refusals precede quote access for in-process and non-Claude conductors", async () => {
  const { taskOpBody } = await import("../src/hub/control/hub-tools.ts");
  const f = await channelFixture(), before = readLedger(f.dir);
  const input = { id: 1, get quote() { throw new Error("read quote"); } };
  f.scope.turns.set("claude", {} as Parameters<typeof f.scope.turns.set>[1]);
  await expect(taskOpBody(f.scope, "claude", "hub_review_decide", input, true, false, f.socket)).rejects.toThrow("#2579");
  expect(f.state.reads).toBe(0);
  expect(readLedger(f.dir)).toEqual(before);
  expect(activeReviewStop(f.row())).toBeDefined();
  for (const peer of ["pi", "codex", "jcode"]) {
    const g = fixture(1, true, peer);
    const ledger = readLedger(g.dir);
    await expect(g.decide(input)).rejects.toThrow(/ahub task escalate.*arev decide.*#2579/);
    expect(g.state.reads).toBe(0);
    expect(readLedger(g.dir)).toEqual(ledger);
  }
}, 60000);

test("#2465 D7 channel attestation is checked again before the write", async () => {
  const f = await channelFixture(), before = readLedger(f.dir);
  f.state.during = () => { if (f.state.reads === 2) f.owner.managedLaunchId = "replaced"; };
  await expect(f.run()).rejects.toThrow();
  expect(f.state.reads).toBe(2);
  expect(readLedger(f.dir)).toEqual(before);
  expect(activeReviewStop(f.row())).toBeDefined();
}, 60000);

test("#2465 D7 only Claude stop notices offer the conductor route", async () => {
  const { roundsAction } = await import("../src/hub/review-stop.ts");
  for (const peer of ["codex", "pi", "jcode", "kimi", "claude"]) {
    const f = fixture(1, true, peer, false, id => id === "claude");
    const adapter = new Peer(peer);
    f.bus.add(adapter);
    await adapter.start();
    const action = roundsAction(f.row(), true, f.dir, f.tasks.reviewDecisionAvailable(f.row()));
    if (peer === "claude") {
      expect(action).toContain("hub_review_decide");
      expect(action).not.toMatch(/ahub task escalate|arev decide/);
    } else {
      expect(action).toContain("ahub task escalate 1");
      expect(action).toContain("arev decide --pr 7");
      expect(action).not.toContain("hub_review_decide");
    }
  }
}, 60000);

test("#2465 D7 decision pipes and heredocs never reach permission views", async () => {
  const { createDaemonPermissionRequests } = await import("../src/hub/daemon-permission-requests.ts");
  const pushes: string[] = [], permissions = new Map();
  const { requestPermission } = createDaemonPermissionRequests({
    config: { approvals: { timeout_s: 30 } }, opts: {}, permissions, taskAttribution: () => ({}),
    consoles: new Set([{ data: { tail: true }, send: (push: string) => pushes.push(push) }]),
    writeStatus() {}, log() {}, event() {}, settleCheck() {},
  } as unknown as Parameters<typeof createDaemonPermissionRequests>[0]);
  for (const title of ["echo " + quote + " | ahub task review-decide 1", "ahub task review-\\\ndecide 1 <<END\n" + quote + "\nEND", "ahub task show 1"]) {
    const controller = new AbortController();
    const result = requestPermission({ peer: "pi", tool: "bash", title, options: [] }, controller.signal);
    const size = permissions.size;
    controller.abort();
    await result;
    expect(pushes.join("")).not.toContain(quote);
    expect(size).toBe(title.endsWith("show 1") ? 1 : 0);
  }
  expect(pushes.join("")).toContain("ahub task show 1");
});

test("#2465 D7 settlement at a different head of the same PR bars acceptance", async () => {
  const f = fixture(2), first = readLedger(f.dir).find(e => e.type === "record");
  if (first?.type !== "record") throw new Error("missing older review");
  const finding = "bugs:missing-parser-case-2";
  resolveFinding(f.dir, finding, { pr: 7, head: first.record.packet.subject.head, as: "fixed", person: false, evidence: ["a.ts:1"] });
  const before = readLedger(f.dir), row = f.row();
  expect(before.at(-1)).toMatchObject({ type: "resolve", head: first.record.packet.subject.head, as: "fixed" });
  await expect(f.decide({ ...decision, choice: "accepted", finding })).rejects.toThrow("open finding");
  expect(readLedger(f.dir)).toEqual(before);
  expect(f.row()).toEqual(row);
}, 60000);

test("#2465 D7 a superseding resolution blocks an interrupted acceptance retry", async () => {
  const f = fixture(), row = f.row(), save = f.board.recordReviewDecision.bind(f.board);
  const input = { ...decision, choice: "accepted", finding: "bugs:missing-parser-case-1" };
  f.board.recordReviewDecision = () => { throw new Error(quote); };
  await expect(f.decide(input)).rejects.toThrow("Board update failed");
  f.board.recordReviewDecision = save;
  resolveFinding(f.dir, input.finding, { pr: 7, head: f.head, as: "false_positive", person: false, evidence: ["a.ts:1"] });
  const before = readLedger(f.dir);
  expect(before.at(-1)).toMatchObject({ type: "resolve", as: "false_positive" });
  await expect(f.decide(input)).rejects.toThrow("open finding");
  expect(f.row()).toEqual(row);
  expect(readLedger(f.dir)).toEqual(before);
}, 60000);

test("#2465 D7 only the original operands can complete a partial stop decision", async () => {
  const f = fixture(5, true), save = f.board.recordReviewDecision.bind(f.board);
  f.board.recordReviewDecision = () => { throw new Error(quote); };
  await expect(f.decide()).rejects.toThrow("Board update failed");
  f.board.recordReviewDecision = save;
  const before = readLedger(f.dir), row = f.row();
  for (const edit of [{ choice: "split" }, { reason: "Another reason" }])
    await expect(f.decide({ ...decision, ...edit })).rejects.toThrow("original");
  expect(f.row()).toEqual(row);
  expect(readLedger(f.dir)).toEqual(before);
  await f.decide();
  expect(readLedger(f.dir)).toEqual(before);
  expect(activeReviewStop(f.row())).toBeUndefined();
}, 60000);

test("#2465 D7 distinguish a missing checkout from an origin mismatch without echoing a URL", async () => {
  const f = fixture(1, true), git = reviewGit(f.dir, "throw");
  await expect(reportDecision(f.board, "claude", decision, () => undefined,
    async () => { throw new Error("unexpected lookup"); }, () => true)).rejects.toThrow("checkout unavailable");
  git("remote", "set-url", "origin", "https://github.com/owner/private-canary.git");
  const error = await f.decide().catch(e => e.message);
  expect(error).toContain("origin");
  expect(error).not.toContain("private-canary");
  expect(f.state.reads).toBe(0);
});

test("#2465 D7 accept only a listed open coverage skip and retry without a second ledger entry", async () => {
  const f = fixture(1, true, "claude", true), save = f.board.recordReviewDecision.bind(f.board);
  const input = { ...decision, choice: "accepted", finding: "coverage:a.ts" };
  await expect(f.decide({ ...input, finding: "coverage:missing.ts" })).rejects.toThrow("open finding");
  f.board.recordReviewDecision = () => { throw new Error(quote); };
  await expect(f.decide(input)).rejects.toThrow("Board update failed");
  f.board.recordReviewDecision = save;
  const before = readLedger(f.dir);
  await f.decide(input);
  expect(readLedger(f.dir)).toEqual(before);
  const latest = before.findLast(e => e.type === "record");
  if (latest?.type !== "record") throw new Error("missing review");
  expect(coverageState(latest.record, before).accepted.map(skip => skip.path)).toEqual(["a.ts"]);
  expect(activeReviewStop(f.row())).toBeDefined();
  await expect(f.decide({ ...input, reason: "changed" })).rejects.toThrow("open finding");
  expect(readLedger(f.dir)).toEqual(before);
}, 60000);

test("#2465 D7 preflight of the shell binding neither reads stdin nor claims a task effect", async () => {
  const f = await channelFixture(), before = readLedger(f.dir);
  const { taskOpBody } = await import("../src/hub/control/hub-tools.ts");
  const { ownerToolEffect } = await import("../src/hub/no-writes.ts");
  const probe = { preflight: true };
  f.data.role = "tools";
  const preflight = () => taskOpBody(f.scope, "claude", "hub_review_decide", probe, false, false, f.socket);
  expect(await preflight()).toBe("attested");
  expect(ownerToolEffect("hub_review_decide", probe)).toBe(false);
  expect(ownerToolEffect("hub_review_decide", decision)).toBe(true);
  f.data.claudeSessionId = "other";
  await expect(preflight()).rejects.toThrow();
  await expect(f.run()).rejects.toThrow();
  expect(f.state.reads).toBe(0);
  expect(readLedger(f.dir)).toEqual(before);
}, 60000);

test("#2465 D7 no decision schema in the shared in-process or tools-mode list", async () => {
  const { CONDUCTOR_TOOLS } = await import("../src/hub/hub-tools.ts");
  const { mcpToolList } = await import("../src/hub/mcp-bridge-core.ts");
  const { projectProfile } = await import("../src/hub/profiles.ts");
  expect(CONDUCTOR_TOOLS.some(t => t.name === "hub_review_decide")).toBe(false);
  for (const toolsMode of [true, false]) {
    const surface = { toolsMode, channel: !toolsMode, permissionTool: false, deliveryOnly: false, profile: projectProfile("dev") };
    expect(mcpToolList(surface, undefined).tools.some(t => t.name === "hub_review_decide")).toBe(!toolsMode);
  }
});

test("#2465 D7 regression: absent or lost attestation keeps both terminal commands in stop notices", async () => {
  const { roundsAction } = await import("../src/hub/review-stop.ts");
  let verified = false;
  for (const attest of [undefined, (peer: string) => peer === "claude" && verified]) {
    const f = fixture(1, true, "claude", false, attest);
    const adapter = new Peer("claude");
    f.bus.add(adapter);
    await adapter.start();
    const advice = () => roundsAction(f.row(), true, f.dir, f.tasks.reviewDecisionAvailable(f.row()));
    if (attest) {
      verified = true;
      expect(advice()).toContain("hub_review_decide");
      verified = false;
    }
    expect(advice()).toContain("ahub task escalate 1");
    expect(advice()).toContain("arev decide --pr 7");
    expect(advice()).not.toContain("hub_review_decide");
  }
}, 60000);

test("#2465 D7 regression: an unattested channel or shell gets a recovery step before the quote is read", async () => {
  const { taskOpBody } = await import("../src/hub/control/hub-tools.ts");
  const f = await channelFixture(), before = readLedger(f.dir), row = f.row();
  const input = { ...decision, get quote() { throw new Error("read private input"); } };
  for (const role of ["peer", "tools"]) {
    f.data.role = role;
    for (const session of ["", "native"]) {
      f.owner.nativeSession = session;
      f.owner.managedLaunchId = "";
      const call = (data: object) => taskOpBody(f.scope, "claude", "hub_review_decide", data, false, false, f.socket);
      const help = /not attested.*ahub claude.*ahub task escalate.*arev decide/;
      await expect(call(input)).rejects.toThrow(help);
      if (role === "tools") await expect(call({ preflight: true })).rejects.toThrow(help);
    }
  }
  expect(f.state.reads).toBe(0);
  expect(f.row()).toEqual(row);
  expect(readLedger(f.dir)).toEqual(before);
}, 60000);

for (const pr of [7, 8]) {
  test(`#2465 D7 regression: a terminal decision on PR ${pr} ${pr === 7 ? "supersedes" : "does not supersede"} a partial PR 7 stop write`, async () => {
    const f = fixture(5, true), save = f.board.recordReviewDecision.bind(f.board);
    f.board.recordReviewDecision = () => { throw new Error("fixture board failure"); };
    await expect(f.decide()).rejects.toThrow("Board update failed");
    f.board.recordReviewDecision = save;
    // A terminal decision is PR-wide and need not carry a head or a delegation.
    appendFileSync(ledgerPath(f.dir), JSON.stringify({
      v: 1, type: "decision", at: new Date().toISOString(), pr, as: "split", rationale: "Separate the parser",
    }) + "\n");
    const before = readLedger(f.dir), row = f.row();
    expect(before.at(-1)).toMatchObject({ type: "decision", pr, as: "split" });
    if (pr === 7) {
      await expect(f.decide()).rejects.toThrow(/newer decision.*PR #7/i);
      expect(f.row()).toEqual(row);
      expect(activeReviewStop(f.row())).toBeDefined();
    } else {
      expect(JSON.parse(await f.decide())).toMatchObject({ released: true, ledger: true });
    }
    expect(readLedger(f.dir)).toEqual(before);
  }, 60000);
}

async function exactFixture(count = 1, hold = false) {
  const f = fixture(count, hold);
  const { ArevReviewer } = await import("../src/hub/arev-review.ts");
  const { instructedExecution } = await import("../src/hub/instructed-exact.ts");
  const { conductorSnapshot } = await import("@staix/agent-review/core");
  const crash = () => { throw new Error("unexpected review or post"); };
  const reviewer = new ArevReviewer({
    get: id => f.board.get(id), root: () => f.dir, tasks: () => [], isPrivate: () => f.state.private, privatePath: () => false,
    gh: async args => {
      expect(args.slice(0, 3)).toEqual(["pr", "view", "7"]);
      f.state.reads++; f.state.during();
      return { code: 0, stdout: JSON.stringify(f.live) };
    },
    apply: crash, notice: crash, log: crash, executable: crash, outRoot: crash,
  });
  const snapshot = () => conductorSnapshot(f.dir);
  const last = snapshot().events.findLast(e => e.type === "record")!;
  const resolve = { id: 1, op: "resolve" as const, head: f.head, base: f.live.baseRefOid,
    record: last.id, revision: snapshot().revision, pr: 7, finding: "bugs:missing-parser-case-" + count, as: "accepted" as const, rationale: reason };
  const call = (input: import("../src/hub/arev-command.ts").ArevInstruction, peer = "claude", bound = f.board) => {
    const current = () => { if (!f.state.roster) throw new Error("revoked"); };
    return instructedExecution.run({ current, receipt: "fixture-receipt", taskId: 1, active: true, peer,
      taskOperation: { op: "arev", input, taskId: 1, revision: f.row().history.length, board: bound } },
      () => reviewer.command(input, f.board, current, () => true));
  };
  return { ...f, reviewer, call, snapshot, resolve };
}

test("#2255 PR acceptance uses one matched event and one board update. Changed actors or operands cannot replay it", async () => {
  const f = await exactFixture(), input = f.resolve;
  expect(await f.call(input)).toMatchObject({ status: "applied" });
  expect(await f.call(input)).toMatchObject({ status: "already_applied" });
  await expect(f.call(input, "other")).rejects.toThrow();
  await expect(f.call({ ...input, rationale: "different reason" })).rejects.toThrow();
  expect(f.row().history.filter(h => h.event === "review decision")).toHaveLength(1);
  expect(f.row().state).toBe("changes_requested");
  const actions = f.snapshot().events.filter(e => e.type === "resolve");
  expect(actions).toHaveLength(1);
  expect(actions[0]).toMatchObject({ actor: "claude", by: "agent", as: "accepted", delegation: { revision: input.revision, record: input.record } });
  expect(actions[0]!.delegation?.basis).not.toBe("reported");
}, 20000);

test("#2255 stale operands, private work, wrong project, drift and revocation fail before effects", async () => {
  const f = await exactFixture(), input = f.resolve, before = f.snapshot();
  const other = new Board(join(scratch("wrong-board-"), "other.db"));
  try { await expect(f.call(input, "claude", other)).rejects.toThrow(); } finally { other.close(); }
  await expect(f.reviewer.command(input, f.board, () => {}, () => true)).rejects.toThrow();
  for (const patch of [{ id: 2 }, { head: input.base }, { base: input.head }, { pr: 8 },
    { record: "b".repeat(64) }, { revision: "c".repeat(64) }, { finding: "bugs:omitted" }])
    await expect(f.call({ ...input, ...patch })).rejects.toThrow();
  f.state.private = true;
  await expect(f.call(input)).rejects.toThrow();
  f.state.private = false;
  for (const change of [() => { f.live.headRefOid = input.base; }, () => { f.live.baseRefOid = input.head; },
    () => { f.live.state = "CLOSED"; }, () => { f.state.roster = false; }]) {
    f.state.reads = 0;
    f.state.during = () => { if (f.state.reads === 2) change(); };
    await expect(f.call(input)).rejects.toThrow();
    Object.assign(f.live, { headRefOid: input.head, baseRefOid: input.base, state: "OPEN" });
  }
  expect(f.snapshot()).toEqual(before);
  expect(f.row().history.some(h => h.event === "review decision")).toBe(false);
}, 20000);

test("#2255 a stopped PR without a record on its new head requires a decision, never approval", async () => {
  const f = await exactFixture(5, true), git = reviewGit(f.dir, "throw");
  writeFileSync(join(f.dir, "a.ts"), "export const a = 6;\n");
  git("commit", "-qam", "refile");
  const head = git("rev-parse", "HEAD"), refs = { commit: head };
  f.live.headRefOid = head;
  f.board.update(1, "codex", "accepted", { state: "in_progress" });
  f.board.update(1, "codex", "done", { state: "in_review", refs, sdlc: { ...f.row().sdlc!, head } },
    "refile", { requestHead: head }, f.row().history.length);
  const input = { id: 1, op: "decide" as const, head, base: f.live.baseRefOid, pr: 7, record: null,
    revision: f.snapshot().revision, as: "narrow" as const, rationale: reason };
  expect(activeReviewStop(f.row())).toBeDefined();
  await expect(f.call({ ...input, record: f.resolve.record })).rejects.toThrow();
  expect(activeReviewStop(f.row())).toBeDefined();
  expect(await f.call(input)).toMatchObject({ status: "applied" });
  expect(await f.call(input)).toMatchObject({ status: "already_applied" });
  expect(activeReviewStop(f.row())).toBeUndefined();
  expect(f.row().state).toBe("in_review");
  expect(f.snapshot().events.filter(e => e.type === "decision")).toMatchObject([
    { by: "agent", actor: "claude", head, delegation: { record: null, base: input.base } }]);
}, 20000);

test("#2255 a lost board write is repairable only with the identical instructed operands", async () => {
  const f = await exactFixture(5, true);
  const input = { op: "decide" as const, id: 1, head: f.head, base: f.live.baseRefOid,
    record: f.resolve.record, pr: 7, revision: f.snapshot().revision, as: "continue" as const, rationale: reason };
  const save = f.board.recordReviewDecision.bind(f.board);
  f.board.recordReviewDecision = () => { throw new Error("simulated interrupted commit"); };
  await expect(f.call(input)).rejects.toThrow("Board update failed");
  f.board.recordReviewDecision = save;
  const after = f.snapshot();
  expect(after.events.filter(e => e.type === "decision")).toHaveLength(1);
  await expect(f.call({ ...input, as: "split" })).rejects.toThrow();
  expect(activeReviewStop(f.row())).toBeDefined();
  expect(await f.call(input)).toMatchObject({ status: "already_applied" });
  expect(f.snapshot()).toEqual(after);
  expect(activeReviewStop(f.row())).toBeUndefined();
  expect(f.row().state).toBe("changes_requested");
}, 20000);
