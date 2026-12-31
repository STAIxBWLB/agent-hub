import { PiToolReceipts } from "../src/pi/tool-receipts.ts";
import { taskOpPart1 } from "../src/hub/control/task-ops.ts";
import type { DaemonScope } from "../src/hub/control/scope.ts";
import { statusAttention } from "../src/cli/output.ts";
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { Board } from "../src/hub/board.ts";
import { AssignmentUndeliveredError, Tasks } from "../src/hub/tasks.ts";
import { mkdtempSync, writeFileSync, existsSync, readFileSync, mkdirSync, realpathSync, renameSync, rmSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ControlClient } from "../src/hub/control-client.ts";
import { PiPeer } from "../src/adapters/pi.ts";
import { processSignature as ownerSignature } from "../src/pi/process-signature.ts";
import { MAX_HOP, newEnvelope } from "../src/hub/envelope.ts";
import type { CheckRequest, RunReceipt } from "../src/hub/check-runner.ts";
import { randomUUID } from "node:crypto";
import { hubGitSync } from "../src/hub/git.ts";
import { DEFAULT_CONFIG, startDaemon, type DaemonOptions } from "../src/hub/daemon.ts";
import { PI_CEILING_KIND, PI_CEILING_UNIT } from "../src/pi/ceiling.ts";
import { piFailureText } from "../src/hub/pi-failure.ts";
import { PreEffectToolRefusal } from "../src/hub/tool-refusal.ts";
import { untilThrowTries500Sleep10P1 as until } from "./helpers/until.ts";

// Emulated native peers probe no real account; isolated runner availability remains real and disabled.
const fakeSpecTools = () => ({
  specAvailable: async () => ({ available: true }),
  fetchSpec: async () => { throw new Error("unexpected spec fetch in native Pi fixture"); },
});

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

function fakePi(dir: string): string {
  const file = join(dir, "fake-pi.ts");
  writeFileSync(file, `import { createInterface } from "node:readline";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
if (process.argv.includes("--version")) { console.log("1.4.0"); process.exit(0); }
const dir = process.argv[process.argv.indexOf("--session-dir") + 1];
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, "model-descriptors.json"), process.env.AGENTHUB_PI_MODELS ?? "[]");
const resumed = process.argv.indexOf("--session");
const sessionFile = resumed < 0 ? join(dir, "pi-session.jsonl") : process.argv[resumed + 1];
const sessionId = resumed < 0 ? "pi-session-1" : JSON.parse(readFileSync(sessionFile, "utf8").split("\\n")[0]).id;
if (resumed < 0) writeFileSync(sessionFile, JSON.stringify({ type: "session", id: sessionId, cwd: process.cwd() }) + "\\n");
const out = (m: unknown) => process.stdout.write(JSON.stringify(m) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => { const m = JSON.parse(line); if (m.type === "get_state") out({ id: m.id, success: true, data: { sessionId, sessionFile } }); else if (m.type === "prompt" || m.type === "set_model") out({ id: m.id, success: true }); });
`);
  return file;
}

function startupExitPi(code = 0): string {
  const dir = mkdtempSync(join(tmpdir(), "ahub-pi-startup-exit-")), file = join(dir, "pi.ts");
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(file, `if (process.argv.includes("--version")) { console.log("1.4.0"); process.exit(0); }\nprocess.exit(${code});\n`);
  return file;
}

function requireFakePiCommand(config: typeof DEFAULT_CONFIG): void {
  const [tool, script] = config.pi.cmd ?? [];
  if (config.pi.enabled && (tool !== process.execPath || !script || script.startsWith("-"))) {
    throw new Error("enabled Pi daemon fixtures must use a versioned fake script command");
  }
}

async function hub(config = DEFAULT_CONFIG, unattended = false, extra: { stateDir?: string; repo?: string; commit?: boolean; boundedTools?: DaemonOptions["boundedTools"]; permissionTimeoutMs?: number } = {}) {
  requireFakePiCommand(config);
  const stateDir = extra.stateDir ?? mkdtempSync(join(tmpdir(), "agenthub-pi-daemon-"));
  // #1129: write-class work for Pi needs the hub's task worktree, so a test that accepts such work as Pi needs a repository with a first commit (`commit: true`).
  if (extra.repo || extra.commit) {
    const steps = [["init", "-q"], ...(extra.repo ? [["remote", "add", "origin", `https://github.com/${extra.repo}.git`]] : []), ...(extra.commit ? [["-c", "user.name=f", "-c", "user.email=f@f.invalid", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "base"]] : [])];
    for (const args of steps) {
      if (hubGitSync(["-C", stateDir, ...args], { encoding: "utf8" }).status) throw new Error("fixture git failed");
    }
  }
  const daemon = await startDaemon({ boundedTools: extra.boundedTools ?? fakeSpecTools(), cwd: stateDir, permissionTimeoutMs: extra.permissionTimeoutMs ?? 20, unattended, projectId: "pi-project", instanceId: `pi-instance-${Math.random()}`, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0, config: { ...config, memory: { ...config.memory, enabled: false } } });
  cleanup.push(() => daemon.stop());
  const console_ = await ControlClient.connect(stateDir, { role: "console" });
  cleanup.push(() => console_.close());
  return { stateDir, daemon, console_ };
}

function processSignature(pid: number): string {
  const signature = ownerSignature(pid);
  if (!signature) throw new Error("test owner process is not visible");
  return signature;
}

test("Pi is disabled by default and its peer identity remains reserved", async () => {
  const { stateDir, console_ } = await hub();
  expect((await console_.request({ t: "start", peer: "pi", args: { mode: "headless" } })).error).toContain("disabled");
  await expect(ControlClient.connect(stateDir, { role: "peer", peer: "pi" }, 200)).rejects.toThrow();
});

test("enabled Pi starts headless, duplicate start is idempotent, and handover preserves the saved session", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agenthub-pi-fake-"));
  const config = { ...DEFAULT_CONFIG, pi: { ...DEFAULT_CONFIG.pi, enabled: true, cmd: [process.execPath, fakePi(dir)] } };
  const { stateDir, daemon, console_ } = await hub(config);
  const first = await console_.request({ t: "start", peer: "pi", args: { mode: "headless", backend: "dgx" } });
  expect(first.ok).toBe(true);
  for (let i = 0; i < 100 && daemon.bus.stateOf("pi") !== "idle"; i++) await Bun.sleep(10);
  expect(daemon.bus.stateOf("pi")).toBe("idle");
  const models = JSON.parse(readFileSync(join(stateDir, "pi-sessions", "model-descriptors.json"), "utf8"));
  expect(models.find((model: { id: string }) => model.id === "mlx/fast")).toMatchObject({ contextWindow: 8192, maxTokens: 2048 });
  expect((await console_.request({ t: "start", peer: "pi", args: { mode: "headless" } })).already).toBe(true);
  const originalSession = daemon.bus.peers.get("pi")!.recoveryMetadata!().sessionId;
  // Handover must not flash `offline` into the status snapshot between adapters (issue #42): the console
  // sees only the replacement's transition to `idle`.
  const states: string[] = [];
  daemon.bus.tap((e) => { if (e.t === "state") states.push(e.state); });
  expect((await console_.request({ t: "start", peer: "pi", args: { mode: "headless", backend: "mlx" } })).ok).toBe(true);
  for (let i = 0; i < 100 && daemon.bus.stateOf("pi") !== "idle"; i++) await Bun.sleep(10);
  expect(daemon.bus.peers.get("pi")!.recoveryMetadata!().sessionId).toBe(originalSession);
  expect((daemon.bus.peers.get("pi")!.recoveryMetadata!().launch as any).backend).toBe("mlx");
  expect(states).toEqual(["idle"]);
  const tui = await console_.request({ t: "start", peer: "pi", args: { mode: "tui", backend: "dgx" } });
  if (!tui.ok) throw new Error(String(tui.error));
  expect(tui.ok).toBe(true);
  expect(tui.launch?.args).toContain("--session");
  const exits = readFileSync(join(stateDir, "hub.log"), "utf8").split("\n").filter((line) => line.includes("Pi exited"));
  expect(exits).toHaveLength(2);
  expect(exits.every((line) => line.includes("stopped for a new Pi owner; inspect ahub status for the replacement"))).toBe(true);
  expect(exits.some((line) => line.includes("owner teardown; inspect"))).toBe(false);
});

// issue #42, other half: the handover hides the replaced adapter's `offline` from the console. If the
// replacement never arrives, the hook has to go back on, or status keeps reporting a dead peer as idle.
test("a handover that never reaches a replacement reports the stopped adapter as offline", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agenthub-pi-nohandover-"));
  const config = { ...DEFAULT_CONFIG, pi: { ...DEFAULT_CONFIG.pi, enabled: true, cmd: [process.execPath, fakePi(dir)] } };
  const { daemon, console_ } = await hub(config);
  expect((await console_.request({ t: "start", peer: "pi", args: { mode: "headless", backend: "dgx" } })).ok).toBe(true);
  for (let i = 0; i < 100 && daemon.bus.stateOf("pi") !== "idle"; i++) await Bun.sleep(10);
  const states: string[] = [];
  daemon.bus.tap((e) => { if (e.t === "state") states.push(e.state); });
  config.pi.enabled = false; // the daemon shares this object: the replacement is refused after the stop
  const res = await console_.request({ t: "start", peer: "pi", args: { mode: "tui", backend: "mlx" } });
  expect(res.ok).toBe(false);
  expect(daemon.bus.stateOf("pi")).toBe("offline");
  expect(states).toEqual(["offline"]);
});

test("Pi tools use hub path guards and approval expiry, with persisted call receipts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agenthub-pi-permit-"));
  const config = { ...DEFAULT_CONFIG, pi: { ...DEFAULT_CONFIG.pi, enabled: true, cmd: [process.execPath, fakePi(dir)] } };
  const { stateDir, daemon, console_ } = await hub(config);
  expect((await console_.request({ t: "start", peer: "pi", args: { mode: "headless" } })).ok).toBe(true);
  writeFileSync(join(stateDir, "sample.txt"), "managed read");
  writeFileSync(join(stateDir, ".env"), "SECRET_MARKER");
  const launch = (daemon.bus.peers.get("pi") as any).tuiLaunch;
  const call = async (name: string, args: unknown, toolCallId: string) => (await fetch(`${launch.env.AGENTHUB_PI_BRIDGE_URL}/tool`, {
    method: "POST", headers: { authorization: `Bearer ${launch.env.AGENTHUB_PI_BRIDGE_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ name, args, toolCallId, sessionId: daemon.bus.peers.get("pi")!.recoveryMetadata!().sessionId, generation: 0 }),
  })).json() as Promise<{text: string}>;
  expect((await call("read", { path: "sample.txt" }, "read1")).text).toContain("managed read");
  const blocked = await call("read", { path: ".env" }, "read2");
  expect(blocked.text).toContain("denylist");
  expect(blocked.text).not.toContain("SECRET_MARKER");
  expect((await call("write", { path: "output.txt", content: "denied" }, "write1")).text).toContain("approval expired");
  expect(existsSync(join(stateDir, "output.txt"))).toBe(false);
  expect((await call("write", { path: "different.txt", content: "denied" }, "write1")).text).toContain("different arguments");
});

test("Pi's 'always' answer allows later calls of that tool until Pi restarts, and the dashboard cannot give it (#209)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agenthub-pi-always-"));
  const stateDir = mkdtempSync(join(tmpdir(), "agenthub-pi-daemon-"));
  const config = { ...DEFAULT_CONFIG, pi: { ...DEFAULT_CONFIG.pi, enabled: true, cmd: [process.execPath, fakePi(dir)] }, memory: { ...DEFAULT_CONFIG.memory, enabled: false } };
  const daemon = await startDaemon({ boundedTools: fakeSpecTools(), cwd: stateDir, permissionTimeoutMs: 10_000, projectId: "pi-project", instanceId: `pi-instance-${Math.random()}`, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0, config });
  cleanup.push(() => daemon.stop());
  const console_ = await ControlClient.connect(stateDir, { role: "console" });
  cleanup.push(() => console_.close());
  const asks: any[] = [];
  console_.onPush = (m) => { if (m.t === "permission") asks.push(m); };
  console_.send({ t: "tail" });
  const asked = async (n: number) => { for (let i = 0; i < 300 && asks.length < n; i++) await Bun.sleep(10); expect(asks.length).toBe(n); return asks[n - 1]; };
  const start = async (model: string) => {
    expect((await console_.request({ t: "start", peer: "pi", args: { mode: "headless", model } })).ok).toBe(true);
    for (let i = 0; i < 100 && daemon.bus.stateOf("pi") !== "idle"; i++) await Bun.sleep(10);
    const launch = (daemon.bus.peers.get("pi") as any).tuiLaunch;
    return async (name: string, args: unknown, toolCallId: string) => ((await (await fetch(`${launch.env.AGENTHUB_PI_BRIDGE_URL}/tool`, {
      method: "POST", headers: { authorization: `Bearer ${launch.env.AGENTHUB_PI_BRIDGE_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ name, args, toolCallId, sessionId: daemon.bus.peers.get("pi")!.recoveryMetadata!().sessionId, generation: 0 }),
    })).json()) as { text: string }).text;
  };
  let call = await start("dgx/fast");

  const first = call("write", { path: "one.txt", content: "one" }, "w1");
  const ask = await asked(1);
  expect(ask.options.map((o: any) => [o.optionId, o.kind])).toEqual([["allow", "allow_once"], ["always", "allow_always"], ["deny", "reject_once"]]);
  expect(ask.options[1].name).toBe("Always allow write until Pi restarts");
  const opened = await console_.request({ t: "ui" });
  const url = new URL(opened.url);
  const headers: Record<string, string> = { origin: url.origin, "content-type": "application/json" };
  const session = await fetch(`${url.origin}/session`, { method: "POST", headers, body: JSON.stringify({ ticket: url.hash.slice(1) }) });
  headers.cookie = session.headers.get("set-cookie")!.split(";")[0]!;
  const ui = await (await fetch(`${url.origin}/action`, { method: "POST", headers, body: JSON.stringify({ action: "permit", id: ask.id, option: "always" }) })).json() as any;
  expect(ui.ok).toBe(false);
  expect((await console_.request({ t: "permit", id: ask.id, option: "always", surface: "console" })).ok).toBe(true);
  expect(await first).toBe("wrote one.txt");

  expect(await call("write", { path: "two.txt", content: "two" }, "w2")).toBe("wrote two.txt");
  expect(asks.length).toBe(1);
  const log = readFileSync(join(stateDir, "hub.log"), "utf8");
  expect(log).toContain("permission auto-allowed for pi: write (granted until Pi restarts)");
  expect(log).not.toContain("two.txt");
  const edit = call("edit", { path: "two.txt", old: "two", new: "2" }, "e1");
  expect((await asked(2)).options[1].name).toBe("Always allow edit until Pi restarts");
  expect((await console_.request({ t: "permit", id: asks[1].id, surface: "console" })).ok).toBe(true);
  expect(await edit).toContain("did not approve");

  call = await start("dgx/coding");
  const again = call("write", { path: "three.txt", content: "three" }, "w3");
  await asked(3);
  expect((await console_.request({ t: "permit", id: asks[2].id, surface: "console" })).ok).toBe(true);
  expect(await again).toContain("did not approve");
  expect(existsSync(join(stateDir, "three.txt"))).toBe(false);
});

test.skipIf(process.platform !== "darwin")("idle Pi user_bash keeps the managed route without opt-in budgets and charges only run scope when enabled", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agenthub-pi-user-bash-"));
  const config = { ...DEFAULT_CONFIG, pi: { ...DEFAULT_CONFIG.pi, enabled: true, cmd: [process.execPath, fakePi(dir)] } };
  const { stateDir, daemon, console_ } = await hub(config, true);
  expect((await console_.request({ t: "start", peer: "pi", args: { mode: "tui" } })).ok).toBe(true);

  const peer = daemon.bus.peers.get("pi") as any;
  const launch = peer.tuiLaunch;
  const owner = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], { stdout: "ignore", stderr: "ignore" });
  cleanup.push(async () => { if (owner.exitCode === null) owner.kill(); await owner.exited; });
  const sessionDir = join(stateDir, "pi-sessions"); mkdirSync(sessionDir, { recursive: true });
  const sessionFile = join(sessionDir, "idle-budget.jsonl");
  writeFileSync(sessionFile, JSON.stringify({ type: "session", id: "idle-budget", cwd: stateDir }) + "\n");
  const metadata = { sessionId: "idle-budget", sessionFile };
  const base = launch.env.AGENTHUB_PI_BRIDGE_URL;
  const headers = { authorization: `Bearer ${launch.env.AGENTHUB_PI_BRIDGE_TOKEN}`, "content-type": "application/json" };
  const generation = 0;
  const session = await fetch(`${base}/event`, { method: "POST", headers, body: JSON.stringify({ type: "session_start", ownerToken: launch.env.AGENTHUB_PI_OWNER_TOKEN, pid: owner.pid, signature: processSignature(owner.pid), sessionId: metadata.sessionId, sessionFile: metadata.sessionFile }) });
  expect(session.status).toBe(200);
  const budget = async () => fetch(`${base}/budget`, { method: "POST", headers, body: JSON.stringify({ unit: "tool_calls", idleUserBash: true, generation }) });
  const tool = async (name: string, reservation: string) => fetch(`${base}/tool`, { method: "POST", headers, body: JSON.stringify({ name: "bash", purpose: "idle_user_bash", sessionId: metadata.sessionId, generation, reservation, toolCallId: `user-bash-${name}`, args: { command: `printf managed > ${name}`, cwd: stateDir } }) });

  const unconfigured = await budget();
  expect(unconfigured.status).toBe(200);
  const unconfiguredResult = await unconfigured.json() as any;
  expect(unconfiguredResult).toMatchObject({ decisions: [] });
  expect(await (await tool("legacy.txt", unconfiguredResult.reservation)).json()).toMatchObject({ text: expect.stringContaining("(exit 0)") });
  expect(readFileSync(join(stateDir, "legacy.txt"), "utf8")).toBe("managed");

  expect((await console_.request({ t: "execution_budget", op: "configure", config: { id: "run:pi-shell", kind: "run", peers: ["pi"], limits: { tool_calls: 1 } } })).ok).toBe(true);
  const budgeted = await (await budget()).json() as any;
  expect(budgeted.decisions).toMatchObject([{ allowed: true, unit: "tool_calls", used: 1, remaining: 0 }]);
  expect(await (await tool("budgeted.txt", budgeted.reservation)).json()).toMatchObject({ text: expect.stringContaining("(exit 0)") });
  const exhausted = await budget();
  expect(exhausted.status).toBe(200);
  expect(((await exhausted.json()) as any).decisions).toMatchObject([{ allowed: false, reason: "exhausted", used: 1, remaining: 0 }]);
  const staleTool = await tool("must-not-exist.txt", "missing-reservation");
  expect(staleTool.status).toBe(409);
  expect(existsSync(join(stateDir, "must-not-exist.txt"))).toBe(false);
}, 30_000);

