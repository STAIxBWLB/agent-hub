import { expect, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderHandoffs } from "../src/cli/handoff-output.ts";
import { exactHandoff } from "../src/hub/control/handoff-instruction.ts";
import { instructionExecuteMessage } from "../src/hub/control/native-messages.ts";
import { taskOpPart1 } from "../src/hub/control/task-ops.ts";
import { createDaemonOperationalView } from "../src/hub/daemon-operational-view.ts";
import { USER } from "../src/hub/envelope.ts";
import { processSignature } from "../src/pi/process-signature.ts";
import { restoreOnTestEnd, useEnvironmentScope } from "./helpers/env-scope.ts";

useEnvironmentScope();

// Exercise the real instruction handler, admission, task dispatch and reply with a synthetic
// managed session. Neither the transcript nor a target connection leaves this fixture.
function sessionFixture() {
  const root = mkdtempSync(join(tmpdir(), "handoff-2252-"));
  const previous = process.env.AGENTHUB_HOME;
  const close = restoreOnTestEnd(() => {
    if (previous === undefined) delete process.env.AGENTHUB_HOME;
    else process.env.AGENTHUB_HOME = previous;
    rmSync(root, { recursive: true, force: true });
  });
  process.env.AGENTHUB_HOME = join(root, "home");
  const cwd = join(root, "origin"), runtime = join(root, "runtime");
  mkdirSync(cwd);
  mkdirSync(runtime);
  const peer = "claude", instanceId = "fixture", launchId = "managed", session = crypto.randomUUID();
  writeFileSync(join(root, "claude-launch.json"), JSON.stringify({
    instanceId, launchId, launcherPid: process.pid, launcherSignature: processSignature(process.pid),
  }), { mode: 0o600 });
  const owner = { attached: true, sessionGeneration: "current" };
  const c = { role: "tools", peer }, sock = { data: c, readyState: WebSocket.OPEN };
  const receipt = { args: "run task handoff --sync", id: crypto.randomUUID() };
  const state = { roles: ["conductor"], audit: true, consumed: false, finished: false, dispatches: 0, logs: [] as string[] };
  const operationalContext = new AsyncLocalStorage<{ current(): void }>();
  const rows: { remoteProject: string; remoteTask: number; localTask: number; state: string; updatedAt: number }[] = [];
  const board = { peerTaskSignals: () => [], handoffOutboundOpen: () => rows, get: (_id: number): unknown => undefined };
  type Scope = Parameters<typeof instructionExecuteMessage>[0] & Parameters<typeof createDaemonOperationalView>[0];
  const sync = (by: string) => taskOpPart1(scope, by, "hub_task_handoff_sync", {}, false, false, undefined, false);
  const scope: Scope = {
    opts: { cwd, stateDir: root, handoffSyncBoundMs: 5, piiScreen: async () => ({ label: "clear" }) },
    instanceId, board, turns: new Map(), declarations: {}, executionRoots: new Map(), instructedRuntime: { root: runtime },
    config: { roles: { claude: state.roles } }, membershipAllowed: () => true, contextPii: () => false, readOnlyPeer: () => false,
    bus: { peers: new Map([[peer, owner]]) }, recoveryActive: () => false, claudeLaunchProof: { owner: () => owner },
    claudeSession: () => ({ launchId, sessionId: session, transcriptPath: join(root, "session.jsonl") }),
    instructionReceipts: {
      mode: () => "exact", forPeer: () => ({ confirmReceipt: async () => receipt, confirmIntent: async () => receipt }),
      consumeExact: () => (state.consumed = true), exactCurrent: () => state.consumed && !state.finished,
      finishExact: () => { state.finished = true; },
    },
    tasks: {
      publicMetadataText: () => true, isPii: (task: { private: boolean }) => task.private, handoffList: () => [],
      handoffSyncAuthority: (by: string) => { if (by !== USER) operationalContext.getStore()!.current(); },
    },
    openTurnId: () => undefined, event: () => state.audit, auditConduct: () => {}, taskOpsInFlight: 0, operationalContext,
    taskOp: (by: string) => { state.dispatches++; return sync(by); }, log: (message: string) => state.logs.push(message),
  } as unknown as Scope;
  Object.assign(scope, createDaemonOperationalView(scope));
  const execute = () => new Promise<{ ok: boolean; error?: string; output?: string }>(reply => {
    instructionExecuteMessage(scope, { c, sock, msg: { t: "instruction_execute", session }, reply } as unknown as Parameters<typeof instructionExecuteMessage>[1]);
  });
  return { state, scope, receipt, rows, board, execute, sync, close, cwd };
}

