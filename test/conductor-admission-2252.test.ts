import { shellQuote } from "../src/primitives.ts";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyPeerCommand } from "../src/cli/identity.ts";
import { Board, claimListId } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import { instructionExecuteMessage } from "../src/hub/control/native-messages.ts";
import { createDaemonOperationalView } from "../src/hub/daemon-operational-view.ts";
import { USER } from "../src/hub/envelope.ts";
import { instructionHash, InstructionReceipts } from "../src/hub/instruction-receipt.ts";
import { exactForm } from "../src/hub/instructed-exact.ts";
import { intentForm } from "../src/hub/instructed-intent.ts";
import { realPath } from "../src/hub/project.ts";
import { Registry } from "../src/hub/registry.ts";
import { appendRecords, readStores, taskRecords } from "../src/hub/research.ts";
import type { StampedEvent } from "../src/hub/events.ts";
import { loadRouting } from "../src/hub/routing.ts";
import { sdlcConfig } from "../src/hub/sdlc.ts";
import { activeReviewStop, HOST_REVIEW_CONTROL } from "../src/hub/review-stop.ts";
import { Tasks } from "../src/hub/tasks.ts";
import type { TasksDeps } from "../src/hub/tasks-types.ts";
import { processSignature } from "../src/pi/process-signature.ts";
import { BacklogReadyPeer } from "./helpers/backlog-ready.ts";
import { restoreOnTestEnd, useEnvironmentScope } from "./helpers/env-scope.ts";

useEnvironmentScope();