test("an unattached Pi TUI launch can be replaced without restarting the hub", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agenthub-pi-pending-"));
  const config = { ...DEFAULT_CONFIG, pi: { ...DEFAULT_CONFIG.pi, enabled: true, cmd: [process.execPath, fakePi(dir)] } };
  const { console_ } = await hub(config);
  const first = await console_.request({ t: "start", peer: "pi", args: { mode: "tui" } });
  expect(first.ok).toBe(true);
  const second = await console_.request({ t: "start", peer: "pi", args: { mode: "tui" } });
  expect(second.ok).toBe(true);
  expect(second.launch.env.AGENTHUB_PI_BRIDGE_TOKEN).not.toBe(first.launch.env.AGENTHUB_PI_BRIDGE_TOKEN);
  const staleStatus = await fetch(`${first.launch.env.AGENTHUB_PI_BRIDGE_URL}/event`, { method: "POST", headers: { authorization: `Bearer ${first.launch.env.AGENTHUB_PI_BRIDGE_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ type: "agent_start" }), signal: AbortSignal.timeout(1000) }).then((r) => r.status).catch(() => 0);
  expect(staleStatus).not.toBe(200);
  expect((await console_.request({ t: "start", peer: "pi", args: { mode: "headless" } })).ok).toBe(true);
});

test("empty Pi mode handover and pending-launch retry retain the source identity", async () => {
  const config = { ...DEFAULT_CONFIG, pi: { ...DEFAULT_CONFIG.pi, enabled: true, cmd: [process.execPath, join(import.meta.dir, "fakes/pi-rpc.ts"), "--empty-session"] } };
  const { daemon, console_ } = await hub(config);
  expect((await console_.request({ t: "start", peer: "pi", args: { mode: "headless" } })).ok).toBe(true);
  const id = daemon.bus.peers.get("pi")!.recoveryMetadata!().sessionId;
  const inspected = await console_.request({ t: "recovery", op: "inspect", expectedInstanceId: (await console_.request({ t: "status" })).status.instanceId });
  expect(inspected.ok).toBe(true);
  expect(inspected.recovery.peers.pi.launch.sessionFile).toBeUndefined();
  const tui = await console_.request({ t: "start", peer: "pi", args: { mode: "tui" } });
  expect(tui.ok).toBe(true);
  expect(tui.launch.args).toContain("--session-id");
  expect(tui.launch.args).toContain(id);
  expect(tui.launch.args).not.toContain("--session");
  const retried = await console_.request({ t: "start", peer: "pi", args: { mode: "headless" } });
  expect(retried.ok).toBe(true);
  expect(daemon.bus.peers.get("pi")!.recoveryMetadata!().sessionId).toBe(id);
});

test("a stopped Pi owner can hand its persisted history to a different mode", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agenthub-pi-stopped-"));
  const config = { ...DEFAULT_CONFIG, pi: { ...DEFAULT_CONFIG.pi, enabled: true, cmd: [process.execPath, fakePi(dir)] } };
  const { daemon, console_ } = await hub(config);
  expect((await console_.request({ t: "start", peer: "pi", args: { mode: "headless" } })).ok).toBe(true);
  const peer = daemon.bus.peers.get("pi")!;
  const saved = peer.recoveryMetadata!();
  await peer.stop();
  const resumed = await console_.request({ t: "start", peer: "pi", args: { mode: "tui" } });
  expect(resumed.ok).toBe(true);
  expect(resumed.launch.args).toContain("--session");
  expect(resumed.launch.args).toContain(saved.sessionFile);
});

// issue #66: after a crash, pi.auto_start brings Pi back on its recorded session, or on a fresh one.
/** #269: Pi's start mode is its TUI unless set: a hub that auto-starts a headless Pi says so, as these fixtures do. */
const HEADLESS_PI = { pi: { start_mode: "headless" as const } };
async function crashedHub(piConfig: Partial<typeof DEFAULT_CONFIG.pi>, session: (stateDir: string) => string | undefined, recovery = DEFAULT_CONFIG.recovery, launch: Record<string, unknown> = { mode: "headless", backend: "dgx" }, extra: unknown[] = [], peers: typeof DEFAULT_CONFIG.peers = {}) {
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "agenthub-pi-crash-")));
  mkdirSync(join(stateDir, "pi-sessions"), { recursive: true });
  const sessionFile = session(stateDir);
  // What a run that died left behind: a session record of another instance, with Pi on that session file.
  writeFileSync(join(stateDir, "sessions.json"), JSON.stringify({ instanceId: "crashed", at: Date.now(), peers: [...extra, { peer: "pi", meta: { launch: { kind: "pi", ...launch }, ...(sessionFile ? { sessionFile } : {}) } }] }));
  const config = { ...DEFAULT_CONFIG, recovery, peers, pi: { ...DEFAULT_CONFIG.pi, enabled: true, cmd: [process.execPath, join(import.meta.dir, "fakes/pi-rpc.ts")], ...piConfig }, memory: { ...DEFAULT_CONFIG.memory, enabled: false } };
  requireFakePiCommand(config);
  const daemon = await startDaemon({ boundedTools: fakeSpecTools(), cwd: stateDir, permissionTimeoutMs: 20, projectId: "pi-project", instanceId: `pi-instance-${Math.random()}`, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0, config });
  cleanup.push(() => daemon.stop());
  const console_ = await ControlClient.connect(stateDir, { role: "console" });
  cleanup.push(() => console_.close());
  const crash = async () => ((await console_.request({ t: "status" })).status.crash ?? []) as string[];
  return { daemon, crash };
}
const recorded = (stateDir: string) => {
  const file = join(stateDir, "pi-sessions", "recorded.jsonl");
  writeFileSync(file, JSON.stringify({ type: "session", id: "recorded-1", cwd: stateDir }) + "\n");
  return file;
};

test("after a crash, pi.auto_start resumes Pi on its recorded session, also with auto-resume off", async () => {
  const { daemon, crash } = await crashedHub({ auto_start: true }, recorded);
  for (let i = 0; i < 200 && daemon.bus.stateOf("pi") !== "idle"; i++) await Bun.sleep(10);
  expect(daemon.bus.peers.get("pi")!.recoveryMetadata!().sessionId).toBe("recorded-1");
  expect((await crash()).some((l) => l.startsWith("pi resumed (pi.auto_start): pi: its session file can be resumed"))).toBe(true);
});

test("after a crash, a Pi resume that fails falls back to a fresh session under pi.auto_start, and the report says so", async () => {
  const { daemon, crash } = await crashedHub({ auto_start: true }, (dir) => join(dir, "pi-sessions", "gone.jsonl"), { auto_resume_after_crash: true });
  for (let i = 0; i < 200 && !(await crash()).some((l) => l.startsWith("pi.auto_start")); i++) await Bun.sleep(10);
  expect(daemon.bus.stateOf("pi")).toBe("idle");
  expect(daemon.bus.peers.get("pi")!.recoveryMetadata!().sessionId).toBe("fake-session");
  const report = await crash();
  expect(report.some((l) => l.startsWith("pi not resumed ("))).toBe(true);
  expect(report).toContain("pi.auto_start started a fresh session");
});

test("after a crash, with pi.auto_start off, a recorded Pi is reported and not started (auto-resume off)", async () => {
  const { daemon, crash } = await crashedHub({ auto_start: false }, recorded);
  for (let i = 0; i < 100 && !(await crash()).length; i++) await Bun.sleep(10);
  await Bun.sleep(100);
  expect(daemon.bus.peers.has("pi")).toBe(false);
  expect((await crash()).some((l) => l.includes("(recovery.auto_resume_after_crash is off)"))).toBe(true);
});

test("after a crash, a terminal Pi is reported with its command and never replaced by a headless one while its start mode is tui (#269)", async () => {
  const { daemon, crash } = await crashedHub({ auto_start: true }, recorded, DEFAULT_CONFIG.recovery, { mode: "tui", backend: "dgx", model: "dgx/fast" });
  for (let i = 0; i < 200 && !(await crash()).some((l) => l.startsWith("pi.auto_start")); i++) await Bun.sleep(10);
  const report = await crash();
  expect(report.some((l) => l.startsWith("pi: it ran in a terminal; start it again with ahub pi --mode tui --session-file "))).toBe(true);
  expect(report).toContain("pi.auto_start starts no headless Pi in place of a terminal one: run the command above, or set peers.pi.start_mode to headless");
  expect(report.some((l) => l.startsWith("pi.auto_start started a fresh session"))).toBe(false);
  await Bun.sleep(50);
  expect(daemon.bus.stateOf("pi")).toBe("offline");
  // The same when the terminal Pi had recorded no session file: it is still a terminal Pi.
  const bare = await crashedHub({ auto_start: true }, () => undefined, DEFAULT_CONFIG.recovery, { mode: "tui", backend: "dgx" });
  for (let i = 0; i < 200 && !(await bare.crash()).some((l) => l.startsWith("pi.auto_start")); i++) await Bun.sleep(10);
  const bareReport = await bare.crash();
  expect(bareReport).toContain("pi.auto_start starts no headless Pi in place of a terminal one: run the command above, or set peers.pi.start_mode to headless");
  expect(bareReport.some((l) => l.startsWith("pi.auto_start started a fresh session"))).toBe(false);
  await Bun.sleep(50);
  expect(bare.daemon.bus.stateOf("pi")).toBe("offline");
});

test("after a crash, a terminal Pi is reported with its command, and with a headless start mode pi.auto_start starts a fresh headless one on the recorded model", async () => {
  const { daemon, crash } = await crashedHub({ auto_start: true }, recorded, DEFAULT_CONFIG.recovery, { mode: "tui", backend: "dgx", model: "dgx/fast" }, [], HEADLESS_PI);
  for (let i = 0; i < 200 && !(await crash()).some((l) => l.startsWith("pi.auto_start")); i++) await Bun.sleep(10);
  const report = await crash();
  expect(report.some((l) => l.startsWith("pi: it ran in a terminal; start it again with ahub pi --mode tui --session-file "))).toBe(true);
  expect(report.some((l) => l.startsWith("pi.auto_start started a fresh session; to go back to the recorded session"))).toBe(true);
  const launch = daemon.bus.peers.get("pi")!.recoveryMetadata!().launch as Record<string, unknown>;
  expect(launch).toMatchObject({ mode: "headless", backend: "dgx", model: "dgx/fast" });
});

test("after a crash with no Pi session recorded there is no way back to offer; a fresh start that fails is reported", async () => {
  const until = async (crash: () => Promise<string[]>) => { for (let i = 0; i < 300 && !(await crash()).some((l) => l.startsWith("pi.auto_start")); i++) await Bun.sleep(10); return crash(); };
  const none = await until((await crashedHub({ auto_start: true }, () => undefined)).crash);
  expect(none).toContain("pi: no session file was recorded; start it again with ahub pi");
  expect(none).toContain("pi.auto_start started a fresh session");
  const broken = await until((await crashedHub({ auto_start: true, cmd: [process.execPath, startupExitPi(1)] }, () => undefined)).crash);
  expect(broken.some((l) => l.startsWith("pi.auto_start could not start Pi either ("))).toBe(true);
});

test("after a crash, malformed session records are skipped and pi.auto_start still brings Pi back", async () => {
  const { daemon, crash } = await crashedHub({ auto_start: true }, recorded, DEFAULT_CONFIG.recovery, undefined, [null, { peer: "kimi", meta: null }]);
  for (let i = 0; i < 200 && daemon.bus.stateOf("pi") !== "idle"; i++) await Bun.sleep(10);
  expect(daemon.bus.peers.get("pi")!.recoveryMetadata!().sessionId).toBe("recorded-1");
  expect((await crash()).some((l) => l.startsWith("pi resumed (pi.auto_start)"))).toBe(true);
});

// issue #68: Pi's hub_send hears a refusal too, instead of "sent".
test("a Pi hub_send the limits refuse returns not sent with the reason", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agenthub-pi-limits-"));
  const config = { ...DEFAULT_CONFIG, limits: { ...DEFAULT_CONFIG.limits, repeat_window_s: 60 }, pi: { ...DEFAULT_CONFIG.pi, enabled: true, cmd: [process.execPath, fakePi(dir)] } };
  const { daemon, console_ } = await hub(config);
  expect((await console_.request({ t: "start", peer: "pi", args: { mode: "headless" } })).ok).toBe(true);
  for (let i = 0; i < 100 && daemon.bus.stateOf("pi") !== "idle"; i++) await Bun.sleep(10);
  const launch = (daemon.bus.peers.get("pi") as any).tuiLaunch;
  const call = async (name: string, args: unknown, toolCallId: string) => (await fetch(`${launch.env.AGENTHUB_PI_BRIDGE_URL}/tool`, {
    method: "POST", headers: { authorization: `Bearer ${launch.env.AGENTHUB_PI_BRIDGE_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ name, args, toolCallId, sessionId: daemon.bus.peers.get("pi")!.recoveryMetadata!().sessionId, generation: 0 }),
  })).json() as Promise<{ text: string }>;
  expect((await call("hub_send", { text: "build is green" }, "send1")).text).toBe("sent");
  expect((await call("hub_send", { text: "build is green" }, "send2")).text).toMatch(/^not sent: the same message went to everyone \d+ s ago$/);
});


test("the actual daemon model selector preserves DGX fast for bulk/test class policies", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahub-pi-class-model-"));
  const config = { ...DEFAULT_CONFIG, inference: { ...DEFAULT_CONFIG.inference, enabled: false }, pi: { ...DEFAULT_CONFIG.pi, enabled: true, cmd: [process.execPath, fakePi(dir)] } };
  const { daemon, console_ } = await hub(config);
  expect((await console_.request({ t: "start", peer: "pi", args: { mode: "headless", backend: "auto" } })).ok).toBe(true);
  const peer = daemon.bus.peers.get("pi") as PiPeer;
  for (const [cls, expected] of [["bulk_edit", "dgx/fast"], ["test", "dgx/fast"], ["implement", "dgx/coding"], ["summarize", "mlx/fast"]]) {
    const proposed = await console_.request({ t: "task", op: "hub_task_propose", args: { title: `Model policy ${cls}`, class: cls, owner: "pi" } });
    expect(proposed.ok).toBe(true);
    const id = String(proposed.text).match(/task #(\d+)/)?.[1];
    expect(id).toBeDefined();
    const model = await peer["opts"].selectModel!([newEnvelope("hub", "Task model selection", { kind: "task", refs: { task: id! } })]);
    expect(model).toBe(expected!);
  }
  expect(await peer["opts"].selectModel!([newEnvelope("user", "No class pin")])).toBe("hub/auto");
});

test("disabled MLX exposes remote auto only and refuses explicit local launches", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahub-pi-remote-only-"));
  const config = { ...DEFAULT_CONFIG, mlx: { ...DEFAULT_CONFIG.mlx, enabled: false }, pi: { ...DEFAULT_CONFIG.pi, enabled: true, cmd: [process.execPath, fakePi(dir)] } };
  const { daemon, console_, stateDir } = await hub(config);
  for (const args of [{ backend: "mlx" }, { model: "mlx/fast" }]) {
    const denied = await console_.request({ t: "start", peer: "pi", args });
    expect(denied.ok).toBe(false);
    expect(denied.error).toContain("mlx.enabled=false");
    expect(daemon.bus.peers.has("pi")).toBe(false);
  }
  expect((await console_.request({ t: "start", peer: "pi", args: { backend: "auto" } })).ok).toBe(true);
  const peer = daemon.bus.peers.get("pi") as PiPeer;
  const models = peer["opts"].relay.models;
  expect(models.map(model => model.id).sort()).toEqual(["dgx/coding", "dgx/fast", "hub/auto"]);
  expect(models.find(model => model.id === "hub/auto")?.maxTokens).toBe(8192);
  expect(await peer["opts"].selectModel!([newEnvelope("user", "unassigned")])).toBe("hub/auto");
  const proposed = await console_.request({ t: "task", op: "hub_task_propose", args: { title: "Summarize remotely", class: "summarize", owner: "pi" } });
  const id = String(proposed.text).match(/task #(\d+)/)?.[1];
  expect(id).toBeDefined();
  expect(await peer["opts"].selectModel!([newEnvelope("hub", "Task", { kind: "task", refs: { task: id! } })])).toBe("hub/auto");
  mkdirSync(join(stateDir, ".agenthub"), { recursive: true });
  writeFileSync(join(stateDir, ".agenthub/routing.toml"), '[local]\nfixed_model="coding"\n[classes.summarize]\npi_backend="mlx"\n');
  const conflict = await console_.request({ t: "start", peer: "pi", args: { backend: "auto" } });
  expect(conflict.ok).toBe(false);
  expect(conflict.error).toContain("classes.summarize");
});

test("recorded MLX crash recovery is rejected before Pi starts", async () => {
  for (const launch of [{ backend: "mlx" }, { backend: "auto", model: "mlx/fast" }]) {
    const stateDir = mkdtempSync(join(tmpdir(), "ahub-pi-disabled-recovery-"));
    writeFileSync(join(stateDir, "sessions.json"), JSON.stringify({ instanceId: "old", at: Date.now(), peers: [{ peer: "pi", meta: { launch } }] }));
    const config = { ...DEFAULT_CONFIG, mlx: { ...DEFAULT_CONFIG.mlx, enabled: false }, pi: { ...DEFAULT_CONFIG.pi, enabled: true, auto_start: true, cmd: ["must-not-be-spawned"] } };
    await expect(startDaemon({ cwd: stateDir, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0, config })).rejects.toThrow("recorded Pi recovery");
    expect(existsSync(join(stateDir, "sessions.json"))).toBe(true);
    expect(existsSync(join(stateDir, "pi-sessions"))).toBe(false);
  }
});

test("controlled restart refuses recorded MLX without consuming the snapshot", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "ahub-pi-disabled-restart-"));
  const priorOperation = process.env.AGENTHUB_RECOVERY_OPERATION;
  const operationId = "disabled-mlx-recovery";
  writeFileSync(join(stateDir, "restart.json"), JSON.stringify({ schemaVersion: 1, projectRoot: stateDir, projectId: "disabled-test", sourceInstanceId: "prior", operationId, committedAt: Date.now(), bus: { schemaVersion: 1, queues: {}, prefaces: {}, seen: [], attempts: {}, withdrawn: [] }, manualPaused: [], peers: [{ id: "pi", state: "idle", queueIds: [], launch: { kind: "pi", backend: "mlx" } }] }));
  process.env.AGENTHUB_RECOVERY_OPERATION = operationId;
  try {
    const config = { ...DEFAULT_CONFIG, mlx: { ...DEFAULT_CONFIG.mlx, enabled: false } };
    await expect(startDaemon({ cwd: stateDir, stateDir, projectId: "disabled-test", controlPort: 0, codexAppPort: 0, codexProxyPort: 0, config })).rejects.toThrow("recorded Pi recovery");
    expect(existsSync(join(stateDir, "restart.json"))).toBe(true);
    expect(existsSync(join(stateDir, "pi-sessions"))).toBe(false);
  } finally {
    if (priorOperation === undefined) delete process.env.AGENTHUB_RECOVERY_OPERATION;
    else process.env.AGENTHUB_RECOVERY_OPERATION = priorOperation;
  }
});


async function piToolCall(peer: PiPeer, name: string, args: unknown, toolCallId: string): Promise<{ text: string; failed?: boolean }> {
  const launch = peer.tuiLaunch!;
  return (await fetch(`${launch.env.AGENTHUB_PI_BRIDGE_URL}/tool`, { method: "POST", headers: {
    authorization: `Bearer ${launch.env.AGENTHUB_PI_BRIDGE_TOKEN}`, "content-type": "application/json",
  }, body: JSON.stringify({ name, args, toolCallId, sessionId: peer.recoveryMetadata().sessionId, generation: (peer as any).budgetGeneration }) })).json() as Promise<{ text: string; failed?: boolean }>;
}

test("Pi task authority and state refusals return their exact errors as done receipts through the daemon (#254)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-refusal-daemon-"));
  const config = { ...DEFAULT_CONFIG, pi: { ...DEFAULT_CONFIG.pi, enabled: true, cmd: [process.execPath, fakePi(dir)] } };
  const { stateDir, daemon, console_ } = await hub(config);
  const board = new Board(join(stateDir, "hub.db")); cleanup.push(() => board.close());
  const foreign = board.propose("claude", { title: "owned by codex", class: "implement" });
  board.update(foreign.id, "hub", "assigned", { owner: "codex", reviewer: "claude" });
  const reviewing = board.propose("claude", { title: "already reviewing", class: "implement" });
  board.update(reviewing.id, "pi", "accepted", { owner: "pi", state: "in_progress" });
  board.update(reviewing.id, "pi", "done", { state: "in_review" });
  expect((await console_.request({ t: "start", peer: "pi", args: { mode: "headless" } })).ok).toBe(true);
  const peer = daemon.bus.peers.get("pi") as PiPeer;
  for (const [name, args, message] of [
    ["hub_task_accept", { id: foreign.id }, `task #${foreign.id}: only its owner (codex) or the console user can do that`],
    ["hub_task_assign", { id: foreign.id, peer: "pi" }, "this operation requires the explicit conductor role"],
    ["hub_task_done", { id: foreign.id, summary: "done" }, `task #${foreign.id}: only its owner (codex) or the console user can do that`],
    ["hub_task_accept", { id: reviewing.id }, `task #${reviewing.id} is in_review: cannot move to in_progress`],
  ] as const) {
    const id = `${name}-${args.id}`;
    const result = await piToolCall(peer, name, args, id);
    expect(result).toEqual({ text: `error: ${message}`, failed: true });
    const db = new Database(join(stateDir, "hub.db"));
    try { expect(db.query("SELECT state,result FROM pi_tool_receipts WHERE call_id=?").get(id)).toEqual({ state: "done", result: `error: ${message}` }); }
    finally { db.close(); }
    expect(await piToolCall(peer, name, args, id)).toEqual(result);
  }
  expect(board.get(foreign.id)!.state).toBe("proposed");
  expect(board.get(reviewing.id)!.state).toBe("in_review");
});

test("a Pi accept failure after its board write remains uncertain and pending, without repeating the effect (#254)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-postwrite-daemon-"));
  const config = { ...DEFAULT_CONFIG, pi: { ...DEFAULT_CONFIG.pi, enabled: true, cmd: [process.execPath, fakePi(dir)] } };
  const { stateDir, daemon, console_ } = await hub(config, false, { commit: true });
  const board = new Board(join(stateDir, "hub.db")); cleanup.push(() => board.close());
  const task = board.propose("claude", { title: "Pi implementation", class: "implement" });
  board.update(task.id, "hub", "assigned", { owner: "pi" });
  expect((await console_.request({ t: "start", peer: "pi", args: { mode: "headless" } })).ok).toBe(true);
  const peer = daemon.bus.peers.get("pi") as PiPeer;
  const prototype = Board.prototype.get;
  // The state transition is committed, then its final readback fails in Board.update.
  const db = new Database(join(stateDir, "hub.db"));
  let failed = false;
  Board.prototype.get = function (id) {
    if (!failed && id === task.id && (db.query("SELECT state FROM tasks WHERE id=?").get(id) as { state?: string })?.state === "in_progress") {
      failed = true; throw new Error("lost board readback after write");
    }
    return prototype.call(this, id);
  };
  let result: { text: string; failed?: boolean };
  try { result = await piToolCall(peer, "hub_task_accept", { id: task.id }, "post-write"); }
  finally { Board.prototype.get = prototype; }
  expect(failed).toBe(true);
  expect(result!.text).toContain("outcome is uncertain");
  expect(result!.failed).toBe(true);
  expect(board.get(task.id)!.state).toBe("in_progress");
  expect(db.query("SELECT state,result FROM pi_tool_receipts WHERE call_id='post-write'").get()).toEqual({ state: "pending", result: null });
  expect((await piToolCall(peer, "hub_task_accept", { id: task.id }, "post-write")).text).toContain("previous tool outcome is uncertain");
  expect(board.get(task.id)!.history.filter((entry) => entry.event === "accepted")).toHaveLength(1);
  db.close();
});

for (const outcome of [{ code: 0 }, { code: 19 }, { signal: "SIGTERM" }] as const) {
  test(`Pi exit notice names the OS cause and next action (${JSON.stringify(outcome)}) (#255)`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-exit-daemon-")), trigger = join(dir, "exit-now");
    const config = { ...DEFAULT_CONFIG, pi: { ...DEFAULT_CONFIG.pi, enabled: true, auto_start: false,
      cmd: [process.execPath, join(import.meta.dir, "fakes/pi-rpc.ts"), "--exit-trigger", trigger,
        ...("code" in outcome ? ["--exit-code", String(outcome.code)] : ["--exit-signal", outcome.signal])] } };
    const { stateDir, daemon, console_ } = await hub(config);
    const notices: string[] = [];
    console_.onPush = (m) => { if (m.t === "notice") notices.push(String(m.line)); }; console_.send({ t: "tail" });
    expect((await console_.request({ t: "start", peer: "pi", args: { mode: "headless" } })).ok).toBe(true);
    writeFileSync(trigger, "exit");
    for (let i = 0; i < 200 && !notices.some((line) => line.startsWith("Pi exited")); i++) await Bun.sleep(5);
    const exits = notices.filter((line) => line.startsWith("Pi exited"));
    expect(exits).toHaveLength(1);
    expect(exits[0]).toContain("code" in outcome ? `code ${outcome.code}` : `signal ${outcome.signal}`);
    expect(exits[0]).toContain("pi.auto_start is off; start it with ahub pi");
    expect(readFileSync(join(stateDir, "hub.log"), "utf8").split("\n").filter((line) => line.includes("Pi exit:"))).toHaveLength(1);
    expect(daemon.bus.stateOf("pi")).toBe("offline");
  });
}