test("#2252 instructed sync reports truncation at the bound and blocks further dispatch, console continues", async () => {
  for (const instructed of [true, false]) {
    const f = sessionFixture();
    const hold = Promise.withResolvers<void>();
    let next = false, pass: Promise<void> | undefined;
    const catchUp: typeof f.scope.handoffCatchUp = (_only, _wait, guard) => {
      pass = hold.promise.then(() => { guard?.(); next = true; });
      return pass;
    };
    Object.assign(f.scope, { handoffCatchUp: catchUp });
    try {
      const result = instructed ? await f.execute() : { ok: true, output: await f.sync(USER) };
      expect(result).toMatchObject({ ok: true });
      expect(f.state.finished).toBe(instructed);
      const data = JSON.parse(result.output!);
      hold.resolve();
      await pass?.catch(() => {});
      expect(next).toBe(!instructed);
      expect(data).toMatchObject({ synced: false, syncing: !instructed });
      if (instructed) {
        expect(data.cause).toContain("time limit");
        expect(data.cause).toContain("ahub task handoff --sync");
        const shown = renderHandoffs(data, 160).flat().map(span => span.text).join(" ");
        expect(shown).toContain("time limit");
        expect(shown).not.toContain("still running");
        expect(f.state.logs).toEqual([]);
      }
    } finally { hold.resolve(); await pass?.catch(() => {}); f.close(); }
  }
});

test("#2252 conductor and audit refusals name the terminal command and actual receipt state", async () => {
  for (const audit of [true, false]) {
    const f = sessionFixture();
    try {
      if (audit) f.state.roles.length = 0;
      f.state.audit = audit;
      const result = await f.execute();
      expect(result.ok).toBe(false);
      expect(result.error).toContain(audit ? "conductor role" : "audit");
      expect(result.error).toContain(audit ? "receipt was not consumed" : "receipt was consumed");
      expect(result.error).toContain("cd '" + f.cwd + "' && ahub task handoff --sync");
      expect(f.state.consumed).toBe(!audit);
      expect(f.state.finished).toBe(!audit);
      expect(f.state.dispatches).toBe(0);
    } finally { f.close(); }
  }
});

test("#2252 missing and private source refusals have a safe terminal step without row details", async () => {
  for (const source of [undefined, { private: true, signals: [], title: "secret-title" }, { private: false, signals: ["pii_path"] }]) {
    const f = sessionFixture();
    try {
      f.board.get = () => source;
      f.rows.push({ localTask: 397182, remoteProject: "secret-destination", remoteTask: 915203, state: "proposed", updatedAt: Date.now() });
      const result = await f.execute();
      expect(result.ok).toBe(false);
      expect(result.error).toContain("private or missing source task");
      expect(result.error).toContain("ahub task handoff --sync");
      expect(result.error).not.toMatch(/secret-|397182|915203|fresh instruction|targets changed/);
      expect(f.state.consumed).toBe(false);
      expect(f.state.dispatches).toBe(0);
    } finally { f.close(); }
  }
});

test("#2252 transcript presentation flags match stripped CLI operands without changing the request", () => {
  const argv = ["task", "handoff"];
  const create = ["--project", "destination", "implement", "typed", "title", "--detail", "text"];
  for (const args of [["--sync"], create]) {
    const typed = [...argv, "--json", ...args, "--color=never", "--full"];
    expect(exactHandoff(typed, args)).toEqual(exactHandoff([...argv, ...args]));
    expect(exactHandoff(typed, [...args, "changed"])).toBeUndefined();
  }
  for (const bad of [["--color=wrong"], ["--color=auto", "--color=never"], ["--detail", "--json"], ["--json", "extra"]]) {
    expect(exactHandoff([...argv, "--project", "destination", "title", ...bad])).toBeUndefined();
  }
});

test("#2252 rechecking an admitted grant explains role loss without reporting an unused receipt", async () => {
  const f = sessionFixture();
  try {
    Object.assign(f.scope, { auditConduct: () => { f.state.roles.length = 0; } });
    const result = await f.execute();
    expect(result.ok).toBe(false);
    expect(result.error).toContain("conductor role");
    expect(result.error).toContain("receipt was consumed");
    expect(result.error).toContain("ahub task handoff --sync");
    expect(f.state.finished).toBe(true);
    expect(f.state.dispatches).toBe(0);
  } finally { f.close(); }
});

test("#2252 create recovery quotes the typed operands and withholds private source data", async () => {
  for (const hidden of [false, true]) {
    const f = sessionFixture();
    try {
      f.state.roles.length = 0;
      f.receipt.args = "run task handoff --project destination implement Example --task 12456";
      f.board.get = () => ({ private: hidden, signals: [] });
      const result = await f.execute();
      expect(result.ok).toBe(false);
      expect(result.error).toContain("conductor role");
      expect(result.error).toContain("receipt was not consumed");
      if (hidden) {
        expect(result.error).toContain("ahub task handoff --list");
        expect(result.error).not.toMatch(/destination|12456|Example/);
      } else {
        expect(result.error).toContain("ahub task handoff '--project' 'destination' 'implement' 'Example' '--task' '12456'");
      }
      expect(f.state.dispatches).toBe(0);
    } finally { f.close(); }
  }
});
