import { tmpdir } from "node:os";
import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { processTable } from "../src/hub/child-process.ts";
import { join } from "node:path";
import { rosterPiFixture } from "./fakes/pi-roster-tui.ts";
import { parseRotate, RotationPolicy } from "../src/hub/rotation.ts";
import { Bus } from "../src/hub/bus.ts";
import { PiPeer, type PiExit, type PiOptions } from "../src/adapters/pi.ts";
import { processSignature } from "../src/pi/process-signature.ts";
import { newEnvelope, type EnvelopeOpts } from "../src/hub/envelope.ts";

const currentSignature = (pid = process.pid) => { const signature = processSignature(pid); if (!signature) throw new Error("test owner process is not visible"); return signature; };

test("Pi headless owner uses RPC and settles one reply through the trusted bridge", async () => {
const stateDir = mkdtempSync(join(process.cwd(), ".pi-test-"));
  const peer = new PiPeer("pi", {
    cwd: process.cwd(), stateDir, mode: "headless", backend: "dgx", cmd: ["bun", join(import.meta.dir, "fakes/pi-rpc.ts")],
    relay: { url: "http://127.0.0.1:9/v1", token: "relay-token", models: [{ id: "dgx/coding" }] },
    tools: [], executeTool: async () => "ok",
  });
  const messages: string[] = [];
  peer.onMessage = (text) => messages.push(text);
  try {
    await peer.start();
    expect(peer.state).toBe("idle");
    expect(peer.tuiLaunch?.env.AGENTHUB_PI_RELAY_TOKEN).toBe("relay-token");
    const envelope = newEnvelope("user", "hello", { to: ["pi"] });
    await peer.deliver([envelope]);
    expect(peer.state).toBe("busy");
    const launch = peer.tuiLaunch!;
    const headers = { authorization: `Bearer ${launch.env.AGENTHUB_PI_BRIDGE_TOKEN}`, "content-type": "application/json" };
    const url = launch.env.AGENTHUB_PI_BRIDGE_URL!;
    await fetch(`${url}/event`, { method: "POST", headers, body: JSON.stringify({ type: "agent_end", text: "done" }) });
    await fetch(`${url}/event`, { method: "POST", headers, body: JSON.stringify({ type: "agent_settled" }) });
    expect(messages).toEqual(["done"]);
    expect(peer.state).toBe("idle");
  } finally {
    await peer.stop();
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("Pi TUI mode exposes the same isolated trusted extension launch without spawning", async () => {
  const stateDir = mkdtempSync(join(process.cwd(), ".pi-tui-test-"));
  const peer = new PiPeer("pi", { cwd: process.cwd(), stateDir, mode: "tui", backend: "mlx", cmd: ["pi"], relay: { url: "http://127.0.0.1:9/v1", token: "t", models: [{ id: "mlx/fast" }] }, tools: [], executeTool: async () => "ok" });
  try {
    const owner = Bun.spawn(["sleep", "1"]); await peer.start(); expect(peer.state).toBe("offline"); expect(peer.tuiLaunch?.args).toContain("--extension"); expect(peer.tuiLaunch?.args).not.toContain("rpc"); expect(peer.tuiLaunch?.env.PI_CODING_AGENT_DIR).toContain("/pi");
    const launch = peer.tuiLaunch!; const headers = { authorization: `Bearer ${launch.env.AGENTHUB_PI_BRIDGE_TOKEN}`, "content-type": "application/json" }; const url = launch.env.AGENTHUB_PI_BRIDGE_URL!;
    await fetch(`${url}/event`, { method: "POST", headers, body: JSON.stringify({ type: "session_start", ownerToken: launch.env.AGENTHUB_PI_OWNER_TOKEN, pid: owner.pid, signature: currentSignature(owner.pid), sessionId: "tui-session", sessionFile: "/tmp/tui-session.jsonl" }) });
    expect(peer.state).toBe("idle"); const delivery = peer.deliver([newEnvelope("user", "tui prompt", { to: ["pi"] })]);
    const command = await (await fetch(`${url}/commands`, { headers })).json() as any; expect(command.command.type).toBe("prompt");
    await fetch(`${url}/ack`, { method: "POST", headers, body: JSON.stringify({ id: command.command.id, ok: true }) }); await delivery;
  }
  finally { const launch = peer.tuiLaunch; if (launch && peer.state !== "offline") { const headers = { authorization: `Bearer ${launch.env.AGENTHUB_PI_BRIDGE_TOKEN}`, "content-type": "application/json" }; const stopping = peer.stop(); const command = await (await fetch(`${launch.env.AGENTHUB_PI_BRIDGE_URL}/commands`, { headers })).json() as any; await fetch(`${launch.env.AGENTHUB_PI_BRIDGE_URL}/event`, { method: "POST", headers, body: JSON.stringify({ type: "session_shutdown" }) }); await fetch(`${launch.env.AGENTHUB_PI_BRIDGE_URL}/ack`, { method: "POST", headers, body: JSON.stringify({ id: command.command.id, ok: true }) }); await stopping; } rmSync(stateDir, { recursive: true, force: true }); }
});

test("Pi bridge rejects duplicate owners and session identity changes", async () => {
  const stateDir = mkdtempSync(join(process.cwd(), ".pi-owner-test-"));
  const peer = new PiPeer("pi", { cwd: process.cwd(), stateDir, mode: "tui", backend: "mlx", cmd: ["pi"], relay: { url: "http://127.0.0.1:9/v1", token: "t", models: [{ id: "mlx/fast" }] }, tools: [], executeTool: async () => "ok" });
  try {
    const owner = Bun.spawn(["sleep", "1"]); await peer.start(); const launch = peer.tuiLaunch!; const headers = { authorization: `Bearer ${launch.env.AGENTHUB_PI_BRIDGE_TOKEN}`, "content-type": "application/json" }; const url = launch.env.AGENTHUB_PI_BRIDGE_URL!;
    const first = await fetch(`${url}/event`, { method: "POST", headers, body: JSON.stringify({ type: "session_start", ownerToken: launch.env.AGENTHUB_PI_OWNER_TOKEN, pid: owner.pid, signature: currentSignature(owner.pid), sessionId: "s1", sessionFile: "/tmp/s1" }) }); expect(first.status).toBe(200);
    const duplicate = await fetch(`${url}/event`, { method: "POST", headers, body: JSON.stringify({ type: "session_start", ownerToken: "other", pid: process.pid, signature: currentSignature(), sessionId: "s2", sessionFile: "/tmp/s2" }) }); expect(duplicate.status).toBe(409);
    const changed = await fetch(`${url}/event`, { method: "POST", headers, body: JSON.stringify({ type: "session_start", ownerToken: launch.env.AGENTHUB_PI_OWNER_TOKEN, pid: process.pid, signature: currentSignature(), sessionId: "s2", sessionFile: "/tmp/s2" }) }); expect(changed.status).toBe(409);
  } finally { const launch = peer.tuiLaunch; if (launch && peer.state !== "offline") { const headers = { authorization: `Bearer ${launch.env.AGENTHUB_PI_BRIDGE_TOKEN}`, "content-type": "application/json" }; const stopping = peer.stop(); const command = await (await fetch(`${launch.env.AGENTHUB_PI_BRIDGE_URL}/commands`, { headers })).json() as any; await fetch(`${launch.env.AGENTHUB_PI_BRIDGE_URL}/event`, { method: "POST", headers, body: JSON.stringify({ type: "session_shutdown" }) }); await fetch(`${launch.env.AGENTHUB_PI_BRIDGE_URL}/ack`, { method: "POST", headers, body: JSON.stringify({ id: command.command.id, ok: true }) }); await stopping; } rmSync(stateDir, { recursive: true, force: true }); }
});

test("Pi watchdog remains offline and accepted failure is escalated without redelivery", async () => {
  const stateDir = mkdtempSync(join(process.cwd(), ".pi-watchdog-test-")); const failures: string[] = [];
  const peer = new PiPeer("pi", { cwd: process.cwd(), stateDir, mode: "headless", backend: "dgx", cmd: ["bun", join(import.meta.dir, "fakes/pi-rpc.ts")], relay: { url: "http://127.0.0.1:9/v1", token: "t", models: [{ id: "dgx/coding" }] }, tools: [], executeTool: async () => "ok", watchdogMs: 30, onTurnFailure: async (_envs, reason) => { failures.push(reason); } });
  try {
    await peer.start(); const launch = peer.tuiLaunch!; const headers = { authorization: `Bearer ${launch.env.AGENTHUB_PI_BRIDGE_TOKEN}`, "content-type": "application/json" }; const url = launch.env.AGENTHUB_PI_BRIDGE_URL!;
    await peer.deliver([newEnvelope("user", "accepted", { to: ["pi"] })]);
    await fetch(`${url}/event`, { method: "POST", headers, body: JSON.stringify({ type: "agent_end", failed: true, error: "tool mutation uncertain" }) });
    await fetch(`${url}/event`, { method: "POST", headers, body: JSON.stringify({ type: "agent_settled" }) });
    expect(failures).toEqual(["tool mutation uncertain"]);
    await peer.deliver([newEnvelope("user", "watchdog", { to: ["pi"] })]);
    for (let i = 0; i < 100 && peer.state !== "offline"; i++) await Bun.sleep(20); // the stop reads the process table: not instant
    expect(peer.state).toBe("offline");
  } finally { await peer.stop(); rmSync(stateDir, { recursive: true, force: true }); }
}, 30_000); // its stop reads the process table: slow on a loaded machine

test("Pi resume refuses a session outside its managed directory or from another project", async () => {
  const stateDir = mkdtempSync(join(process.cwd(), ".pi-resume-test-"));
  const make = (sessionFile: string) => new PiPeer("pi", { cwd: process.cwd(), stateDir, mode: "headless", backend: "mlx", sessionFile, relay: { url: "http://127.0.0.1:9/v1", token: "t", models: [{ id: "mlx/fast" }] }, tools: [], executeTool: async () => "ok" });
  try {
    const outside = join(stateDir, "outside.jsonl");
    writeFileSync(outside, JSON.stringify({ type: "session", id: "s", cwd: process.cwd() }) + "\n");
    const first = make(outside);
    await expect(first.start()).rejects.toThrow("outside the managed");
    await first.stop();
    const inside = join(stateDir, "pi-sessions", "wrong-project.jsonl");
    mkdirSync(join(stateDir, "pi-sessions"), { recursive: true });
    writeFileSync(inside, JSON.stringify({ type: "session", id: "s", cwd: stateDir }) + "\n");
    const second = make(inside);
    await expect(second.start()).rejects.toThrow("does not match");
    await second.stop();
  } finally { rmSync(stateDir, { recursive: true, force: true }); }
});

test("Pi resumes its own session in a project whose path has a backslash (issue #26)", async () => {
  const base = mkdtempSync(join(process.cwd(), ".pi-backslash-"));
  const cwd = join(base, "back\\slash");
  const stateDir = join(cwd, ".agenthub", "state");
  mkdirSync(join(stateDir, "pi-sessions"), { recursive: true });
  const sessionFile = join(stateDir, "pi-sessions", "s.jsonl");
  writeFileSync(sessionFile, JSON.stringify({ type: "session", id: "s", cwd }) + "\n");
  const peer = new PiPeer("pi", {
    cwd, stateDir, mode: "headless", backend: "dgx", cmd: ["bun", join(import.meta.dir, "fakes/pi-rpc.ts")], sessionFile,
    relay: { url: "http://127.0.0.1:9/v1", token: "relay-token", models: [{ id: "dgx/coding" }] },
    tools: [], executeTool: async () => "ok",
  });
  try {
    await peer.start();
    expect(peer.state).toBe("idle");
  } finally { await peer.stop(); rmSync(base, { recursive: true, force: true }); }
});

for (const stopImmediately of [false, true]) test(`Pi native owner death without shutdown can be recovered (${stopImmediately ? "stop" : "monitor"})`, async () => {
  const stateDir = mkdtempSync(join(process.cwd(), ".pi-dead-owner-"));
  const owner = Bun.spawn(["sleep", "30"]);
  const peer = new PiPeer("pi", { cwd: process.cwd(), stateDir, mode: "tui", backend: "mlx", relay: { url: "http://127.0.0.1:9/v1", token: "t", models: [{ id: "mlx/fast" }] }, tools: [], executeTool: async () => "ok" });
  try {
    await peer.start();
    const launch = peer.tuiLaunch!;
    const claimed = await fetch(`${launch.env.AGENTHUB_PI_BRIDGE_URL}/event`, { method: "POST", headers: { authorization: `Bearer ${launch.env.AGENTHUB_PI_BRIDGE_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ type: "session_start", ownerToken: launch.env.AGENTHUB_PI_OWNER_TOKEN, pid: owner.pid, signature: currentSignature(owner.pid), sessionId: "dead-owner-session", sessionFile: "/tmp/dead-owner.jsonl" }) });
    expect(claimed.status).toBe(200);
    owner.kill("SIGTERM"); await owner.exited;
    if (!stopImmediately) {
      for (let i = 0; i < 100 && peer.state !== "offline"; i++) await Bun.sleep(20);
      expect(peer.state).toBe("offline");
      expect(peer.recoveryReady).toBe(true);
      expect(peer.recoveryMetadata().sessionId).toBe("dead-owner-session");
    }
    const at = performance.now();
    await peer.stop();
    expect(performance.now() - at).toBeLessThan(1000);
    expect(peer.state).toBe("offline");
  } finally { if (owner.exitCode === null) { owner.kill(); await owner.exited; } await peer.stop(); rmSync(stateDir, { recursive: true, force: true }); }
});

test("an authenticated long-running tool keeps the Pi watchdog alive", async () => {
  const stateDir = mkdtempSync(join(process.cwd(), ".pi-tool-watchdog-"));
  const peer = new PiPeer("pi", { cwd: process.cwd(), stateDir, mode: "headless", backend: "dgx", watchdogMs: 200, cmd: ["bun", join(import.meta.dir, "fakes/pi-rpc.ts")], relay: { url: "http://127.0.0.1:9/v1", token: "t", models: [{ id: "dgx/coding" }] }, tools: [], executeTool: async () => { await Bun.sleep(650); return "long tool completed"; } });
  const failures: string[] = [];
  peer.onMessage = (text) => failures.push(text);
  try {
    await peer.start();
    await peer.deliver([newEnvelope("user", "run a tool", { to: ["pi"] })]);
    const launch = peer.tuiLaunch!;
    const headers = { authorization: `Bearer ${launch.env.AGENTHUB_PI_BRIDGE_TOKEN}`, "content-type": "application/json" };
    const url = launch.env.AGENTHUB_PI_BRIDGE_URL!;
    const result = await fetch(`${url}/tool`, { method: "POST", headers, body: JSON.stringify({ name: "bash", args: {}, toolCallId: "long-tool", sessionId: peer.recoveryMetadata().sessionId, generation: 0 }) });
    expect((await result.json() as any).text).toBe("long tool completed");
    expect(peer.state).toBe("busy");
    expect(failures).toEqual([]);
    await fetch(`${url}/event`, { method: "POST", headers, body: JSON.stringify({ type: "agent_settled" }) });
    expect(peer.state).toBe("idle");
  } finally { await peer.stop(); rmSync(stateDir, { recursive: true, force: true }); }
});

test("a successful Pi retry clears its provisional agent_end failure", async () => {
  const stateDir = mkdtempSync(join(process.cwd(), ".pi-retry-"));
  const failures: string[] = [], messages: string[] = [];
  const peer = new PiPeer("pi", { cwd: process.cwd(), stateDir, mode: "headless", backend: "dgx", cmd: ["bun", join(import.meta.dir, "fakes/pi-rpc.ts")], relay: { url: "http://127.0.0.1:9/v1", token: "t", models: [{ id: "dgx/coding" }] }, tools: [], executeTool: async () => "ok", onTurnFailure: async (_envs, why) => { failures.push(why); } });
  peer.onMessage = (text) => messages.push(text);
  try {
    await peer.start(); await peer.deliver([newEnvelope("user", "retry fixture", { to: ["pi"] })]);
    const launch = peer.tuiLaunch!;
    const headers = { authorization: `Bearer ${launch.env.AGENTHUB_PI_BRIDGE_TOKEN}`, "content-type": "application/json" };
    for (const event of [{ type: "agent_end", failed: true, error: "transient upstream failure" }, { type: "agent_end", failed: false, text: "recovered" }, { type: "agent_settled" }]) {
      await fetch(`${launch.env.AGENTHUB_PI_BRIDGE_URL}/event`, { method: "POST", headers, body: JSON.stringify(event) });
    }
    expect(failures).toEqual([]);
    expect(messages).toEqual(["recovered"]);
    expect(peer.state).toBe("idle");
  } finally { await peer.stop(); rmSync(stateDir, { recursive: true, force: true }); }
});

test("relay execution-budget denial is reported as needs-review without failure escalation", async () => {
  const stateDir = mkdtempSync(join(process.cwd(), ".pi-relay-budget-stop-"));
  const failures: string[] = [], messages: string[] = [], receipts: string[] = [];
  const peer = new PiPeer("pi", { cwd: process.cwd(), stateDir, mode: "headless", backend: "dgx", cmd: ["bun", join(import.meta.dir, "fakes/pi-rpc.ts")], relay: { url: "http://127.0.0.1:9/v1", token: "t", models: [{ id: "dgx/coding" }] }, tools: [], executeTool: async () => "ok", onTurnFailure: async (_envs, why) => { failures.push(why); } });
  peer.onMessage = (text) => messages.push(text);
  peer.onDelivery = (receipt) => receipts.push(receipt.state);
  try {
    await peer.start();
    await peer.deliver([newEnvelope("user", "budgeted task", { to: ["pi"], refs: { task: "42" } })], "budgeted-delivery");
    const launch = peer.tuiLaunch!;
    const headers = { authorization: `Bearer ${launch.env.AGENTHUB_PI_BRIDGE_TOKEN}`, "content-type": "application/json" };
    const url = launch.env.AGENTHUB_PI_BRIDGE_URL!;
    await fetch(`${url}/event`, { method: "POST", headers, body: JSON.stringify({ type: "agent_start", generation: 1 }) });
    expect(peer.recordBudgetStop({ allowed: false, scope: "task:42", unit: "model_calls", used: 3, limit: 3, remaining: 0, reason: "exhausted" })).toMatchObject({ generation: 1, reason: "execution budget exhausted: task:42 model_calls used 3 of 3; 0 remaining" });
    await fetch(`${url}/event`, { method: "POST", headers, body: JSON.stringify({ type: "agent_end", generation: 0, failed: true, error: "stale provider error" }) });
    await fetch(`${url}/event`, { method: "POST", headers, body: JSON.stringify({ type: "agent_settled", generation: 0 }) });
    expect(receipts).toEqual(["accepted"]); // delayed events from an older generation cannot settle this delivery
    // The relay returns a generic HTTP failure after its authoritative typed denial.
    await fetch(`${url}/event`, { method: "POST", headers, body: JSON.stringify({ type: "agent_end", generation: 1, failed: true, error: "backend returned HTTP 502" }) });
    await fetch(`${url}/event`, { method: "POST", headers, body: JSON.stringify({ type: "agent_settled", generation: 1 }) });
    expect(failures).toEqual([]);
    expect(messages.at(-1)).toContain("Pi stopped at the execution budget: execution budget exhausted: task:42 model_calls used 3 of 3; 0 remaining");
    expect(receipts).toEqual(["accepted", "needs_review"]);
    expect(peer.recordBudgetStop({ allowed: false, scope: "run:late", unit: "model_calls", used: 1, limit: 1, remaining: 0, reason: "exhausted" })).toBeUndefined();
  } finally { await peer.stop(); rmSync(stateDir, { recursive: true, force: true }); }
});

test("user-cancelled Pi turns are reported without automatic cloud escalation", async () => {
  const stateDir = mkdtempSync(join(process.cwd(), ".pi-cancel-"));
  const failures: string[] = [], messages: string[] = [];
  const peer = new PiPeer("pi", { cwd: process.cwd(), stateDir, mode: "headless", backend: "dgx", cmd: ["bun", join(import.meta.dir, "fakes/pi-rpc.ts")], relay: { url: "http://127.0.0.1:9/v1", token: "t", models: [{ id: "dgx/coding" }] }, tools: [], executeTool: async () => "ok", onTurnFailure: async (_envs, why) => { failures.push(why); } });
  peer.onMessage = (text) => messages.push(text);
  const receipts: { id: string; state: string }[] = [];
  peer.onDelivery = (r) => receipts.push({ id: r.id, state: r.state });
  try {
    await peer.start(); await peer.deliver([newEnvelope("user", "cancel fixture", { to: ["pi"] })], "pi-cancel");
    const launch = peer.tuiLaunch!;
    const headers = { authorization: `Bearer ${launch.env.AGENTHUB_PI_BRIDGE_TOKEN}`, "content-type": "application/json" };
    for (const event of [{ type: "agent_end", cancelled: true }, { type: "agent_settled" }]) await fetch(`${launch.env.AGENTHUB_PI_BRIDGE_URL}/event`, { method: "POST", headers, body: JSON.stringify(event) });
    expect(failures).toEqual([]);
    expect(messages[0]).toContain("cancelled");
    expect(receipts).toEqual([{ id: "pi-cancel", state: "accepted" }, { id: "pi-cancel", state: "needs_review" }]);
    expect(peer.state).toBe("idle");
  } finally { await peer.stop(); rmSync(stateDir, { recursive: true, force: true }); }
});

test("only a verified empty source can resume by ID when Pi has not persisted a file", async () => {
  const stateDir = mkdtempSync(join(process.cwd(), ".pi-empty-resume-"));
  const options = { cwd: process.cwd(), stateDir, mode: "headless" as const, backend: "dgx" as const, cmd: ["bun", join(import.meta.dir, "fakes/pi-rpc.ts"), "--empty-session"], relay: { url: "http://127.0.0.1:9/v1", token: "t", models: [{ id: "dgx/coding" }] }, tools: [], executeTool: async () => "ok" };
  const source = new PiPeer("pi", options);
  let target: PiPeer | undefined;
  try {
    await source.start();
    const unverified = source.recoveryMetadata();
    expect(unverified.sessionFile).toBeString();
    const captured = await source.captureResume();
    expect(captured.sessionFile).toBeUndefined();
    expect((captured.launch as any).sessionFile).toBeUndefined();
    await source.stop();
    expect(source.pendingResume.sessionId).toBe(String(captured.sessionId));
    const retriedCapture = await source.captureResume();
    expect(retriedCapture.sessionId).toBe(String(captured.sessionId));
    expect(retriedCapture.sessionFile).toBeUndefined();
    target = new PiPeer("pi", { ...options, sessionId: captured.sessionId as string });
    await target.start();
    expect(target.recoveryMetadata().sessionId).toBe(captured.sessionId);
    expect(target.tuiLaunch!.args).toContain("--session-id");
    await target.deliver([newEnvelope("user", "unpersisted work", { to: ["pi"] })]);
    const launch = target.tuiLaunch!;
    await fetch(`${launch.env.AGENTHUB_PI_BRIDGE_URL}/event`, { method: "POST", headers: { authorization: `Bearer ${launch.env.AGENTHUB_PI_BRIDGE_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ type: "agent_settled" }) });
    await expect(target.captureResume()).rejects.toThrow("not persisted");
    expect(target.recoveryMetadata().sessionFile).toBeString();
  } finally { await source.stop(); await target?.stop(); rmSync(stateDir, { recursive: true, force: true }); }
});

// issue #29: Pi used to answer with no addressee, so every attached peer spent a turn on it.
test("Pi addresses its answer to the senders of the delivery it answers", async () => {
  const stateDir = mkdtempSync(join(process.cwd(), ".pi-reply-test-"));
  const peer = new PiPeer("pi", {
    cwd: process.cwd(), stateDir, mode: "headless", backend: "dgx", cmd: ["bun", join(import.meta.dir, "fakes/pi-rpc.ts")],
    relay: { url: "http://127.0.0.1:9/v1", token: "relay-token", models: [{ id: "dgx/coding" }] },
    tools: [], executeTool: async () => "ok",
  });
  const sent: { text: string; opts?: EnvelopeOpts }[] = [];
  peer.onMessage = (text, opts) => sent.push({ text, opts });
  try {
    await peer.start();
    await peer.deliver([newEnvelope("user", "hello", { to: ["pi"] }), newEnvelope("codex", "and this", { to: ["pi"] })]);
    const launch = peer.tuiLaunch!;
    const headers = { authorization: `Bearer ${launch.env.AGENTHUB_PI_BRIDGE_TOKEN}`, "content-type": "application/json" };
    const url = launch.env.AGENTHUB_PI_BRIDGE_URL!;
    await fetch(`${url}/event`, { method: "POST", headers, body: JSON.stringify({ type: "agent_end", text: "done" }) });
    await fetch(`${url}/event`, { method: "POST", headers, body: JSON.stringify({ type: "agent_settled" }) });
    expect(sent.map((s) => s.text)).toEqual(["done"]);
    expect(sent[0]!.opts?.to).toEqual(["user", "codex"]);
  } finally {
    await peer.stop();
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("idle Pi user bash aborts at its elapsed deadline without reusing that signal on the next command", async () => {
  const stateDir = mkdtempSync(join(process.cwd(), ".pi-idle-budget-deadline-"));
  let admissionCount = 0, firstSignalAborted = false, executionCount = 0;
  const owner = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], { stdout: "ignore", stderr: "ignore" });
  const peer = new PiPeer("pi", {
    cwd: process.cwd(), stateDir, mode: "tui", stopGraceMs: 100, backend: "dgx", cmd: ["bun", join(import.meta.dir, "fakes/pi-rpc.ts")],
    relay: { url: "http://127.0.0.1:9/v1", token: "t", models: [{ id: "dgx/coding" }] }, tools: [],
    admitBudget: async (_envs, unit) => {
      admissionCount++;
      return admissionCount === 1
        ? [{ allowed: true, scope: "run:idle", unit, used: 1, limit: 5, remaining: 4 }, { allowed: true, scope: "run:idle", unit: "elapsed_ms", used: 0, limit: 80, remaining: 80 }]
        : [{ allowed: true, scope: "run:idle", unit, used: 2, limit: 5, remaining: 3 }];
    },
    executeTool: async (_name, _args, _callId, _sessionId, signal) => {
      executionCount++;
      if (executionCount > 1) return signal?.aborted ? "stale abort signal" : "fresh command";
      await new Promise<void>((resolve) => signal?.addEventListener("abort", () => { firstSignalAborted = true; resolve(); }, { once: true }));
      return "elapsed deadline reached";
    },
  });
  try {
    await peer.start();
    const launch = peer.tuiLaunch!;
    const base = launch.env.AGENTHUB_PI_BRIDGE_URL!;
    const headers = { authorization: `Bearer ${launch.env.AGENTHUB_PI_BRIDGE_TOKEN}`, "content-type": "application/json" };
    const post = (path: string, body: unknown) => fetch(`${base}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
    const sessionDir = join(stateDir, "pi-sessions"); mkdirSync(sessionDir, { recursive: true });
    const sessionFile = join(sessionDir, "idle.jsonl");
    writeFileSync(sessionFile, JSON.stringify({ type: "session", id: "idle", cwd: process.cwd() }) + "\n");
    const metadata = { sessionId: "idle", sessionFile };
    expect((await post("/event", { type: "session_start", ownerToken: launch.env.AGENTHUB_PI_OWNER_TOKEN, pid: owner.pid, signature: currentSignature(owner.pid), sessionId: metadata.sessionId, sessionFile: metadata.sessionFile })).status).toBe(200);
    const admissionResponse = await post("/budget", { unit: "tool_calls", idleUserBash: true, generation: 0 });
    expect(admissionResponse.status).toBe(200);
    const admission = await admissionResponse.json() as { reservation: string };
    const first = post("/tool", { name: "bash", purpose: "idle_user_bash", sessionId: metadata.sessionId, generation: 0, reservation: admission.reservation, toolCallId: "idle-long", args: { command: "sleep", cwd: process.cwd() } });
    const firstResponse = await first;
    expect(firstResponse.status).toBe(200);
    expect((await firstResponse.json() as { text: string }).text).toBe("elapsed deadline reached");
    expect(firstSignalAborted).toBe(true);
    expect(peer.state).toBe("idle");
    const nextAdmissionResponse = await post("/budget", { unit: "tool_calls", idleUserBash: true, generation: 0 });
    expect(nextAdmissionResponse.status).toBe(200);
    const nextAdmission = await nextAdmissionResponse.json() as { reservation: string };
    const nextResponse = await post("/tool", { name: "bash", purpose: "idle_user_bash", sessionId: metadata.sessionId, generation: 0, reservation: nextAdmission.reservation, toolCallId: "idle-next", args: { command: "true", cwd: process.cwd() } });
    expect(nextResponse.status).toBe(200);
    expect((await nextResponse.json() as { text: string }).text).toBe("fresh command");
  } finally { await peer.stop(); if (owner.exitCode === null) owner.kill(); await owner.exited; rmSync(stateDir, { recursive: true, force: true }); }
});

// #56 review: a native owner that ignores the graceful shutdown must not survive next to a replacement hub.
test("Pi stop tears down a TUI owner whose shutdown acknowledgement was lost, by verified identity", async () => {
  const stateDir = mkdtempSync(join(process.cwd(), ".pi-survivor-test-"));
  const owner = Bun.spawn(["sleep", "60"]);
  const peer = new PiPeer("pi", { cwd: process.cwd(), stateDir, mode: "tui", backend: "mlx", relay: { url: "http://127.0.0.1:9/v1", token: "t", models: [{ id: "mlx/fast" }] }, tools: [], executeTool: async () => "ok", stopGraceMs: 100 });
  try {
    await peer.start();
    const launch = peer.tuiLaunch!;
    const headers = { authorization: `Bearer ${launch.env.AGENTHUB_PI_BRIDGE_TOKEN}`, "content-type": "application/json" };
    const claimed = await fetch(`${launch.env.AGENTHUB_PI_BRIDGE_URL}/event`, { method: "POST", headers, body: JSON.stringify({ type: "session_start", ownerToken: launch.env.AGENTHUB_PI_OWNER_TOKEN, pid: owner.pid, signature: currentSignature(owner.pid), sessionId: "survivor-session", sessionFile: "/tmp/survivor.jsonl" }) });
    expect(claimed.status).toBe(200);
    expect(peer.state).toBe("idle");
    const at = performance.now();
    await peer.stop(); // the shutdown command is never acknowledged: teardown, not abandonment
    expect(performance.now() - at).toBeLessThan(5_000);
    expect(peer.state).toBe("offline");
    const outcome = await Promise.race([owner.exited, Bun.sleep(2_000).then(() => "alive")]);
    expect(outcome).not.toBe("alive"); // the survivor was signaled after its signature verified
  } finally {
    if (owner.exitCode === null && owner.signalCode === null) { owner.kill("SIGKILL"); await owner.exited; }
    await peer.stop();
    rmSync(stateDir, { recursive: true, force: true });
  }
}, 30_000);

// issue #115: Pi runs in a process group of its own and is stopped as one, as Codex and ACP agents are; without the group,
// a launcher ignoring SIGTERM is never signalled.
test("Pi stops a launcher that ignores SIGTERM together with the Pi it waits for", async () => {
  const stateDir = mkdtempSync(join(process.cwd(), ".pi-launcher-test-"));
  const pidFile = join(stateDir, "pi.pid"), launcherFile = join(stateDir, "launcher.pid"), bin = join(stateDir, "pi");
  writeFileSync(bin, `#!/bin/sh\necho $$ > ${launcherFile}\ntrap "" TERM\nexec 3<&0\nbun ${join(import.meta.dir, "fakes/pi-rpc.ts")} "$@" <&3 &\necho $! > ${pidFile}\nwhile :; do sleep 1; done\n`, { mode: 0o755 });
  const peer = new PiPeer("pi", { cwd: process.cwd(), stateDir, mode: "headless", backend: "dgx", cmd: [bin], relay: { url: "http://127.0.0.1:9/v1", token: "t", models: [{ id: "dgx/coding" }] }, tools: [], executeTool: async () => "ok" });
  try {
    await peer.start();
    const pi = Number(readFileSync(pidFile, "utf8")), launcher = Number(readFileSync(launcherFile, "utf8"));
    await peer.stop();
    expect(processTable()!.some((r) => r.pid === pi || r.pid === launcher)).toBe(false);
  } finally {
    for (const f of [pidFile, launcherFile]) {
      const pid = existsSync(f) ? Number(readFileSync(f, "utf8")) : 0;
      if (pid && processTable()?.some((r) => r.pid === pid && /pi-rpc|\.pi-launcher-test-/.test(r.command))) process.kill(pid, "SIGKILL");
    }
    rmSync(stateDir, { recursive: true, force: true });
  }
}, 30_000);


for (const outcome of [{ code: 0 }, { code: 17 }, { signal: "SIGTERM" }] as const) {
  test(`Pi exit reports the OS cause once, turn status and last tool name only (${JSON.stringify(outcome)}) (#255)`, async () => {
    const stateDir = mkdtempSync(join(process.cwd(), ".pi-exit-test-")), trigger = join(stateDir, "exit-now");
    const exits: PiExit[] = [], logs: string[] = [];
    const peer = new PiPeer("pi", {
      cwd: process.cwd(), stateDir, mode: "headless", backend: "dgx",
      cmd: [process.execPath, join(import.meta.dir, "fakes/pi-rpc.ts"), "--exit-trigger", trigger,
        ...("code" in outcome ? ["--exit-code", String(outcome.code)] : ["--exit-signal", outcome.signal])],
      relay: { url: "http://127.0.0.1:9/v1", token: "t", models: [] },
      tools: [{ name: "read", parameters: {} }], executeTool: async () => "ok",
      log: (line) => logs.push(line), onExit: (exit) => exits.push(exit),
    });
    try {
      await peer.start();
      const launch = peer.tuiLaunch!;
      await fetch(`${launch.env.AGENTHUB_PI_BRIDGE_URL}/tool`, { method: "POST", headers: {
        authorization: `Bearer ${launch.env.AGENTHUB_PI_BRIDGE_TOKEN}`, "content-type": "application/json",
      }, body: JSON.stringify({ name: "read", args: { path: "SECRET_ARGUMENT_MARKER" }, toolCallId: "last-read", sessionId: peer.recoveryMetadata().sessionId, generation: 0 }) });
      writeFileSync(trigger, "exit");
      for (let i = 0; i < 200 && !exits.length; i++) await Bun.sleep(5);
      expect(exits).toHaveLength(1);
      expect(exits[0]).toMatchObject({ cause: "process_exit", expected: false, started: true, turnActive: false, toolActive: false, lastToolName: "read",
        code: "code" in outcome ? outcome.code : null, signal: "signal" in outcome ? outcome.signal : null });
      expect(peer.state).toBe("offline");
      expect(logs.filter((line) => line.includes("Pi exit:"))).toHaveLength(1);
      expect(logs.join("\n")).not.toContain("SECRET_ARGUMENT_MARKER");
      await peer.stop();
      expect(exits).toHaveLength(1);
    } finally { await peer.stop(); rmSync(stateDir, { recursive: true, force: true }); }
  });
}

test("a requested Pi stop reports expected exit once and callback failures cannot undo offline settlement (#255)", async () => {
  const stateDir = mkdtempSync(join(process.cwd(), ".pi-stop-report-test-")), exits: PiExit[] = [];
  const peer = new PiPeer("pi", {
    cwd: process.cwd(), stateDir, mode: "headless", backend: "dgx", cmd: [process.execPath, join(import.meta.dir, "fakes/pi-rpc.ts")],
    relay: { url: "http://127.0.0.1:9/v1", token: "t", models: [] }, tools: [], executeTool: async () => "ok",
    log: () => { throw new Error("log unavailable"); }, onExit: (exit) => { exits.push(exit); throw new Error("notice unavailable"); },
  });
  try {
    await peer.start(); await peer.stop();
    expect(exits).toHaveLength(1);
    expect(exits[0]).toMatchObject({ cause: "process_exit", expected: true, started: true, turnActive: false, toolActive: false });
    expect(peer.state).toBe("offline");
  } finally { await peer.stop(); rmSync(stateDir, { recursive: true, force: true }); }
});

test("Pi exit captures active turn and tool facts before failure cleanup (#255)", async () => {
  const stateDir = mkdtempSync(join(process.cwd(), ".pi-active-exit-test-")), trigger = join(stateDir, "exit-now");
  const exits: PiExit[] = [];
  let entered = false, release!: () => void;
  let tool: Promise<Response> | undefined;
  const barrier = new Promise<void>((resolve) => { release = resolve; });
  const peer = new PiPeer("pi", {
    cwd: process.cwd(), stateDir, mode: "headless", backend: "dgx",
    cmd: [process.execPath, join(import.meta.dir, "fakes/pi-rpc.ts"), "--exit-trigger", trigger, "--exit-code", "0"],
    relay: { url: "http://127.0.0.1:9/v1", token: "t", models: [] },
    tools: [{ name: "write", parameters: {} }], executeTool: async () => { entered = true; await barrier; return "ok"; }, onExit: (exit) => exits.push(exit),
  });
  try {
    await peer.start();
    const launch = peer.tuiLaunch!, url = launch.env.AGENTHUB_PI_BRIDGE_URL;
    const headers = { authorization: `Bearer ${launch.env.AGENTHUB_PI_BRIDGE_TOKEN}`, "content-type": "application/json" };
    await fetch(`${url}/event`, { method: "POST", headers, body: JSON.stringify({ type: "agent_start", generation: 1 }) });
    tool = fetch(`${url}/tool`, { method: "POST", headers, body: JSON.stringify({ name: "write", args: {}, toolCallId: "active", sessionId: peer.recoveryMetadata().sessionId, generation: 1 }) });
    for (let i = 0; i < 200 && !entered; i++) await Bun.sleep(5);
    expect(entered).toBe(true);
    writeFileSync(trigger, "exit");
    for (let i = 0; i < 200 && !exits.length; i++) await Bun.sleep(5);
    expect(exits).toHaveLength(1);
    expect(exits[0]).toMatchObject({ code: 0, expected: false, started: true, turnActive: true, toolActive: true, lastToolName: "write" });
    release(); await tool;
    expect(peer.state).toBe("offline");
  } finally { release(); await tool?.catch(() => undefined); await peer.stop(); rmSync(stateDir, { recursive: true, force: true }); }
});


test("stopping a verified TUI survivor reports one owned exit with pre-cleanup metadata and unknown OS status (#255)", async () => {
  const stateDir = mkdtempSync(join(process.cwd(), ".pi-tui-exit-test-")), owner = Bun.spawn(["sleep", "60"]);
  const exits: PiExit[] = [], logs: string[] = [];
  const peer = new PiPeer("pi", { cwd: process.cwd(), stateDir, mode: "tui", backend: "dgx", stopGraceMs: 25,
    relay: { url: "http://127.0.0.1:9/v1", token: "t", models: [] }, tools: [], executeTool: async () => "ok",
    onExit: (exit) => exits.push(exit), log: (line) => logs.push(line) });
  try {
    await peer.start();
    const launch = peer.tuiLaunch!, headers = { authorization: `Bearer ${launch.env.AGENTHUB_PI_BRIDGE_TOKEN}`, "content-type": "application/json" };
    expect((await fetch(`${launch.env.AGENTHUB_PI_BRIDGE_URL}/event`, { method: "POST", headers, body: JSON.stringify({
      type: "session_start", ownerToken: launch.env.AGENTHUB_PI_OWNER_TOKEN, pid: owner.pid, signature: currentSignature(owner.pid),
      sessionId: "owned-tui", sessionFile: join(stateDir, "owned.jsonl"),
    }) })).status).toBe(200);
    await fetch(`${launch.env.AGENTHUB_PI_BRIDGE_URL}/event`, { method: "POST", headers, body: JSON.stringify({ type: "agent_start", generation: 1 }) });
    await peer.stop(); // no shutdown ack: the signature-verified survivor is terminated
    expect(await owner.exited).not.toBeNull();
    expect(exits).toHaveLength(1);
    expect(exits[0]).toEqual({ cause: "owner_stopped", code: null, signal: null, expected: true, started: true, turnActive: true, toolActive: false });
    expect(logs.filter((line) => line.includes("Pi exit:"))).toHaveLength(1);
    await peer.stop(); expect(exits).toHaveLength(1);
  } finally {
    if (owner.exitCode === null && owner.signalCode === null) { owner.kill("SIGKILL"); await owner.exited; }
    await peer.stop(); rmSync(stateDir, { recursive: true, force: true });
  }
}, 30_000);

test("stopping a never-owned TUI launch invents no exit report (#255)", async () => {
  const stateDir = mkdtempSync(join(process.cwd(), ".pi-unowned-exit-test-")), exits: PiExit[] = [];
  const peer = new PiPeer("pi", { cwd: process.cwd(), stateDir, mode: "tui", backend: "dgx",
    relay: { url: "http://127.0.0.1:9/v1", token: "t", models: [] }, tools: [], executeTool: async () => "ok", onExit: (exit) => exits.push(exit) });
  try { await peer.start(); await peer.stop(); expect(exits).toEqual([]); }
  finally { await peer.stop(); rmSync(stateDir, { recursive: true, force: true }); }
});

test("a managed tool that outlives the stop grace does not block the teardown; stop reports it at the end (#253)", async () => {
  const stateDir = mkdtempSync(join(process.cwd(), ".pi-stop-grace-test-"));
  const peer = new PiPeer("pi", { cwd: process.cwd(), stateDir, mode: "headless", backend: "dgx", stopGraceMs: 50,
    cmd: [process.execPath, join(import.meta.dir, "fakes/pi-rpc.ts")],
    relay: { url: "http://127.0.0.1:9/v1", token: "t", models: [] }, tools: [], executeTool: () => new Promise<string>(() => {}) });
  try {
    await peer.start();
    const launch = peer.tuiLaunch!;
    const post = (path: string, body: unknown) => fetch(`${launch.env.AGENTHUB_PI_BRIDGE_URL}${path}`, { method: "POST", headers: { authorization: `Bearer ${launch.env.AGENTHUB_PI_BRIDGE_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    await post("/event", { type: "agent_start", generation: 1 });
    // Register the expected disconnect handler before teardown can reset the pending HTTP request.
    const call = post("/tool", { name: "write", toolCallId: "stuck-tool", sessionId: peer.recoveryMetadata().sessionId, generation: 1, args: { path: "stuck.txt", content: "x" } }).catch(() => undefined);
    for (let i = 0; i < 100 && (peer as any).activeTools === 0; i++) await Bun.sleep(5);
    expect((peer as any).activeTools).toBe(1);
    await expect(peer.stop()).rejects.toThrow("Pi managed tools did not settle after cancellation");
    expect(peer.state).toBe("offline"); // the teardown completed: shutdown, owner teardown, process stop
    await call;
  } finally { await peer.stop().catch(() => undefined); rmSync(stateDir, { recursive: true, force: true }); }
}, 30_000);


test("unsupported approval turn abort stays offline after a managed tool misses the stop grace (#253)", async () => {
  const stateDir = mkdtempSync(join(process.cwd(), ".pi-approval-stop-grace-"));
  const logs: string[] = [], answers: string[] = [], deliveries: any[] = [];
  const peer = new PiPeer("pi", { cwd: process.cwd(), stateDir, mode: "headless", backend: "dgx", stopGraceMs: 50,
    cmd: [process.execPath, join(import.meta.dir, "fakes/pi-rpc.ts")],
    relay: { url: "http://127.0.0.1:9/v1", token: "t", models: [] }, tools: [], log: (text) => logs.push(text),
    executeTool: async (name, _args, _id, _session, _signal, context) => {
      if (name === "stuck") return new Promise<string>(() => {});
      context!.onApproval({ source: "expired", answerEpoch: 0, eligibleExpiry: true });
      return "error: approval expired: no person answered";
    },
  });
  peer.onMessage = (text) => { answers.push(text); };
  peer.onDelivery = (event) => deliveries.push(event);
  try {
    await peer.start();
    await peer.deliver([newEnvelope("user", "run tools", { to: ["pi"] })], "stuck-approval-delivery");
    const launch = peer.tuiLaunch!;
    const post = (path: string, body: unknown) => fetch(`${launch.env.AGENTHUB_PI_BRIDGE_URL}${path}`, { method: "POST", headers: { authorization: `Bearer ${launch.env.AGENTHUB_PI_BRIDGE_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    await post("/event", { type: "agent_start", generation: 1 });
    const call = (name: string) => post("/tool", { name, toolCallId: name, sessionId: peer.recoveryMetadata().sessionId, generation: 1, args: {} });
    const stuck = call("stuck").catch(() => undefined);
    for (let i = 0; i < 100 && (peer as any).activeTools === 0; i++) await Bun.sleep(5);
    await call("expiry-one"); await call("expiry-two");
    for (let i = 0; i < 200 && peer.state !== "offline"; i++) await Bun.sleep(10);
    await stuck;
    expect(peer.state).toBe("offline");
    expect(logs.join("\n")).toContain("managed-tool settlement failure");
    expect(logs.join("\n")).not.toContain("session remains fenced");
    expect(answers.join("\n")).toContain("no person answered");
    expect(deliveries.some((event) => event.id === "stuck-approval-delivery" && event.state === "needs_review")).toBe(true);
  } finally { await peer.stop().catch(() => undefined); rmSync(stateDir, { recursive: true, force: true }); }
}, 30_000);


for (const denied of [false, true]) test(`an old normal budget reply cannot change the new Pi turn (${denied ? "denied" : "remaining"})`, async () => {
  const stateDir = mkdtempSync(join(process.cwd(), ".pi-budget-lineage-"));
  let release!: () => void, entered = false;
  const barrier = new Promise<void>((resolve) => { release = resolve; });
  const peer = new PiPeer("pi", { cwd: process.cwd(), stateDir, mode: "headless", backend: "dgx", cmd: [process.execPath, join(import.meta.dir, "fakes/pi-rpc.ts")], relay: { url: "http://127.0.0.1:9/v1", token: "t", models: [] }, tools: [], executeTool: async () => "ok",
    admitBudget: async () => { entered = true; await barrier; return [{ allowed: !denied, reason: denied ? "exhausted" : undefined, scope: "run:lineage", unit: "elapsed_ms", used: 1, limit: 2, remaining: 1 }]; },
  });
  try {
    await peer.start();
    const launch = peer.tuiLaunch!;
    const post = (path: string, body: unknown) => fetch(`${launch.env.AGENTHUB_PI_BRIDGE_URL}${path}`, { method: "POST", headers: { authorization: `Bearer ${launch.env.AGENTHUB_PI_BRIDGE_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    await post("/event", { type: "agent_start", generation: 1 });
    const old = post("/budget", { unit: "model_calls", generation: 1 });
    for (let i = 0; i < 100 && !entered; i++) await Bun.sleep(5);
    expect(entered).toBe(true);
    await post("/event", { type: "agent_start", generation: 2 });
    const controller = (peer as any).executionAbort, timer = (peer as any).executionBudgetTimer;
    release(); expect((await old).status).toBe(409);
    expect((peer as any).executionAbort).toBe(controller);
    expect(controller.signal.aborted).toBe(false);
    expect((peer as any).executionBudgetTimer).toBe(timer);
    expect((peer as any).budgetStops.size).toBe(0);
    expect((peer as any).modelStep).toBe(0);
    await post("/event", { type: "agent_settled", generation: 2 });
  } finally { release(); await peer.stop(); rmSync(stateDir, { recursive: true, force: true }); }
}, 30_000);



test("Pi roster detach preserves its native owner and bridge while fencing hub admission", async () => {
  let calls = 0;
  const f = await rosterPiFixture(async () => { calls++; return "ok"; });
  const messages: string[] = [], receipts: any[] = [];
  f.peer.onMessage = (text) => messages.push(text); f.peer.onDelivery = (receipt) => receipts.push(receipt);
  try {
    const delivering = f.peer.deliver([newEnvelope("user", "original", { to: ["pi"] })], "original-delivery");
    const prompt = await f.next(); expect(prompt.type).toBe("prompt"); await f.ack(prompt); await delivering;
    await f.post("/event", { type: "agent_start", generation: 1 });
    const metadata = f.peer.recoveryMetadata();
    await f.peer.detachForRoster(); await f.peer.detachForRoster();
    expect(f.peer.state).toBe("offline"); expect(f.peer.acceptingTools).toBe(false);
    expect(currentSignature(f.owner.pid)).toBe((f.peer as any).ownerSignature);
    expect(f.peer.tuiLaunch).toBe(f.launch); expect(f.peer.recoveryMetadata()).toEqual(metadata);
    expect(receipts.filter((r) => r.state === "needs_review")).toEqual([{ id: "original-delivery", state: "needs_review", reason: "Pi removed from roster before settlement; inspect the native session before retrying" }]);
    const offTool = await f.post("/tool", { name: "write", toolCallId: "off", sessionId: f.sessionId, generation: 1 });
    expect(offTool.status).toBe(409); expect((await offTool.json() as any).text).toContain("off roster");
    const offBudget = await f.post("/budget", { unit: "model_calls", generation: 1 });
    expect(offBudget.status).toBe(409); expect((await offBudget.json() as any).error).toContain("off roster");
    await expect(f.peer.deliver([newEnvelope("user", "off")])).rejects.toThrow("not ready");
    await expect(f.peer.steer([newEnvelope("user", "off", { priority: "important" })])).rejects.toThrow("must queue");
    await f.post("/event", { type: "agent_end", generation: 1, text: "off output" });
    await f.post("/event", { type: "agent_settled", generation: 1, text: "off output" });
    await f.post("/event", { type: "agent_start", generation: 2 });
    expect(f.peer.state).toBe("offline"); expect(messages).toEqual([]); expect(calls).toBe(0); expect(f.budgetCalls()).toBe(0);
    expect((f.peer as any).ownerMonitor).toBeDefined();
    await f.resume(true); expect(f.peer.state).toBe("idle"); expect(f.peer.acceptingTools).toBe(true);
    await f.peer.resumeFromRoster(); // unchanged membership is a no-op, with no snapshot command queued
    expect((f.peer as any).tuiQueue).toEqual([]); expect(f.peer.tuiLaunch).toBe(f.launch);
  } finally { await f.cleanup(); }
});

test("Pi roster return keeps a busy personal turn unowned and drains queued work once after settlement", async () => {
  const f = await rosterPiFixture();
  let rostered = true;
  const bus = new Bus({ batchMs: 0, rostered: () => rostered });
  const messages: string[] = [];
  bus.add(f.peer); bus.pause("pi");
  try {
    rostered = false; await f.peer.detachForRoster(); bus.rosterChanged("pi");
    // Work already queued before membership changed stays queued under the independent pause.
    rostered = true; bus.publish(newEnvelope("user", "queued once", { to: ["pi"] })); rostered = false;
    rostered = true; await f.resume(false); bus.rosterChanged("pi");
    expect(f.peer.state).toBe("busy"); expect(bus.stateOf("pi")).toBe("paused");
    expect(f.peer.acceptingTools).toBe(false); expect((f.peer as any).timer).toBeUndefined();
    expect((f.peer as any).tuiQueue).toEqual([]);
    f.peer.onMessage = (body) => messages.push(body);
    bus.resume("pi"); expect((f.peer as any).tuiQueue).toEqual([]);
    await f.post("/event", { type: "agent_end", text: "personal output" });
    await f.post("/event", { type: "agent_settled", text: "personal output" });
    expect(messages).toEqual([]);
    const prompt = await f.next(); expect(prompt.type).toBe("prompt"); expect(prompt.message).toContain("queued once");
    await f.ack(prompt);
    await f.post("/event", { type: "agent_start", generation: 1 });
    await f.post("/event", { type: "agent_settled", generation: 1, text: "hub answer" });
    expect(messages).toEqual(["hub answer"]); expect(f.peer.state).toBe("idle");
    expect((f.peer as any).tuiQueue).toEqual([]); expect(f.peer.tuiLaunch).toBe(f.launch);
  } finally { bus.closeJournal(); await f.cleanup(); }
});

test("Pi roster return refuses changed snapshots and cannot resurrect a stopped or dead owner", async () => {
  const f = await rosterPiFixture();
  try {
    await f.peer.detachForRoster();
    const returning = f.peer.resumeFromRoster().catch((error: Error) => error);
    const command = await f.next(); await f.ack(command, { sessionId: "different", sessionFile: f.sessionFile, idle: true }); const result = await returning; expect(result).toBeInstanceOf(Error);
    expect((result as Error).message).toContain("could not verify");
    expect(f.peer.state).toBe("offline"); expect(f.peer.acceptingTools).toBe(false);
    f.owner.kill(); await f.owner.exited;
    const deadReturn = f.peer.resumeFromRoster().catch((error: Error) => error);
    expect((f.peer as any).tuiQueue).toEqual([]);
    expect((await deadReturn as Error).message).toContain("no verified live TUI");
    await f.post("/event", { type: "session_shutdown" });
    await expect(f.peer.resumeFromRoster()).rejects.toThrow("no verified live TUI");
    expect(f.peer.state).toBe("offline");
  } finally { await f.cleanup(); }
});

test("Pi roster detach fences a pending prompt ACK without shutting down the native owner", async () => {
  const f = await rosterPiFixture();
  const receipts: any[] = []; f.peer.onDelivery = (receipt) => receipts.push(receipt);
  try {
    const delivery = f.peer.deliver([newEnvelope("user", "pending", { to: ["pi"] })], "pending");
    const command = await f.next(); expect(command.type).toBe("prompt");
    await f.peer.detachForRoster(); await delivery;
    expect((await f.ack(command).catch(() => undefined))?.status).toBe(404);
    expect(f.peer.state).toBe("offline"); expect(currentSignature(f.owner.pid)).toBe((f.peer as any).ownerSignature);
    expect(receipts.map((r) => r.state)).toEqual(["needs_review"]);
    await f.resume(true); expect(f.peer.state).toBe("idle");
  } finally { await f.cleanup(); }
});


test("Pi roster detach aborts admitted tools before return and fences their approval callbacks", async () => {
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  let aborted = false, currentAfter = true;
  const f = await rosterPiFixture(async (_name, _args, _id, _session, signal, context) => {
    await new Promise<void>((resolve) => { signal!.addEventListener("abort", () => { aborted = true; resolve(); }, { once: true }); entered(); });
    currentAfter = context!.isCurrent();
    context!.onApproval({ source: "expired", answerEpoch: 0, eligibleExpiry: true });
    context!.onApproval({ source: "expired", answerEpoch: 0, eligibleExpiry: true });
    return "error: cancelled";
  });
  try {
    await f.post("/event", { type: "agent_start", generation: 1 });
    const tool = f.post("/tool", { name: "write", toolCallId: "pending-tool", sessionId: f.sessionId, generation: 1 });
    await started; await f.peer.detachForRoster();
    expect(aborted).toBe(true); await tool; expect(currentAfter).toBe(false); expect((f.peer as any).activeTools).toBe(0);
    expect((f.peer as any).approvalStopReason).toBe(""); expect((f.peer as any).tuiQueue).toEqual([]);
    expect(f.peer.state).toBe("offline"); await f.resume(true); expect(f.peer.state).toBe("idle");
  } finally { await f.cleanup(); }
});

test("Pi roster detach fences awaited model selection before native dispatch", async () => {
  const f = await rosterPiFixture();
  let entered!: () => void, release!: () => void;
  const selected = new Promise<void>((resolve) => { entered = resolve; });
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const receipts: any[] = []; f.peer.onDelivery = (receipt) => receipts.push(receipt);
  (f.peer as any).opts.selectModel = async () => { entered(); await blocked; return undefined; };
  try {
    const delivering = f.peer.deliver([newEnvelope("user", "not dispatched")], "selection");
    await selected; await f.peer.detachForRoster(); release();
    // The consuming HTTP bridge is a barrier after the awaited selection continuation.
    await f.post("/event", { type: "activity" });
    expect((f.peer as any).tuiQueue).toEqual([]); expect(f.peer.state).toBe("offline");
    await delivering;
    expect(receipts.map((r) => r.state)).toEqual(["failed_safe"]); expect(currentSignature(f.owner.pid)).toBe((f.peer as any).ownerSignature);
  } finally { release(); await f.cleanup(); }
});

test("Pi roster return snapshot cannot undo a concurrent native shutdown", async () => {
  const f = await rosterPiFixture();
  try {
    await f.peer.detachForRoster();
    const returning = f.peer.resumeFromRoster().catch((error: Error) => error);
    const command = await f.next();
    await f.post("/event", { type: "session_shutdown" });
    await f.ack(command, { sessionId: f.sessionId, sessionFile: f.sessionFile, idle: true });
    const result = await returning; expect(result).toBeInstanceOf(Error);
    expect((result as Error).message).toContain("could not verify");
    expect(f.peer.state).toBe("offline"); expect(f.peer.acceptingTools).toBe(false);
  } finally { await f.cleanup(); }
});

test("Pi roster detach bounds uncooperative tool settlement while retaining the verified native owner", async () => {
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const f = await rosterPiFixture(async () => { entered(); await blocked; return "late result"; });
  const originalTimeout = globalThis.setTimeout;
  let expire!: () => void;
  try {
    await f.post("/event", { type: "agent_start", generation: 1 });
    const tool = f.post("/tool", { name: "write", toolCallId: "uncooperative", sessionId: f.sessionId, generation: 1 });
    await started;
    globalThis.setTimeout = ((callback: (...args: any[]) => void, delay?: number, ...args: any[]) => {
      if (delay === 100) { expire = () => callback(...args); return originalTimeout(() => {}, 60_000); }
      return originalTimeout(callback, delay, ...args);
    }) as typeof setTimeout;
    const detached = f.peer.detachForRoster().catch((error: Error) => error);
    globalThis.setTimeout = originalTimeout;
    expect(typeof expire).toBe("function"); expire();
    expect((await detached as Error).message).toContain("did not settle after roster detach");
    expect(f.peer.state).toBe("offline"); expect(currentSignature(f.owner.pid)).toBe((f.peer as any).ownerSignature);
    expect(f.peer.tuiLaunch).toBe(f.launch); expect(f.peer.acceptingTools).toBe(false);
    release(); await tool; expect(f.peer.state).toBe("offline");
    await f.resume(true); expect(f.peer.state).toBe("idle");
  } finally { globalThis.setTimeout = originalTimeout; release(); await f.cleanup(); }
});

for (const namedSession of [false, true]) test(`Pi roster return preserves idle user shell generation after detached native activity (${namedSession ? "named session" : "shipped unnamed event"}) (#315)`, async () => {
  let calls = 0, userShell = false;
  const f = await rosterPiFixture(async (_name, _args, _id, _session, _signal, context) => { calls++; userShell = context!.userBash; return { text: "shell result", exitCode: 0 }; });
  const messages: string[] = []; f.peer.onMessage = text => messages.push(text);
  try {
    await f.peer.detachForRoster();
    await f.post("/event", { type: "agent_start", generation: 1, ...(namedSession ? { sessionId: f.sessionId } : {}) });
    expect((await f.post("/budget", { unit: "model_calls", generation: 1 })).status).toBe(409);
    await f.post("/event", { type: "agent_settled", generation: 1, text: "detached personal output", ...(namedSession ? { sessionId: f.sessionId } : {}) });
    expect(f.peer.state).toBe("offline"); expect(messages).toEqual([]);
    await f.resume(true);
    const admission = await f.post("/budget", { unit: "tool_calls", idleUserBash: true, generation: 1 });
    expect(admission.status).toBe(200);
    const budget = await admission.json() as any; expect(typeof budget.reservation).toBe("string");
    const tool = await f.post("/tool", { name: "bash", args: { command: "fixture shell" }, toolCallId: "returned-shell", purpose: "idle_user_bash", generation: 1, sessionId: f.sessionId, reservation: budget.reservation });
    expect(tool.status).toBe(200); expect(await tool.json()).toMatchObject({ text: "shell result", exitCode: 0, failed: false });
    expect(calls).toBe(1); expect(userShell).toBe(true); expect(messages).toEqual([]); expect(f.peer.state).toBe("idle");
  } finally { await f.cleanup(); }
});


for (const busyReturn of [false, true]) test(`Pi ${busyReturn ? "unowned busy return" : "detached owner"} retains only verified monotonic native generation (#315)`, async () => {
  const f = await rosterPiFixture();
  const messages: string[] = [], tokens: number[] = [], receipts: any[] = [];
  f.peer.onMessage = text => messages.push(text); f.peer.onDelivery = receipt => receipts.push(receipt);
  (f.peer as any).opts.onTokens = (count: number) => tokens.push(count);
  try {
    await f.peer.detachForRoster();
    if (busyReturn) await f.resume(false);
    await f.post("/event", { type: "agent_start", generation: 3, sessionId: f.sessionId });
    expect((f.peer as any).budgetGeneration).toBe(3);
    for (const event of [
      { generation: 100, sessionId: "wrong-session" }, { generation: 100, sessionId: null },
      { generation: 3.5 }, { generation: "4" }, { generation: Number.MAX_SAFE_INTEGER + 1 },
      { generation: -1 }, { generation: 2 }, { generation: 3 },
    ]) {
      await f.post("/event", { type: "agent_start", ...event });
      expect((f.peer as any).budgetGeneration).toBe(3);
    }
    await f.post("/event", { type: "tokens", id: "personal", tokens: 99 });
    await f.post("/event", { type: "activity" });
    await f.post("/event", { type: "agent_end", generation: 3, text: "personal output" });
    if (busyReturn) {
      for (const generation of [2, 3.5, "3", Number.MAX_SAFE_INTEGER + 1, null]) {
        await f.post("/event", { type: "agent_settled", generation }); expect(f.peer.state).toBe("busy");
      }
      await f.post("/event", { type: "agent_settled", generation: 3, sessionId: "wrong-session" }); expect(f.peer.state).toBe("busy");
    }
    expect(f.peer.state).toBe(busyReturn ? "busy" : "offline");
    expect(messages).toEqual([]); expect(tokens).toEqual([]); expect(receipts).toEqual([]);
    expect((f.peer as any).tuiQueue).toEqual([]); expect(f.budgetCalls()).toBe(0);
    expect((f.peer as any).timer).toBeUndefined();
    if (busyReturn) await f.post("/event", { type: "agent_settled", generation: 3 });
    else await f.resume(true);
    expect(f.peer.state).toBe("idle");
    const admission = await f.post("/budget", { unit: "tool_calls", idleUserBash: true, generation: 3 }); expect(admission.status).toBe(200);
  } finally { await f.cleanup(); }
});

test("a lost detached Pi owner cannot advance the remembered native generation (#315)", async () => {
  const f = await rosterPiFixture();
  try {
    await f.peer.detachForRoster();
    await f.post("/event", { type: "agent_start", generation: 1 }); expect((f.peer as any).budgetGeneration).toBe(1);
    f.owner.kill(); await f.owner.exited;
    await f.post("/event", { type: "agent_start", generation: 2, sessionId: f.sessionId });
    expect((f.peer as any).budgetGeneration).toBe(1); expect(f.peer.state).toBe("offline");
  } finally { await f.cleanup(); }
});


for (const busyReturn of [false, true]) test(`Pi personal activity invalidates cached ID-only empty resume (${busyReturn ? "unowned return" : "detached"}) (#315)`, async () => {
  const f = await rosterPiFixture();
  try {
    const capture = f.peer.captureResume();
    const snapshot = await f.next(); expect(snapshot.type).toBe("get_session_state");
    await f.ack(snapshot, { sessionId: f.sessionId, sessionFile: f.sessionFile, idle: true, empty: true });
    expect(await capture).toMatchObject({ sessionId: f.sessionId });
    expect(f.peer.pendingResume).toEqual({ sessionId: f.sessionId });
    await f.peer.detachForRoster();
    if (busyReturn) await f.resume(false);
    await f.post("/event", { type: "agent_start", generation: 1, sessionId: f.sessionId });
    if (busyReturn) await f.post("/event", { type: "agent_settled", generation: 1 });
    else await f.resume(true);
    expect(f.peer.state).toBe("idle");
    // With no persisted file or configured restoration target, personal activity revokes the cached shortcut.
    expect(f.peer.pendingResume).toEqual({ sessionId: undefined, sessionFile: undefined });
    const freshCapture = f.peer.captureResume().catch((error: Error) => error);
    const reread = await f.next(); expect(reread.type).toBe("get_session_state");
    await f.ack(reread, { sessionId: f.sessionId, sessionFile: f.sessionFile, idle: true, empty: true });
    const result = await freshCapture; expect(result).toBeInstanceOf(Error);
    expect((result as Error).message).toContain("session history is not persisted; refusing to recreate it");
  } finally { await f.cleanup(); }
});

test("Pi captures override before model preparation and clear restores the separate baseline", async () => {
  const stateDir = mkdtempSync(join(process.cwd(), ".pi-model-test-"));
  let desired: string | undefined = "dgx/runtime-a", gets = 0, first = true;
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; }), held = new Promise<void>(resolve => { release = resolve; });
  const applied: (string | undefined)[] = [];
  const peer: PiPeer = new PiPeer("pi", { cwd: process.cwd(), stateDir, mode: "headless", backend: "dgx", model: "dgx/coding",
    cmd: [process.execPath, join(import.meta.dir, "fakes/pi-rpc.ts")],
    relay: { url: "http://127.0.0.1:9/v1", token: "relay-token", models: [{ id: "dgx/coding" }, { id: "dgx/runtime-a" }, { id: "dgx/runtime-b" }] },
    tools: [], executeTool: async () => "ok",
    getModelOverride: () => { gets++; const model = desired; return { model, applied: () => { applied.push(model); } }; },
    selectModel: async () => { if (first) { first = false; enter(); await held; } return peer.getBaselineRequestedModel(); },
  });
  const settle = async () => {
    const launch = peer.tuiLaunch!;
    await fetch(`${launch.env.AGENTHUB_PI_BRIDGE_URL}/event`, { method: "POST", headers: { authorization: `Bearer ${launch.env.AGENTHUB_PI_BRIDGE_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ type: "agent_settled" }) });
    for (let i = 0; i < 200 && peer.state !== "idle"; i++) await Bun.sleep(5);
    expect(peer.state).toBe("idle");
  };
  try {
    await peer.start(); expect(gets).toBe(0);
    const delivery = peer.deliver([newEnvelope("user", "first")]);
    await entered; desired = "dgx/runtime-b"; expect(applied).toEqual([]); release(); await delivery;
    expect(peer.getRequestedModel()).toBe("dgx/runtime-a"); expect(peer.getBaselineRequestedModel()).toBe("dgx/coding");
    await settle();
    await peer.deliver([newEnvelope("user", "second")]); expect(peer.getRequestedModel()).toBe("dgx/runtime-b"); await settle();
    desired = undefined;
    await peer.deliver([newEnvelope("user", "clear")]); expect(peer.getRequestedModel()).toBe("dgx/coding"); await settle();
    expect(gets).toBe(3); expect(applied).toEqual(["dgx/runtime-a", "dgx/runtime-b", undefined]);
  } finally { release(); await peer.stop(); rmSync(stateDir, { recursive: true, force: true }); }
}, 20_000);

test("Pi model ACK invalidated by roster change is not reported applied before the outer guard", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "pi-late-model-")), owner = Bun.spawn(["sleep", "60"]);
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; }), held = new Promise<void>(resolve => { release = resolve; });
  let applied = 0;
  const receipts: { state: string; reason?: string }[] = [];
  const peer = new PiPeer("pi", { cwd: process.cwd(), stateDir, mode: "tui", backend: "dgx", stopGraceMs: 100,
    relay: { url: "http://127.0.0.1:9/v1", token: "t", models: [{ id: "dgx/baseline" }] }, tools: [], executeTool: async () => "ok",
    getModelOverride: () => ({ model: undefined, applied: () => { applied++; } }), selectModel: async () => "dgx/baseline" });
  peer.onDelivery = receipt => { receipts.push(receipt); };
  let delivery: Promise<unknown> | undefined;
  let post: ((route: string, body: unknown) => Promise<Response>) | undefined;
  try {
    await peer.start();
    const launch = peer.tuiLaunch!, url = launch.env.AGENTHUB_PI_BRIDGE_URL!;
    const headers = { authorization: `Bearer ${launch.env.AGENTHUB_PI_BRIDGE_TOKEN}`, "content-type": "application/json" };
    post = (route, body) => fetch(`${url}${route}`, { method: "POST", headers, body: JSON.stringify(body) });
    expect((await post("/event", { type: "session_start", ownerToken: launch.env.AGENTHUB_PI_OWNER_TOKEN, pid: owner.pid,
      signature: currentSignature(owner.pid), sessionId: "late-model-session", sessionFile: join(stateDir, "personal.jsonl"), fencedPrompt: true })).ok).toBe(true);
    const setModel = peer.setRequestedModel.bind(peer);
    // Keep real protocol/owner verification; hold only the outer method's return after its native ACK.
    peer.setRequestedModel = async model => { await setModel(model); enter(); await held; };
    delivery = peer.deliver([newEnvelope("user", "withdraw before prompt")], "late-model").then(() => undefined, error => error);
    const command = (await (await fetch(`${url}/commands`, { headers })).json() as any).command;
    expect(command.type).toBe("set_model");
    expect((await post("/ack", { id: command.id, ok: true })).ok).toBe(true);
    await entered; expect(peer.getRequestedModel()).toBe("dgx/baseline");
    await peer.detachForRoster(); release(); await delivery;
    expect(applied).toBe(0); expect(peer.state).toBe("offline");
    expect(receipts).toContainEqual(expect.objectContaining({ state: "failed_safe", reason: "Pi withdrawn before native dispatch" }));
  } finally {
    release();
    try {
      owner.kill(); await owner.exited;
      if (post) await post("/event", { type: "session_shutdown" }).catch(() => undefined);
    } finally {
      try { await peer.stop(); }
      finally { await delivery; rmSync(stateDir, { recursive: true, force: true }); }
    }
  }
}, 20_000);

for (const accepted of [false, true]) test(`Pi ${accepted ? "acknowledges the runtime model only after prompt acceptance" : "does not acknowledge the runtime model after prompt rejection"}`, async () => {
  const f = await rosterPiFixture();
  let desired: string | undefined = "dgx/runtime";
  const applied: (string | undefined)[] = [], receipts: { state: string; reason?: string }[] = [];
  const options = (f.peer as unknown as { opts: PiOptions }).opts;
  options.getModelOverride = () => { const model = desired; return { model, applied: () => { applied.push(model); } }; };
  f.peer.onDelivery = receipt => { receipts.push(receipt); };
  let delivery: Promise<unknown> | undefined;
  try {
    delivery = f.peer.deliver([newEnvelope("user", "fixture runtime model turn")], "model-prompt").then(() => undefined, error => error);
    const model = await f.next(); expect(model.type).toBe("set_model"); expect(model.modelId).toBe("dgx/runtime"); expect(applied).toEqual([]);
    expect((await f.ack(model)).ok).toBe(true);
    const prompt = await f.next(); expect(prompt.type).toBe("prompt"); expect(applied).toEqual([]);
    if (accepted) expect((await f.ack(prompt)).ok).toBe(true);
    else expect((await f.post("/ack", { id: prompt.id, ok: false, refusal: { kind: "prompt_not_started", promptId: prompt.id, sessionId: f.sessionId, generation: prompt.generation } })).ok).toBe(true);
    expect(await delivery).toBeUndefined();
    expect(applied).toEqual(accepted ? ["dgx/runtime"] : []);
    if (accepted) {
      expect(receipts).toContainEqual(expect.objectContaining({ state: "accepted" }));
      expect((await f.post("/event", { type: "agent_start", generation: 1 })).ok).toBe(true);
      expect((await f.post("/event", { type: "agent_settled", generation: 1 })).ok).toBe(true); expect(f.peer.state).toBe("idle");
      desired = undefined;
      await expect(f.peer.deliver([newEnvelope("user", "fixture clear without baseline")], "model-clear")).rejects.toThrow("ahub restart pi");
      expect(applied).toEqual(["dgx/runtime"]);
    } else {
      expect(f.peer.state).toBe("offline"); expect(receipts).toContainEqual(expect.objectContaining({ state: "failed_safe" }));
    }
  } finally { await f.cleanup(); await delivery; }
}, 20_000);


test("#1972 Pi admissions count across turns without context readings", async () => {
  const stateDir = mkdtempSync(join(process.cwd(), ".pi-rotation-"));
  const peer = new PiPeer("pi", {
    cwd: process.cwd(), stateDir, mode: "headless", backend: "dgx",
    cmd: [process.execPath, join(import.meta.dir, "fakes/pi-rpc.ts")],
    relay: { url: "http://127.0.0.1:9/v1", token: "t", models: [] },
    tools: [], executeTool: async () => "ok",
  });
  const policy = new RotationPolicy(() => parseRotate({ mode: "shadow", after_calls: 2 }));
  try {
    await peer.start();
    const { env } = peer.tuiLaunch!;
    const post = (path: string, body: unknown) => fetch(`${env.AGENTHUB_PI_BRIDGE_URL}${path}`, {
      method: "POST", headers: { authorization: `Bearer ${env.AGENTHUB_PI_BRIDGE_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const session = peer.recoveryMetadata().sessionId;
    if (typeof session !== "string") throw new Error("Pi native session is unavailable");
    const evaluate = () => policy.evaluate("pi", {
      session, tokens: null, calls: peer.rotationModelCalls,
      ...peer.rotationQuiescence, pendingDeliveries: 0, personAttached: false, checkpointRefused: false,
    }, "after_calls");
    for (const generation of [1, 2]) {
      await post("/event", { type: "agent_start", generation });
      expect((await post("/budget", { unit: "model_calls", generation })).status).toBe(200);
      await post("/event", { type: "agent_settled", generation });
      expect(peer.rotationModelCalls).toBe(generation);
      expect(evaluate().action).toBe(generation === 1 ? "none" : "shadow");
    }
    expect(evaluate().reason).toBe("already_logged");
  } finally {
    await peer.stop();
    rmSync(stateDir, { recursive: true, force: true });
  }
});