// A managed tools socket and synthetic human transcript, with the real receipt, admission, Tasks and board.
// There is no CLI in the scratch runtime. A successful write must not use the console child.
function fixture(options: { mode?: "exact" | "intent"; owner?: string; ownerlessEnforce?: boolean; private?: boolean; command?: string;
  review?: Pick<TasksDeps, "sdlc" | "reviewBrief"> } = {}) {
  const root = realPath(mkdtempSync(join(tmpdir(), "claim-2252-")));
  const previous = process.env.AGENTHUB_HOME;
  process.env.AGENTHUB_HOME = join(root, "hub");
  const home = join(root, "home"), cwd = join(root, "project"), runtime = join(root, "runtime");
  const dir = join(home, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
  mkdirSync(dir, { recursive: true });
  mkdirSync(cwd);
  mkdirSync(runtime);
  const peer = "claude", instanceId = "fixture", launchId = "managed", session = crypto.randomUUID(), promptId = crypto.randomUUID();
  const transcript = join(dir, session + ".jsonl");
  const state = { roles: { claude: ["conductor"], codex: ["planner"], kimi: ["implementer", "reviewer"] }, audit: true, assign: true, events: [] as unknown[],
    onRead: () => {}, onAdmit: () => {}, onScreen: () => {}, onNote: () => {}, paused: "", held: "", budget: "", privateNote: false };
  const board = new Board(join(root, "hub.db"));
  const receipts = new InstructionReceipts(join(root, "hub.db"), async () => {
    state.onRead();
    return { session, transcript, home, cwd, peer };
  });
  const close = restoreOnTestEnd(() => {
    receipts.close();
    board.close();
    if (previous === undefined) delete process.env.AGENTHUB_HOME;
    else process.env.AGENTHUB_HOME = previous;
    rmSync(root, { recursive: true, force: true });
  });
  receipts.setMode(options.mode ?? "exact");
  let project = "fixture";
  if (options.command === label) {
    const registry = new Registry();
    try { project = registry.register(cwd, root).id; }
    finally { registry.close(); }
  }
  const bus = new Bus({ batchMs: 0 });
  const routing = loadRouting(cwd);
  routing.classes.implement!.escalate_to = ["kimi"];
  routing.signals.pii_screen = "local";
  routing.constraints.pii = "local_only";
  const tasks = new Tasks({ board, bus, cwd, project, roles: state.roles,
    ...options.review,
    ...(options.ownerlessEnforce ? { sdlc: { config: () => sdlcConfig({ mode: "enforce" }) } } : {}),
    piiScreen: async () => { state.onNote(); return { label: state.privateNote ? "pii" : "clear", ms: 0 }; },
    routing: () => routing, notify: () => {} });
  const claims = ["DO_NOT_ECHO_CLAIM", "second"];
  const { id } = board.propose(USER, { title: "Check evidence", class: "implement", plan: { claims }, signals: options.private ? ["pii"] : [] });
  if (!options.ownerlessEnforce) board.update(id, USER, "assigned", { owner: options.owner ?? "codex" });
  const args = options.command ?? "run task claim " + id + " 1 supported";
  const now = Date.now();
  expect(receipts.pending({ session, promptId, transcript, home, cwd, project: cwd, peer, hash: instructionHash(args) }, now)).toBe(true);
  writeFileSync(transcript, JSON.stringify({ type: "user", uuid: crypto.randomUUID(), sessionId: session, promptId, version: "2.1.329",
    timestamp: new Date(now).toISOString(), cwd, isSidechain: false, origin: { kind: "human" }, message: { role: "user",
      content: "<command-message>agent-hub:ahub</command-message>\n<command-name>/agent-hub:ahub</command-name>\n<command-args>" + args + "</command-args>" } }) + "\n");
  writeFileSync(join(root, "claude-launch.json"), JSON.stringify({
    instanceId, launchId, launcherPid: process.pid, launcherSignature: processSignature(process.pid),
  }), { mode: 0o600 });
  const owner = { attached: true, sessionGeneration: "current" };
  const c = { role: "tools", peer }, sock = { data: c, readyState: WebSocket.OPEN };
  type Scope = Parameters<typeof instructionExecuteMessage>[0] & Parameters<typeof createDaemonOperationalView>[0];
  const scope: Scope = {
    opts: { cwd, stateDir: root, piiScreen: async () => { state.onScreen(); return { label: "clear", ms: 0 }; } },
    projectId: project, instanceId, board, tasks, turns: new Map(), declarations: {},
    executionRoots: new Map(), instructedRuntime: { root: runtime }, instructionReceipts: receipts,
    config: { roles: state.roles, research: { enabled: true } }, membershipAllowed: () => true, contextPii: () => false, readOnlyPeer: () => false,
    may: () => state.assign,
    manualPaused: new Set(), conductorHolds: { has: (id: string) => id === state.held },
    budget: { record: (id: string) => id === state.budget }, definitionOf: (id: string) => ({ budget: { account: id + "-account" } }),
    bus: { peers: new Map([[peer, owner]]), isHeld: (id: string) => id === state.paused },
    recoveryActive: () => false, claudeLaunchProof: { owner: () => owner },
    claudeSession: () => ({ launchId, sessionId: session, transcriptPath: transcript }),
    openTurnId: () => undefined, event: (event: unknown) => { state.events.push(event); return state.audit; },
    auditConduct: () => state.onAdmit(),
  } as unknown as Scope;
  Object.assign(scope, createDaemonOperationalView(scope));
  const execute = (fields: Record<string, unknown> = {}) => new Promise<{ ok: boolean; error?: string; output?: string }>(reply => {
    instructionExecuteMessage(scope, { c, sock, msg: { t: "instruction_execute", session, ...fields }, reply } as unknown as Parameters<typeof instructionExecuteMessage>[1]);
  });
  const verdicts = () => board.get(id)!.history.filter(h => h.event === "claim verdict");
  return { board, bus, claims, close, execute, id, owner, receipts, scope, session, state, tasks, verdicts, project, root };
}

const reviewHead = "a".repeat(40);
function reviewFixture(owner = "codex", reviewer: string = USER, verdict = "approved", review?: Pick<TasksDeps, "sdlc" | "reviewBrief">) {
  const f = fixture({ mode: "intent", owner, review, command: "record " + verdict + " for task 1 at " + reviewHead });
  f.board.update(f.id, USER, "fixture accepted", { state: "in_progress", reviewer });
  f.board.update(f.id, owner, "done", { state: "in_review", refs: { commit: reviewHead } });
  const argv = ["review", String(f.id), verdict, "--head", reviewHead];
  return { ...f, argv };
}

for (const verdict of ["approved", "changes_requested"]) {
  test("#2252 conductor review records the independent actor once at the filed head: " + verdict, async () => {
    const f = reviewFixture("codex", USER, verdict);
    try {
      const child = f.board.propose(USER, { title: "Waiting for review", class: "implement", deps: [f.id] });
      expect(f.tasks.waitsFor(child)).toEqual([f.id]);
      expect(exactForm(f.argv)).toBeUndefined();
      await expect(f.tasks.review("claude", f.id, verdict, undefined, undefined, reviewHead)).rejects.toThrow();
      const result = await f.execute({ argv: f.argv });
      expect(result.ok, result.error).toBe(true);
      expect(result.output).toContain("claude");
      const saved = f.board.get(f.id)!;
      expect(saved.reviewer).toBe(USER);
      expect(saved.state).toBe(verdict === "approved" ? "approved" : "in_progress");
      expect(f.tasks.waitsFor(child)).toEqual(verdict === "approved" ? [] : [f.id]);
      if (verdict === "changes_requested") {
        expect(saved.history.at(-1)).toMatchObject({ event: "reopened", by: "hub" });
        expect(saved.history.at(-1)!.instructed).toBeUndefined();
      }
      const entries = saved.history.filter(h => h.event === verdict);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({ by: "claude", instructed: true, instructedPeer: "claude",
        instructionReceipt: expect.any(String), instructionUse: expect.any(String), reviewedHead: reviewHead });
      expect(f.state.events).toMatchObject([{ command: "review", peer: "claude", instructionReceipt: entries[0]!.instructionReceipt }]);
      if (verdict === "changes_requested") f.board.update(f.id, "codex", "done", { state: "in_review" });
      const beforeReplay = f.board.get(f.id)!.history;
      expect((await f.execute({ argv: f.argv })).ok).toBe(false);
      expect(f.board.get(f.id)!.history).toEqual(beforeReplay);
    } finally { f.close(); }
  });
}

for (const reason of ["own", "reviewer", "head", "missing head", "wrong verdict", "stale", "private", "revoked", "moved", "stopped", "audit", "other conductor"]) {
  test("#2252 conductor review refuses before the verdict: " + reason, async () => {
    const f = reviewFixture(reason === "own" ? "claude" : "codex", reason === "reviewer" ? "kimi" : USER);
    try {
      if (reason === "head") f.argv[4] = "b".repeat(40);
      if (reason === "missing head") f.argv.splice(3);
      if (reason === "wrong verdict") f.argv[2] = "changes_requested";
      if (reason === "stale") f.board.update(f.id, USER, "changed", { refs: { commit: "b".repeat(40) } });
      if (reason === "private") f.board.update(f.id, USER, "private", { signals: ["pii"] });
      if (reason === "revoked") f.state.onAdmit = () => { f.state.roles.claude.length = 0; };
      if (reason === "moved") f.state.onRead = () => { f.board.update(f.id, USER, "changed", { refs: { commit: "b".repeat(40) } }); };
      if (reason === "stopped") f.state.onAdmit = () => f.receipts.stop(f.session);
      if (reason === "audit") f.state.audit = false;
      if (reason === "other conductor") { f.state.roles.claude.length = 0; f.state.roles.codex.push("conductor"); }
      expect((await f.execute({ argv: f.argv })).ok).toBe(false);
      if (reason === "stale") {
        f.board.update(f.id, USER, "restored", { refs: { commit: reviewHead } });
        expect((await f.execute({ argv: f.argv })).ok).toBe(false);
      }
      expect(f.board.get(f.id)!.state).toBe("in_review");
      expect(f.board.get(f.id)!.history.some(h => h.event === "approved" || h.event === "changes_requested")).toBe(false);
    } finally { f.close(); }
  });
}

for (const verdict of ["approved", "changes_requested"]) {
  for (const outcome of ["current", "moved", "unknown", "revoked", "stopped", "refiled"]) {
    test("#2252 conductor review rechecks authority and PR head before " + verdict + ": " + outcome, async () => {
      let reads = 0, onRead = () => {};
      const f = reviewFixture("codex", USER, verdict, { sdlc: {
        config: () => sdlcConfig({ mode: "off" }),
        gh: async args => {
          if (!args.includes("headRefOid")) return { code: 1, stdout: "" };
          reads++;
          onRead();
          return { code: outcome === "unknown" ? 1 : 0, stdout: JSON.stringify({ headRefOid: outcome === "moved" ? "b".repeat(40) : reviewHead }) };
        },
      } });
      try {
        f.board.update(f.id, USER, "lifecycle", { sdlc: { stage: "review", repo: "fixture/project", pr: 9 } });
        if (outcome === "revoked") onRead = () => { f.state.roles.claude.length = 0; };
        if (outcome === "stopped") onRead = () => f.receipts.stop(f.session);
        if (outcome === "refiled") onRead = () => { f.board.update(f.id, "codex", "done", { refs: { commit: reviewHead } }); };
        const result = await f.execute({ argv: f.argv });
        expect(reads).toBe(1);
        expect(result.ok, result.error).toBe(outcome === "current");
        expect(f.board.get(f.id)!.history.filter(h => h.event === verdict)).toHaveLength(outcome === "current" ? 1 : 0);
      } finally { f.close(); }
    });
  }

  for (const mode of ["advise", "enforce"] as const) test("#2252 conductor review still requires the review brief's coverage for " + verdict + " in " + mode, async () => {
    const f = reviewFixture("codex", USER, verdict, { sdlc: { config: () => sdlcConfig({ mode }) },
      reviewBrief: () => ({ head: reviewHead, base: "b".repeat(40), mergeBase: "b".repeat(40), withheld: 0,
        reviewable: [{ path: "src/example.ts", status: "M" }], excluded: [], rules: [], rulesMissing: [], ruleGroups: [], unlisted: [] }) });
    try {
      const result = await f.execute({ argv: f.argv });
      expect(result.ok).toBe(false);
      expect(result.error).toContain("coverage");
      expect(result.error).toContain("person");
      expect(result.error).toContain("terminal");
      expect(result.error).toContain(`cd ${shellQuote(f.scope.opts.cwd)} && ahub review ${f.id} ${verdict} --head ${reviewHead}`);
      expect(result.error).not.toContain("Pass coverage");
      expect(result.error).not.toContain("src/example.ts");
      expect(result.error).toContain("spent");
      expect((await f.execute({ argv: f.argv })).ok).toBe(false);
      expect(f.state.events).toHaveLength(1);
      expect(f.board.get(f.id)!.state).toBe("in_review");
    } finally { f.close(); }
  });
}

test("#2252 an unavailable brief spends the instructed approval and gives the person the terminal command in enforce", async () => {
  const reason = "the changes could not be read";
  const f = reviewFixture("codex", USER, "approved", {
    sdlc: { config: () => sdlcConfig({ mode: "enforce" }) },
    reviewBrief: () => ({ unavailable: reason }),
  });
  try {
    const result = await f.execute({ argv: f.argv });
    expect(result.ok).toBe(false);
    expect(result.error).toContain("review brief is unavailable");
    expect(result.error).toContain(reason);
    expect(result.error).toContain("receipt is spent and no verdict was recorded");
    expect(result.error).toContain("person");
    expect(result.error).toContain("terminal");
    expect(result.error).toContain(`cd ${shellQuote(f.scope.opts.cwd)} && ahub review ${f.id} approved --head ${reviewHead}`);
    const task = f.board.get(f.id)!;
    expect(task.state).toBe("in_review");
    expect(task.history.some(entry => entry.event === "approved")).toBe(false);
    expect(f.state.events).toHaveLength(1);

    const replay = await f.execute({ argv: f.argv });
    expect(replay.ok).toBe(false);
    expect(replay.error).toContain("no usable instruction receipt");
    expect(f.board.get(f.id)).toEqual(task);
    expect(f.state.events).toHaveLength(1);
  } finally { f.close(); }
});

function approval(f: ReturnType<typeof fixture>, offset = 0) {
  f.board.update(f.id, "codex", "accepted", { state: "in_progress" });
  const task = f.board.update(f.id, "codex", "done", { state: "approved" });
  const events: StampedEvent[] = task.history.map(h => ({
    v: 1, type: "task", id: f.id, event: h.event, by: h.by, class: task.class, pii: false,
    state: h.event === "done" ? "approved" : h.event === "accepted" ? "in_progress" : "proposed",
    owner: h.event === "proposed" ? null : task.owner, reviewer: null, at: new Date(h.at + offset).toISOString(),
  }));
  writeFileSync(join(f.root, "events.jsonl"), events.map(e => JSON.stringify(e)).join("\n") + "\n");
  expect(appendRecords(f.project, taskRecords(events, f.project, { version: "test", source: "backfill" }))).toBe(1);
  return events[0]!.at;
}

const cancel = "run task cancel 1 --reason duplicate --superseded-by issue-9 --revision 2";
const label = "run task label 1 regressed";
for (const mode of ["exact", "intent"] as const) {
  test("#2252 a typed cancellation records the conductor, reason and one instruction use in " + mode, async () => {
    const f = fixture({ command: cancel, mode });
    try {
      await expect(f.tasks.cancel(1, "claude", { reason: "duplicate", expectedFlowRevision: 0 })).rejects.toThrow("revision changed");
      const result = await f.execute();
      expect(result.ok, result.error).toBe(true);
      expect(result.output).toContain("claude");
      expect((await f.execute()).ok).toBe(false);
      const task = f.board.get(1)!;
      expect(task.cancelled).toMatchObject({ reason: "duplicate", supersededBy: "issue-9", flowRevision: 3 });
      expect(task.history.at(-1)).toMatchObject({ event: "cancelled", by: "claude", instructed: true, instructedPeer: "claude",
        instructionReceipt: expect.any(String), instructionUse: expect.any(String) });
      expect(f.state.events).toMatchObject([{ command: "task cancel", peer: "claude", instructionReceipt: task.history.at(-1)!.instructionReceipt }]);
      expect(JSON.stringify(f.state.events)).not.toContain("duplicate");
    } finally { f.close(); }
  });

  test("#2252 an exact label names the conductor and current research record in " + mode, async () => {
    const f = fixture({ command: label, mode });
    try {
      const createdAt = approval(f);
      const result = await f.execute();
      expect(result.ok, result.error).toBe(true);
      expect(result.output).toContain("claude");
      expect((await f.execute()).ok).toBe(false);
      const records = readStores(f.project);
      expect(records).toHaveLength(2);
      expect(records[1]).toMatchObject({ kind: "label", task: 1, label: "regressed", createdAt, by: "claude", instructed: true,
        instructedPeer: "claude", instructionReceipt: expect.any(String), instructionUse: expect.any(String) });
      expect(f.state.events).toMatchObject([{ command: "task label", peer: "claude", instructionReceipt: records[1]?.kind === "label" && records[1].instructionReceipt }]);
    } finally { f.close(); }
  });
}

async function assignmentFixture(command: string, mode: "intent" | "exact" = "exact", ownerlessEnforce = false) {
  const f = fixture({ command, mode, ownerlessEnforce });
  for (const name of ["claude", "codex", "kimi"]) {
    const peer = new BacklogReadyPeer(name);
    f.bus.add(peer);
    await peer.start();
  }
  return f;
}

test("#2454 the escalation refusal gives the complete command with the project directory quoted (AC1)", async () => {
  const f = await assignmentFixture("run task escalate 1");
  try {
    f.state.roles.claude.length = 0;                                   // no conductor: the refusal that sends the person to a terminal
    const result = await f.execute();
    expect(result.ok).toBe(false);
    expect(result.error).toContain(`cd ${shellQuote(f.scope.opts.cwd)} && ahub task escalate 1`);
  } finally { f.close(); }
});

test("#2252 exact role changes and escalation are one-use conductor writes", async () => {
  for (const [command, event, patch] of [
    ["assign 1 kimi", "reassigned", { owner: "kimi" }],
    ["assign 1 kimi --role reviewer --revision 2", "reviewer changed", { reviewer: "kimi" }],
    ["assign 1 codex --role planner", "planner changed", { planner: "codex" }],
    ["unassign 1 --revision 2", "unassigned", { owner: null, reserved: null }],
    ["escalate 1", "escalated", { owner: "kimi" }],
  ] as const) {
    const f = await assignmentFixture("run task " + command, "intent");
    try {
      const result = await f.execute();
      expect(result.ok, command + ": " + result.error).toBe(true);
      expect(result.output).toContain("claude");
      const task = f.board.get(f.id)!;
      expect(task).toMatchObject(patch);
      const entry = task.history.at(-1)!;
      expect(entry).toMatchObject({ event, by: "claude", instructed: true, instructedPeer: "claude" });
      expect(entry.instructionReceipt).toBeString();
      expect(entry.instructionUse).toBeString();
      expect(f.state.events).toMatchObject([{ peer: "claude", command: "task " + command.split(" ")[0], instructionReceipt: entry.instructionReceipt }]);
      expect((await f.execute()).ok).toBe(false);
      expect(f.board.get(f.id)!.history).toEqual(task.history);
    } finally { f.close(); }
  }
});

test("#2252 a direct planner assignment, stale operands and a forged task cannot borrow instruction authority", async () => {
  const f = await assignmentFixture("run task assign 1 codex --role planner --revision 1");
  try {
    await expect(f.tasks.assignTo(f.id, "codex", "claude", true, "planner")).rejects.toThrow();
    expect((await f.execute({ argv: ["task", "assign", "1", "kimi"] })).ok).toBe(false);
    expect((await f.execute()).ok).toBe(false);
    expect(f.board.get(f.id)!.history).toHaveLength(2);
    const consoleTask = await f.tasks.assignTo(f.id, "codex", USER, true, "planner");
    expect(consoleTask.history.at(-1)).toMatchObject({ by: USER, event: "planner changed" });
    expect(consoleTask.history.at(-1)?.instructed).toBeUndefined();
  } finally { f.close(); }
});

test("#2252 an instructed move reports the saved assignment when delivery is unconfirmed", async () => {
  for (const [command, event] of [["assign 1 kimi", "reassigned"], ["escalate 1", "escalated"]] as const) {
    const f = await assignmentFixture("run task " + command);
    try {
      const publish = f.bus.publish.bind(f.bus);
      f.bus.publish = envelope => {
        if (envelope.kind === "task" && envelope.refs?.task === String(f.id)) throw new Error("UNEXPOSED_JOURNAL_ERROR");
        return publish(envelope);
      };
      const result = await f.execute();
      const saved = f.board.get(f.id)!;
      expect(saved.owner).toBe("kimi");
      expect(saved.history.filter(entry => entry.event === event)).toHaveLength(1);
      expect(result.ok).toBe(false);
      expect(result.error).toContain(`the move is saved (${saved.state}, owner kimi)`);
      expect(result.error).toContain("delivery is not confirmed");
      expect(result.error).toContain("ahub queue list --peer kimi");
      expect(result.error).toContain(`ahub task show ${f.id}`);
      expect(result.error).not.toContain("UNEXPOSED_JOURNAL_ERROR");
      const outcomes = f.board.outcomes("implement", 0);
      expect((await f.execute()).ok).toBe(false);
      expect(f.board.get(f.id)!.history).toEqual(saved.history);
      expect(f.board.outcomes("implement", 0)).toEqual(outcomes);
    } finally { f.close(); }
  }
});

test("#2252 escalation reports saved state and finishes the tail after an accounting write fails", async () => {
  for (const [failedWrite, undelivered] of [["recordOutcome", false], ["recordReview", false], ["recordOutcome", true]] as const) {
    const f = await assignmentFixture("run task escalate 1");
    try {
      f.board.update(f.id, "kimi", "changes_requested", { reviewer: "kimi" });
      let attempts = 0;
      f.board[failedWrite] = () => { attempts++; throw new Error("UNEXPOSED_ACCOUNTING_ERROR"); };
      const withdrawals: string[] = [];
      const publish = f.bus.publish.bind(f.bus);
      f.bus.publish = envelope => {
        if (envelope.kind === "task" && envelope.to?.includes("codex")) withdrawals.push(envelope.body);
        if (undelivered && envelope.kind === "task" && envelope.to?.includes("kimi")) throw new Error("UNEXPOSED_JOURNAL_ERROR");
        return publish(envelope);
      };
      const result = await f.execute();
      const saved = f.board.get(f.id)!;
      expect(saved.owner).toBe("kimi");
      expect(saved.history.filter(entry => entry.event === "escalated")).toHaveLength(1);
      expect(result.ok).toBe(false);
      expect(result.error).toContain(`the move is saved (${saved.state}, owner kimi)`);
      expect(result.error).toContain("escalation accounting is incomplete");
      expect(result.error).toContain(`ahub task show ${f.id}`);
      expect(result.error).not.toContain("UNEXPOSED_ACCOUNTING_ERROR");
      if (undelivered) {
        expect(result.error).toContain("delivery is not confirmed");
        expect(result.error).toContain("ahub queue list --peer kimi");
        expect(result.error).not.toContain("UNEXPOSED_JOURNAL_ERROR");
      }
      expect(withdrawals).toEqual([expect.stringContaining("Stop working on it.")]);
      expect(f.board.reviews({ task: f.id })).toHaveLength(failedWrite === "recordOutcome" ? 1 : 0);
      expect(f.board.outcomes("implement", 0)).toHaveLength(failedWrite === "recordReview" ? 1 : 0);
      expect((await f.execute()).ok).toBe(false);
      expect(attempts).toBe(1);
      expect(f.board.get(f.id)!.history).toEqual(saved.history);
    } finally { f.close(); }
  }
});

test("#2252 an assigned child stays reserved and a reviewer removal leaves its owner intact", async () => {
  const f = await assignmentFixture("run task assign 2 kimi");
  try {
    const child = f.board.propose(USER, { title: "gated", class: "implement", deps: [f.id] });
    expect((await f.execute()).ok).toBe(true);
    const row = f.board.get(child.id)!;
    expect(row).toMatchObject({ state: "proposed", owner: null, reserved: "kimi" });
    expect(row.history.at(-1)).toMatchObject({ by: "claude", event: "reserved", conductorManual: true, instructed: true });
    expect(f.bus.pendingEnvelopes("kimi").some(e => e.refs?.task === String(child.id))).toBe(false);
  } finally { f.close(); }
  const g = await assignmentFixture("run task unassign 1 --role reviewer");
  try {
    g.board.update(g.id, USER, "reviewer changed", { reviewer: "kimi" });
    expect((await g.execute()).ok).toBe(true);
    const row = g.board.get(g.id)!;
    expect(row).toMatchObject({ owner: "codex", reviewer: null });
    expect(row.history.at(-1)).toMatchObject({ by: "claude", event: "reviewer changed", instructed: true });
  } finally { g.close(); }
});

test("#2252 intent keeps the conductor actor and cannot select a planner or escalate", async () => {
  const f = await assignmentFixture("Assign task 1 to kimi", "intent");
  try {
    expect((await f.execute({ argv: ["task", "assign", "1", "codex", "--role", "planner"] })).ok).toBe(false);
    expect((await f.execute({ argv: ["task", "escalate", "1"] })).ok).toBe(false);
    expect((await f.execute({ argv: ["task", "assign", "1", "kimi"] })).ok).toBe(true);
    expect(f.board.get(f.id)!.history.at(-1)).toMatchObject({ by: "claude", event: "reassigned", owner: "kimi", instructed: true });
  } finally { f.close(); }
});

test("#2252 the assignment writer rejects substitutions and a second move under the same grant", async () => {
  const f = await assignmentFixture("run task assign 1 kimi");
  try {
    const original = f.tasks.assignTo.bind(f.tasks);
    f.tasks.assignTo = async (id, peer, by, pre, role, revision) => {
      await expect(original(id, peer, USER, pre, role, revision)).rejects.toThrow();
      await expect(original(id, "claude", by, pre, role, revision)).rejects.toThrow();
      await expect(original(id, peer, by, pre, "reviewer", revision)).rejects.toThrow();
      await expect(f.tasks.escalate("claude", id)).rejects.toThrow();
      const row = await original(id, peer, by, pre, role, revision);
      await expect(original(id, peer, by, pre, role, revision)).rejects.toThrow();
      return row;
    };
    expect((await f.execute()).ok).toBe(true);
    expect(f.board.get(f.id)!.history.filter(h => h.instructed)).toHaveLength(1);
  } finally { f.close(); }
});

test("#2252 assignment admission rejects wrong actors, held work and lost authority before writing", async () => {
  for (const change of ["peer", "private", "session", "capability", "audit", "ineligible"]) {
    const f = await assignmentFixture("run task assign 1 " + (change === "ineligible" ? "missing" : "kimi"));
    try {
      if (change === "peer") { f.state.roles.claude.length = 0; f.state.roles.codex.push("conductor"); }
      if (change === "private") f.board.update(f.id, USER, "changed", { signals: ["pii"] });
      if (change === "audit") f.state.audit = false;
      const before = f.board.get(f.id)!;
      const original = f.tasks.assignTo.bind(f.tasks);
      f.tasks.assignTo = async (...args) => {
        await Promise.resolve();
        if (change === "session") f.owner.sessionGeneration = "replaced";
        if (change === "capability") f.state.assign = false;
        return original(...args);
      };
      const result = await f.execute();
      expect(result.ok, change).toBe(false);
      if (change === "capability") {
        expect(result.error).toContain("claude lacks the assign capability");
        expect(result.error).toContain(`ahub task show ${f.id}`);
      }
      expect(f.board.get(f.id)!.history).toEqual(before.history);
      expect(f.bus.pendingEnvelopes("kimi")).toHaveLength(0);
    } finally { f.close(); }
  }
});

test("#2252 a conductor change during an assignment cannot switch it to the person path", async () => {
  const f = await assignmentFixture("run task assign 1 kimi");
  try {
    f.state.onRead = () => {
      f.state.roles.claude.length = 0;
      f.state.roles.codex.push("conductor");
    };
    const before = f.board.get(f.id)!;
    const result = await f.execute();
    expect(result.ok).toBe(false);
    expect(result.error).toContain("configured conductor changed");
    expect(f.state.events).toEqual([]);
    expect(f.board.get(f.id)!.history).toEqual(before.history);
  } finally { f.close(); }
});

for (const parked of [false, true]) {
  test(`#2252 delegated escalation refuses a ${parked ? "parked" : "fresh"} spec hold without writes`, async () => {
    const f = await assignmentFixture("run task escalate 1", "exact", true);
    try {
      if (parked) {
        f.board.update(f.id, USER, "lifecycle", { sdlc: { stage: "build", repo: "owner/repo", issue: 7 } });
        f.board.update(f.id, "hub", "ready", {}, "build entry");
        f.board.update(f.id, "hub", "ready held", {}, "spec not accepted", { hold: { code: "spec-unaccepted" } });
      }
      const before = f.board.get(f.id)!;
      const result = await f.execute();
      expect(result.ok).toBe(false);
      expect(f.board.get(f.id)).toEqual(before);
      expect(result.error).toContain(parked ? "ahub sdlc accept 1 --issue 7" : "hub_sdlc_record");
      expect(f.board.outcomes("implement", 0)).toHaveLength(0);
    } finally { f.close(); }
  });
}

test("#2443 a conductor cannot release a rounds hold and the refusal directs the person to a terminal", async () => {
  const f = await assignmentFixture("run task escalate 1");
  try {
    const head = "a".repeat(40);
    f.board.update(f.id, "codex", "accepted", { state: "in_progress" });
    const filed = f.board.update(f.id, "codex", "done", { state: "in_review", refs: { commit: head } });
    const stop = { task: f.id, created: filed.created, head, round: 4 };
    const before = f.board.update(f.id, "arev", "changes_requested", { state: "changes_requested" }, undefined, {},
      filed.history.length, undefined, undefined, { authority: HOST_REVIEW_CONTROL, stop });
    const result = await f.execute();
    expect(result.ok).toBe(false);
    expect(result.error).toContain("ahub task escalate 1");
    expect(result.error).toContain("terminal");
    expect((await f.execute()).ok).toBe(false);
    expect(f.board.get(f.id)).toEqual(before);
    expect(activeReviewStop(f.board.get(f.id)!)).toEqual(stop);
  } finally { f.close(); }
});

for (const conductor of ["other", "absent"]) {
  test(`#2443 exact escalation with conductor ${conductor} gives a terminal command without writing`, async () => {
    const f = await assignmentFixture("run task escalate 1");
    try {
      f.state.roles.claude.length = 0;
      if (conductor === "other") f.state.roles.codex.push("conductor");
      const before = f.board.get(f.id);
      const result = await f.execute();
      expect(result.ok).toBe(false);
      expect(result.error).toContain("ahub task escalate 1");
      expect(result.error).toContain("terminal");
      expect(f.board.get(f.id)).toEqual(before);
      expect(f.board.outcomes("implement", 0)).toHaveLength(0);
    } finally { f.close(); }
  });
}

test("#2252 no eligible escalation target leaves the owner and outcome intact and names the routing check", async () => {
  const f = await assignmentFixture("run task escalate 1");
  try {
    await f.bus.peers.get("kimi")!.stop();
    const result = await f.execute();
    expect(result.ok).toBe(false);
    expect(result.error).toContain("ahub route explain 1");
    expect(f.board.get(f.id)!.history).toHaveLength(2);
    expect(f.board.outcomes("implement", 0)).toHaveLength(0);
  } finally { f.close(); }
});

test("#2252 a revoked or stale escalation never reopens or counts an outcome before it moves", async () => {
  for (const change of ["role", "lease", "capability", "revision", "none"]) {
    const f = await assignmentFixture("run task escalate 1");
    try {
      f.board.update(f.id, USER, "accepted", { state: "in_progress" });
      f.board.update(f.id, USER, "done", { state: "in_review" });
      const before = f.board.update(f.id, USER, "changes_requested", { state: "changes_requested" });
      const update = f.board.update.bind(f.board);
      f.board.update = (...args) => {
        if (args[2] === "escalated") {
          if (change === "role") f.state.roles.claude.length = 0;
          if (change === "lease") f.receipts.stop(f.session);
          if (change === "capability") f.state.assign = false;
          if (change === "revision") update(f.id, USER, "changed", {});
        }
        return update(...args);
      };
      const moved = change === "none";
      const result = await f.execute();
      expect(result.ok, change + ": " + result.error).toBe(moved);
      const row = f.board.get(f.id)!;
      expect(row.state).toBe(moved ? "in_progress" : "changes_requested");
      expect(row.owner).toBe(moved ? "kimi" : "codex");
      expect(row.history.slice(before.history.length).map(h => h.event)).toEqual(moved ? ["escalated"] : change === "revision" ? ["changed"] : []);
      expect(f.board.outcomes("implement", 0)).toHaveLength(moved ? 1 : 0);
    } finally { f.close(); }
  }
});

for (const mode of ["exact", "intent"] as const) {
  test("#2252 a typed claim records the actual conductor and one use in " + mode + " mode", async () => {
    const f = fixture({ mode });
    try {
      const result = await f.execute();
      expect(result.ok, result.error).toBe(true);
      expect(result.output).toContain("claude");
      expect(result.output).toContain("claim 1 recorded as supported");
      expect((await f.execute()).ok).toBe(false);
      expect(f.verdicts()).toHaveLength(1);
      const entry = f.verdicts()[0]!;
      expect(entry).toMatchObject({ by: "claude", instructed: true, instructedPeer: "claude",
        claim: { slot: 1, verdict: "supported", list: claimListId(f.claims) } });
      expect(f.tasks.publicView(f.board.get(f.id)!, true).history).toContainEqual(expect.objectContaining({
        by: "claude", event: "claim verdict", instructed: true, instructionReceipt: entry.instructionReceipt,
      }));
      expect(entry.instructionReceipt).toBeString();
      expect(entry.instructionUse).toBeString();
      expect(f.state.events).toMatchObject([{ type: "agent_cli", peer: "claude", command: "task claim", instructed: true, instructionReceipt: entry.instructionReceipt }]);
      expect(JSON.stringify([entry, result, f.state.events])).not.toContain(f.claims[0]!);
      expect(f.receipts.exactCurrent(entry.instructionReceipt!, Date.now())).toBe(false);
    } finally { f.close(); }
  });
}

test("#2252 neither a role nor forged control operands are task instructions", async () => {
  const f = fixture();
  try {
    expect(classifyPeerCommand("task", ["claim", String(f.id), "1", "supported"])).toBe("console");
    expect(() => f.tasks.recordClaimVerdict("claude", f.id, { slot: 1, verdict: "supported" })).toThrow("console");
    for (const fields of [{ session: crypto.randomUUID() }, { peer: "claude" }, { taskId: f.id },
      { argv: ["task", "claim", String(f.id), "2", "unclear"] }, { handoff: ["--sync"] }]) {
      expect((await f.execute(fields)).ok).toBe(false);
    }
    expect(f.verdicts()).toEqual([]);
    expect(f.state.events).toEqual([]);
    f.tasks.recordClaimVerdict(USER, f.id, { slot: 2, verdict: "unclear" });
    expect(f.verdicts()[0]).toMatchObject({ by: USER, claim: { slot: 2, verdict: "unclear" } });
  } finally { f.close(); }
});

test("#2252 no conductor grant for a different peer, own work, private work, invalid slots or evidence flags", async () => {
  for (const options of [{ owner: "claude" }, { private: true }, { command: "run task claim 1 3 supported" },
    { command: "run task claim 1 1 supported --model x" }, { command: "run task claim 1 1 supported --manifest x" }, {}]) {
    const f = fixture(options);
    try {
      if (!Object.keys(options).length) { f.state.roles.claude.length = 0; f.state.roles.codex.push("conductor"); }
      expect((await f.execute()).ok).toBe(false);
      expect(f.verdicts()).toEqual([]);
      expect(f.state.events).toEqual([]);
    } finally { f.close(); }
  }
});

test("#2252 role or work change during the transcript read invalidates the grant before audit", async () => {
  for (const change of ["role", "head"]) {
    const f = fixture();
    try {
      f.state.onRead = () => {
        f.state.onRead = () => {};
        if (change === "role") f.state.roles.claude.length = 0;
        else f.board.update(f.id, USER, "changed", { refs: { commit: "a".repeat(40) } });
      };
      expect((await f.execute()).ok).toBe(false);
      expect(f.state.events).toEqual([]);
      expect(f.verdicts()).toEqual([]);
    } finally { f.close(); }
  }
});

test("#2252 the task writer checks identity, role, session, lease and current work after admission", async () => {
  for (const change of ["role", "session", "stop", "project", "head", "claims", "privacy", "audit"]) {
    const f = fixture();
    try {
      f.state.audit = change !== "audit";
      f.state.onAdmit = () => {
        if (change === "role") f.state.roles.claude.length = 0;
        if (change === "session") f.owner.sessionGeneration = "replaced";
        if (change === "stop") f.receipts.stop(f.session);
        if (change === "project") Object.assign(f.scope, { projectId: "other" });
        if (change === "head") f.board.update(f.id, USER, "changed", { refs: { commit: "b".repeat(40) } });
        if (change === "claims") f.board.update(f.id, USER, "changed", { plan: { claims: ["changed"] } });
        if (change === "privacy") f.board.update(f.id, USER, "changed", { signals: ["pii"] });
      };
      expect((await f.execute()).ok, change).toBe(false);
      expect(f.state.events, change).toHaveLength(1);
      expect((await f.execute()).ok, change).toBe(false);
      expect(f.verdicts(), change).toEqual([]);
    } finally { f.close(); }
  }
});

test("#2252 a rejected exact decision cannot target changed work on a second attempt in intent mode", async () => {
  const f = fixture({ mode: "intent" });
  try {
    f.state.onRead = () => {
      f.state.onRead = () => {};
      f.board.update(f.id, USER, "changed", { plan: { claims: ["different"] } });
    };
    expect((await f.execute()).ok).toBe(false);
    expect((await f.execute()).ok).toBe(false);
    expect(f.verdicts()).toEqual([]);
  } finally { f.close(); }
});

test("#2252 a live binding cannot be used for a different operand, actor, task or second write", async () => {
  const f = fixture();
  try {
    const original = f.tasks.recordClaimVerdict.bind(f.tasks);
    const other = f.board.propose(USER, { title: "Other", class: "implement", plan: { claims: f.claims } });
    f.tasks.recordClaimVerdict = (by, id, input) => {
      expect(() => original(USER, id, input)).toThrow();
      expect(() => original(by, other.id, input)).toThrow();
      expect(() => original(by, id, { slot: 1, verdict: "unsupported" })).toThrow();
      expect(() => original(by, id, { slot: 2, verdict: "supported" })).toThrow();
      expect(() => original(by, id, { slot: 1, verdict: "supported", model: "extra" })).toThrow();
      const result = original(by, id, input);
      expect(() => original(by, id, input)).toThrow();
      return result;
    };
    const result = await f.execute();
    expect(result.ok, result.error).toBe(true);
    expect(f.verdicts()).toHaveLength(1);
    expect(f.board.get(other.id)!.history.some(h => h.claim)).toBe(false);
  } finally { f.close(); }
});

test("#2252 cancel and label have no intent, control-argument or extra-flag shortcut", async () => {
  for (const command of [cancel, label]) {
    const argv = command.split(" ").slice(1);
    expect(classifyPeerCommand("task", argv.slice(1))).toBe("allowed");
    expect(intentForm(argv)).toBeUndefined();
    const f = fixture({ command, mode: "intent" });
    try {
      if (command === label) approval(f);
      for (const fields of [{ argv }, { taskId: 1 }, { session: crypto.randomUUID() }, { peer: "claude" }])
        expect((await f.execute(fields)).ok).toBe(false);
      f.state.roles.claude.length = 0;
      expect((await f.execute()).ok).toBe(false);
      f.state.roles.claude.push("conductor");
      expect((await f.execute()).ok).toBe(false);
      expect(f.state.events).toEqual([]);
      expect(f.board.get(1)!.cancelled).toBeUndefined();
      expect(readStores(f.project).some(r => r.kind === "label")).toBe(false);
    } finally { f.close(); }
  }
  for (const args of ["task cancel 1", "task cancel 1 --reason --revision 2", "task cancel 1 --reason x --reason y",
    "task cancel 1 --reason x --revision -1", "task cancel 1 --reason x --project y", "task label 1 wrong --created 2020",
    "task label 1 unknown", "task label 1 wrong ok", "task label 9007199254740992 wrong"])
    expect(exactForm(args.split(" ")), args).toBeUndefined();
});

test("#2252 a stale revision, hold, failed audit or new work blocks cancellation", async () => {
  for (const change of ["revision", "owner", "private", "PR", "readback", "screen", "reservation", "person", "audit"]) {
    const f = fixture({ command: change === "revision" ? cancel.replace("--revision 2", "--revision 1") : "run task cancel 1 --reason duplicate",
      private: change === "private", owner: change === "owner" ? "claude" : "codex" });
    try {
      if (change === "PR") f.board.update(1, USER, "lifecycle", { sdlc: { stage: "review", pr: 9 } });
      if (change === "readback") f.state.onRead = () => {
        f.state.onRead = () => {};
        f.board.update(1, USER, "changed", { refs: { branch: "new-work" } });
      };
      if (change === "screen") f.state.onScreen = () => f.board.update(1, USER, "changed", { refs: { commit: "a".repeat(40) } });
      if (change === "reservation") f.board.update(1, USER, "reserved", { reserved: "codex" });
      if (change === "person") f.scope.manualPaused.add("codex");
      if (change === "audit") f.state.audit = false;
      expect((await f.execute()).ok, change).toBe(false);
      expect(f.board.get(1)!.cancelled, change).toBeUndefined();
    } finally { f.close(); }
  }
});

test("#2252 cancellation checks hold, budget, receipt, privacy and work again after the final note screen", async () => {
  for (const change of ["pause", "actor", "budget", "hold", "role", "stop", "private", "work", "owner"]) {
    const f = fixture({ command: cancel, mode: "intent" });
    try {
      let screened = false;
      f.state.privateNote = change === "private";
      f.state.onNote = () => {
        screened = true;
        if (change === "pause") f.state.paused = "codex";
        if (change === "actor") f.scope.manualPaused.add("claude");
        if (change === "budget") f.state.budget = "codex-account";
        if (change === "hold") f.state.held = "codex";
        if (change === "role") f.state.roles.claude.length = 0;
        if (change === "stop") f.receipts.stop(f.session);
        if (change === "work") f.board.update(1, USER, "changed", { refs: { branch: "work" } });
        if (change === "owner") f.board.update(1, USER, "assigned", { owner: "other" });
      };
      const result = await f.execute();
      expect(screened, change).toBe(true);
      expect(result.ok, change).toBe(false);
      expect(result.error).not.toContain("duplicate");
      expect((await f.execute()).ok).toBe(false);
      expect(f.board.get(1)!.cancelled).toBeUndefined();
    } finally { f.close(); }
  }
});

test("#2252 an active cancellation cannot change its actor, task, reason, replacement or revision", async () => {
  const f = fixture({ command: cancel });
  try {
    const other = f.board.propose(USER, { title: "Other", class: "implement" });
    f.board.update(other.id, USER, "assigned", { owner: "codex" });
    const original = f.tasks.cancel.bind(f.tasks);
    f.tasks.cancel = async (id, by, input) => {
      await expect(original(id, USER, input)).rejects.toThrow();
      await expect(original(other.id, by, input)).rejects.toThrow();
      await expect(original(id, by, { ...input, reason: "other" })).rejects.toThrow();
      await expect(original(id, by, { ...input, supersededBy: "other" })).rejects.toThrow();
      await expect(original(id, by, { ...input, expectedFlowRevision: undefined })).rejects.toThrow();
      return original(id, by, input);
    };
    const result = await f.execute();
    expect(result.ok, result.error).toBe(true);
    expect(f.board.get(other.id)!.cancelled).toBeUndefined();
    expect((await original(other.id, USER, { reason: "obsolete" })).history.at(-1)!.by).toBe(USER);
  } finally { f.close(); }
});

test("#2252 no delegated label for a prior incarnation, missing evidence, private work or a changed project", async () => {
  for (const change of ["old", "missing", "open", "owner", "off", "role", "privacy", "project", "session", "state"]) {
    const f = fixture({ command: label, owner: change === "owner" ? "claude" : "codex" });
    try {
      if (change !== "open") approval(f, change === "old" ? -60_000 : 0);
      if (change === "missing") writeFileSync(join(f.root, "events.jsonl"), "");
      if (change === "off") f.scope.config.research.enabled = false;
      f.state.onAdmit = () => {
        if (change === "role") f.state.roles.claude.length = 0;
        if (change === "privacy") f.board.update(1, USER, "changed", { signals: ["pii"] });
        if (change === "project") Object.assign(f.scope, { projectId: "other" });
        if (change === "session") f.owner.sessionGeneration = "replaced";
        if (change === "state") Object.assign(f.scope.opts, { stateDir: f.scope.opts.cwd });
      };
      expect((await f.execute()).ok, change).toBe(false);
      expect(readStores(f.project).some(r => r.kind === "label"), change).toBe(false);
    } finally { f.close(); }
  }
});

test("#2252 a proposed cancellation and another delivery of the same issue confer no authority", async () => {
  const f = fixture({ command: "Consider cancelling task 1 because another PR delivered issue 9", mode: "intent" });
  try {
    const shared = { repo: "fixture/project", issue: 9 };
    f.board.update(1, USER, "lifecycle", { sdlc: { ...shared, stage: "implement" } });
    const other = f.board.propose(USER, { title: "Other delivery", class: "implement" });
    f.board.update(other.id, USER, "accepted", { owner: "codex", state: "in_progress" });
    f.board.update(other.id, USER, "done", { state: "approved", sdlc: { ...shared, stage: "merge", pr: 10 } });
    expect((await f.execute({ argv: ["task", "cancel", "1", "--reason", "duplicate"] })).ok).toBe(false);
    await expect(f.tasks.cancel(1, "claude", { reason: "duplicate", expectedFlowRevision: 0 })).rejects.toThrow("revision changed");
    expect(f.board.get(1)!.cancelled).toBeUndefined();
    expect(f.state.events).toEqual([]);
  } finally { f.close(); }
});

test("#2464 AC6b an instructed owner change may remove the person", async () => {
  for (const command of ["unassign 1", "assign 1 kimi"]) {
    const f = await assignmentFixture("run task " + command);
    try {
      f.board.update(f.id, USER, "assigned", { owner: USER });
      const result = await f.execute();
      expect(result.ok, result.error).toBe(true);
      expect(f.board.get(f.id)?.owner).toBe(command.startsWith("unassign") ? null : "kimi");
      expect(f.board.get(f.id)?.history.at(-1)).toMatchObject({ by: "claude", instructed: true });
    } finally { f.close(); }
  }
});