test("pi.auto_start resumes one recorded idle-exit session and stops at a second exit within 60 s (#255)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-auto-exit-")), trigger = join(dir, "exit-now");
  const config = { ...DEFAULT_CONFIG, peers: HEADLESS_PI, pi: { ...DEFAULT_CONFIG.pi, enabled: true, auto_start: true,
    cmd: [process.execPath, join(import.meta.dir, "fakes/pi-rpc.ts"), "--exit-trigger", trigger, "--exit-consume-trigger", "--exit-code", "0"] } };
  const { stateDir, daemon, console_ } = await hub(config);
  const notices: string[] = [];
  console_.onPush = (m) => { if (m.t === "notice") notices.push(String(m.line)); }; console_.send({ t: "tail" });
  for (let i = 0; i < 200 && daemon.bus.stateOf("pi") !== "idle"; i++) await Bun.sleep(5);
  expect(daemon.bus.stateOf("pi")).toBe("idle");
  const original = daemon.bus.peers.get("pi") as PiPeer, saved = original.recoveryMetadata();
  writeFileSync(trigger, "exit");
  for (let i = 0; i < 300 && (daemon.bus.peers.get("pi") === original || daemon.bus.stateOf("pi") !== "idle"); i++) await Bun.sleep(5);
  expect(daemon.bus.peers.get("pi")).not.toBe(original);
  expect(daemon.bus.stateOf("pi")).toBe("idle");
  writeFileSync(trigger, "exit again");
  for (let i = 0; i < 300 && !notices.some((line) => line.includes("restart limit")); i++) await Bun.sleep(5);
  expect(notices.filter((line) => line.includes("Pi exited"))).toHaveLength(2);
  expect(notices.filter((line) => line.includes("restart limit"))).toHaveLength(1);
  const replacement = daemon.bus.peers.get("pi") as PiPeer;
  expect(replacement).not.toBe(original);
  expect(replacement.recoveryMetadata()).toMatchObject({ sessionId: saved.sessionId, sessionFile: saved.sessionFile });
  expect(daemon.bus.stateOf("pi")).toBe("offline");
  expect(readFileSync(join(stateDir, "hub.log"), "utf8").split("\n").filter((line) => line.includes("Pi exit:"))).toHaveLength(2);
});


test("pi.auto_start does not replace an idle-exit session whose persisted history cannot be verified (#255)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-auto-unpersisted-")), trigger = join(dir, "exit-now");
  const config = { ...DEFAULT_CONFIG, peers: HEADLESS_PI, pi: { ...DEFAULT_CONFIG.pi, enabled: true, auto_start: true,
    cmd: [process.execPath, join(import.meta.dir, "fakes/pi-rpc.ts"), "--empty-session", "--exit-trigger", trigger, "--exit-code", "0"] } };
  const { stateDir, daemon, console_ } = await hub(config);
  const notices: string[] = [];
  console_.onPush = (m) => { if (m.t === "notice") notices.push(String(m.line)); }; console_.send({ t: "tail" });
  for (let i = 0; i < 200 && daemon.bus.stateOf("pi") !== "idle"; i++) await Bun.sleep(5);
  expect(daemon.bus.stateOf("pi")).toBe("idle");
  const original = daemon.bus.peers.get("pi") as PiPeer;
  writeFileSync(trigger, "exit");
  for (let i = 0; i < 300 && !notices.some((line) => line.includes("could not resume its recorded session")); i++) await Bun.sleep(5);
  expect(notices.some((line) => line.includes("could not resume its recorded session") && line.includes("ahub pi"))).toBe(true);
  expect(daemon.bus.peers.get("pi")).toBe(original);
  expect(daemon.bus.stateOf("pi")).toBe("offline");
  expect(existsSync(join(stateDir, "pi-sessions", "fake-session.jsonl"))).toBe(false);
});

test("pi.auto_start reports a startup exit once and does not retry it (#255)", async () => {
  const config = { ...DEFAULT_CONFIG, peers: HEADLESS_PI, pi: { ...DEFAULT_CONFIG.pi, enabled: true, auto_start: true, cmd: [process.execPath, startupExitPi()] } };
  const { stateDir, daemon } = await hub(config);
  for (let i = 0; i < 200 && !readFileSync(join(stateDir, "hub.log"), "utf8").includes("startup failed;"); i++) await Bun.sleep(5);
  const log = readFileSync(join(stateDir, "hub.log"), "utf8");
  expect(log).toContain("startup failed; inspect its session, then ahub pi");
  expect(log.split("\n").filter((line) => line.includes("Pi exit:"))).toHaveLength(1);
  expect(log).not.toContain("will try its recorded session once");
  expect(daemon.bus.stateOf("pi")).toBe("offline");
});

test("an active Pi turn exiting under auto_start stays offline for reconciliation (#255)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-auto-active-")), trigger = join(dir, "exit-now");
  const config = { ...DEFAULT_CONFIG, peers: HEADLESS_PI, pi: { ...DEFAULT_CONFIG.pi, enabled: true, auto_start: true,
    cmd: [process.execPath, join(import.meta.dir, "fakes/pi-rpc.ts"), "--exit-trigger", trigger, "--exit-code", "0"] } };
  const { stateDir, daemon } = await hub(config);
  for (let i = 0; i < 200 && daemon.bus.stateOf("pi") !== "idle"; i++) await Bun.sleep(5);
  expect(daemon.bus.stateOf("pi")).toBe("idle");
  const original = daemon.bus.peers.get("pi") as PiPeer, launch = original.tuiLaunch!;
  await fetch(`${launch.env.AGENTHUB_PI_BRIDGE_URL}/event`, { method: "POST", headers: {
    authorization: `Bearer ${launch.env.AGENTHUB_PI_BRIDGE_TOKEN}`, "content-type": "application/json",
  }, body: JSON.stringify({ type: "agent_start", generation: 1 }) });
  writeFileSync(trigger, "exit");
  for (let i = 0; i < 200 && daemon.bus.stateOf("pi") !== "offline"; i++) await Bun.sleep(5);
  expect(daemon.bus.stateOf("pi")).toBe("offline");
  expect(daemon.bus.peers.get("pi")).toBe(original);
  expect(readFileSync(join(stateDir, "hub.log"), "utf8")).toContain("turn/tool effects may be partial; inspect its session, then ahub pi");
});


test("Pi conductor entry validation refusals settle receipts before assignment or startup effects (#254)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-validation-daemon-"));
  const config = { ...DEFAULT_CONFIG, roles: { ...DEFAULT_CONFIG.roles, pi: ["implementer", "verifier", "conductor"] },
    pi: { ...DEFAULT_CONFIG.pi, enabled: true, cmd: [process.execPath, fakePi(dir)] } };
  const { stateDir, daemon, console_ } = await hub(config);
  const board = new Board(join(stateDir, "hub.db")); cleanup.push(() => board.close());
  const open = board.propose("claude", { title: "open", class: "implement" });
  board.update(open.id, "hub", "assigned", { owner: "pi" });
  const closed = board.propose("claude", { title: "closed", class: "implement" });
  board.update(closed.id, "pi", "accepted", { owner: "pi", state: "in_progress" });
  board.update(closed.id, "pi", "approved", { state: "approved" });
  expect((await console_.request({ t: "start", peer: "pi", args: { mode: "headless" } })).ok).toBe(true);
  const peer = daemon.bus.peers.get("pi") as PiPeer;
  const db = new Database(join(stateDir, "hub.db")); cleanup.push(() => db.close());
  for (const [name, args, message, callId] of [
    ["hub_task_assign", { id: open.id, peer: "bad peer" }, "peer must be a valid agent peer id", "invalid-peer"],
    ["hub_task_assign", { id: closed.id, peer: "pi" }, `task #${closed.id} is approved: it can no longer change hands`, "closed-task"],
    ["hub_task_escalate", { id: closed.id }, `task #${closed.id} is approved: it can no longer change hands`, "closed-escalate"],
    ["hub_peer_start", { peer: "pi", mode: "invalid" }, "mode must be headless or tui", "invalid-mode"],
  ] as const) {
    const result = await piToolCall(peer, name, args, callId);
    expect(result).toEqual({ text: `error: ${message}`, failed: true });
    expect(db.query("SELECT state,result FROM pi_tool_receipts WHERE call_id=?").get(callId)).toEqual({ state: "done", result: `error: ${message}` });
    expect(await piToolCall(peer, name, args, callId)).toEqual(result);
  }
  expect(board.get(open.id)!.history.at(-1)!.event).toBe("assigned");
  expect(board.get(closed.id)!.history.at(-1)!.event).toBe("approved");
  expect(daemon.bus.peers.get("pi")).toBe(peer);
});


test("a Pi conductor in a private turn cannot assign, retry AREV, escalate or start a peer (#2124)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-private-conductor-"));
  const config = { ...DEFAULT_CONFIG, roles: { ...DEFAULT_CONFIG.roles, pi: ["implementer", "verifier", "conductor"] },
    pi: { ...DEFAULT_CONFIG.pi, enabled: true, cmd: [process.execPath, fakePi(dir)] } };
  const { stateDir, daemon, console_ } = await hub(config);
  const board = new Board(join(stateDir, "hub.db")); cleanup.push(() => board.close());
  const open = board.propose("claude", { title: "open", class: "implement" });
  const held = board.propose("claude", { title: "held", class: "implement" });
  board.update(held.id, "hub", "private fixture", { owner: "pi", state: "in_progress", signals: ["pii_path"] });
  const before = board.get(open.id)!.history.length;
  expect((await console_.request({ t: "start", peer: "pi", args: { mode: "headless" } })).ok).toBe(true);
  const peer = daemon.bus.peers.get("pi") as PiPeer, launch = peer.tuiLaunch!;
  await fetch(`${launch.env.AGENTHUB_PI_BRIDGE_URL}/event`, { method: "POST", headers: {
    authorization: `Bearer ${launch.env.AGENTHUB_PI_BRIDGE_TOKEN}`, "content-type": "application/json",
  }, body: JSON.stringify({ type: "agent_start", generation: 1 }) });
  for (let i = 0; i < 200 && daemon.bus.stateOf("pi") !== "busy"; i++) await Bun.sleep(5);
  expect(daemon.bus.stateOf("pi")).toBe("busy");
  for (const [name, args, callId] of [
    ["hub_task_assign", { id: open.id, peer: "arev", role: "reviewer" }, "private-arev"],
    ["hub_task_assign", { id: open.id, peer: "codex" }, "private-owner"],
    ["hub_task_escalate", { id: open.id }, "private-escalate"],
    ["hub_peer_start", { peer: "codex", mode: "headless" }, "private-start"],
  ] as const) expect(await piToolCall(peer, name, args, callId)).toEqual({ text: "error: conductor mutations are unavailable during a PII turn", failed: true });
  expect(board.get(open.id)!.history).toHaveLength(before);
});


test("a watchdog Pi teardown gives inspection and ahub pi guidance rather than claiming a requested person stop (#255)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-watchdog-notice-"));
  const config = { ...DEFAULT_CONFIG, watchdog_ms: 50, pi: { ...DEFAULT_CONFIG.pi, enabled: true, auto_start: false, cmd: [process.execPath, fakePi(dir)] } };
  const { stateDir, daemon, console_ } = await hub(config);
  expect((await console_.request({ t: "start", peer: "pi", args: { mode: "headless" } })).ok).toBe(true);
  const peer = daemon.bus.peers.get("pi") as PiPeer, launch = peer.tuiLaunch!;
  await fetch(`${launch.env.AGENTHUB_PI_BRIDGE_URL}/event`, { method: "POST", headers: {
    authorization: `Bearer ${launch.env.AGENTHUB_PI_BRIDGE_TOKEN}`, "content-type": "application/json",
  }, body: JSON.stringify({ type: "agent_start", generation: 1 }) });
  for (let i = 0; i < 300 && daemon.bus.stateOf("pi") !== "offline"; i++) await Bun.sleep(5);
  expect(daemon.bus.stateOf("pi")).toBe("offline");
  const exit = readFileSync(join(stateDir, "hub.log"), "utf8").split("\n").find((line) => line.includes("Pi exited"));
  expect(exit).toContain("owner teardown; inspect its session, then ahub pi");
  expect(exit).not.toContain("requested stop");
});


test("a long Pi idle restart attempt rearms its 60 s bound after settling (#255)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-long-restart-")), trigger = join(dir, "exit-now");
  const config = { ...DEFAULT_CONFIG, peers: HEADLESS_PI, pi: { ...DEFAULT_CONFIG.pi, enabled: true, auto_start: true,
    cmd: [process.execPath, join(import.meta.dir, "fakes/pi-rpc.ts"), "--exit-trigger", trigger, "--exit-consume-trigger", "--exit-code", "0"] } };
  const { stateDir, daemon } = await hub(config);
  for (let i = 0; i < 200 && daemon.bus.stateOf("pi") !== "idle"; i++) await Bun.sleep(5);
  const original = daemon.bus.peers.get("pi") as PiPeer;
  expect(original.state).toBe("idle");
  const capture = original.captureResume.bind(original), now = Date.now;
  let waiting = false, release!: () => void;
  const barrier = new Promise<void>((resolve) => { release = resolve; });
  original.captureResume = async () => { const saved = await capture(); if (!waiting) { waiting = true; await barrier; } return saved; };
  try {
    writeFileSync(trigger, "exit");
    for (let i = 0; i < 200 && !waiting; i++) await Bun.sleep(5);
    expect(waiting).toBe(true);
    Date.now = () => now() + 61_000; // elapsed while the attempt was in flight, not after its replacement settled
    release();
    for (let i = 0; i < 300 && !readFileSync(join(stateDir, "hub.log"), "utf8").includes("resumed the recorded Pi session after its idle exit"); i++) await Bun.sleep(5);
    const replacement = daemon.bus.peers.get("pi") as PiPeer;
    expect(replacement).not.toBe(original); expect(replacement.state).toBe("idle");
    writeFileSync(trigger, "second exit");
    for (let i = 0; i < 300 && !readFileSync(join(stateDir, "hub.log"), "utf8").includes("restart limit"); i++) await Bun.sleep(5);
    expect(readFileSync(join(stateDir, "hub.log"), "utf8")).toContain("restart limit (one in 60 s)");
    expect(daemon.bus.peers.get("pi")).toBe(replacement);
    expect(daemon.bus.stateOf("pi")).toBe("offline");
  } finally { release(); Date.now = now; original.captureResume = capture; }
});


test("Pi review's internal post-write escalation keeps the generic default and an uncertain pending receipt (#254)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-postreview-daemon-"));
  // The second review escalates here: the fixture pins the threshold at two (#488).
  const config = { ...DEFAULT_CONFIG, tasks: { ...DEFAULT_CONFIG.tasks, escalate_after: 2 }, pi: { ...DEFAULT_CONFIG.pi, enabled: true, cmd: [process.execPath, fakePi(dir)] } };
  const { stateDir, daemon, console_ } = await hub(config);
  const board = new Board(join(stateDir, "hub.db")); cleanup.push(() => board.close());
  const task = board.propose("claude", { title: "second review", class: "implement" });
  board.update(task.id, "codex", "accepted", { owner: "codex", reviewer: "pi", state: "in_progress", rejections: 1 });
  board.update(task.id, "codex", "done", { state: "in_review" });
  expect((await console_.request({ t: "start", peer: "pi", args: { mode: "headless" } })).ok).toBe(true);
  const peer = daemon.bus.peers.get("pi") as PiPeer, escalate = Tasks.prototype.escalate;
  let reached = false;
  Tasks.prototype.escalate = async function (...args) {
    if (args[0] === "hub" && args[1] === task.id) {
      reached = true;
      expect(board.get(task.id)!.history.at(-1)!.event).toBe("changes_requested"); // the review is already saved
      board.update(task.id, "hub", "reopened", { state: "in_progress" });
      board.update(task.id, "claude", "approved", { state: "approved" }); // another task operation closes it before escalation
    }
    return escalate.apply(this, args);
  };
  let result: { text: string; failed?: boolean };
  const args = { id: task.id, verdict: "changes_requested", note: "fix it" };
  try { result = await piToolCall(peer, "hub_review", args, "post-review"); }
  finally { Tasks.prototype.escalate = escalate; }
  expect(reached).toBe(true); expect(result!.text).toContain("outcome is uncertain");
  const db = new Database(join(stateDir, "hub.db")); cleanup.push(() => db.close());
  expect(db.query("SELECT state,result FROM pi_tool_receipts WHERE call_id='post-review'").get()).toEqual({ state: "pending", result: null });
  expect((await piToolCall(peer, "hub_review", args, "post-review")).text).toContain("previous tool outcome is uncertain");
  expect(board.get(task.id)!.history.filter((entry) => entry.event === "changes_requested")).toHaveLength(1);
});


test("global hub stop gives a requested-stop notice rather than replacement or failure guidance (#255)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-global-stop-"));
  const config = { ...DEFAULT_CONFIG, pi: { ...DEFAULT_CONFIG.pi, enabled: true, cmd: [process.execPath, fakePi(dir)] } };
  const { stateDir, daemon, console_ } = await hub(config);
  expect((await console_.request({ t: "start", peer: "pi", args: { mode: "headless" } })).ok).toBe(true);
  await daemon.stop();
  const exits = readFileSync(join(stateDir, "hub.log"), "utf8").split("\n").filter((line) => line.includes("Pi exited"));
  expect(exits).toHaveLength(1);
  expect(exits[0]).toContain("hub is stopping; requested stop, no automatic restart");
  expect(exits[0]).not.toContain("requested replacement");
  expect(exits[0]).not.toContain("owner teardown; inspect");
});

for (const phase of ["startup", "active"] as const) {
  test(`Pi ${phase} failure keeps inspection guidance with auto_start off (#255)`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-auto-off-order-")), trigger = join(dir, "exit-now");
    const config = { ...DEFAULT_CONFIG, pi: { ...DEFAULT_CONFIG.pi, enabled: true, auto_start: false,
      cmd: phase === "startup" ? [process.execPath, startupExitPi()] :
        [process.execPath, join(import.meta.dir, "fakes/pi-rpc.ts"), "--exit-trigger", trigger, "--exit-code", "0"] } };
    const { stateDir, daemon, console_ } = await hub(config);
    const result = await console_.request({ t: "start", peer: "pi", args: { mode: "headless" } });
    expect(result.ok).toBe(phase === "active");
    if (phase === "active") {
      const launch = (daemon.bus.peers.get("pi") as PiPeer).tuiLaunch!;
      await fetch(`${launch.env.AGENTHUB_PI_BRIDGE_URL}/event`, { method: "POST", headers: {
        authorization: `Bearer ${launch.env.AGENTHUB_PI_BRIDGE_TOKEN}`, "content-type": "application/json",
      }, body: JSON.stringify({ type: "agent_start", generation: 1 }) });
      writeFileSync(trigger, "exit");
    }
    for (let i = 0; i < 200 && daemon.bus.stateOf("pi") !== "offline"; i++) await Bun.sleep(5);
    const exit = readFileSync(join(stateDir, "hub.log"), "utf8").split("\n").find((line) => line.includes("Pi exited"));
    expect(exit).toContain(phase === "startup" ? "startup failed; inspect its session, then ahub pi" : "turn/tool effects may be partial; inspect its session, then ahub pi");
    expect(exit).not.toContain("pi.auto_start is off");
  });
}


// #2446: an approval a case answers must outlive a loaded runner (the product's own floor is 30 s, approvals.timeout_s); only the approvals a case
// waits to see expire use the short window, and the parallel case needs its expiries to outlast the answer.
const ANSWER_WINDOW_MS = 30_000;
const PARALLEL_EXPIRY_WINDOW_MS = 3_000;

