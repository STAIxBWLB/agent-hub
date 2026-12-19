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
import { realPath } from "../src/hub/project.ts";
import { loadRouting } from "../src/hub/routing.ts";
import { Tasks } from "../src/hub/tasks.ts";
import { processSignature } from "../src/pi/process-signature.ts";
import { BacklogReadyPeer } from "./helpers/backlog-ready.ts";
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
  const state = { roles: { claude: ["conductor"], codex: ["planner"], kimi: ["implementer", "reviewer"] }, audit: true, assign: true, events: [] as unknown[],
    onRead: () => {}, onAdmit: () => {} };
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
  const bus = new Bus({ batchMs: 0 });
  const routing = loadRouting(cwd);
  routing.classes.implement!.escalate_to = ["kimi"];
  const tasks = new Tasks({ board, bus, cwd, project: "fixture", roles: state.roles, routing: () => routing, notify: () => {} });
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
    opts: { cwd, stateDir: root }, projectId: "fixture", instanceId, board, tasks, turns: new Map(), declarations: {},
    executionRoots: new Map(), instructedRuntime: { root: runtime }, instructionReceipts: receipts,
    config: { roles: state.roles }, membershipAllowed: () => true, may: () => state.assign, contextPii: () => false, readOnlyPeer: () => false,
    bus: { peers: new Map([[peer, owner]]) }, recoveryActive: () => false, claudeLaunchProof: { owner: () => owner },
    claudeSession: () => ({ launchId, sessionId: session, transcriptPath: transcript }),
    openTurnId: () => undefined, event: (event: unknown) => { state.events.push(event); return state.audit; },
    auditConduct: () => state.onAdmit(),
  } as unknown as Scope;
  Object.assign(scope, createDaemonOperationalView(scope));
  const execute = (fields: Record<string, unknown> = {}) => new Promise<{ ok: boolean; error?: string; output?: string }>(reply => {
    instructionExecuteMessage(scope, { c, sock, msg: { t: "instruction_execute", session, ...fields }, reply } as unknown as Parameters<typeof instructionExecuteMessage>[1]);
  });
  const verdicts = () => board.get(id)!.history.filter(h => h.event === "claim verdict");
  return { board, bus, claims, close, execute, id, owner, receipts, scope, session, state, tasks, verdicts };
}

async function assignmentFixture(command: string, mode: "intent" | "exact" = "exact") {
  const f = fixture({ command, mode });
  for (const name of ["claude", "codex", "kimi"]) {
    const peer = new BacklogReadyPeer(name);
    f.bus.add(peer);
    await peer.start();
  }
  return f;
}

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
      expect((await f.execute()).ok, change).toBe(false);
      expect(f.board.get(f.id)!.history).toEqual(before.history);
      expect(f.bus.pendingEnvelopes("kimi")).toHaveLength(0);
    } finally { f.close(); }
  }
});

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
