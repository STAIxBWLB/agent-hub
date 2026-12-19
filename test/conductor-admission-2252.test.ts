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
  const tasks = new Tasks({ board, bus: new Bus({ batchMs: 0 }), cwd, project: "fixture", roles: state.roles,
    routing: () => loadRouting(cwd), notify: () => {} });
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
    config: { roles: state.roles }, membershipAllowed: () => true, contextPii: () => false, readOnlyPeer: () => false,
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
  return { board, claims, close, execute, id, owner, receipts, scope, session, state, tasks, verdicts };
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