// Exercise the real approval registry and authenticated Pi bridge without a native model/account.
async function approvalPi(timeout = 20, approvalTurnAbort = false) {
  const dir = mkdtempSync(join(tmpdir(), "agenthub-pi-approval-"));
  const config = { ...DEFAULT_CONFIG, pi: { ...DEFAULT_CONFIG.pi, enabled: true, cmd: [process.execPath, fakePi(dir)] }, memory: { ...DEFAULT_CONFIG.memory, enabled: false } };
  const instanceId = `approval-${Math.random()}`;
  const options = { boundedTools: fakeSpecTools(), cwd: dir, stateDir: dir, projectId: "approval-project", instanceId, controlPort: 0, codexAppPort: 0, codexProxyPort: 0, permissionTimeoutMs: timeout, config };
  const daemon = await startDaemon(options);
  cleanup.push(() => daemon.stop());
  const console_ = await ControlClient.connect(dir, { role: "console" });
  cleanup.push(() => console_.close());
  const asks: any[] = [];
  console_.onPush = (m) => { if (m.t === "permission") asks.push(m); };
  console_.send({ t: "tail" });
  expect((await console_.request({ t: "start", peer: "pi", args: { mode: "headless" } })).ok).toBe(true);
  const pi = daemon.bus.peers.get("pi") as any;
  const launch = pi.tuiLaunch, metadata = pi.recoveryMetadata();
  const headers = { authorization: `Bearer ${launch.env.AGENTHUB_PI_BRIDGE_TOKEN}`, "content-type": "application/json" };
  const bridgeUrl = launch.env.AGENTHUB_PI_BRIDGE_URL as string;
  const post = (path: string, body: unknown) => fetch(`${bridgeUrl}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
  expect((await post("/event", { type: "session_start", ownerToken: launch.env.AGENTHUB_PI_OWNER_TOKEN, pid: pi.proc.pid, signature: processSignature(pi.proc.pid), sessionId: metadata.sessionId, sessionFile: metadata.sessionFile, ...(approvalTurnAbort ? { approvalTurnAbort: true } : {}) })).status).toBe(200);
  const event = (type: string, fields = {}) => post("/event", { type, sessionId: metadata.sessionId, ...fields });
  const call = async (id: string, name = "write") => (await (await post("/tool", { name, toolCallId: id, sessionId: metadata.sessionId, generation: pi.budgetGeneration, args: name === "edit" ? { path: `${id}.txt`, old: "a", new: "b" } : { path: `${id}.txt`, content: id } })).json()) as { text: string; failed: boolean };
  const asked = async (n: number) => { for (let i = 0; i < 200 && asks.length < n; i++) await Bun.sleep(5); expect(asks.length).toBe(n); return asks[n - 1]; };
  const inspect = async () => (await console_.request({ t: "recovery", op: "inspect", expectedInstanceId: instanceId })).recovery;
  const nextCommand = async () => (await (await fetch(`${bridgeUrl}/commands`, { headers })).json() as any).command;
  // #2446: the daemon reads the window when a request opens. A request a case answers gets ANSWER_WINDOW_MS, so a slow runner cannot expire it before the answer;
  // a request the case waits to see expire keeps the short window the helper was built with. Every assertion keeps its meaning.
  const window = (ms: number) => { options.permissionTimeoutMs = ms; };
  return { dir, daemon, console_, pi, event, post, call, asked, asks, inspect, bridgeUrl, headers, nextCommand, window, expiryWindow: timeout };
}

test("two Pi approval expiries return distinct results including the second, then stop the turn without retry", async () => {
  const h = await approvalPi();
  const receipts: any[] = [], failures: string[] = [];
  const settle = h.pi.onDelivery;
  h.pi.onDelivery = (receipt: any) => { receipts.push(receipt); settle?.(receipt); };
  h.pi.opts.onTurnFailure = async (_envs: unknown, reason: string) => { failures.push(reason); };
  await h.pi.deliver([newEnvelope("user", "work until approvals expire", { to: ["pi"] })], "unanswered-delivery");
  await h.event("agent_start", { generation: 1 });
  for (const id of ["expired-first", "expired-second"]) {
    const result = await h.call(id);
    expect(result.failed).toBe(true);
    expect(typeof result.text).toBe("string");
    expect(result.text).toContain("approval expired");
    expect(result.text).not.toContain("did not approve");
    expect(existsSync(join(h.dir, `${id}.txt`))).toBe(false);
  }
  for (let i = 0; i < 200 && h.pi.state !== "offline"; i++) await Bun.sleep(10);
  expect(h.pi.state).toBe("offline");
  const log = readFileSync(join(h.dir, "hub.log"), "utf8");
  expect(log).toContain("Pi turn stopped after two unanswered approvals");
  expect(h.asks).toHaveLength(2);
  expect(failures).toEqual([]); // observe the actual escalation hook, never a nonexistent log phrase
  expect(receipts.filter(receipt => receipt.state === "accepted")).toHaveLength(1);
  expect(receipts.at(-1).state).toBe("needs_review"); // unsupported Pi went offline, not safely replayable
}, 30_000);

test("Pi tool abort withdraws only its own approval and a late always answer cannot grant future calls", async () => {
  const h = await approvalPi(10_000);
  await h.event("agent_start", { generation: 1 });
  const first = h.call("abort-one"); const a = await h.asked(1);
  const sibling = h.call("sibling"); const b = await h.asked(2);
  // A cross-session cancellation must not remove any current request.
  await h.post("/event", { type: "tool_abort", generation: 1, sessionId: "another-session", toolCallId: "abort-one" });
  expect((await h.inspect()).pendingApprovals).toBe(2);
  await h.event("tool_abort", { generation: 1, toolCallId: "abort-one" });
  expect(await first).toMatchObject({ failed: true, text: expect.stringContaining("withdrawn") });
  expect((await h.inspect()).pendingApprovals).toBe(1);
  expect((await h.console_.request({ t: "permit", id: a.id, option: "always", surface: "console" })).ok).toBe(false);
  expect((await h.console_.request({ t: "permit", id: b.id, option: "deny", surface: "console" })).ok).toBe(true);
  expect((await sibling).text).toContain("did not approve");
  expect((await h.inspect()).pendingApprovals).toBe(0);
  const later = h.call("after-abort"); const c = await h.asked(3);
  expect((await h.console_.request({ t: "permit", id: c.id, option: "deny", surface: "console" })).ok).toBe(true);
  expect((await later).text).toContain("did not approve");
  await h.event("agent_settled", { generation: 1 });
  expect(h.pi.recoveryReady).toBe(true);
  expect(existsSync(join(h.dir, "after-abort.txt"))).toBe(false);
  // An abort arriving before the corresponding /tool call still fences that one ID.
  await h.event("agent_start", { generation: 2 });
  await h.event("tool_abort", { generation: 2, toolCallId: "early" });
  expect(await h.call("early")).toMatchObject({ failed: true, text: expect.stringContaining("cancelled") });
  expect(await h.call("early")).toMatchObject({ failed: true, text: expect.stringContaining("cancelled") });
  expect(h.asks).toHaveLength(3);
  await h.event("agent_settled", { generation: 2 });
}, 30_000);


test.skipIf(process.platform !== "darwin")("a claimed TUI person's shell bypasses hub approval and returns its actual nonzero exit", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agenthub-pi-person-shell-"));
  const config = { ...DEFAULT_CONFIG, pi: { ...DEFAULT_CONFIG.pi, enabled: true, cmd: [process.execPath, fakePi(dir)] } };
  const { stateDir, daemon, console_ } = await hub(config); // deliberately not unattended
  const asks: any[] = [];
  console_.onPush = message => { if (message.t === "permission") asks.push(message); };
  console_.send({ t: "tail" });
  const launch = (await console_.request({ t: "start", peer: "pi", args: { mode: "tui" } })).launch;
  const owner = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], { stdout: "ignore", stderr: "ignore" });
  cleanup.push(async () => { if (owner.exitCode === null) owner.kill(); await owner.exited; });
  const sessionDir = join(stateDir, "pi-sessions"); mkdirSync(sessionDir, { recursive: true });
  const sessionFile = join(sessionDir, "person.jsonl");
  writeFileSync(sessionFile, JSON.stringify({ type: "session", id: "person-session", cwd: stateDir }) + "\n");
  const post = (path: string, body: unknown) => fetch(`${launch.env.AGENTHUB_PI_BRIDGE_URL}${path}`, { method: "POST", headers: { authorization: `Bearer ${launch.env.AGENTHUB_PI_BRIDGE_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(body) });
  expect((await post("/event", { type: "session_start", ownerToken: launch.env.AGENTHUB_PI_OWNER_TOKEN, pid: owner.pid, signature: processSignature(owner.pid), sessionId: "person-session", sessionFile, approvalTurnAbort: true })).status).toBe(200);
  const admission = await (await post("/budget", { unit: "tool_calls", idleUserBash: true, generation: 0 })).json() as any;
  const result = await (await post("/tool", { name: "bash", purpose: "idle_user_bash", sessionId: "person-session", generation: 0, reservation: admission.reservation, toolCallId: "human-exit-7", args: { command: "printf human; exit 7", cwd: stateDir } })).json() as any;
  expect(result).toMatchObject({ exitCode: 7, failed: true, text: expect.stringContaining("human") });
  expect(asks).toHaveLength(0);
  expect(readFileSync(join(stateDir, "hub.log"), "utf8")).not.toMatch(/permission [^ ]+ requested by pi/);
  const invalid = await post("/tool", { name: "bash", purpose: "idle_user_bash", sessionId: "person-session", generation: 0, reservation: admission.reservation, toolCallId: "reused-human", args: { command: "true", cwd: stateDir } });
  expect(invalid.status).toBe(409);
  const pi = daemon.bus.peers.get("pi") as PiPeer;
  await post("/event", { type: "agent_start", generation: 1 });
  const abortCommand = fetch(`${launch.env.AGENTHUB_PI_BRIDGE_URL}/commands`, { headers: { authorization: `Bearer ${launch.env.AGENTHUB_PI_BRIDGE_TOKEN}` } }).then(response => response.json() as Promise<any>);
  for (const id of ["person-expiry-one", "person-expiry-two"]) {
    const expired = await (await post("/tool", { name: "write", toolCallId: id, sessionId: "person-session", generation: 1, args: { path: `${id}.txt`, content: id } })).json() as any;
    expect(expired.text).toContain("approval expired");
  }
  const command = (await abortCommand).command;
  expect(command.cause).toBe("approval");
  await post("/ack", { id: command.id, ok: true });
  await post("/event", { type: "agent_end", generation: 1, failed: true, error: command.reason });
  await post("/event", { type: "agent_settled", generation: 1 });
  expect(pi.state).toBe("idle");
  expect(asks).toHaveLength(2);
  // With no new agent_start to reset state, both idle human commands must still run.
  for (const id of ["person-after-stop", "person-after-stop-again"]) {
    const admission = await (await post("/budget", { unit: "tool_calls", idleUserBash: true, generation: 1 })).json() as any;
    const shell = await (await post("/tool", { name: "bash", purpose: "idle_user_bash", sessionId: "person-session", generation: 1, reservation: admission.reservation, toolCallId: id, args: { command: "printf human-after-stop; exit 7" } })).json() as any;
    expect(shell.exitCode).toBe(7); expect(shell.text).toContain("human-after-stop");
    expect(shell.text).not.toContain("approval withdrawn");
    expect(asks).toHaveLength(2); expect(pi.state).toBe("idle");
  }
  // A turn's bounded early-abort cache must not fence the person's later idle shell.
  await post("/event", { type: "agent_start", generation: 2 });
  for (let i = 0; i < 65; i++) await post("/event", { type: "tool_abort", sessionId: "person-session", generation: 2, toolCallId: `early-${i}` });
  await post("/event", { type: "agent_settled", generation: 2 });
  const cleanAdmission = await (await post("/budget", { unit: "tool_calls", idleUserBash: true, generation: 2 })).json() as any;
  const afterOverflow = await (await post("/tool", { name: "bash", purpose: "idle_user_bash", sessionId: "person-session", generation: 2, reservation: cleanAdmission.reservation, toolCallId: "person-after-abort-overflow", args: { command: "printf cache-cleared; exit 7" } })).json() as any;
  expect(afterOverflow.exitCode).toBe(7); expect(afterOverflow.text).toContain("cache-cleared");
  expect(asks).toHaveLength(2);
  // A real claimed TUI owner is stopped on handover, and the replacement keeps the recorded session.
  const replacement = await console_.request({ t: "start", peer: "pi", args: { mode: "headless" } });
  expect(replacement.ok).toBe(true);
  expect(await owner.exited).not.toBeNull();
  expect(daemon.bus.peers.get("pi")!.recoveryMetadata!().sessionId).toBe("person-session");
  expect(readFileSync(join(stateDir, "hub.log"), "utf8")).toContain("stopped for a new Pi owner");
}, 30_000);


test("Pi approval expiry count resets on an answered denial and at the actual new turn", async () => {
  const h = await approvalPi(150);
  await h.event("agent_start", { generation: 1 });
  expect((await h.call("reset-expiry-one")).text).toContain("approval expired");
  h.window(ANSWER_WINDOW_MS);
  const denied = h.call("reset-denial"), ask = await h.asked(2);
  h.window(h.expiryWindow);
  expect((await h.console_.request({ t: "permit", id: ask.id, option: "deny", surface: "console" })).ok).toBe(true);
  expect((await denied).text).toContain("did not approve");
  expect((await h.call("reset-expiry-two")).text).toContain("approval expired");
  await h.event("agent_settled", { generation: 1 });
  await h.event("agent_start", { generation: 2 });
  expect((await h.call("new-turn-expiry")).text).toContain("approval expired");
  await h.event("agent_settled", { generation: 2 });
  expect(h.pi.state).toBe("idle");
  expect(readFileSync(join(h.dir, "hub.log"), "utf8")).not.toContain("turn stopped after two unanswered approvals");
}, 30_000);

test("a failed approval event audit neither strands the grant nor logs private arguments (#253)", async () => {
  const h = await approvalPi(10_000);
  await h.event("agent_start", { generation: 1 });
  const pending = h.post("/tool", { name: "write", toolCallId: "audit-failure", sessionId: h.pi.recoveryMetadata().sessionId, generation: 1, args: { path: "audit.txt", content: "PRIVATE_APPROVAL_PAYLOAD" } });
  const ask = await h.asked(1);
  const file = join(h.dir, "events.jsonl"), saved = file + ".saved";
  renameSync(file, saved); mkdirSync(file); // force telemetry append failure, without failing the authoritative stores
  try {
    expect((await h.console_.request({ t: "permit", id: ask.id, option: "allow", surface: "console" })).ok).toBe(true);
    const result = await (await pending).json() as any;
    expect(result.failed).toBe(false);
    expect(readFileSync(join(h.dir, "audit.txt"), "utf8")).toBe("PRIVATE_APPROVAL_PAYLOAD");
    const log = readFileSync(join(h.dir, "hub.log"), "utf8");
    expect(log).toContain("permission event recording failed at answered for pi");
    expect(log).not.toContain("PRIVATE_APPROVAL_PAYLOAD");
  } finally { rmSync(file, { recursive: true }); renameSync(saved, file); }
  await h.event("agent_settled", { generation: 1 });
}, 30_000);

test("a person answering one of several parallel Pi requests keeps their expiries from stopping the turn", async () => {
  const h = await approvalPi(400);
  await h.event("agent_start", { generation: 1 });
  h.window(ANSWER_WINDOW_MS);
  const answered = h.call("parallel-answered"); const a = await h.asked(1);
  h.window(PARALLEL_EXPIRY_WINDOW_MS);
  const first = h.call("parallel-expiry-one"); await h.asked(2);
  const second = h.call("parallel-expiry-two"); await h.asked(3);
  expect((await h.console_.request({ t: "permit", id: a.id, option: "allow", surface: "console" })).ok).toBe(true);
  expect((await answered).failed).toBe(false);
  expect(existsSync(join(h.dir, "parallel-answered.txt"))).toBe(true);
  // Both parallel expiries were pending while the person answered: neither counts toward the streak.
  expect((await first).text).toContain("approval expired");
  expect((await second).text).toContain("approval expired");
  h.window(ANSWER_WINDOW_MS);
  const later = h.call("parallel-later"); const l = await h.asked(4);
  expect((await h.console_.request({ t: "permit", id: l.id, option: "deny", surface: "console" })).ok).toBe(true);
  expect((await later).text).toContain("did not approve");
  await h.event("agent_settled", { generation: 1 });
  expect(h.pi.state).toBe("idle");
  expect(readFileSync(join(h.dir, "hub.log"), "utf8")).not.toContain("turn stopped after two unanswered approvals");
}, 30_000);

test("an always-cache grant is not an answer: it does not reset the expiry streak", async () => {
  const h = await approvalPi(400);
  await h.event("agent_start", { generation: 1 });
  writeFileSync(join(h.dir, "streak-expiry-one.txt"), "a");
  writeFileSync(join(h.dir, "streak-expiry-two.txt"), "a");
  h.window(ANSWER_WINDOW_MS);
  const seed = h.call("cache-seed"); const a = await h.asked(1);
  h.window(h.expiryWindow);
  expect((await h.console_.request({ t: "permit", id: a.id, option: "always", surface: "console" })).ok).toBe(true);
  expect((await seed).failed).toBe(false);
  expect((await h.call("streak-expiry-one", "edit")).text).toContain("approval expired"); // streak 1
  const auto = await h.call("cache-auto"); // served from the always cache: no request, no answer, streak kept
  expect(auto.failed).toBe(false);
  expect(existsSync(join(h.dir, "cache-auto.txt"))).toBe(true);
  expect(h.asks).toHaveLength(2);
  expect((await h.call("streak-expiry-two", "edit")).text).toContain("approval expired"); // streak 2: stop
  for (let i = 0; i < 200 && h.pi.state !== "offline"; i++) await Bun.sleep(10);
  expect(h.pi.state).toBe("offline");
  expect(readFileSync(join(h.dir, "hub.log"), "utf8")).toContain("Pi turn stopped after two unanswered approvals");
}, 30_000);

test("an approval abort delayed until after settlement cannot tear down the idle Pi owner", async () => {
  const h = await approvalPi(40); // unsupported extension would otherwise tear down the owner
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const delayed = new Promise<void>(resolve => { release = resolve; });
  const abortTurn = h.pi.endApprovalTurn.bind(h.pi);
  h.pi.endApprovalTurn = async (generation: number, reason: string) => { entered(); await delayed; return abortTurn(generation, reason); };
  try {
    await h.event("agent_start", { generation: 1 });
    await h.call("settled-delay-one"); await h.call("settled-delay-two");
    await started; // hold the delayed continuation while native settlement arrives
    await h.event("agent_settled", { generation: 1 });
    release();
    await Bun.sleep(60);
    expect(h.pi.state).toBe("idle");
    expect(h.pi.proc.exitCode).toBeNull();
    expect(readFileSync(join(h.dir, "hub.log"), "utf8")).not.toContain("approval turn abort unsupported");
  } finally { release(); }
}, 30_000);

test("a later Pi owner failure before agent_start never inherits a settled approval reason", async () => {
  const h = await approvalPi(40, true);
  const messages: string[] = [], failures: string[] = [];
  const publish = h.pi.onMessage;
  h.pi.onMessage = (text: string, opts: any) => { messages.push(text); return publish?.(text, opts); };
  h.pi.opts.onTurnFailure = async (_envs: unknown, reason: string) => { failures.push(reason); };
  await h.pi.deliver([newEnvelope("user", "first work", { to: ["pi"] })], "first-work");
  await h.event("agent_start", { generation: 1 });
  const pending = h.nextCommand();
  await h.call("stale-reason-one"); await h.call("stale-reason-two");
  const command = await pending;
  await h.post("/ack", { id: command.id, ok: true });
  await h.event("agent_end", { generation: 1, failed: true, error: command.reason });
  await h.event("agent_settled", { generation: 1 });
  expect(messages).toHaveLength(1); expect(messages[0]).toContain("two unanswered approvals");
  await h.pi.deliver([newEnvelope("user", "unrelated next work", { to: ["pi"] })], "unrelated-work");
  h.pi.proc.kill("SIGKILL"); // accepted next delivery, no native agent_start yet
  for (let i = 0; i < 200 && h.pi.state !== "offline"; i++) await Bun.sleep(10);
  expect(h.pi.state).toBe("offline"); expect(messages).toHaveLength(2);
  expect(messages[1]).toContain("Pi turn failed");
  expect(messages[1]).not.toContain("unanswered approvals");
  expect(failures).toHaveLength(1); expect(failures[0]).toContain("SIGKILL");
}, 30_000);

test("two expiries abort the Pi turn through the budget path when the extension supports it; Pi stays attached", async () => {
  const h = await approvalPi(400, true);
  const notices: { text: string; opts: any }[] = [], deliveries: any[] = [];
  const publish = h.pi.onMessage, settle = h.pi.onDelivery;
  h.pi.onMessage = (text: string, opts: any) => { notices.push({ text, opts }); return publish?.(text, opts); };
  h.pi.onDelivery = (event: any) => { deliveries.push(event); settle?.(event); };
  const envelope = newEnvelope("user", "run the approval turn", { to: ["pi"] });
  const ownerPid = h.pi.proc.pid;
  await h.pi.deliver([envelope], "approval-delivery");
  await h.event("agent_start", { generation: 1 });
  const pending = h.nextCommand();
  expect((await h.call("turn-abort-expiry-one")).text).toContain("approval expired");
  expect((await h.call("turn-abort-expiry-two")).text).toContain("approval expired");
  const command = await pending;
  expect(command).toMatchObject({ type: "abort_budget", generation: 1, cause: "approval" });
  expect(command.reason).toContain("no person answered");
  await h.post("/ack", { id: command.id, ok: true });
  await h.event("agent_end", { generation: 1, failed: true, error: command.reason });
  await h.event("agent_settled", { generation: 1 });
  for (let i = 0; i < 200 && h.pi.state !== "idle"; i++) await Bun.sleep(10);
  expect(h.pi.state).toBe("idle");
  expect(h.pi.state).not.toBe("offline");
  const log = readFileSync(join(h.dir, "hub.log"), "utf8");
  expect(log).toContain("Pi turn stopped after two unanswered approvals");
  expect(log).not.toContain("approval turn abort unsupported");
  expect(notices).toHaveLength(1);
  expect(notices[0]!.text).toContain("Pi turn stopped after two unanswered approvals");
  expect(notices[0]!.opts.to).toEqual(["user"]);
  expect(notices[0]!.opts.inReplyTo.id).toBe(envelope.id);
  expect(h.pi.proc.pid).toBe(ownerPid);
  expect(deliveries.some((event) => event.state === "completed")).toBe(true);
  // The next delivery runs normally on the same attached Pi.
  await h.pi.deliver([newEnvelope("user", "next turn", { to: ["pi"] })], "next-delivery");
  await h.event("agent_start", { generation: 2 });
  h.window(ANSWER_WINDOW_MS);
  const again = h.call("turn-abort-next-turn"); const ask = await h.asked(3);
  expect((await h.console_.request({ t: "permit", id: ask.id, option: "allow", surface: "console" })).ok).toBe(true);
  expect((await again).failed).toBe(false);
  expect(existsSync(join(h.dir, "turn-abort-next-turn.txt"))).toBe(true);
  await h.event("agent_end", { generation: 2, text: "next turn complete" });
  await h.event("agent_settled", { generation: 2 });
  expect(notices[1]!.text).toBe("next turn complete");
  expect(h.pi.proc.pid).toBe(ownerPid);
}, 30_000);


test("a claimed headless owner cannot obtain or consume a person's idle TUI shell reservation", async () => {
  const h = await approvalPi(10_000);
  expect((await h.post("/budget", { unit: "tool_calls", idleUserBash: true, generation: 0 })).status).toBe(409);
  // Even a reservation previously recorded in memory cannot authorize another surface.
  h.pi.idleBashReservations.set("forged-headless", { generation: 0, expiresAt: Date.now() + 10_000 });
  const result = await h.post("/tool", { name: "bash", purpose: "idle_user_bash", sessionId: h.pi.recoveryMetadata().sessionId, generation: 0, reservation: "forged-headless", toolCallId: "headless-bypass", args: { command: "printf bad > forbidden.txt" } });
  expect(result.status).toBe(409);
  expect(existsSync(join(h.dir, "forbidden.txt"))).toBe(false);
}, 30_000);

