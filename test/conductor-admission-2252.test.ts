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
import { Tasks } from "../src/hub/tasks.ts";
import { processSignature } from "../src/pi/process-signature.ts";
import { restoreOnTestEnd, useEnvironmentScope } from "./helpers/env-scope.ts";

useEnvironmentScope();

// A managed tools socket and synthetic human transcript, with the real receipt, admission, Tasks and board.
// There is no CLI in the scratch runtime. A successful write must not use the console child.
function fixture(options: { mode?: "exact" | "intent"; owner?: string; private?: boolean; command?: string } = {}) {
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
  const state = { roles: { claude: ["conductor"], codex: ["planner"] }, audit: true, events: [] as unknown[],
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
  const routing = loadRouting(cwd);
  routing.signals.pii_screen = "local";
  routing.constraints.pii = "local_only";
  const tasks = new Tasks({ board, bus: new Bus({ batchMs: 0 }), cwd, project, roles: state.roles,
    piiScreen: async () => { state.onNote(); return { label: state.privateNote ? "pii" : "clear", ms: 0 }; },
    routing: () => routing, notify: () => {} });
  const claims = ["DO_NOT_ECHO_CLAIM", "second"];
  const { id } = board.propose(USER, { title: "Check evidence", class: "implement", plan: { claims }, signals: options.private ? ["pii"] : [] });
  board.update(id, USER, "assigned", { owner: options.owner ?? "codex" });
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
  return { board, claims, close, execute, id, owner, receipts, scope, session, state, tasks, verdicts, project, root };
}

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
  test("#2252 only a typed cancellation records the conductor, reason and one use in " + mode, async () => {
    const f = fixture({ command: cancel, mode });
    try {
      await expect(f.tasks.cancel(1, "claude", { reason: "duplicate" })).rejects.toThrow();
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
    await expect(f.tasks.cancel(1, "claude", { reason: "duplicate" })).rejects.toThrow();
    expect(f.board.get(1)!.cancelled).toBeUndefined();
    expect(f.state.events).toEqual([]);
  } finally { f.close(); }
});