test.skipIf(process.platform !== "darwin")("hub stop cancels and settles a claimed TUI person's running sandbox command", async () => {
  const config = { ...DEFAULT_CONFIG, pi: { ...DEFAULT_CONFIG.pi, enabled: true, cmd: [process.execPath, join(import.meta.dir, "fakes/pi-rpc.ts")] } };
  const h = await hub(config);
  const launch = (await h.console_.request({ t: "start", peer: "pi", args: { mode: "tui" } })).launch;
  const owner = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], { stdout: "ignore", stderr: "ignore" });
  cleanup.push(async () => { if (owner.exitCode === null) owner.kill(); await owner.exited; });
  const sessionDir = join(h.stateDir, "pi-sessions"); mkdirSync(sessionDir, { recursive: true });
  const sessionFile = join(sessionDir, "running-person.jsonl");
  writeFileSync(sessionFile, JSON.stringify({ type: "session", id: "running-person", cwd: h.stateDir }) + "\n");
  const post = (path: string, body: unknown) => fetch(`${launch.env.AGENTHUB_PI_BRIDGE_URL}${path}`, { method: "POST", headers: { authorization: `Bearer ${launch.env.AGENTHUB_PI_BRIDGE_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(body) });
  await post("/event", { type: "session_start", ownerToken: launch.env.AGENTHUB_PI_OWNER_TOKEN, pid: owner.pid, signature: processSignature(owner.pid), sessionId: "running-person", sessionFile });
  const admission = await (await post("/budget", { unit: "tool_calls", idleUserBash: true, generation: 0 })).json() as any;
  const pending = post("/tool", { name: "bash", purpose: "idle_user_bash", sessionId: "running-person", generation: 0, reservation: admission.reservation, toolCallId: "long-person", args: { command: "printf started > started.txt; sleep 2; printf bad > after-stop.txt" } }).then((response) => response.json()).catch(() => undefined);
  for (let i = 0; i < 200 && !existsSync(join(h.stateDir, "started.txt")); i++) await Bun.sleep(10);
  expect(existsSync(join(h.stateDir, "started.txt"))).toBe(true);
  await h.daemon.stop();
  await pending;
  await Bun.sleep(2_100); // outlive the program's scheduled write, including after stop returned
  expect(existsSync(join(h.stateDir, "after-stop.txt"))).toBe(false);
}, 30_000);


test("a delayed aborted old-generation tool cannot be rebound after a new Pi turn starts", async () => {
  const h = await approvalPi(10_000);
  const sessionId = h.pi.recoveryMetadata().sessionId;
  await h.event("agent_start", { generation: 1 });
  await h.event("tool_abort", { generation: 1, toolCallId: "cross-turn" });
  await h.event("agent_start", { generation: 2 });
  const old = await h.post("/tool", { name: "write", sessionId, generation: 1, toolCallId: "cross-turn", args: { path: "old-effect.txt", content: "bad" } });
  expect(old.status).toBe(409);
  expect((await old.json() as any).text).toContain("lineage");
  const legacy = await h.post("/tool", { name: "write", toolCallId: "legacy", args: { path: "old-effect.txt", content: "bad" } });
  expect(legacy.status).toBe(409);
  expect((await legacy.json() as any).text).toContain("restart Pi");
  expect(h.asks).toHaveLength(0);
  expect(existsSync(join(h.dir, "old-effect.txt"))).toBe(false);
  const current = h.call("cross-turn"), ask = await h.asked(1);
  await h.event("tool_abort", { generation: 1, toolCallId: "cross-turn" });
  expect((await h.inspect()).pendingApprovals).toBe(1);
  expect((await h.console_.request({ t: "permit", id: ask.id, option: "allow", surface: "console" })).ok).toBe(true);
  expect((await current).text).toBe("wrote cross-turn.txt");
  expect(readFileSync(join(h.dir, "cross-turn.txt"), "utf8")).toBe("cross-turn");
  await h.event("agent_settled", { generation: 2 });
}, 30_000);


test("a normal approval cannot grant after the verified OS owner dies before exit notification", async () => {
  const h = await approvalPi(10_000);
  await h.event("agent_start", { generation: 1 });
  const pending = h.call("owner-died"), ask = await h.asked(1);
  const proc = h.pi.proc;
  const exits = proc.listeners("exit");
  proc.removeAllListeners("exit"); // hold the notification, preserving the real OS identity boundary
  try {
    process.kill(proc.pid, "SIGKILL");
    for (let i = 0; i < 200 && proc.exitCode === null && proc.signalCode === null; i++) await Bun.sleep(5);
    expect(proc.signalCode).toBe("SIGKILL");
    expect((await h.console_.request({ t: "permit", id: ask.id, option: "always", surface: "console" })).ok).toBe(true);
    expect((await pending).text).toContain("withdrawn");
    expect(existsSync(join(h.dir, "owner-died.txt"))).toBe(false);
  } finally {
    for (const listener of exits) listener.call(proc, proc.exitCode, proc.signalCode);
    await pending.catch(() => undefined);
  }
}, 30_000);

test("the daemon's inference-failed catch stays quiet for a saved-but-undelivered move and reports other failures (#297)", async () => {
  // This pins the daemon's catch branch only: Tasks.escalate is stubbed to throw the typed error itself, so no
  // bus.publish runs here; AC1's literal "bus.publish fails after the write" is end-to-end for delivery_failed in
  // test/reliability.test.ts. The notice for the typed error is printed where it is thrown (assignOwner), so the
  // catch must add nothing, and never "could not be escalated" (the tail already said "escalated from A to B").
  const dir = mkdtempSync(join(tmpdir(), "pi-undelivered-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const config = { ...DEFAULT_CONFIG, pi: { ...DEFAULT_CONFIG.pi, enabled: true, cmd: [process.execPath, fakePi(dir)] } };
  const { stateDir, daemon, console_ } = await hub(config);
  const board = new Board(join(stateDir, "hub.db")); cleanup.push(() => board.close());
  const task = board.propose("claude", { title: "pi work", class: "implement" });
  board.update(task.id, "pi", "accepted", { owner: "pi", reviewer: "claude", state: "in_progress" });
  const plain = board.propose("claude", { title: "pi plain failure", class: "implement" });
  board.update(plain.id, "pi", "accepted", { owner: "pi", reviewer: "claude", state: "in_progress" });
  expect((await console_.request({ t: "start", peer: "pi", args: { mode: "headless" } })).ok).toBe(true);
  const peer = daemon.bus.peers.get("pi") as PiPeer;
  const onTurnFailure = (peer as unknown as { opts: { onTurnFailure?: (envs: unknown[], reason: string) => Promise<void> } }).opts.onTurnFailure!;
  const escalate = Tasks.prototype.escalate;
  Tasks.prototype.escalate = async function (_by: unknown, id: unknown) {
    if (id === task.id) {
      board.update(task.id, "hub", "escalated", { owner: "local", reviewer: null }, "pi inference failed; from pi");
      throw new AssignmentUndeliveredError(board.get(task.id)!, new Error("delivery journal unavailable"));
    }
    throw new Error("no route");
  };
  const beforeFailure = readFileSync(join(stateDir, "hub.log"), "utf8").length;
  try {
    await onTurnFailure([newEnvelope("pi", "failed turn", { to: ["pi"], refs: { task: String(task.id) } }), newEnvelope("pi", "failed turn", { to: ["pi"], refs: { task: String(plain.id) } })], "Pi inference failed");
  } finally {
    Tasks.prototype.escalate = escalate;
  }
  const logText = readFileSync(join(stateDir, "hub.log"), "utf8");
  const added = logText.slice(beforeFailure);
  expect(added).not.toMatch(new RegExp(`task #${task.id}\\b`, "i")); // no second notice of any wording for the typed error
  expect(logText).not.toContain(`Pi task #${task.id} could not be escalated`); // the typed error: quiet
  expect(logText).toContain(`Pi task #${plain.id} could not be escalated`); // a plain failure: the old line
}, 20_000);


/** Reproduces a native owner that exits before persisting its current history (#403). */
async function offlineUnpersistedPi() {
  const dir = mkdtempSync(join(tmpdir(), "pi-replace-"));
  const config = { ...DEFAULT_CONFIG, pi: { ...DEFAULT_CONFIG.pi, enabled: true, cmd: [process.execPath, fakePi(dir)] } };
  const h = await hub(config);
  const first = await h.console_.request({ t: "start", peer: "pi", args: { mode: "tui" } });
  expect(first.ok).toBe(true);
  const previous = h.daemon.bus.peers.get("pi") as PiPeer;
  const owner = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], { stdout: "ignore", stderr: "ignore" });
  cleanup.push(async () => { if (owner.exitCode === null) owner.kill(); await owner.exited; });
  const headers = { authorization: `Bearer ${first.launch.env.AGENTHUB_PI_BRIDGE_TOKEN}`, "content-type": "application/json" };
  const post = (body: unknown) => fetch(`${first.launch.env.AGENTHUB_PI_BRIDGE_URL}/event`, { method: "POST", headers, body: JSON.stringify(body) });
  const missing = join(h.stateDir, "pi-sessions", "never-persisted.jsonl");
  expect((await post({ type: "session_start", ownerToken: first.launch.env.AGENTHUB_PI_OWNER_TOKEN, pid: owner.pid, signature: processSignature(owner.pid), sessionId: "lost-session", sessionFile: missing })).status).toBe(200);
  const selected = join(h.stateDir, "pi-sessions", "preserved.jsonl");
  const history = JSON.stringify({ type: "session", id: "preserved-session", cwd: h.stateDir }) + "\n" + JSON.stringify({ type: "message", id: "retained-message", parentId: null }) + "\n";
  writeFileSync(selected, history);
  return { ...h, previous, owner, post, missing, selected, history, replace: (extra: Record<string, unknown> = {}) => h.console_.request({ t: "start", peer: "pi", args: { mode: "headless", sessionFile: selected, replaceSession: true, ...extra } }) };
}

test("#2108 a late pi.auto_start and conductor start preserve an unpersisted TUI owner for explicit replacement", async () => {
  // Hold the startup tool probe until a claimed owner has shut down. Both starts must recheck that owner before opening.
  const probe = Promise.withResolvers<{ available: boolean }>();
  const dir = mkdtempSync(join(tmpdir(), "pi-exited-start-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const cmd = [process.execPath, fakePi(dir)];
  let opened = 0;
  const daemon = await startDaemon({
    cwd: dir, stateDir: dir, projectId: "pi-exited-start", controlPort: 0, codexAppPort: 0, codexProxyPort: 0,
    terminal: () => ({ available: () => ({ ok: true, via: "fake" }), open: async () => { opened++; return { ok: true, via: "fake" }; } }),
    boundedTools: { ...fakeSpecTools(), specAvailable: () => probe.promise },
    config: { ...DEFAULT_CONFIG, memory: { ...DEFAULT_CONFIG.memory, enabled: false }, roles: { ...DEFAULT_CONFIG.roles, claude: ["conductor"] },
      peers: { pi: { start_mode: "tui" } }, pi: { ...DEFAULT_CONFIG.pi, enabled: true, cmd: cmd, auto_start: true } },
  });
  cleanup.push(() => daemon.stop());
  cleanup.push(() => probe.resolve({ available: false }));
  const previous = new PiPeer("pi", { cwd: dir, stateDir: dir, mode: "tui", cmd, backend: "dgx",
    relay: { url: "http://127.0.0.1:9/v1", token: "t", models: [{ id: "dgx/coding" }] }, tools: [], executeTool: async () => "ok" });
  daemon.bus.add(previous);
  await previous.start();
  const owner = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], { stdout: "ignore", stderr: "ignore" });
  cleanup.push(async () => { if (owner.exitCode === null) owner.kill(); await owner.exited; });
  const { env } = previous.tuiLaunch!;
  const post = (body: unknown) => fetch(`${env.AGENTHUB_PI_BRIDGE_URL}/event`, { method: "POST", headers: {
    authorization: `Bearer ${env.AGENTHUB_PI_BRIDGE_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(body) });
  const missing = join(dir, "pi-sessions", "missing.jsonl");
  expect((await post({ type: "session_start", sessionId: "lost", sessionFile: missing, ownerToken: env.AGENTHUB_PI_OWNER_TOKEN,
    pid: owner.pid, signature: processSignature(owner.pid) })).ok).toBe(true);
  expect(previous.state).toBe("idle");
  expect((await post({ type: "session_shutdown" })).ok).toBe(true);
  owner.kill(); await owner.exited;
  expect(previous.replacementReady).toBe(true);
  probe.resolve({ available: true });
  await until(() => readFileSync(join(dir, "hub.log"), "utf8").includes("pi.auto_start did not start Pi: Pi source session is offline"), "Pi auto-start refusal");
  const lead = await ControlClient.connect(dir, { role: "tools", peer: "claude" }); cleanup.push(() => lead.close());
  const refused = await lead.request({ t: "task", op: "hub_peer_start", args: { peer: "pi" } });
  expect(refused.ok).toBe(false);
  expect(refused.error).toContain("ahub pi --replace-session --session-file <managed-file>");
  expect(opened).toBe(0);
  expect(daemon.bus.peers.get("pi")).toBe(previous);
  const selected = join(dir, "pi-sessions", "preserved.jsonl");
  writeFileSync(selected, JSON.stringify({ type: "session", id: "preserved", cwd: dir }) + "\n");
  const client = await ControlClient.connect(dir, { role: "console" }); cleanup.push(() => client.close());
  const replaced = await client.request({ t: "start", peer: "pi", args: { mode: "headless", replaceSession: true, sessionFile: selected } });
  expect(replaced.ok).toBe(true);
  expect(daemon.bus.peers.get("pi")?.nativeSession).toBe("preserved");
  expect(existsSync(missing)).toBe(false);
}, 20_000);

test("#2108 stop closes only a proven-gone Pi terminal bridge and preserves its replacement evidence", async () => {
  const h = await offlineUnpersistedPi();
  const stop = () => h.console_.request({ t: "peer_stop", peer: "pi" });
  expect((await stop()).ok).toBe(false);
  await h.post({ type: "session_shutdown" });
  expect((await stop()).ok).toBe(false);
  expect(h.owner.exitCode).toBeNull();
  h.owner.kill(); await h.owner.exited;
  expect(await stop()).toMatchObject({ ok: true, state: "offline" });
  expect(h.daemon.bus.peers.get("pi")).toBe(h.previous);
  expect(h.previous.replacementReady).toBe(true);
  expect((await h.replace()).ok).toBe(true);
  expect(readFileSync(h.selected, "utf8")).toBe(h.history);
}, 20_000);

test("#2183 stop checks a Pi terminal owner itself instead of waiting for the next monitor tick", async () => {
  const h = await offlineUnpersistedPi();
  const stop = () => h.console_.request({ t: "peer_stop", peer: "pi" });
  const inTerminal = "belongs to a native TUI terminal; end it in its terminal";
  clearInterval((h.previous as any).ownerMonitor); // no tick runs again, so only the stop itself can see the exit
  expect((await stop()).error).toContain(inTerminal); // live owner
  const read = (h.previous as any).readOwnerSignature;
  (h.previous as any).readOwnerSignature = () => undefined;
  expect((await stop()).error).toContain(inTerminal); // unreadable identity is not an exit
  (h.previous as any).readOwnerSignature = read;
  expect(h.owner.exitCode).toBeNull();
  expect(h.previous.state).toBe("idle");
  h.owner.kill(); await h.owner.exited;
  expect(h.previous.state).toBe("idle");
  const db = new Database(join(h.stateDir, "hub.db"));
  try {
    db.query("INSERT INTO pi_tool_receipts(session,call_id,fingerprint,state) VALUES(?,?,?,'pending')").run("lost-session", "uncertain", "test");
    expect((await stop()).error).toContain("unsettled receipts");
    db.query("DELETE FROM pi_tool_receipts WHERE call_id=?").run("uncertain");
  } finally { db.close(); }
  expect(await stop()).toMatchObject({ ok: true, state: "offline" });
  expect(h.daemon.bus.peers.get("pi")).toBe(h.previous);
  expect(h.previous.replacementReady).toBe(true);
  expect(readFileSync(join(h.stateDir, "hub.log"), "utf8").split("Pi exited (owner_lost)")).toHaveLength(2); // reported once
}, 20_000);

test("explicit Pi replacement preserves history, queue and private prior identity; ordinary restart stays strict", async () => {
  const h = await offlineUnpersistedPi();
  expect((await h.replace()).error).toContain("offline, settled"); // live owner
  await h.post({ type: "agent_start", generation: 1 });
  expect((await h.replace()).error).toContain("offline, settled"); // busy owner
  await h.post({ type: "session_shutdown" });
  expect((await h.replace()).error).toContain("offline, settled"); // shutdown event alone proves no OS exit
  h.owner.kill(); await h.owner.exited;
  expect(h.previous.replacementReady).toBe(true);
  await expect(h.previous.captureResume()).rejects.toThrow("no verified persisted resume state");
  expect((await h.console_.request({ t: "start", peer: "pi", args: { mode: "tui" } })).error).toContain("no verified persisted resume state");
  expect((await h.console_.request({ t: "start", peer: "pi", args: { mode: "headless", sessionFile: h.selected } })).error).toContain("different session");
  expect((await h.replace({ sessionFile: undefined, sessionId: "preserved-session" })).error).toContain("requires --replace-session --session-file");
  h.daemon.bus.pause("pi");
  const envelope = newEnvelope("user", "retained queue", { to: ["pi"] });
  await h.daemon.bus.publish(envelope);
  const queue = h.daemon.bus.queueIds("pi");
  const result = await h.replace(); expect(result.ok).toBe(true);
  expect(h.daemon.bus.peers.get("pi")).not.toBe(h.previous);
  expect(h.daemon.bus.peers.get("pi")!.recoveryMetadata!().sessionId).toBe("preserved-session");
  expect(h.daemon.bus.queueIds("pi")).toEqual(queue);
  expect(readFileSync(h.selected, "utf8")).toBe(h.history);
  expect(existsSync(h.missing)).toBe(false);
  const records = join(h.stateDir, "pi-session-replacements"), names = readdirSync(records);
  expect(names).toHaveLength(1);
  const file = join(records, names[0]!);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ previous: { sessionId: "lost-session", sessionFile: h.missing }, selected: { sessionId: "preserved-session", sessionFile: realpathSync(h.selected) } });
});

test("Pi replacement validates preserved history and durable record before revoking the old owner", async () => {
  const h = await offlineUnpersistedPi();
  await h.post({ type: "session_shutdown" }); h.owner.kill(); await h.owner.exited;
  const bad = join(h.stateDir, "pi-sessions", "bad.jsonl");
  for (const body of ["invalid", JSON.stringify({ type: "session", id: "wrong", cwd: tmpdir() }), JSON.stringify({ type: "session", cwd: h.stateDir })]) {
    writeFileSync(bad, body);
    expect((await h.replace({ sessionFile: bad })).ok).toBe(false);
    expect(h.daemon.bus.peers.get("pi")).toBe(h.previous);
  }
  const outside = join(h.stateDir, "outside.jsonl"); writeFileSync(outside, h.history);
  expect((await h.replace({ sessionFile: outside })).error).toContain("outside the managed");
  expect(existsSync(join(h.stateDir, "pi-session-replacements"))).toBe(false);
  writeFileSync(join(h.stateDir, "pi-session-replacements"), "record writes must fail");
  expect((await h.replace()).ok).toBe(false);
  expect(h.daemon.bus.peers.get("pi")).toBe(h.previous);
  expect(readFileSync(h.selected, "utf8")).toBe(h.history);
});

test("Pi replacement refuses missing owner, peer authorization and unsettled tool receipts", async () => {
  const h = await offlineUnpersistedPi();
  const peer = await ControlClient.connect(h.stateDir, { role: "peer", peer: "claude" }); cleanup.push(() => peer.close());
  expect((await peer.request({ t: "start", peer: "pi", args: { replaceSession: true, sessionFile: h.selected } })).error).toContain("console command");
  await h.post({ type: "session_shutdown" }); h.owner.kill(); await h.owner.exited;
  const db = new Database(join(h.stateDir, "hub.db"));
  try { db.query("INSERT INTO pi_tool_receipts(session,call_id,fingerprint,state) VALUES(?,?,?,'pending')").run("lost-session", "uncertain", "test"); } finally { db.close(); }
  expect((await h.replace()).error).toContain("receipts");
  expect(h.daemon.bus.peers.get("pi")).toBe(h.previous);
  const empty = await hub({ ...DEFAULT_CONFIG, pi: { ...DEFAULT_CONFIG.pi, enabled: true, cmd: [process.execPath, join(import.meta.dir, "fakes/pi-rpc.ts")] } });
  expect((await empty.console_.request({ t: "start", peer: "pi", args: { replaceSession: true, sessionFile: h.selected } })).error).toContain("existing offline");
});


test("Pi bounded guard refusals persist exact done receipts through its real tool bridge (#141)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-bounded-refusal-"));
  const config = { ...DEFAULT_CONFIG, pi: { ...DEFAULT_CONFIG.pi, enabled: true, cmd: [process.execPath, fakePi(dir)] } };
  const { stateDir, daemon, console_ } = await hub(config, false, { repo: "owner/project" });
  const board = new Board(join(stateDir, "hub.db")); cleanup.push(() => board.close());
  const foreign = board.propose("user", { title: "foreign/repo#418", class: "review" });
  const capped = board.propose("user", { title: "#1 #2 #3 #4", class: "review" });
  for (const task of [foreign, capped]) board.update(task.id, "user", "accepted", { owner: "pi", state: "in_progress" });
  expect((await console_.request({ t: "start", peer: "pi", args: { mode: "headless" } })).ok).toBe(true);
  const peer = daemon.bus.peers.get("pi") as PiPeer;
  const db = new Database(join(stateDir, "hub.db"));
  try {
    for (const [name, args, message] of [
      ["hub_task_spec", { id: foreign.id }, "other repository"],
      ["hub_task_spec", { id: capped.id }, "too many spec references"],
      ["hub_check_start", { id: 0, check: "typecheck" }, "invalid bounded task request"],
      ["hub_check_result", { run: "invalid" }, "invalid bounded task request"],
      ["hub_check_cancel", { run: "invalid" }, "invalid bounded task request"],
    ] as const) {
      const id = `${name}-${JSON.stringify(args)}`;
      const result = await piToolCall(peer, name, args, id);
      expect(result).toEqual({ text: `error: ${message}`, failed: true });
      expect(db.query("SELECT state,result FROM pi_tool_receipts WHERE call_id=?").get(id)).toEqual({ state: "done", result: result.text });
      expect(await piToolCall(peer, name, args, id)).toEqual(result);
    }
  } finally { db.close(); }
});


test("Pi check refusals after stale/output effects remain pending and never replay (#141)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-check-posteffect-"));
  const config = { ...DEFAULT_CONFIG, pi: { ...DEFAULT_CONFIG.pi, enabled: true, cmd: [process.execPath, fakePi(dir)] } };
  const records = new Map<string, RunReceipt>(); let staleWrites = 0, consumes = 0;
  let afterConsume: (() => void) | undefined;
  const boundedTools: NonNullable<DaemonOptions["boundedTools"]> = {
    ...fakeSpecTools(),
    runner: () => ({
      available: async () => ({ available: true }), sweep: async () => [], stopAll: async () => {},
      start: (request: CheckRequest) => {
        const run = randomUUID();
        const receipt: RunReceipt = { ...request, run, status: "finished", sha: "a".repeat(40), tree: "b".repeat(40), lockfile: "c".repeat(64), excluded: 0, dependency_files: 0,
          runner: "container", image: "fixture", platform: "fixture", container: `agenthub-check-${run}`, hub_pid: process.pid, hub_signature: "fixture", created: Date.now(),
          exit: 0, timed_out: false, cancelled: false, interrupted: false, duration_ms: 1, tail: "", output_bytes: 0, truncated: false, output_withheld: false };
        records.set(run, receipt); return { run, done: Promise.resolve(receipt) };
      },
      result: async run => { const receipt = records.get(run); return receipt && { ...receipt }; },
      markStale: async run => { staleWrites++; records.get(run)!.status = "stale"; },
      consumeOutput: async () => { consumes++; if (afterConsume) afterConsume(); else throw new Error("output cleanup failed after deletion"); },
      cancel: async () => { throw new Error("unexpected cancellation"); },
    }),
  };
  const { stateDir, daemon, console_ } = await hub(config, false, { repo: "owner/project", boundedTools });
  const board = new Board(join(stateDir, "hub.db")); cleanup.push(() => board.close());
  const task = board.propose("user", { title: "Check current work", class: "implement", refs: { branch: "main" } });
  board.update(task.id, "user", "accepted", { owner: "pi", state: "in_progress" });
  expect((await console_.request({ t: "start", peer: "pi", args: { mode: "headless" } })).ok).toBe(true);
  const peer = daemon.bus.peers.get("pi") as PiPeer;
  const start = async (id: string) => JSON.parse((await piToolCall(peer, "hub_check_start", { id: task.id, check: "typecheck" }, id)).text).run as string;
  const db = new Database(join(stateDir, "hub.db"));
  try {
    const run = await start("start-stale");
    board.update(task.id, "user", "metadata", { refs: { branch: "changed-after-admission" } });
    const result = await piToolCall(peer, "hub_check_result", { run }, "stale-effect");
    expect(result.text).toContain("outcome is uncertain"); expect(staleWrites).toBe(1);
    expect(db.query("SELECT state,result FROM pi_tool_receipts WHERE call_id='stale-effect'").get()).toEqual({ state: "pending", result: null });
    expect((await piToolCall(peer, "hub_check_result", { run }, "stale-effect")).text).toContain("previous tool outcome is uncertain");
    expect(staleWrites).toBe(1);
    // A different call observes the already stale receipt before any write and can safely settle its refusal.
    expect(await piToolCall(peer, "hub_check_result", { run }, "already-stale")).toEqual({ text: "error: check unavailable: stale binding", failed: true });
    expect(staleWrites).toBe(1);
    const outputRun = await start("start-output");
    expect((await piToolCall(peer, "hub_check_result", { run: outputRun }, "output-effect")).text).toContain("outcome is uncertain");
    expect(consumes).toBe(1);
    expect(db.query("SELECT state,result FROM pi_tool_receipts WHERE call_id='output-effect'").get()).toEqual({ state: "pending", result: null });
    expect((await piToolCall(peer, "hub_check_result", { run: outputRun }, "output-effect")).text).toContain("previous tool outcome is uncertain");
    expect(consumes).toBe(1);
    const changedRun = await start("start-changed-output");
    afterConsume = () => { board.update(task.id, "user", "metadata", { refs: { branch: "changed-during-output-cleanup" } }); };
    expect((await piToolCall(peer, "hub_check_result", { run: changedRun }, "changed-output")).text).toContain("outcome is uncertain");
    expect(consumes).toBe(2);
    expect(db.query("SELECT state,result FROM pi_tool_receipts WHERE call_id='changed-output'").get()).toEqual({ state: "pending", result: null });
    expect((await piToolCall(peer, "hub_check_result", { run: changedRun }, "changed-output")).text).toContain("previous tool outcome is uncertain");
    expect(consumes).toBe(2);
  } finally { db.close(); }
});


test("Pi hub_send reports a hop-capped implicit reply instead of sent (#550)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agenthub-pi-hop-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const config = { ...DEFAULT_CONFIG, inference: { ...DEFAULT_CONFIG.inference, enabled: false }, pi: { ...DEFAULT_CONFIG.pi, enabled: true, cmd: [process.execPath, fakePi(dir)] } };
  const { daemon, console_ } = await hub(config);
  expect((await console_.request({ t: "start", peer: "pi", args: { mode: "headless", backend: "dgx" } })).ok).toBe(true);
  const peer = daemon.bus.peers.get("pi") as PiPeer;
  const launch = peer["tuiLaunch"]!;
  const dropped: string[] = [];
  daemon.bus.tap(event => { if (event.t === "envelope" && event.dropped && event.env.body === "reply past cap") dropped.push(event.dropped); });
  await peer.deliver([{ ...newEnvelope("user", "reply to this", { to: ["pi"] }), hop: MAX_HOP }]);
  const response = await fetch(`${launch.env.AGENTHUB_PI_BRIDGE_URL}/tool`, {
    method: "POST", headers: { authorization: `Bearer ${launch.env.AGENTHUB_PI_BRIDGE_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ name: "hub_send", args: { text: "reply past cap" }, toolCallId: "hop-send", sessionId: peer.recoveryMetadata().sessionId, generation: peer["budgetGeneration"] }),
  });
  const result = await response.json() as { text: string };
  expect(dropped).toEqual(["hop"]);
  expect(result.text).toBe(`not delivered: reply chain reached the hop cap (${MAX_HOP}); send a new message without reply_to`);
});

// #1053 (review of #700): a hub_ask through Pi's bridge can wait minutes. Pi installs a global undici dispatcher with a headers and body timeout (300 s in Pi 1.4.0, measured
// UND_ERR_HEADERS_TIMEOUT), and Bun resets a handler that sends no byte at its 60 s idle timeout, so the bridge streams the reply: headers at once, a space on a timer, then the JSON.
test("a hub_ask through the Pi bridge outlives a short client timeout by streaming keepalive bytes, and the late answer still completes it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agenthub-pi-ask-"));
  const config = { ...DEFAULT_CONFIG, questions: { ttl_s: 86_400, wait_ms: { pi: 6000 } }, pi: { ...DEFAULT_CONFIG.pi, enabled: true, cmd: [process.execPath, fakePi(dir)] } };
  const { daemon, console_ } = await hub(config);
  expect((await console_.request({ t: "start", peer: "pi", args: { mode: "headless" } })).ok).toBe(true);
  for (let i = 0; i < 100 && daemon.bus.stateOf("pi") !== "idle"; i++) await Bun.sleep(10);
  const pi = daemon.bus.peers.get("pi") as PiPeer & { toolKeepaliveMs: number };
  pi.toolKeepaliveMs = 200;
  const launch = pi.tuiLaunch!;
  const sessionId = pi.recoveryMetadata().sessionId;
  const ask = { questions: [{ id: "q", prompt: "Which?", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }] }] };
  const started = Date.now();
  // the client's own fetch has no timeout here; the wait is cut by the window (6 s) and the bytes before it keep the connection alive past Bun's idle timer
  const response = await fetch(`${launch.env.AGENTHUB_PI_BRIDGE_URL}/tool`, { method: "POST", headers: { authorization: `Bearer ${launch.env.AGENTHUB_PI_BRIDGE_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ name: "hub_ask", args: ask, toolCallId: "ask-1", sessionId, generation: 0 }) });
  expect(response.status).toBe(200);
  const raw = await response.text();
  expect(raw.startsWith(" ")).toBe(true); // keepalive bytes came first
  expect(raw.trim().startsWith("{")).toBe(true);
  const result = JSON.parse(raw) as { text: string };
  expect(JSON.parse(result.text)).toMatchObject({ status: "pending" });
  expect(Date.now() - started).toBeGreaterThan(5000);
}, 30_000);

test("a Pi bridge client that drops a waiting hub_ask leaves the question open for the late-answer envelope", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agenthub-pi-ask-drop-"));
  const config = { ...DEFAULT_CONFIG, questions: { ttl_s: 86_400, wait_ms: { pi: 600_000 } }, pi: { ...DEFAULT_CONFIG.pi, enabled: true, cmd: [process.execPath, fakePi(dir)] } };
  const { stateDir, daemon, console_ } = await hub(config);
  expect((await console_.request({ t: "start", peer: "pi", args: { mode: "headless" } })).ok).toBe(true);
  for (let i = 0; i < 100 && daemon.bus.stateOf("pi") !== "idle"; i++) await Bun.sleep(10);
  const pi = daemon.bus.peers.get("pi") as PiPeer & { toolKeepaliveMs: number };
  pi.toolKeepaliveMs = 100;
  const launch = pi.tuiLaunch!, sessionId = pi.recoveryMetadata().sessionId;
  const ask = { questions: [{ id: "q", prompt: "Which?", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }] }] };
  const controller = new AbortController();
  const call = fetch(`${launch.env.AGENTHUB_PI_BRIDGE_URL}/tool`, { method: "POST", signal: controller.signal, headers: { authorization: `Bearer ${launch.env.AGENTHUB_PI_BRIDGE_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ name: "hub_ask", args: ask, toolCallId: "ask-2", sessionId, generation: 0 }) }).catch(() => undefined);
  const { QuestionStore } = await import("../src/hub/questions.ts");
  const open = () => { const probe = new QuestionStore(join(stateDir, "hub.db")); try { return probe.list({ state: "open" }); } finally { probe.close(); } };
  for (let i = 0; i < 300 && !open().length; i++) await Bun.sleep(10);
  expect(open()).toHaveLength(1);
  const set = open()[0]!.set;
  await Bun.sleep(300); // the client has been receiving keepalive bytes
  controller.abort(); await call; // the client goes away mid-wait
  for (let i = 0; i < 300 && daemon.bus.stateOf("pi") === "busy"; i++) await Bun.sleep(10);
  // the row is still open: a dropped client is not a cancelled turn
  expect(open().map(row => row.set)).toEqual([set]);
  expect(await console_.request({ t: "answer", questionSet: set, answers: [{ questionId: "q", optionIds: ["b"] }] })).toMatchObject({ ok: true });
  const seen: string[] = [];
  for (let i = 0; i < 300 && !seen.length; i++) { await Bun.sleep(10); for (const row of daemon.bus.queueList("pi")) for (const env of row.originals) if (env.kind === "answer") seen.push(env.id); }
  expect(seen).toEqual([`answer-${set}`]);
}, 30_000);

/** #1447: real Bus/adapter/daemon callbacks, fake Pi only; routing is spied at the escalation boundary. */
async function continuationPi(maxContinuations = DEFAULT_CONFIG.pi.max_continuations, permissionTimeoutMs = 20,
  recovery?: { stateDir?: string; holds?: number; approved?: boolean; rejectEscalation?: boolean; offered?: boolean; enabled?: boolean }) {
  const dir = mkdtempSync(join(tmpdir(), "pi-continuation-fake-")); cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const config = { ...DEFAULT_CONFIG, batch_ms: 0,
    pi: { ...DEFAULT_CONFIG.pi, enabled: true, max_continuations: maxContinuations, continuation_recovery: recovery?.enabled ?? !!recovery, cmd: [process.execPath, fakePi(dir)] },
    inference: { ...DEFAULT_CONFIG.inference, enabled: false, triage: false }, task_sweep: { ...DEFAULT_CONFIG.task_sweep, enabled: false },
    specs: { ...DEFAULT_CONFIG.specs, enabled: false }, pii: { paths: ["private-data/"] } };
  let stateDir = recovery?.stateDir;
  if (recovery?.holds) {
    stateDir = mkdtempSync(join(tmpdir(), "pi-held-"));
    const seed = new Board(join(stateDir, "hub.db"));
    const rows = [];
    for (let i = 0; i < recovery.holds; i++) {
      const t = seed.propose("user", { title: "Held operation", class: "implement" });
      const accepted = seed.update(t.id, "pi", "accepted", { owner: "pi", reviewer: "user", state: "in_progress" });
      rows.push({ task: t.id, created: t.created, ownerGeneration: accepted.history.length - 1, peer: "pi", attempt: 1, remaining: 0,
        sessionGeneration: "a".repeat(64), failure: "b".repeat(64), head: null, dependencies: [], goalRevision: null,
        operation: randomUUID(), envelope: randomUUID(), state: "reserved" });
      if (recovery.approved) seed.update(t.id, "user", "approved", { state: "approved" });
    }
    seed.close();
    writeFileSync(join(stateDir, "pi-continuations.json"), JSON.stringify(rows));
  }
  const h = await hub(config, false, { stateDir, commit: !recovery?.stateDir, permissionTimeoutMs });
  cleanup.push(async () => { await h.daemon.stop(); rmSync(h.stateDir, { recursive: true, force: true }); });
  const board = new Board(join(h.stateDir, "hub.db")); cleanup.push(() => board.close());
  const task = board.get(1) ?? board.propose("user", { title: "Pi continuation fixture", class: "implement" });
  if (recovery?.offered) board.update(task.id, "hub", "assigned", { owner: "pi", reviewer: "user" });
  else if (!stateDir) board.update(task.id, "pi", "accepted", { owner: "pi", reviewer: "user", state: "in_progress" });
  const inspections: ReturnType<typeof newEnvelope>[] = [];
  h.daemon.bus.tap(value => {
    if (value.t !== "envelope" || value.env.from !== "hub") return;
    if (value.env.body.startsWith("Inspect the uncertain Pi")) inspections.push(value.env);
  });
  expect((await h.console_.request({ t: "start", peer: "pi", args: { mode: "headless", backend: "dgx" } })).ok).toBe(true);
  const pi = h.daemon.bus.peers.get("pi") as PiPeer;
  // #1075: `Bus.lastDeliveredTo` is recorded before `deliver` is awaited, while PiPeer registers the delivery id a few
  // lines before it sends the prompt and resolves only once that prompt is answered. Waiting on the resolved delivery
  // is therefore the first effect that proves the registration, so a native agent_start injected after it always lands
  // on a registered turn, as it does in production.
  const delivered: string[] = [], deliver = pi.deliver.bind(pi);
  pi.deliver = async (...args) => { await deliver(...args); delivered.push(...args[0].map(env => env.id)); };
  const native = pi as unknown as { tuiLaunch: { env: Record<string, string> }; proc: { pid: number; kill(signal: string): void }; opts: { onTurnFailure: NonNullable<ConstructorParameters<typeof PiPeer>[1]["onTurnFailure"]> } };
  const launch = native.tuiLaunch, metadata = pi.recoveryMetadata();
  const headers = { authorization: `Bearer ${launch.env.AGENTHUB_PI_BRIDGE_TOKEN}`, "content-type": "application/json" };
  const event = async (body: Record<string, unknown>) => {
    const response = await fetch(`${launch.env.AGENTHUB_PI_BRIDGE_URL}/event`, { method: "POST", headers, body: JSON.stringify({ sessionId: metadata.sessionId, ...body }) });
    expect(response.status).toBe(200);
  };
  await event({ type: "session_start", ownerToken: launch.env.AGENTHUB_PI_OWNER_TOKEN, pid: native.proc.pid, signature: processSignature(native.proc.pid), sessionFile: metadata.sessionFile });
  const wait = async (ready: () => boolean, label: string) => {
    const deadline = performance.now() + 5000;
    while (!ready() && performance.now() < deadline) await Bun.sleep(10);
    expect(ready(), label).toBe(true);
  };
  const continuations: ReturnType<typeof newEnvelope>[] = [];
  h.daemon.bus.tap(value => { if (value.t === "envelope" && value.env.from === "hub" && value.env.body.includes("Continuation ")) continuations.push(value.env); });
  const escalations: { by: string; id: unknown; note: string; reason: unknown }[] = [], escalate = Tasks.prototype.escalate;
  Tasks.prototype.escalate = async function (by, id, note = "by hand", reason) {
    if (id !== task.id) return escalate.call(this, by, id, note, reason);
    escalations.push({ by, id, note, reason });
    if (recovery?.rejectEscalation) throw new Error("fixture escalation refused");
    return board.get(task.id)!;
  };
  cleanup.push(() => { Tasks.prototype.escalate = escalate; });
  let generation = 0;
  const start = async (env: ReturnType<typeof newEnvelope>) => {
    // A startup inspection can reach the headless peer before the start RPC returns and the spy attaches.
    await wait(() => delivered.includes(env.id) || inspections.includes(env) && h.daemon.bus.queueMetadata("pi")
      .some(r => r.state === "accepted" && r.envelopeIds.includes(env.id)), "the Pi delivery registered the turn before agent_start");
    await event({ type: "agent_start", generation: ++generation });
    if (recovery) expect(pi.budgetEnvelopes.some(item => item.id === env.id)).toBe(true);
    else expect(pi.budgetEnvelopes.some(item => item.refs?.task === String(task.id))).toBe(true);
  };
  const publish = async () => {
    const env = newEnvelope("user", "Continue the owned fixture task", { to: ["pi"], kind: "task", refs: { task: String(task.id) } });
    expect(h.daemon.bus.publish(env)).toContain("pi"); await start(env); return env;
  };
  const fail = async (reason = "Operation aborted", ceiling = true) => {
    if (ceiling) await event({ type: "ceiling", generation, kind: PI_CEILING_KIND, unit: PI_CEILING_UNIT, count: 31, limit: 30 });
    await event({ type: "agent_end", generation, failed: true, error: reason });
    await event({ type: "agent_settled", generation });
  };
  const settle = async (cancelled = false, nextInspection?: number) => {
    await event({ type: "agent_end", generation, ...(cancelled ? { cancelled: true } : { text: "Successful fixture turn" }) });
    await event({ type: "agent_settled", generation });
    await wait(() => nextInspection === undefined ? pi.state === "idle" : !!inspections[nextInspection], "the logical turn settled");
  };
  const failureLines = () => readFileSync(join(h.stateDir, "hub.log"), "utf8").split("\n").filter(line => line.includes("Pi turn failed:"));
  const inspect = async (index = 0) => {
    await wait(() => !!inspections[index], "inspection requested for the attached owner");
    await start(inspections[index]!);
    return inspections[index]!.body.split(" ").at(-1)!;
  };
  const answer = (request_id?: string) => piToolCall(pi, "hub_checkpoint", { summary: "inspected previously attempted effects", request_id }, randomUUID());
  const status = async () => (await h.console_.request({ t: "status" })).status.piContinuations;
  const file = join(h.stateDir, "pi-continuations.json");
  const rows = () => JSON.parse(readFileSync(file, "utf8"));
  return { ...h, board, task, pi, native, metadata, event, start, publish, fail, settle, wait, continuations, escalations, failureLines,
    inspect, inspections, answer, status, file, rows };
}

test.skipIf(process.platform !== "darwin")("Pi tool sandbox receives turn hints without changing its long-lived process env", async () => {
  const h = await continuationPi(undefined, 10_000), asks: { id: string }[] = [];
  h.console_.onPush = message => { if (message.t === "permission") asks.push(message as { id: string }); };
  h.console_.send({ t: "tail" });
  expect(h.native.tuiLaunch.env.AGENTHUB_TASK_ID).toBeUndefined();
  await h.publish();
  const call = piToolCall(h.pi, "bash", { command: "printf '%s:%s:%s:%s' \"$AGENTHUB_PEER_ID\" \"$AGENTHUB_TASK_ID\" \"$AGENTHUB_TRIGGER\" \"${AGENTHUB_ATTEMPT_ID-unset}\"" }, "turn-env");
  await h.wait(() => asks.length === 1, "the sandbox command requests approval");
  expect((await h.console_.request({ t: "permit", id: asks[0]!.id, option: "allow", surface: "console" })).ok).toBe(true);
  const result = await call;
  expect(result.text).toContain(`pi:${h.task.id}:manual:unset`);
  expect(result.text).toContain("(exit 0)");
  await h.settle();
}, 20_000);

test("two real-Bus Pi ceiling continuations precede step_limit escalation on the third stop (#1447)", async () => {
  const h = await continuationPi(); await h.publish();
  for (let index = 0; index < 2; index++) {
    await h.fail(); await h.wait(() => h.continuations.length === index + 1, "a new continuation was published");
    const continuation = h.continuations[index]!;
    expect(continuation.body).toContain(`Continuation ${index + 1}/2`);
    expect(continuation.body).toContain("steps 31/30"); expect(continuation.body).toContain("hub_checkpoint");
    expect(continuation.body).toContain("what is done and what is next"); expect(continuation.body).toContain("outcome is uncertain");
    expect(h.escalations).toEqual([]); await h.start(continuation);
  }
  expect(h.continuations[0]!.id).not.toBe(h.continuations[1]!.id);
  await h.fail(); await h.wait(() => h.escalations.length === 1, "the exhausted continuation requests escalation");
  expect(h.escalations[0]).toMatchObject({ by: "hub", id: h.task.id, reason: "step_limit" });
  expect(h.escalations[0]!.note).toContain("steps 31/30"); expect(h.escalations[0]!.note).toContain("continuations used 2/2");
  expect(h.continuations).toHaveLength(2);
  expect(h.failureLines()).toHaveLength(3); expect(h.failureLines().every(line => line.includes("ceiling steps 31/30"))).toBe(true);
}, 20_000);

test("zero Pi continuations escalates the first ceiling with its distinct reason (#1447)", async () => {
  const h = await continuationPi(0); await h.publish(); await h.fail();
  await h.wait(() => h.escalations.length === 1, "the first ceiling escalates");
  expect(h.continuations).toEqual([]); expect(h.escalations[0]!.reason).toBe("step_limit");
  expect(h.escalations[0]!.note).toContain("continuations used 0/0"); expect(h.failureLines()).toHaveLength(1);
}, 20_000);

test("successful turns and renewed owner acceptance each reset Pi continuation scope (#1447)", async () => {
  const h = await continuationPi(1); await h.publish(); await h.fail();
  await h.wait(() => h.continuations.length === 1, "first continuation"); await h.start(h.continuations[0]!); await h.settle();
  await h.publish(); await h.fail(); await h.wait(() => h.continuations.length === 2, "success reset the count");
  expect(h.continuations[1]!.body).toContain("Continuation 1/1"); await h.start(h.continuations[1]!);
  h.board.update(h.task.id, "pi", "accepted", {});
  await h.fail(); await h.wait(() => h.continuations.length === 3, "new acceptance reset the scope");
  expect(h.continuations[2]!.body).toContain("Continuation 1/1"); expect(h.escalations).toEqual([]);
}, 20_000);

type PiFixture = Awaited<ReturnType<typeof continuationPi>>;

async function amendPlan(h: PiFixture) {
  const plan = { paths: ["src/changed.ts"] };
  const answer = await piToolCall(h.pi, "hub_task_accept", { id: h.task.id, plan }, randomUUID());
  expect(answer.failed, answer.text).not.toBe(true);
  expect(h.board.get(h.task.id)!.plan?.paths).toEqual(plan.paths);
}

for (const enabled of [false, true]) {
  for (const action of ["offer", "changes_requested", "reopened", "amend", "implicit", "returned", "outside"] as const) {
    for (const cause of ["ceiling", "model", "shutdown"] as const) {
      if (cause === "shutdown" && action !== "amend" && action !== "offer") continue;
      test("Pi parity recovery=" + enabled + " " + action + " then " + cause, async () => {
        const offered = action === "offer" || action === "implicit" || action === "outside";
        const h = await continuationPi(1, 20, { enabled, offered });
        const id = h.task.id;
        if (action === "changes_requested" || action === "reopened") {
          h.board.update(id, "pi", "done", { state: "in_review" });
          h.board.update(id, "user", "changes_requested", { state: "changes_requested" });
          if (action === "reopened") h.board.update(id, "hub", "reopened", { state: "in_progress" });
        }
        await h.publish();
        const before = h.board.get(id)!;
        if (offered) expect(before.state).toBe("proposed");
        if (action === "implicit") {
          const reply = await piToolCall(h.pi, "hub_task_done", { id, summary: "fixture ready for review" }, randomUUID());
          expect(reply.failed, reply.text).not.toBe(true);
          expect(h.board.get(id)!.state).toBe("in_review");
          // A task still under review cannot continue. Return it for changes without another acceptance.
          h.board.update(id, "user", "changes_requested", { state: "changes_requested" });
        } else if (action === "amend") await amendPlan(h);
        else if (action === "outside") h.board.update(id, "user", "accepted", { state: "in_progress" });
        else {
          if (action === "returned") {
            h.board.update(id, "hub", "reassigned", { owner: "other" });
            h.board.update(id, "hub", "assigned", { owner: "pi", state: "proposed" });
          }
          const reply = await piToolCall(h.pi, "hub_task_accept", { id }, randomUUID());
          expect(reply.failed, reply.text).not.toBe(true);
          expect(h.board.get(id)!.state).toBe("in_progress");
        }
        const acceptance = h.board.get(id)!.history.findLastIndex(e => e.event === "accepted");
        expect(acceptance).toBeGreaterThanOrEqual(before.history.length);
        if (cause === "shutdown") await h.event({ type: "session_shutdown" });
        else await h.fail("fixture error", cause === "ceiling");
        await h.wait(() => h.failureLines().length === 1, "failure classified");
        if (cause === "ceiling") {
          expect(h.continuations).toHaveLength(1);
          expect(h.escalations).toEqual([]);
          if (enabled) expect(h.rows()).toMatchObject([{ task: id, ownerGeneration: acceptance, attempt: 1 }]);
          await h.start(h.continuations[0]!); await h.fail();
          await h.wait(() => h.escalations.length === 1, "cap reached");
          expect(h.escalations[0]!.reason).toBe("step_limit");
          expect(h.continuations).toHaveLength(1);
          if (enabled) expect(h.rows()).toEqual([]);
        } else {
          expect(h.escalations.map(row => row.reason)).toEqual(["inference_failed"]);
          expect(h.continuations).toEqual([]);
        }
        if (!enabled) expect(existsSync(h.file)).toBe(false);
      }, 20_000);
    }
  }

  for (const cause of ["ceiling", "model"] as const) test("Pi parity recovery=" + enabled + " acceptance changes during drain after " + cause, async () => {
    const h = await continuationPi(1, 20, { enabled });
    await h.publish();
    const original = PiToolReceipts.prototype.drain;
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    PiToolReceipts.prototype.drain = async function () { entered.resolve(); await release.promise; await original.call(this); };
    try {
      await h.fail("fixture error", cause === "ceiling"); await entered.promise;
      h.board.update(h.task.id, "pi", "accepted", {});
      release.resolve();
      await h.wait(() => h.failureLines().length === 1, "failure observed after the drain");
      expect(h.continuations).toEqual([]);
      expect(h.escalations).toEqual([]);
      expect(existsSync(h.file)).toBe(false);
    } finally { release.resolve(); PiToolReceipts.prototype.drain = original; }
  }, 20_000);

  test("Pi parity recovery=" + enabled + " task remains with another owner", async () => {
    const h = await continuationPi(1, 20, { enabled });
    await h.publish();
    h.board.update(h.task.id, "hub", "reassigned", { owner: "other" });
    await h.fail();
    await h.wait(() => h.failureLines().length === 1, "failure observed after handoff");
    expect(h.continuations).toEqual([]);
    expect(h.escalations).toEqual([]);
  }, 20_000);
}

for (const end of ["success", "cap"] as const) test("Pi parity amended continuation clears its operation after " + end, async () => {
  const h = await continuationPi(1, 20, {});
  await h.publish(); await h.fail();
  await h.wait(() => h.continuations.length === 1, "first continuation");
  const first = h.rows()[0];
  await h.start(h.continuations[0]!); await amendPlan(h);
  if (end === "success") await h.settle();
  else {
    await h.fail();
    await h.wait(() => h.failureLines().length === 2, "amended ceiling classified");
    expect(h.continuations).toHaveLength(2);
    expect(h.rows()).toHaveLength(1);
    expect(h.rows()[0].operation).not.toBe(first.operation);
    expect(h.rows()[0].ownerGeneration).toBeGreaterThan(first.ownerGeneration);
    await h.start(h.continuations[1]!); await h.fail();
    await h.wait(() => h.escalations.length === 1, "new cap reached");
    expect(h.escalations[0]!.reason).toBe("step_limit");
  }
  expect(h.rows()).toEqual([]);
}, 20_000);

test("Pi recovery releases the durable slot when the continuation itself succeeds (#2507)", async () => {
  const h = await continuationPi(1, 20, {});
  await h.publish(); await h.fail();
  await h.wait(() => h.continuations.length === 1, "first continuation");
  await h.start(h.continuations[0]!); await h.settle();
  expect(h.rows()).toEqual([]);
  await h.publish(); await h.fail();
  await h.wait(() => h.continuations.length === 2, "success restored the allowance");
  expect(h.continuations[1]!.body).toContain("Continuation 1/1");
  expect(h.escalations).toEqual([]);
}, 20_000);

test("Pi recovery hands off a live model failure without retrying the held continuation (#2507)", async () => {
  const h = await continuationPi(1, 20, {});
  await h.publish(); await h.fail();
  await h.wait(() => !!h.continuations.length, "first continuation");
  const env = h.continuations[0]!;
  await h.start(env);
  await h.fail("model failed while Pi stayed online", false);
  await h.wait(() => h.pi.state === "idle" && h.failureLines().length === 2, "model failure classified");
  expect(h.daemon.bus.queueMetadata("pi").some(r => r.envelopeIds.includes(env.id) && r.state === "needs_review")).toBe(true);
  expect(h.escalations.map(row => row.reason)).toEqual(["inference_failed"]);
  expect(h.continuations).toHaveLength(1);
  expect(h.rows()[0].attempt).toBe(1);
}, 20_000);

test("Pi recovery hands off a live unsafe ceiling without continuing the held delivery (#2507)", async () => {
  const h = await continuationPi(1, 20, {});
  const env = await h.publish();
  // Hold a real bridge call across the ceiling signal, then settle it before the turn ends.
  const execute = PiToolReceipts.prototype.execute;
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  PiToolReceipts.prototype.execute = async function (...args) {
    entered.resolve(); await release.promise;
    return execute.apply(this, args);
  };
  try {
    const call = piToolCall(h.pi, "hub_task_list", {}, randomUUID());
    await entered.promise;
    await h.event({ type: "ceiling", generation: 1, kind: PI_CEILING_KIND, unit: PI_CEILING_UNIT, count: 31, limit: 30 });
    release.resolve(); await call;
  } finally { release.resolve(); PiToolReceipts.prototype.execute = execute; }
  await h.fail("Operation aborted", false);
  await h.wait(() => h.pi.state === "idle" && h.failureLines().length === 1, "unsafe ceiling classified");
  expect(h.daemon.bus.queueMetadata("pi").some(r => r.envelopeIds.includes(env.id) && r.state === "needs_review")).toBe(true);
  expect(h.escalations.map(row => row.reason)).toEqual(["step_limit"]);
  expect(h.continuations).toEqual([]);
  expect(existsSync(h.file)).toBe(false);
}, 20_000);

test("Pi recovery ignores live failure after pause (#2507)", async () => {
  const h = await continuationPi(1, 20, {});
  await h.publish();
  h.daemon.bus.pause("pi");
  await h.fail("live model failure", false);
  await h.wait(() => h.failureLines().length === 1, "failure classified");
  expect(h.escalations).toEqual([]);
  expect(h.continuations).toEqual([]);
}, 20_000);

for (const cause of ["exit", "shutdown", "failure"] as const) test("Pi recovery preserves failure handoff after " + cause + " (#2507)", async () => {
  const h = await continuationPi(1, 20, {});
  const env = await h.publish();
  if (cause === "exit") h.native.proc.kill("SIGKILL");
  else if (cause === "shutdown") await h.event({ type: "session_shutdown" });
  else await h.pi.stop(undefined, undefined, "failure");
  await h.wait(() => h.pi.state === "offline" && h.failureLines().length === 1, "offline failure classified");
  expect(h.escalations.map(row => row.reason)).toEqual(["inference_failed"]);
  expect(h.daemon.bus.queueMetadata("pi").some(r => r.envelopeIds.includes(env.id) && r.state === "needs_review")).toBe(true);
  expect(h.continuations).toEqual([]);
}, 20_000);

test("Pi recovery ignores offline failure after pause (#2507)", async () => {
  const h = await continuationPi(1, 20, {});
  await h.publish();
  h.daemon.bus.pause("pi");
  await h.event({ type: "session_shutdown" });
  await h.wait(() => h.failureLines().length === 1, "shutdown classified");
  expect(h.escalations).toEqual([]);
  expect(h.continuations).toEqual([]);
}, 20_000);

test("an explicitly aborted Pi turn is observed without escalation and resets continuation scope (#1447)", async () => {
  const h = await continuationPi(1); await h.publish(); await h.fail();
  await h.wait(() => h.continuations.length === 1, "first continuation"); await h.start(h.continuations[0]!); await h.settle(true);
  expect(h.failureLines().filter(line => line.endsWith("Pi turn failed: aborted"))).toHaveLength(1);
  expect(h.escalations).toEqual([]);
  // Cancellation stays held; only this fixture's console person settles that uncertainty before new work.
  const held = h.daemon.bus.queueList("pi").filter(row => row.state === "needs_review");
  expect(held.length).toBeGreaterThan(0);
  for (const row of held) expect((await h.console_.request({ t: "queue", op: "resolve", id: row.id, revision: row.revision, action: "discard", reason: "fixture person inspected cancelled work" })).ok).toBe(true);
  await h.publish(); await h.fail(); await h.wait(() => h.continuations.length === 2, "aborted turn reset the count");
  expect(h.continuations[1]!.body).toContain("Continuation 1/1"); expect(h.escalations).toEqual([]);
}, 20_000);

test("a real Pi model error keeps inference_failed with one bounded production diagnostic (#1447)", async () => {
  const h = await continuationPi(); await h.publish();
  const reason = "MODEL_FAILURE_CANARY " + "diagnostic ".repeat(50);
  await h.fail(reason, false); await h.wait(() => h.escalations.length === 1, "model failure escalates");
  expect(h.escalations[0]!.reason).toBe("inference_failed"); expect(h.escalations[0]!.note).toContain("model_error");
  expect(h.escalations[0]!.note).toContain(piFailureText(reason)); expect(h.continuations).toEqual([]);
  expect(h.failureLines()).toHaveLength(1); expect(h.failureLines()[0]).toContain(`model_error ${JSON.stringify(piFailureText(reason))}`);
}, 20_000);

test("a fake Pi transport process exit still requests inference_failed after going offline (#1447)", async () => {
  const h = await continuationPi(); await h.publish(); h.native.proc.kill("SIGKILL");
  await h.wait(() => h.pi.state === "offline", "the fake native transport exited");
  await h.wait(() => h.escalations.length === 1, "transport failure escalates even after offline");
  expect(h.escalations[0]!.reason).toBe("inference_failed"); expect(h.escalations[0]!.note).toContain("model_error");
  expect(h.failureLines()).toHaveLength(1); expect(h.failureLines()[0]).toContain("model_error"); expect(h.continuations).toEqual([]);
}, 20_000);

test("Pi failure handoff survives internal failure teardown while tools remain fenced (#1447)", async () => {
  const h = await continuationPi(); await h.publish();
  await h.pi.stop(undefined, undefined, "failure");
  await h.wait(() => h.failureLines().length === 1, "the internal failure was classified");
  expect(h.pi.acceptingTools).toBe(false);
  expect(h.escalations).toHaveLength(1); expect(h.escalations[0]!.reason).toBe("inference_failed");
  expect(h.failureLines()[0]).toContain("model_error"); expect(h.continuations).toEqual([]);
}, 20_000);

test("Pi failure handoff survives an unexpected native session shutdown (#1447)", async () => {
  const h = await continuationPi(); await h.publish(); await h.event({ type: "session_shutdown" });
  await h.wait(() => h.failureLines().length === 1, "the unexpected shutdown was classified");
  expect(h.pi.acceptingTools).toBe(false);
  expect(h.escalations).toHaveLength(1); expect(h.escalations[0]!.reason).toBe("inference_failed");
  expect(h.failureLines()[0]).toContain("model_error"); expect(h.continuations).toEqual([]);
}, 20_000);

test("Pi failure handoff is revoked by an explicit stop while receipt drain waits (#1447)", async () => {
  const h = await continuationPi(); await h.publish();
  const original = PiToolReceipts.prototype.drain;
  let release!: () => void, entered!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const began = new Promise<void>(resolve => { entered = resolve; });
  PiToolReceipts.prototype.drain = async function () { entered(); await held; await original.call(this); };
  try {
    await h.fail("model failed before the person stopped Pi", false); await began;
    await h.pi.stop("fixture person stopped Pi"); release();
    await h.wait(() => h.failureLines().length === 1, "the failed turn was observed after drain");
    expect(h.escalations).toEqual([]); expect(h.continuations).toEqual([]);
    expect(h.failureLines()).toHaveLength(1);
  } finally { release(); PiToolReceipts.prototype.drain = original; }
}, 20_000);

for (const classification of ["model_error", "ceiling"] as const) test(`private Pi ${classification} logs class only and no diagnostic or counter (#1447)`, async () => {
  const h = await continuationPi(); await h.publish();
  h.board.update(h.task.id, "hub", "private fixture", { signals: ["pii_path"] });
  await h.fail("PII_MODEL_REASON_CANARY", classification === "ceiling");
  await h.wait(() => h.failureLines().length === 1, "private failure classification was recorded");
  expect(h.failureLines()[0]!.endsWith(`Pi turn failed: ${classification}`)).toBe(true);
  expect(h.failureLines()[0]).not.toContain("PII_MODEL_REASON_CANARY"); expect(h.failureLines()[0]).not.toContain("31/30");
  expect(h.continuations).toEqual([]); expect(h.escalations).toEqual([]);
}, 20_000);

for (const unsafe of ["secret", "private-path"] as const) test(`Pi screens raw ${unsafe} content beyond the clipping bound before any failure diagnostic (#1447)`, async () => {
  const h = await continuationPi(); await h.publish();
  const tail = unsafe === "secret" ? `ghp_${"A".repeat(36)}` : "private-data/CASE_PRIVATE_CANARY.txt";
  const reason = "PUBLIC_PREFIX_CANARY ".repeat(20) + tail;
  await h.fail(reason, false); await h.wait(() => h.escalations.length === 1, "unsafe diagnostic was screened");
  expect(h.failureLines()[0]!.endsWith("Pi turn failed: model_error")).toBe(true);
  expect(h.failureLines()[0]).not.toContain("PUBLIC_PREFIX_CANARY"); expect(h.failureLines()[0]).not.toContain(tail);
  expect(h.escalations[0]!.note).toContain("model_error"); expect(h.escalations[0]!.note).toContain("Inspect");
  expect(h.escalations[0]!.note).not.toContain("PUBLIC_PREFIX_CANARY"); expect(h.escalations[0]!.note).not.toContain(tail);
}, 20_000);

test("#1447 known preflight limit: host-busy Pi refuses cancelled-task tools before its held prompt reaches native input", async () => {
  const h = await continuationPi(), options = h.pi["opts"], selectModel = options.selectModel!, sendRpc = h.pi["sendRpc"];
  let entered = false, released = false, release!: () => void;
  const barrier = new Promise<void>(resolve => { release = () => { released = true; resolve(); }; });
  const prompts: string[] = [];
  options.selectModel = async envs => { entered = true; await barrier; return selectModel(envs); };
  h.pi["sendRpc"] = async command => { if (command.type === "prompt") prompts.push(String(command.message)); return sendRpc.call(h.pi, command); };
  try {
    const input = newEnvelope("user", "Preflight task input fixture", { to: ["pi"], kind: "task", refs: { task: String(h.task.id) } });
    expect(h.daemon.bus.publish(input)).toContain("pi");
    await h.wait(() => entered, "actual Pi model-selection preflight reached its fixture barrier");
    expect(h.pi.state).toBe("busy"); expect(prompts).toEqual([]); expect(released).toBe(false);
    const cancelled = await h.console_.request({ t: "task", op: "hub_task_cancel", args: { id: h.task.id, reason: "Cancel while native input is held" } });
    expect(cancelled.ok === true, String(cancelled.error ?? "")).toBe(true);
    const pending = () => h.daemon.bus.pendingEnvelopes("pi").find(env => env.refs?.task === String(h.task.id) && env.body.includes("cancelled. Stop working on it."));
    await h.wait(() => !!pending(), "the stop notice is retained while host preflight is busy");
    expect(pending()!.priority).toBe("important"); expect(prompts).toEqual([]);
    const before = h.board.get(h.task.id)!;
    const launch = h.native.tuiLaunch, headers = { authorization: `Bearer ${launch.env.AGENTHUB_PI_BRIDGE_TOKEN}`, "content-type": "application/json" };
    const call = async (name: string, args: object) => {
      const response = await fetch(`${launch.env.AGENTHUB_PI_BRIDGE_URL}/tool`, { method: "POST", headers,
        body: JSON.stringify({ name, args, toolCallId: `preflight-${name}`, sessionId: h.metadata.sessionId, generation: 0 }) });
      return await response.json() as { text: string; failed: boolean };
    };
    const done = await call("hub_task_done", { id: h.task.id, summary: "PREFLIGHT_LATE_DONE_CANARY" });
    expect(done.failed).toBe(true); expect(done.text).toMatch(/owner|cancelled|closed/);
    // Pi gets no new checkpoint capability/waiter here: the existing no-pending-request refusal must hold.
    const checkpoint = await call("hub_checkpoint", { summary: "PREFLIGHT_LATE_CHECKPOINT_CANARY" });
    expect(checkpoint.failed).toBe(true); expect(checkpoint.text).toMatch(/checkpoint|capability|available/);
    expect(h.board.get(h.task.id)).toEqual(before);
    expect(existsSync(join(h.stateDir, "context-checkpoint-pi.json"))).toBe(false);
    expect(prompts).toEqual([]); expect(released).toBe(false);
    // This barrier forces the window. Its real-world duration is not measured, and host busy is not native consumption.
    release(); await h.wait(() => prompts.length > 0, "the already-started host delivery reaches native input only after release");
    expect(prompts[0]).toContain("Preflight task input fixture");
    await h.event({ type: "agent_start", generation: 1 });
    await h.event({ type: "agent_end", generation: 1, text: "Observed cancelled task; no work performed" });
    await h.event({ type: "agent_settled", generation: 1 });
  } finally { release(); options.selectModel = selectModel; h.pi["sendRpc"] = sendRpc; }
}, 20_000);

test("Pi check commits its managed worktree and runs the exact recorded head (#1549)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-check-worktree-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const config = { ...DEFAULT_CONFIG, pi: { ...DEFAULT_CONFIG.pi, enabled: true, cmd: [process.execPath, fakePi(dir)] } };
  const requests: CheckRequest[] = []; let busy = false;
  const boundedTools: NonNullable<DaemonOptions["boundedTools"]> = {
    ...fakeSpecTools(), runner: () => ({
      available: async () => ({ available: true }), sweep: async () => [], stopAll: async () => {},
      start: request => {
        if (busy) throw new PreEffectToolRefusal("busy");
        requests.push(request);
        return { run: randomUUID(), done: new Promise<RunReceipt>(() => {}) };
      },
      result: async () => undefined, markStale: async () => {}, consumeOutput: async () => {}, cancel: async () => {},
    }),
  };
  const { stateDir, daemon, console_ } = await hub(config, false, { commit: true, boundedTools });
  expect(hubGitSync(["-C", stateDir, "config", "core.excludesFile", "/dev/null"], { encoding: "utf8" }).status).toBe(0);
  const board = new Board(join(stateDir, "hub.db")); cleanup.push(() => board.close());
  const task = board.propose("user", { title: "Edit fixture", class: "implement" });
  board.update(task.id, "user", "assigned", { owner: "pi" });
  expect((await console_.request({ t: "start", peer: "pi", args: { mode: "headless" } })).ok).toBe(true);
  const peer = daemon.bus.peers.get("pi") as PiPeer;
  expect((await piToolCall(peer, "hub_task_accept", { id: task.id }, "check-accept")).failed).not.toBe(true);
  const worktree = join(stateDir, ".worktrees", `pi-${task.id}`);
  writeFileSync(join(worktree, ".env"), "fixture secret\n");
  const refused = await piToolCall(peer, "hub_check_start", { id: task.id, check: "typecheck" }, "managed-refused");
  expect(refused.failed).toBe(true);
  expect(refused.text).toContain("will not commit");
  expect(refused.text).toContain("hub_check_start");
  expect(requests).toHaveLength(0);
  rmSync(join(worktree, ".env"));
  writeFileSync(join(worktree, "fixture.txt"), "first change\n");
  const result = await piToolCall(peer, "hub_check_start", { id: task.id, check: "typecheck" }, "managed-check");
  expect(result.failed).not.toBe(true);
  const saved = board.get(task.id)!;
  expect(saved.refs.commit).toMatch(/^[0-9a-f]{40}$/);
  expect(saved.refs.branch).toBe(`task/${task.id}-pi`);
  expect(requests[0]).toMatchObject({ task: task.id, owner: "pi", ref: saved.refs.commit, revision: saved.history.length });
  busy = true;
  writeFileSync(join(worktree, "fixture.txt"), "second change\n");
  const rejected = await piToolCall(peer, "hub_check_start", { id: task.id, check: "typecheck" }, "managed-busy");
  expect(rejected.failed).toBe(true);
  expect(rejected.text).toContain("outcome is uncertain");
  const updated = board.get(task.id)!;
  expect(updated.refs.commit).toMatch(/^[0-9a-f]{40}$/);
  expect(updated.refs.commit).not.toBe(saved.refs.commit);
  const db = new Database(join(stateDir, "hub.db"));
  try { expect(db.query("SELECT state,result FROM pi_tool_receipts WHERE call_id='managed-busy'").get()).toEqual({ state: "pending", result: null }); }
  finally { db.close(); }
});

test("#1967 AC1: a Pi owner killed by a signal logs a distinct cause and restarts once; the same cause again within ten minutes does not", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-auto-signal-")), trigger = join(dir, "exit-now");
  const config = { ...DEFAULT_CONFIG, peers: HEADLESS_PI, pi: { ...DEFAULT_CONFIG.pi, enabled: true, auto_start: true,
    cmd: [process.execPath, join(import.meta.dir, "fakes/pi-rpc.ts"), "--exit-trigger", trigger, "--exit-consume-trigger", "--exit-signal", "SIGKILL"] } };
  const { stateDir, daemon, console_ } = await hub(config);
  const notices: string[] = [];
  console_.onPush = (m) => { if (m.t === "notice") notices.push(String(m.line)); }; console_.send({ t: "tail" });
  for (let i = 0; i < 200 && daemon.bus.stateOf("pi") !== "idle"; i++) await Bun.sleep(5);
  expect(daemon.bus.stateOf("pi")).toBe("idle");
  const original = daemon.bus.peers.get("pi") as PiPeer;
  writeFileSync(trigger, "exit");
  for (let i = 0; i < 300 && (daemon.bus.peers.get("pi") === original || daemon.bus.stateOf("pi") !== "idle"); i++) await Bun.sleep(5);
  expect(daemon.bus.peers.get("pi")).not.toBe(original);
  expect(daemon.bus.stateOf("pi")).toBe("idle");
  writeFileSync(trigger, "exit again");
  for (let i = 0; i < 300 && !notices.some((line) => line.includes("same cause signal:SIGKILL repeated within 10 minutes")); i++) await Bun.sleep(5);
  expect(notices.some((line) => line.includes("same cause signal:SIGKILL repeated within 10 minutes"))).toBe(true);
  expect(daemon.bus.stateOf("pi")).toBe("offline");
  const exits = readFileSync(join(stateDir, "hub.log"), "utf8").split("\n").filter((line) => line.includes("Pi exit:"));
  expect(exits).toHaveLength(2);
  expect(exits.every((line) => line.includes("reason=signal:SIGKILL") && line.includes("signal=SIGKILL") && line.includes("lastEvent="))).toBe(true);
});

async function pendingPiReceipts() {
  const h = await offlineUnpersistedPi();
  const db = new Database(join(h.stateDir, "hub.db"));
  cleanup.push(() => db.close());
  db.run("INSERT INTO pi_tool_receipts(session,call_id,fingerprint,state) VALUES ('lost-session','call','fp','pending'),('earlier','other','fp2','pending')");
  const receipts = (extra: Record<string, unknown> = {}) => h.console_.request({ t: "pi_receipts", peer: "pi", ...extra });
  const plain = () => h.console_.request({ t: "start", peer: "pi", args: { mode: "tui" } });
  const terminal = () => h.console_.request({ t: "peer_start", peer: "pi" });
  expect(h.previous.state).toBe("idle");
  expect((await h.post({ type: "session_shutdown" })).ok).toBe(true);
  expect(h.previous.state).toBe("offline");
  const exit = async () => { h.owner.kill(); await h.owner.exited; expect(h.previous.replacementReady).toBe(true); };
  return { ...h, db, receipts, plain, terminal, exit };
}

test("#2247 both starts and replacement point to confirmed abandonment across sessions", async () => {
  const h = await pendingPiReceipts();
  await h.exit();
  for (const request of [h.plain, h.terminal, h.replace]) {
    const refusal = await request();
    expect(refusal.ok).toBe(false);
    expect(refusal.error).toContain("2 unsettled");
    expect(refusal.error).toContain("ahub pi --abandon-receipts");
    expect(refusal.error).not.toContain("--replace-session");
  }
  const list = await h.receipts();
  expect(list).toMatchObject({ ok: true, count: 2, abandoned: false, sessions: [
    { session: "earlier", count: 1, tools: ["unknown"] }, { session: "lost-session", count: 1, tools: ["unknown"] },
  ] });
  expect(list.fingerprint).toMatch(/^[0-9a-f]{64}$/);
  const confirm = list.fingerprint;
  const peer = await ControlClient.connect(h.stateDir, { role: "peer", peer: "claude" });
  cleanup.push(() => peer.close());
  for (const extra of [{}, { confirm }]) expect((await peer.request({ t: "pi_receipts", peer: "pi", ...extra })).ok).toBe(false);
  for (const extra of [{ confirm: null }, { confirm: true }, { confirm: "0".repeat(64) }, { confirm, actor: "user" }, { confirm, peer: "other" }]) {
    expect((await h.receipts(extra)).ok).toBe(false);
  }
  expect(h.db.query("SELECT state FROM pi_tool_receipts").all()).toEqual([{ state: "pending" }, { state: "pending" }]);
  expect((await h.replace()).ok).toBe(false);
  expect(await h.receipts({ confirm })).toMatchObject({ ok: true, count: 2, sessions: list.sessions, abandoned: true });
  expect((await h.receipts({ confirm })).ok).toBe(false);
  expect(h.db.query("SELECT state FROM pi_tool_receipts").all()).toEqual([{ state: "abandoned" }, { state: "abandoned" }]);
  expect(h.db.query("SELECT actor,session,count FROM pi_receipt_abandonments ORDER BY session").all()).toEqual([
    { actor: "user", session: "earlier", count: 1 }, { actor: "user", session: "lost-session", count: 1 },
  ]);
  expect(readFileSync(join(h.stateDir, "hub.log"), "utf8")).toContain("abandoned");
  expect(h.daemon.bus.peers.get("pi")).toBe(h.previous);
  expect((await h.plain()).error).toContain("ahub pi --replace-session");
  expect((await h.replace({ mode: "tui" })).ok).toBe(true);
  const records = join(h.stateDir, "pi-session-replacements"), files = readdirSync(records);
  expect(files).toHaveLength(1);
  expect(JSON.parse(readFileSync(join(records, files[0]!), "utf8"))).toMatchObject({
    previous: { sessionId: "lost-session" }, selected: { sessionId: "preserved-session" },
  });
  expect(readFileSync(h.selected, "utf8")).toBe(h.history);
}, 20_000);

test("#2247 live, unknown and restored owners without a PID never get unusable recovery commands", async () => {
  const h = await pendingPiReceipts();
  const refused = async (confirm: string) => {
    expect(h.previous.replacementReady).toBe(false);
    for (const request of [h.plain, h.terminal, h.replace, h.receipts, () => h.receipts({ confirm })]) {
      const result = await request();
      expect(result.ok).toBe(false);
      expect(result.error).not.toMatch(/--replace-session|--abandon-receipts/);
    }
    expect((await h.replace()).error).toContain("offline, settled");
    expect(h.daemon.bus.peers.get("pi")).toBe(h.previous);
    expect(existsSync(join(h.stateDir, "pi-session-replacements"))).toBe(false);
    expect(h.db.query("SELECT state FROM pi_tool_receipts").all()).toEqual([{ state: "pending" }, { state: "pending" }]);
  };
  await refused("0".repeat(64));
  const owner = h.previous as any, signature = owner.ownerSignature;
  owner.ownerSignature = undefined;
  await refused("0".repeat(64));
  owner.ownerSignature = signature;
  await h.exit();
  const { fingerprint } = await h.receipts();
  expect(fingerprint).toBeString();
  owner.activeTools = 1;
  await refused(fingerprint);
  owner.activeTools = 0;
  // Restored metadata alone cannot attest to the exit of the original process.
  owner.ownerPid = undefined;
  owner.ownerSignature = undefined;
  await refused(fingerprint);
  expect(h.db.query("SELECT * FROM pi_receipt_abandonments").all()).toEqual([]);
  expect(readFileSync(h.selected, "utf8")).toBe(h.history);
  h.db.run("UPDATE pi_tool_receipts SET state='done'");
  for (const start of [h.plain, h.terminal]) {
    const result = await start();
    expect(result.ok).toBe(false);
    expect(result.error).toContain("no verified persisted resume state");
    expect(result.error).not.toMatch(/--replace-session|--abandon-receipts/);
  }
}, 20_000);

async function piReceiptControl() {
  const { dispatchControlMessage } = await import("../src/hub/control/dispatch.ts");
  type Scope = import("../src/hub/control/scope.ts").DaemonScope;
  type Message = import("../src/hub/control/scope.ts").ControlMessage;
  const h = await pendingPiReceipts();
  await h.exit();
  const ledger = new PiToolReceipts(join(h.stateDir, "hub.db"));
  cleanup.push(() => ledger.close());
  const approvals = new Map<string, { peer: string }>();
  const ports = {
    bus: h.daemon.bus, permissions: approvals, permissionChanges: new Map<string, Promise<void>>(), piReceiptLedgers: new Map([["pi", ledger]]),
    definitionOf: () => ({ start: { daemonPort: "pi-rpc" }, kind: "pi" }), membershipAllowed: () => true,
    recoveryActive: () => false, stopping: false, starting: new Map(), requestedPeerStops: new Set(), rosterChanging: undefined,
  };
  const scope = ports as unknown as Scope;
  const dispatch = (msg: Record<string, unknown>, reply: Message["reply"], instructed = false, target = scope) =>
    dispatchControlMessage(target, {
      c: { authed: true, role: "console", ...(instructed ? { instructed: {} } : {}) } as Message["c"],
      sock: {} as Message["sock"], msg: { t: "pi_receipts", peer: "pi", rid: 1, ...msg }, reply,
    });
  const send = (msg: Record<string, unknown>, instructed = false, target = scope) => {
    const replies: Record<string, unknown>[] = [];
    dispatch(msg, body => { replies.push(body); }, instructed, target);
    expect(replies).toHaveLength(1);
    return replies[0]!;
  };
  return { h, ledger, approvals, ports, scope, send, dispatch };
}

test("#2247 a failed confirmation reply after commit never reports a storage refusal", async () => {
  const { h, ledger, send, dispatch } = await piReceiptControl();
  const { fingerprint } = send({});
  const replies: Record<string, unknown>[] = [];
  dispatch({ confirm: fingerprint }, body => {
    replies.push(body);
    if (body.ok) throw new Error("send failed");
  });
  expect(ledger.unsettledCount).toBe(0);
  expect(h.db.query("SELECT * FROM pi_receipt_abandonments").all()).toHaveLength(2);
  expect(replies).toEqual([
    expect.objectContaining({ ok: true, count: 2, abandoned: true }),
    expect.objectContaining({ ok: false, outcome: "unknown", error: expect.stringContaining("pi_receipt_abandonments") }),
  ]);
  expect(replies[1]!.error).not.toContain("selection changed");
}, 20_000);

test("#2247 a permission change blocks both Pi receipt requests until that peer settles", async () => {
  const { h, ports, scope, send } = await piReceiptControl();
  const { piReceiptRefusal } = await import("../src/hub/control/pi-receipts.ts");
  const { fingerprint } = send({});
  ports.permissionChanges.set("pi", Promise.resolve());
  const preview = send({}), confirmation = send({ confirm: fingerprint });
  expect([preview.ok, confirmation.ok]).toEqual([false, false]);
  expect(piReceiptRefusal(scope, "pi", h.previous)).not.toContain("--abandon-receipts");
  expect(h.db.query("SELECT * FROM pi_receipt_abandonments").all()).toEqual([]);
  ports.permissionChanges.delete("pi");
  ports.permissionChanges.set("other", Promise.resolve());
  expect(send({}).fingerprint).toBe(fingerprint);
  expect(send({ confirm: fingerprint })).toMatchObject({ ok: true, count: 2, abandoned: true });
}, 20_000);

test("#2247 console admission rechecks approvals and lifecycle holds even after a valid preview", async () => {
  const { h, ledger, approvals, ports, scope, send } = await piReceiptControl();
  const { checkPiReplacement, piReceiptRefusal } = await import("../src/hub/control/pi-receipts.ts");
  type Scope = import("../src/hub/control/scope.ts").DaemonScope;
  const { fingerprint } = send({});
  expect(fingerprint).toBeString();
  expect(send({ confirm: fingerprint }, true).ok).toBe(false);
  expect(send({ t: "start", args: { replaceSession: true, sessionFile: h.selected } }, true).ok).toBe(false);
  for (const hold of [{ recoveryActive: () => true }, { stopping: true }, { starting: new Map([["pi", {}]]) },
    { requestedPeerStops: new Set(["pi"]) }, { rosterChanging: "pi" }, { membershipAllowed: () => false }]) {
    const held = { ...ports, ...hold } as unknown as Scope;
    expect(send({}, false, held).ok).toBe(false);
    expect(send({ confirm: fingerprint }, false, held).ok).toBe(false);
  }
  approvals.set("pending", { peer: "pi" });
  expect(send({}).ok).toBe(false);
  expect(send({ confirm: fingerprint }).ok).toBe(false);
  expect(piReceiptRefusal(scope, "pi", h.previous)).not.toMatch(/--replace-session|--abandon-receipts/);
  expect(checkPiReplacement(scope, "pi", h.previous, { sessionFile: h.selected })).toMatchObject({ ok: false, error: expect.stringContaining("offline, settled") });
  approvals.clear();
  expect(send({}).fingerprint).toBe(fingerprint);
  expect(ledger.unsettledCount).toBe(2);
  expect(h.db.query("SELECT * FROM pi_receipt_abandonments").all()).toEqual([]);
}, 20_000);

test("Pi recovery disabled creates no continuation file or inspection request", async () => {
  const h = await continuationPi(1);
  await h.publish(); await h.fail();
  await h.wait(() => h.continuations.length === 1, "legacy continuation");
  expect(existsSync(h.file)).toBe(false);
  expect(await h.status()).toBeUndefined();
  expect(h.inspections).toHaveLength(0);
}, 20_000);

for (const answer of [false, true]) test("Pi recovery inspection turn preserves the spent slot across restart, answered=" + answer, async () => {
  const h = await continuationPi(1, 20, { holds: 1 });
  const id = await h.inspect();
  expect(await h.status()).toMatchObject({ held: [{ task: h.task.id, used: 1 }] });
  if (answer) {
    expect((await h.answer()).failed).toBe(true);
    expect((await h.answer("pi-recovery-wrong")).failed).toBe(true);
    const db = new Database(join(h.stateDir, "hub.db"));
    try {
      db.run("INSERT INTO pi_tool_receipts(session,call_id,fingerprint,state) VALUES ('lost','other','fp','pending')");
      expect((await h.answer(id)).failed).toBe(true);
      expect(h.rows()[0].state).toBe("held");
      db.run("DELETE FROM pi_tool_receipts WHERE session='lost'");
    } finally { db.close(); }
    expect((await h.answer(id)).text).toContain("inspection acknowledged");
    expect((await h.answer(id)).failed).toBe(true);
  }
  await h.settle();
  expect(h.rows()[0]).toMatchObject({ state: answer ? "published" : "held", attempt: 1 });
  await h.daemon.stop();
  const second = await continuationPi(1, 20, { stateDir: h.stateDir, rejectEscalation: true });
  if (!answer) {
    const next = await second.inspect();
    expect(next).not.toBe(id);
    expect((await second.answer(id)).failed).toBe(true);
    await second.settle();
  }
  await second.publish(); await second.fail();
  await second.wait(() => second.escalations.length === 1, "cap one survived a new native session");
  expect(second.escalations[0]!.reason).toBe("step_limit");
  expect(second.continuations).toHaveLength(0);
  expect(second.rows()[0]).toMatchObject({ state: answer ? "published" : "held", attempt: 1 });
}, 30_000);

test("Pi recovery binds separate operations and refuses an old acceptance", async () => {
  const h = await continuationPi(1, 20, { holds: 2 });
  const first = await h.inspect();
  expect((await h.answer(first)).text).toContain("inspection acknowledged");
  expect((await h.status()).held).toEqual([{ task: 2, used: 1 }]);
  await h.settle(false, 1);
  const second = await h.inspect(1);
  expect(first).not.toBe(second);
  h.board.update(2, "pi", "accepted", {});
  expect((await h.answer(second)).failed).toBe(true);
  expect((await h.status()).held).toHaveLength(1);
  await h.settle(false, 2);
  const third = await h.inspect(2);
  expect(third).not.toBe(second);
  expect((await h.answer(third)).text).toContain("inspection acknowledged");
  await h.settle();
  expect((await h.status()).held).toEqual([]);
  await h.publish(); await h.settle();
  expect(h.rows().map((r: { task: number }) => r.task)).toEqual([2]);
}, 30_000);

test("Pi recovery keeps the hold while approved and after withdrawal at cap one", async () => {
  const h = await continuationPi(1, 20, { holds: 1, approved: true });
  expect((await h.status()).held).toEqual([]);
  expect(h.rows()[0].state).toBe("held");
  expect(h.inspections).toHaveLength(0);
  await h.daemon.stop();
  const second = await continuationPi(1, 20, { stateDir: h.stateDir });
  expect((await second.status()).held).toEqual([]);
  expect(second.rows()[0].state).toBe("held");
  expect(second.inspections).toHaveLength(0);
  second.board.update(second.task.id, "user", "changes_requested", { state: "changes_requested" }, "withdraw approval", {}, second.task.history.length);
  expect((await second.status()).held).toEqual([{ task: second.task.id, used: 1 }]);
  await second.publish(); await second.fail();
  await second.wait(() => second.escalations.length === 1, "a withdrawn approval grants no extra continuation");
  expect(second.continuations).toHaveLength(0);
  expect(second.rows()[0].state).toBe("held");
}, 30_000);

test("Pi recovery joins a reserved slot to the persisted envelope and defers to needs_review", async () => {
  const h = await continuationPi(1, 20, {});
  await h.publish(); await h.fail();
  await h.wait(() => !!h.continuations.length, "durable continuation");
  await h.start(h.continuations[0]!); await h.settle(true);
  const [row] = h.rows();
  expect(row).toMatchObject({ envelope: h.continuations[0]!.id, state: "published", attempt: 1 });
  expect(h.daemon.bus.queueMetadata("pi").some(r => r.envelopeIds.includes(row.envelope) && r.state === "needs_review")).toBe(true);
  await h.daemon.stop();
  writeFileSync(h.file, JSON.stringify([{ ...row, state: "reserved" }]));
  const second = await continuationPi(1, 20, { stateDir: h.stateDir });
  expect(second.rows()[0]).toEqual(row);
  expect(second.inspections).toHaveLength(0);
  expect(second.continuations).toHaveLength(0);
  expect(second.daemon.bus.queueMetadata("pi").some(r => r.envelopeIds.includes(row.envelope) && r.state === "needs_review")).toBe(true);
}, 30_000);

test("Pi recovery cannot be settled by a quota or context checkpoint, a private turn or a forged control call", async () => {
  const h = await continuationPi(1, 20, { holds: 1 });
  const request_id = await h.inspect();
  const status = (await h.console_.request({ t: "status" })).status;
  expect(statusAttention(status).some(item => item.text.includes("Pi continuation held for task #1, 1 used"))).toBe(true);
  // Pi has no pressure-checkpoint capability. Supply the existing waiter at the dispatch boundary only.
  for (const reason of ["quota", "context"]) {
    let done = "", attempted = false;
    const scope = { definitionOf: () => undefined, opts: { stateDir: h.stateDir }, config: { memory: { enabled: false } },
      checkpointWaits: new Map([["pi", { reason, requestId: "pressure", valid: () => true, done: (value: string) => { done = value; } }]]),
      reconcilePi: () => { attempted = true; return true; }, turns: new Map(), tasks: { nameable: () => true }, contextPii: () => false,
      event() {}, notify() {}, budget: { checkpointed() {} } } as unknown as DaemonScope;
    const call = (id: string | undefined, native = true, pii = false) =>
      taskOpPart1(scope, "pi", "hub_checkpoint", { request_id: id, summary: "pressure" }, native, pii, undefined, false);
    await expect(call(request_id, false)).rejects.toThrow("stale or held");
    await expect(call(request_id, true, true)).rejects.toThrow("stale or held");
    await call(reason === "context" ? "pressure" : undefined);
    expect(done).toBe("pressure");
    expect(attempted).toBe(false);
    expect(h.rows()[0].state).toBe("held");
  }
  await h.settle();
}, 20_000);

test("Pi recovery spends a single allowance and clears only after successful escalation at the cap", async () => {
  const h = await continuationPi(1, 20, {});
  await h.publish(); await h.fail();
  await h.wait(() => !!h.continuations.length, "reserved and delivered");
  await h.start(h.continuations[0]!);
  await h.fail();
  await h.wait(() => h.escalations.length === 1 && h.rows().length === 0, "escalation returned");
  expect(h.escalations[0]!.note).toContain("continuations used 1/1");
  expect(h.continuations).toHaveLength(1);
}, 20_000);
