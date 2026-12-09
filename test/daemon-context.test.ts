import { until350TriesAt10Ms as until } from "./helpers/until.ts";
import { FakeMemoryClient } from "./fakes/mem-worker.ts";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, statSync, existsSync, mkdirSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { startDaemon, DEFAULT_CONFIG } from "../src/hub/daemon.ts";
import { AcpPeer } from "../src/adapters/acp.ts";
import { ControlClient } from "../src/hub/control-client.ts";
import { ContextWindows } from "../src/hub/context-window.ts";
import { newEnvelope, USER } from "../src/hub/envelope.ts";
import { readEvents } from "../src/hub/events.ts";
import { startFakeMemWorker } from "./fakes/mem-worker.ts";
import { WsPeer } from "../src/adapters/channel-peer.ts";
import { Budget } from "../src/hub/budget.ts";
import { Board } from "../src/hub/board.ts";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });
async function fixture(gate = 0.8, reviewOther = false, wipLimits?: Record<string, number>, extra: Partial<typeof DEFAULT_CONFIG> = {}, withTask = true) {
  const cwd = mkdtempSync(join(tmpdir(), "ahub-context-")); cleanup.push(() => rmSync(cwd, { recursive: true, force: true }));
  const mem = startFakeMemWorker(); cleanup.push(mem.stop);
  mkdirSync(join(cwd, ".agenthub"));
  if (wipLimits) writeFileSync(join(cwd, ".agenthub", "config.json"), JSON.stringify({ tasks: { wip_limits: wipLimits } }));
  const routing = readFileSync(join(import.meta.dir, "../templates/routing.toml"), "utf8").replace(/^pii_patterns = .*$/m, 'pii_patterns = ["PRIVATE-MARKER"]');
  writeFileSync(join(cwd, ".agenthub", "routing.toml"), routing);
  const daemon = await startDaemon({ memoryClient: new FakeMemoryClient(mem.url), cwd, stateDir: cwd, controlPort: 0, codexAppPort: 0, codexProxyPort: 0, instanceId: "context-instance", config: { ...DEFAULT_CONFIG, batch_ms: 0, ...(wipLimits ? { tasks: { ...DEFAULT_CONFIG.tasks, wip_limits: wipLimits } } : {}), ...(reviewOther ? { roles: { ...DEFAULT_CONFIG.roles, other: ["reviewer"] } } : {}), context: { gate, stale_min: 1 }, memory: { ...DEFAULT_CONFIG.memory, enabled: true, worker_url: mem.url }, snapshots: { ...DEFAULT_CONFIG.snapshots, enabled: false }, pi: { ...DEFAULT_CONFIG.pi, enabled: false }, budget: { ...DEFAULT_CONFIG.budget, checkpoint_timeout_s: 5 }, ...extra } });
  cleanup.push(() => daemon.stop());
  const console_ = await ControlClient.connect(cwd, { role: "console" }); cleanup.push(() => console_.close());
  const pushes: any[] = []; console_.onPush = m => pushes.push(m); console_.send({ t: "tail" });
  const claude = await ControlClient.connect(cwd, { role: "peer", peer: "claude" }); cleanup.push(() => claude.close());
  const other = await ControlClient.connect(cwd, { role: "peer", peer: "other" }); cleanup.push(() => other.close());
  const otherPushes: any[] = []; other.onPush = m => otherPushes.push(m);
  await until(() => daemon.bus.stateOf("claude") === "idle");
  const session = (id = "native-1", launchId = "launch-1") => writeFileSync(join(cwd, "claude-session.json"), JSON.stringify({ instanceId: "context-instance", sessionId: id, launchId }));
  session();
  const reading = (used = 90, fields: Record<string, unknown> = {}) => {
    const { context, ...metadata } = fields;
    const extra = context !== null && typeof context === "object" ? context : {};
    writeFileSync(join(cwd, "claude-context.json"), JSON.stringify({ instanceId: "context-instance", sessionId: "native-1", launchId: "launch-1", at: Date.now(), context: { context_window_size: 200_000, used_percentage: used, current_usage: { input_tokens: used * 2000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, ...extra }, ...metadata }));
  };
  if (withTask) { const tasks = await console_.request({ t: "task", op: "hub_task_propose", args: { title: "implement parser", owner: "claude", class: "implement" } }); expect(tasks.ok).toBe(true); }
  return { cwd, daemon, console_, claude, mem, pushes, otherPushes, reading, session };
}
const pressure = (cwd: string) => readEvents(join(cwd, "events.jsonl")).filter(e => e.type === "context_pressure");
const request = (pushes: any[]) => pushes.find(p => p.t === "event" && p.e?.env?.body?.startsWith("Checkpoint request: your native context"))?.e.env;

for (const checkpoint of ["context", "quota"] as const) for (const move of ["assign", "cancel"] as const)
  test(`#1447 an owned ${checkpoint} checkpoint waiter refuses the former owner after ${move} while the stop notice is pending`, async () => {
    const f = await fixture(checkpoint === "context" ? 0.8 : 0, false, undefined, {
      roles: { ...DEFAULT_CONFIG.roles, other: ["implementer", "reviewer"] }, inference: { ...DEFAULT_CONFIG.inference, enabled: false, triage: false },
    });
    const accepted = await f.claude.request({ t: "task", op: "hub_task_accept", args: { id: 1 } }); expect(accepted.ok === true, String(accepted.error ?? "")).toBe(true);
    const peer = f.daemon.bus.peers.get("claude");
    if (!(peer instanceof WsPeer)) throw new Error("fixture needs the attached fake WS peer");
    // Emulate a busy transport without native steering: stop notices must remain pending, not pause the session.
    peer.steer = undefined; peer.nativeStarted("native-1");
    const ask = () => f.pushes.find(push => push.t === "event" && push.e?.env?.kind === "budget"
      && push.e.env.body.startsWith(checkpoint === "context" ? "Checkpoint request: your native context" : "Checkpoint request: your quota"))?.e.env;
    if (checkpoint === "context") f.reading();
    else expect((await f.console_.request({ t: "budget", set: { peer: "claude", used: 0.999, resetsInMs: 3_600_000 } })).ok).toBe(true);
    await until(() => !!ask());
    const requestId = checkpoint === "context" ? /request_id: "([^"]+)"/.exec(ask().body)![1] : undefined;
    expect(existsSync(join(f.cwd, "context-checkpoint-claude.json"))).toBe(false);
    const changed = await f.console_.request({ t: "task", op: move === "assign" ? "task_assign" : "hub_task_cancel",
      args: move === "assign" ? { id: 1, peer: "other", role: "owner" } : { id: 1, reason: "Stop the fixture task" } });
    expect(changed.ok === true, String(changed.error ?? "")).toBe(true);
    const current = JSON.parse((await f.console_.request({ t: "task", op: "task_show", args: { id: 1 } })).text);
    if (move === "assign") expect(current.owner).toBe("other"); else expect(current.state).toBe("cancelled");
    const pending = f.daemon.bus.pendingEnvelopes("claude").filter(env => env.refs?.task === "1"
      && /no longer assigned|Stop working on it/.test(env.body));
    expect(pending).toHaveLength(1); expect(pending[0]!.priority).toBe("important");
    const done = await f.claude.request({ t: "task", op: "hub_task_done", args: { id: 1, summary: "Former owner cannot finish this" } });
    expect(done.ok).toBe(false); expect(String(done.error)).toMatch(/owner|cancelled/);
    const marker = `LATE_${checkpoint}_${move}_CHECKPOINT_CANARY`, checkpointed = Budget.prototype.checkpointed, persisted: string[] = [];
    Budget.prototype.checkpointed = function (who, summary) { persisted.push(summary); return checkpointed.call(this, who, summary); };
    let rejected: Awaited<ReturnType<ControlClient["request"]>>;
    try {
      rejected = await f.claude.request({ t: "task", op: "hub_checkpoint", args: { summary: marker, ...(requestId ? { request_id: requestId } : {}) } });
    } finally { Budget.prototype.checkpointed = checkpointed; }
    expect(rejected!.ok).toBe(false);
    expect(String(rejected!.error)).toMatch(/task|owner|moved|cancelled|expired|changed/);
    expect(persisted).not.toContain(marker);
    expect(existsSync(join(f.cwd, "context-checkpoint-claude.json"))).toBe(false);
    expect(f.mem.calls.some(call => call.path === "/api/memory/save" && JSON.stringify(call.body).includes(marker))).toBe(false);
    expect(readFileSync(join(f.cwd, "hub.log"), "utf8")).not.toContain(marker);
    expect(readFileSync(join(f.cwd, "events.jsonl"), "utf8")).not.toContain(marker);
  }, 20_000);

test("#1447 a taskless busy-peer context checkpoint still follows its valid peer/session waiter", async () => {
  const f = await fixture(0.8, false, undefined, { inference: { ...DEFAULT_CONFIG.inference, enabled: false, triage: false } }, false);
  const peer = f.daemon.bus.peers.get("claude");
  if (!(peer instanceof WsPeer)) throw new Error("fixture needs the attached fake WS peer");
  peer.steer = undefined; peer.nativeStarted("native-1");
  f.reading(); await until(() => !!request(f.pushes));
  const id = /request_id: "([^"]+)"/.exec(request(f.pushes).body)![1], marker = "TASKLESS_VALID_CHECKPOINT_CANARY";
  const saved = await f.claude.request({ t: "task", op: "hub_checkpoint", args: { summary: marker, request_id: id } });
  expect(saved.ok === true, String(saved.error ?? "")).toBe(true);
  expect(JSON.parse(readFileSync(join(f.cwd, "context-checkpoint-claude.json"), "utf8")).summary).toBe(marker);
  expect(f.mem.calls.some(call => call.path === "/api/memory/save" && JSON.stringify(call.body).includes(marker))).toBe(true);
  expect(JSON.parse((await f.console_.request({ t: "task", op: "hub_task_list", args: {} })).text)).toEqual([]);
}, 20_000);

test("#1447 checkpoint owner binding permits ordinary metadata and an explicit same-owner patch", async () => {
  const f = await fixture();
  expect((await f.claude.request({ t: "task", op: "hub_task_accept", args: { id: 1 } })).ok).toBe(true);
  const peer = f.daemon.bus.peers.get("claude");
  if (!(peer instanceof WsPeer)) throw new Error("fixture needs the attached fake WS peer");
  peer.steer = undefined; peer.nativeStarted("native-1"); f.reading(); await until(() => !!request(f.pushes));
  const id = /request_id: "([^"]+)"/.exec(request(f.pushes).body)![1];
  const board = new Board(join(f.cwd, "hub.db")); cleanup.push(() => board.close());
  const before = board.get(1)!;
  board.update(1, "hub", "fixture progress", {}, "ordinary progress metadata");
  board.update(1, "hub", "fixture same owner", { owner: "claude" });
  expect(board.get(1)?.history).toHaveLength(before.history.length + 2);
  expect(board.get(1)?.owner).toBe("claude");
  const marker = "VALID_METADATA_CHECKPOINT_CANARY";
  const saved = await f.claude.request({ t: "task", op: "hub_checkpoint", args: { summary: marker, request_id: id } });
  expect(saved.ok === true, String(saved.error ?? "")).toBe(true);
  expect(JSON.parse(readFileSync(join(f.cwd, "context-checkpoint-claude.json"), "utf8")).summary).toBe(marker);
  expect(f.mem.calls.some(call => call.path === "/api/memory/save" && JSON.stringify(call.body).includes(marker))).toBe(true);
}, 20_000);

for (const move of ["unassign", "away-back"] as const) test(`#1447 ${move} invalidates the captured checkpoint ownership epoch while the notice is pending`, async () => {
  const f = await fixture(0.8, false, undefined, { roles: { ...DEFAULT_CONFIG.roles, other: ["implementer", "reviewer"] }, inference: { ...DEFAULT_CONFIG.inference, enabled: false, triage: false } });
  expect((await f.claude.request({ t: "task", op: "hub_task_accept", args: { id: 1 } })).ok).toBe(true);
  const peer = f.daemon.bus.peers.get("claude");
  if (!(peer instanceof WsPeer)) throw new Error("fixture needs the attached fake WS peer");
  peer.steer = undefined; peer.nativeStarted("native-1"); f.reading(); await until(() => !!request(f.pushes));
  const requestId = /request_id: "([^"]+)"/.exec(request(f.pushes).body)![1];
  const task = JSON.parse((await f.console_.request({ t: "task", op: "task_show", args: { id: 1 } })).text);
  if (move === "unassign") {
    const changed = await f.console_.request({ t: "task", op: "task_unassign", args: { id: 1, role: "owner", revision: task.flowRevision } });
    expect(changed.ok === true, String(changed.error ?? "")).toBe(true);
  } else {
    for (const owner of ["other", "claude"]) {
      const changed = await f.console_.request({ t: "task", op: "task_assign", args: { id: 1, peer: owner, role: "owner" } });
      expect(changed.ok === true, String(changed.error ?? "")).toBe(true);
    }
  }
  const current = JSON.parse((await f.console_.request({ t: "task", op: "task_show", args: { id: 1 } })).text);
  expect(current.owner).toBe(move === "unassign" ? null : "claude");
  expect(f.daemon.bus.pendingEnvelopes("claude").some(env => env.refs?.task === "1" && /no longer assigned/.test(env.body))).toBe(true);
  const marker = `LATE_${move}_CHECKPOINT_CANARY`;
  const rejected = await f.claude.request({ t: "task", op: "hub_checkpoint", args: { summary: marker, request_id: requestId } });
  expect(rejected.ok).toBe(false);
  expect(String(rejected.error)).toContain("task #1"); expect(String(rejected.error)).toContain("moved");
  expect(String(rejected.error)).toMatch(/notice/); expect(String(rejected.error)).toContain("hub_task_list");
  expect(existsSync(join(f.cwd, "context-checkpoint-claude.json"))).toBe(false);
  expect(f.mem.calls.some(call => call.path === "/api/memory/save" && JSON.stringify(call.body).includes(marker))).toBe(false);
}, 20_000);

test("#1447 ownership refusal guidance survives host cleanup until the original checkpoint timeout", async () => {
  const f = await fixture(0.8, false, undefined, {
    roles: { ...DEFAULT_CONFIG.roles, other: ["implementer", "reviewer"] },
    budget: { ...DEFAULT_CONFIG.budget, checkpoint_timeout_s: 30 },
    inference: { ...DEFAULT_CONFIG.inference, enabled: false, triage: false },
  });
  expect((await f.claude.request({ t: "task", op: "hub_task_accept", args: { id: 1 } })).ok).toBe(true);
  const peer = f.daemon.bus.peers.get("claude");
  if (!(peer instanceof WsPeer)) throw new Error("fixture requires the attached WS peer");
  peer.steer = undefined; peer.nativeStarted("native-1"); f.reading(); await until(() => !!request(f.pushes));
  const ask = request(f.pushes), requestId = /request_id: "([^"]+)"/.exec(ask.body)![1];
  expect((await f.console_.request({ t: "task", op: "task_assign", args: { id: 1, peer: "other", role: "owner" } })).ok).toBe(true);
  const pending = () => f.daemon.bus.pendingEnvelopes("claude").some(env => env.id === ask.id);
  const deadline = performance.now() + 10_000;
  while (pending() && performance.now() < deadline) await Bun.sleep(10);
  expect(pending(), "host maintenance withdrew the invalid request before its 30-second deadline").toBe(false);
  expect(f.daemon.bus.pendingEnvelopes("claude").some(env => env.refs?.task === "1" && /no longer assigned/.test(env.body))).toBe(true);
  const marker = "AFTER_HOST_CLEANUP_CHECKPOINT_CANARY";
  const rejected = await f.claude.request({ t: "task", op: "hub_checkpoint", args: { summary: marker, request_id: requestId } });
  expect(rejected.ok).toBe(false); expect(String(rejected.error)).toContain("task #1");
  expect(String(rejected.error)).toContain("moved"); expect(String(rejected.error)).toContain("hub_task_list");
  const wrong = await f.claude.request({ t: "task", op: "hub_checkpoint", args: { summary: marker, request_id: "another-request" } });
  expect(wrong.ok).toBe(false); expect(String(wrong.error)).not.toContain("task #1");
  f.session("native-replacement", "replacement-launch");
  const replacement = await f.claude.request({ t: "task", op: "hub_checkpoint", args: { summary: marker, request_id: requestId } });
  expect(replacement.ok).toBe(false); expect(String(replacement.error)).not.toContain("task #1");
  expect(existsSync(join(f.cwd, "context-checkpoint-claude.json"))).toBe(false);
  expect(f.mem.calls.some(call => call.path === "/api/memory/save" && JSON.stringify(call.body).includes(marker))).toBe(false);
}, 20_000);

test("native context checkpoint saves a non-private note without pausing or moving tasks, and never broadcasts its body", async () => {
  const f = await fixture(); f.reading(); await until(() => !!request(f.pushes));
  const ask = request(f.pushes), id = /request_id: "([^"]+)"/.exec(ask.body)![1];
  expect(pressure(f.cwd)).toHaveLength(1);
  const bad = await f.claude.request({ t: "task", op: "hub_checkpoint", args: { summary: "wrong request", request_id: "wrong" } }); expect(bad.ok).toBe(false);
  const marker = "parser checkpoint UNIQUE-CONTEXT-SUMMARY";
  const saved = await f.claude.request({ t: "task", op: "hub_checkpoint", args: { summary: marker, request_id: id } }); expect(saved.ok).toBe(true); expect(saved.text).toContain("keep your tasks and session");
  expect(JSON.parse(readFileSync(join(f.cwd, "context-checkpoint-claude.json"), "utf8")).summary).toBe(marker); expect(statSync(join(f.cwd, "context-checkpoint-claude.json")).mode & 0o777).toBe(0o600);
  expect(f.daemon.bus.stateOf("claude")).not.toBe("paused");
  const task = await f.console_.request({ t: "task", op: "task_show", args: { id: 1 } }); expect(JSON.parse(task.text).owner).toBe("claude");
  expect(JSON.stringify(f.otherPushes)).not.toContain(marker); expect(readFileSync(join(f.cwd, "hub.log"), "utf8")).not.toContain(marker); expect(readFileSync(join(f.cwd, "events.jsonl"), "utf8")).not.toContain(marker);
  expect(f.mem.calls.some(c => c.path === "/api/memory/save" && JSON.stringify(c.body).includes(marker))).toBe(true);
  f.reading(95); await Bun.sleep(1100); expect(pressure(f.cwd)).toHaveLength(1);
  const shown = await f.console_.request({ t: "status" }); expect(shown.status.peers.claude.context.used).toBe(0.95);
  expect((await f.claude.request({ t: "task", op: "hub_checkpoint", args: { summary: "replay", request_id: id } })).ok).toBe(false);
}, 20_000);

test("context request rejects a replaced session and private text before local persistence or cloud memory", async () => {
  const f = await fixture(); f.reading(); await until(() => !!request(f.pushes));
  const id = /request_id: "([^"]+)"/.exec(request(f.pushes).body)![1];
  f.session("native-replaced");
  const stale = await f.claude.request({ t: "task", op: "hub_checkpoint", args: { summary: "old session", request_id: id } }); expect(stale.ok).toBe(false); expect(existsSync(join(f.cwd, "context-checkpoint-claude.json"))).toBe(false);
  f.session(); f.reading(10); await Bun.sleep(1100); f.reading(90); await until(() => pressure(f.cwd).length === 2);
  const requests = f.pushes.filter(p => p.t === "event" && p.e?.env?.body?.startsWith("Checkpoint request: your native context"));
  const nextId = /request_id: "([^"]+)"/.exec(requests.at(-1).e.env.body)![1];
  const denied = await f.claude.request({ t: "task", op: "hub_checkpoint", args: { summary: "PRIVATE-MARKER", request_id: nextId } }); expect(denied.ok).toBe(false);
  expect(existsSync(join(f.cwd, "context-checkpoint-claude.json"))).toBe(false); expect(f.mem.calls.some(c => c.path === "/api/memory/save" && JSON.stringify(c.body).includes("PRIVATE-MARKER"))).toBe(false);
}, 20_000);

test("identity-mismatched and stale native files stay unknown; default threshold reports only", async () => {
  const f = await fixture(0); f.reading(90, { instanceId: "previous-daemon" }); await Bun.sleep(1100);
  expect((await f.console_.request({ t: "status" })).status.peers.claude.context).toBeUndefined();
  f.reading(90, { launchId: "other-launch" }); await Bun.sleep(1100); expect(pressure(f.cwd)).toHaveLength(0);
  f.reading(90, { at: Date.now() - 70_000 }); await Bun.sleep(1100);
  const stale = (await f.console_.request({ t: "status" })).status.peers.claude.context;
  expect(stale.freshness).toBe("stale"); expect(stale.used).toBeNull(); expect(stale.source).toBe("claude_statusline"); expect(stale.measuredAt).toBeGreaterThan(0);
  f.reading(); await until(() => f.pushes.some(p => p.t === "context" && p.peer === "claude" && p.reading.used === 0.9));
  expect(pressure(f.cwd)).toHaveLength(0); expect(request(f.pushes)).toBeUndefined();
}, 20_000);

test("connection replacement invalidates a context waiter even when native session id is unchanged", async () => {
  const f = await fixture(); f.reading(); await until(() => !!request(f.pushes));
  const id = /request_id: "([^"]+)"/.exec(request(f.pushes).body)![1];
  const replacement = await ControlClient.connect(f.cwd, { role: "peer", peer: "claude" }); cleanup.push(() => replacement.close());
  await until(() => f.daemon.bus.stateOf("claude") === "idle");
  const rejected = await replacement.request({ t: "task", op: "hub_checkpoint", args: { summary: "old transport checkpoint", request_id: id } });
  expect(rejected.ok).toBe(false); expect(existsSync(join(f.cwd, "context-checkpoint-claude.json"))).toBe(false);
  expect(f.mem.calls.some(c => c.path === "/api/memory/save" && JSON.stringify(c.body).includes("old transport checkpoint"))).toBe(false);
}, 20_000);

test("expired context requests cannot persist a late checkpoint", async () => {
  // The subject is the refusal after expiry, never the length of the wait: the shortest legal checkpoint timeout (the
  // config bound is 1 s) and 600 ms of slack past it replace the fixture's 5 s default and a 5.1 s sleep.
  const f = await fixture(0.8, false, undefined, { budget: { ...DEFAULT_CONFIG.budget, checkpoint_timeout_s: 1 } });
  f.reading(); await until(() => !!request(f.pushes));
  const id = /request_id: "([^"]+)"/.exec(request(f.pushes).body)![1];
  await Bun.sleep(1600);
  const late = await f.claude.request({ t: "task", op: "hub_checkpoint", args: { summary: "too late", request_id: id } });
  expect(late.ok).toBe(false); expect(existsSync(join(f.cwd, "context-checkpoint-claude.json"))).toBe(false);
  expect(f.daemon.bus.stateOf("claude")).not.toBe("paused");
  const budget = await f.console_.request({ t: "budget" }); expect(budget.budget.claude?.paused).toBeUndefined();
}, 20_000);


test("dashboard retains a persisted quota pause after restart before its peer attaches, with no journal queue", async () => {
  const f = await fixture(0);
  const paused = await f.console_.request({ t: "budget", set: { peer: "other", used: 0.99, resetsInMs: 3_600_000 } });
  expect(paused.ok).toBe(true);
  await until(() => f.daemon.bus.stateOf("other") === "paused");
  expect(f.daemon.bus.queueList("other")).toHaveLength(0);
  await f.daemon.stop();
  const restarted = await startDaemon({ cwd: f.cwd, stateDir: f.cwd, controlPort: 0, codexAppPort: 0, codexProxyPort: 0, config: { ...DEFAULT_CONFIG, context: { gate: 0, stale_min: 1 }, memory: { ...DEFAULT_CONFIG.memory, enabled: false }, snapshots: { ...DEFAULT_CONFIG.snapshots, enabled: false }, pi: { ...DEFAULT_CONFIG.pi, enabled: false } } });
  cleanup.push(() => restarted.stop());
  const console_ = await ControlClient.connect(f.cwd, { role: "console" }); cleanup.push(() => console_.close());
  expect(restarted.bus.peers.has("other")).toBe(false);
  expect(restarted.bus.knownPeers()).not.toContain("other");
  expect(restarted.bus.queueList("other")).toHaveLength(0);
  const quota = await console_.request({ t: "budget" }); expect(quota.budget.other.paused).toBeDefined();
  const opened = await console_.request({ t: "ui" }), url = new URL(opened.url);
  const headers: Record<string, string> = { origin: url.origin, "content-type": "application/json" };
  const session = await fetch(`${url.origin}/session`, { method: "POST", headers, body: JSON.stringify({ ticket: url.hash.slice(1) }) });
  expect(session.status).toBe(200); headers.cookie = session.headers.get("set-cookie")!.split(";")[0]!;
  const response = await fetch(`${url.origin}/snapshot`, { method: "POST", headers, body: JSON.stringify({ after: 0 }) });
  expect(response.status).toBe(200);
  const snapshot = await response.json() as { budget: Record<string, { paused?: unknown; windows: unknown[]; context: { used: number | null; freshness: string } }> };
  expect(snapshot.budget.other!.paused).toEqual(quota.budget.other.paused);
  expect(snapshot.budget.other!.context.used).toBeNull(); expect(snapshot.budget.other!.context.freshness).toBe("unknown");
}, 20_000);


test("paused context pressure is delivered once on release without another native reading", async () => {
  const f = await fixture();
  expect((await f.console_.request({ t: "pause", peer: "claude" })).ok).toBe(true);
  f.reading(); await Bun.sleep(1200);
  expect(pressure(f.cwd)).toHaveLength(0); expect(request(f.pushes)).toBeUndefined();
  const file = readFileSync(join(f.cwd, "claude-context.json"), "utf8");
  expect((await f.console_.request({ t: "resume", peer: "claude" })).ok).toBe(true);
  await until(() => pressure(f.cwd).length === 1 && !!request(f.pushes));
  expect(readFileSync(join(f.cwd, "claude-context.json"), "utf8")).toBe(file);
  await Bun.sleep(1100); expect(pressure(f.cwd)).toHaveLength(1);
  expect(f.pushes.filter(p => p.t === "notice" && p.line.startsWith("context: claude crossed"))).toHaveLength(1);
}, 20_000);

test.each(["owner", "reviewer"] as const)("context request and clean completion refuse a PII task in review associated as %s after a routing-policy change", async role => {
  const f = await fixture(0.8, true, role === "owner" ? { claude: 2 } : undefined);
  f.reading(); await until(() => !!request(f.pushes));
  const firstId = /request_id: "([^"]+)"/.exec(request(f.pushes).body)![1];
  const routePath = join(f.cwd, ".agenthub", "routing.toml");
  const setPolicy = async (policy: string, tick: number) => {
    writeFileSync(routePath, readFileSync(routePath, "utf8").replace(/^pii = .*$/m, `pii = "${policy}"`));
    utimesSync(routePath, new Date(tick), new Date(tick));
    if (policy === "off") {
      // Weakening privacy is explicit person setup and must confirm the guarded bytes.
      const proposed = await f.console_.request({ t: "settings_reload" });
      expect(proposed).toMatchObject({ ok: true });
      if (proposed.confirmation) expect(await f.console_.request({ t: "settings_reload", confirm: proposed.confirmation.token })).toMatchObject({ ok: true });
    }
  };
  const tick = Date.now(); await setPolicy("off", tick + 1);
  const owner = role === "owner" ? "claude" : "other";
  const tools = await ControlClient.connect(f.cwd, { role: "tools", peer: owner }); cleanup.push(() => tools.close());
  const proposed = await tools.request({ t: "task", op: "hub_task_propose", args: { title: "PRIVATE-MARKER historical task", owner, class: "implement", plan: { paths: ["src/private.ts"] } } });
  expect(proposed.ok).toBe(true);
  expect((await f.console_.request({ t: "task", op: "task_assign", args: { id: 2, peer: role === "reviewer" ? "claude" : "other", role: "reviewer" } })).ok).toBe(true);
  const done = await tools.request({ t: "task", op: "hub_task_done", args: { id: 2, summary: "work complete" } }); expect(done.ok).toBe(true); expect(done.text).toContain("in_review");
  const task = JSON.parse((await f.console_.request({ t: "task", op: "task_show", args: { id: 2 } })).text);
  expect(task.owner).toBe(owner); expect(task.reviewer).toBe(role === "reviewer" ? "claude" : "other"); expect(task.signals).toContain("pii");
  // Settle the explicitly allowed off-policy note before measuring whether the context response leaks another note.
  await until(() => f.mem.calls.some(c => c.path === "/api/memory/save" && JSON.stringify(c.body).includes("PRIVATE-MARKER") && JSON.stringify(c.body).includes("work complete")));
  await setPolicy("local_only", tick + 2);
  const privacyDeadline = Date.now() + 3500;
  const title = async () => (await f.console_.request({ t: "ui_snapshot", after: 0 })).tasks.find((value: { id: number }) => value.id === 2)?.title;
  while (await title() !== "[pii]" && Date.now() < privacyDeadline) await Bun.sleep(15);
  expect(await title()).toBe("[pii]");
  const savesBefore = f.mem.calls.filter(c => c.path === "/api/memory/save").length;
  const rejected = await f.claude.request({ t: "task", op: "hub_checkpoint", args: { summary: "clean checkpoint with no PII pattern", request_id: firstId } });
  expect(rejected.ok).toBe(false); expect(existsSync(join(f.cwd, "context-checkpoint-claude.json"))).toBe(false);
  expect(f.mem.calls.filter(c => c.path === "/api/memory/save")).toHaveLength(savesBefore);
  const requestsBefore = f.pushes.filter(p => p.t === "event" && p.e?.env?.body?.startsWith("Checkpoint request: your native context")).length;
  f.reading(10); await Bun.sleep(1100); f.reading(90); await until(() => pressure(f.cwd).length === 2);
  expect(f.pushes.filter(p => p.t === "event" && p.e?.env?.body?.startsWith("Checkpoint request: your native context"))).toHaveLength(requestsBefore);
  expect(f.mem.calls.filter(c => c.path === "/api/memory/save")).toHaveLength(savesBefore);
}, 20_000);

/** A daemon with the fake Kimi ACP agent: the occupancy legs of #285 phase 1. */
async function kimiFixture(gate = 0, staleMin = 30) {
  const stateDir = mkdtempSync(join(tmpdir(), "ahub-acp-context-")); cleanup.push(() => rmSync(stateDir, { recursive: true, force: true }));
  const daemon = await startDaemon({
    cwd: stateDir, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0, instanceId: "acp-context",
    config: { ...DEFAULT_CONFIG, peers: { kimi: { start_mode: "headless" } }, batch_ms: 0, memory: { ...DEFAULT_CONFIG.memory, enabled: false }, snapshots: { ...DEFAULT_CONFIG.snapshots, enabled: false }, pi: { ...DEFAULT_CONFIG.pi, enabled: false }, kimi_cmd: ["bun", join(import.meta.dir, "fakes/acp-server.ts")], context: { gate, stale_min: staleMin }, budget: { ...DEFAULT_CONFIG.budget, kimi_tokens_5h: 800_000 } },
  });
  cleanup.push(() => daemon.stop());
  const console_ = await ControlClient.connect(stateDir, { role: "console" }); cleanup.push(() => console_.close());
  const pushes: any[] = []; console_.onPush = (m) => pushes.push(m); console_.send({ t: "tail" });
  // The fake holds a turn's trailing occupancy update until this barrier: the acked set_mode goes out after the
  // flush, so a resolved setPermissionMode proves the adapter processed the update, idle.
  const flushLate = () => (daemon.bus.peers.get("kimi") as AcpPeer).setPermissionMode("ask");
  return { stateDir, daemon, console_, pushes, flushLate };
}
const kimiContext = (pushes: any[], used: number | null) => pushes.some((p) => p.t === "context" && p.peer === "kimi" && p.reading?.used === used && p.reading?.source === "acp_usage_update");

test("Kimi's ACP usage_update occupancy becomes its context reading in status, the console tail and the UI snapshot, with no tokens event (#285)", async () => {
  const { stateDir, daemon, console_, pushes, flushLate } = await kimiFixture();
  expect((await console_.request({ t: "start", peer: "kimi" })).ok).toBe(true);
  await until(() => daemon.bus.stateOf("kimi") === "idle");
  // The fake holds the flat {used, size} update until the set_mode barrier releases it, so it is processed while
  // the peer is idle, deterministically (2.1.1's source text emits it after the prompt resolves; read from the
  // source, not observed live).
  daemon.bus.publish(newEnvelope(USER, "OCCUPANCY: report your context", { to: ["kimi"] }));
  await until(() => readEvents(join(stateDir, "events.jsonl")).some((e) => e.type === "turn_end" && e.peer === "kimi"));
  await flushLate();
  await until(() => kimiContext(pushes, 0.45));
  const shown = await console_.request({ t: "status" });
  expect(shown.status.peers.kimi.context).toMatchObject({ used: 0.45, tokens: 90_000, window: 200_000, source: "acp_usage_update", freshness: "fresh" });
  const ui = await console_.request({ t: "ui_snapshot", after: 0 });
  expect(ui.budget.kimi.context).toMatchObject({ used: 0.45, source: "acp_usage_update", freshness: "fresh" });
  // Occupancy is not consumption (#167): the turn wrote no tokens event and no budget window, ceiling configured or not.
  expect(readEvents(join(stateDir, "events.jsonl")).some((e) => e.type === "tokens" && e.peer === "kimi")).toBe(false);
  expect(ui.budget.kimi.windows ?? []).toEqual([]);
}, 20_000);

test("an invalid Kimi occupancy update reports unknown instead of keeping the previous reading (#285)", async () => {
  const { stateDir, daemon, console_, pushes, flushLate } = await kimiFixture();
  expect((await console_.request({ t: "start", peer: "kimi" })).ok).toBe(true);
  await until(() => daemon.bus.stateOf("kimi") === "idle");
  daemon.bus.publish(newEnvelope(USER, "OCCUPANCY: first", { to: ["kimi"] }));
  await until(() => readEvents(join(stateDir, "events.jsonl")).some((e) => e.type === "turn_end" && e.peer === "kimi"));
  await flushLate();
  await until(() => kimiContext(pushes, 0.45));
  daemon.bus.publish(newEnvelope(USER, "OCCUPANCY_INVALID: then garbage", { to: ["kimi"] }));
  await until(() => readEvents(join(stateDir, "events.jsonl")).filter((e) => e.type === "turn_end" && e.peer === "kimi").length === 2);
  await flushLate();
  await until(() => pushes.some((p) => p.t === "context" && p.peer === "kimi" && p.reading?.freshness === "unknown" && p.reading?.source === "acp_usage_update"));
  const shown = await console_.request({ t: "status" });
  expect(shown.status.peers.kimi.context).toMatchObject({ used: null, tokens: null, source: "acp_usage_update", freshness: "unknown" });
}, 20_000);

test("a Kimi occupancy reading over context.gate records the crossing and the notice but sends no checkpoint request (#285)", async () => {
  const { stateDir, daemon, console_, pushes, flushLate } = await kimiFixture(0.8);
  expect((await console_.request({ t: "start", peer: "kimi" })).ok).toBe(true);
  await until(() => daemon.bus.stateOf("kimi") === "idle");
  // Open work for kimi, so a missing Claude/Codex limit would really send the checkpoint envelope (the no-open-work
  // early return would otherwise make the leg vacuous).
  expect((await console_.request({ t: "task", op: "hub_task_propose", args: { title: "kimi's open work", class: "implement", owner: "kimi" } })).ok).toBe(true);
  await until(() => daemon.bus.stateOf("kimi") === "idle");
  daemon.bus.publish(newEnvelope(USER, "OCCUPANCY_HIGH: nearly full", { to: ["kimi"] }));
  await until(() => readEvents(join(stateDir, "events.jsonl")).filter((e) => e.type === "turn_end" && e.peer === "kimi").length >= 2);
  await flushLate();
  await until(() => readEvents(join(stateDir, "events.jsonl")).some((e) => e.type === "context_pressure" && e.peer === "kimi" && e.source === "acp_usage_update"));
  await until(() => kimiContext(pushes, 0.9));
  expect(readFileSync(join(stateDir, "hub.log"), "utf8")).toContain("context: kimi crossed 80%");
  // The checkpoint request stays Claude/Codex-only in this phase: no budget envelope reaches Kimi.
  expect(pushes.some((p) => p.t === "event" && p.e?.env?.to?.includes("kimi") && p.e?.env?.body?.startsWith("Checkpoint request:"))).toBe(false);
  expect(readFileSync(join(stateDir, "events.jsonl"), "utf8")).not.toContain("Checkpoint request");
}, 20_000);

test("a usage_update naming a session the adapter did not load is dropped before any reading (#285)", async () => {
  const { stateDir, daemon, console_, flushLate } = await kimiFixture();
  // The fake answers session/load but keeps sending updates for "s1": a resumed session "old" never matches.
  expect((await console_.request({ t: "start", peer: "kimi", args: { sessionId: "old" } })).ok).toBe(true);
  await until(() => daemon.bus.stateOf("kimi") === "idle");
  daemon.bus.publish(newEnvelope(USER, "OCCUPANCY: stale session", { to: ["kimi"] }));
  await until(() => readEvents(join(stateDir, "events.jsonl")).some((e) => e.type === "turn_end" && e.peer === "kimi"));
  await flushLate(); // the held "s1" update is processed and dropped: no reading, no fixed wait
  const shown = await console_.request({ t: "status" });
  expect(shown.status.peers.kimi.context?.freshness ?? "unknown").toBe("unknown");
  expect(shown.status.peers.kimi.context?.used ?? null).toBeNull();
}, 20_000);


/** Drive the real one-second daemon callbacks and context clock, not arbitrary wall delays. */
function contextTickClock() {
  const interval = globalThis.setInterval, clear = globalThis.clearInterval, dateNow = Date.now;
  let now = dateNow();
  const ticks: { handle: ReturnType<typeof setInterval>; callback: () => void }[] = [];
  Date.now = () => now;
  globalThis.setInterval = ((callback: (...args: any[]) => void, ms?: number, ...args: any[]) => {
    if (ms !== 1000) return interval(callback, ms, ...args);
    const handle = interval(() => {}, ms); ticks.push({ handle, callback: () => callback(...args) }); return handle;
  }) as typeof setInterval;
  return { advance(ms: number) { now += ms; }, async flush(client: ControlClient) {
    expect(ticks.length).toBeGreaterThan(0);
    // The first real tick ingests a changed file; the second observes its new reading.
    for (let n = 0; n < 2; n++) for (const tick of ticks) tick.callback();
    return client.request({ t: "status" }); // server pushes precede this reply on the same consumed WS
  }, restore() { for (const tick of ticks) clear(tick.handle); globalThis.setInterval = interval; Date.now = dateNow; } };
}

test("an unchanged context reading is not repeated in the tail: the stamp is what the line says apart from its time (#309)", async () => {
  const clock = contextTickClock();
  try {
    const f = await fixture(0.8);
    await clock.flush(f.console_);
    const contextPushes = (peer: string) => f.pushes.filter((p) => p.t === "context" && p.peer === peer);
    // Each attached peer's current reading arrives once; a second peer is counted on its own throughout.
    await until(() => contextPushes("claude").length === 1 && contextPushes("other").length === 1);
    expect(contextPushes("claude")[0]!.reading).toMatchObject({ used: null, freshness: "unknown", source: null });
    // The first report prints (unknown to fresh; the source appears): one push.
    clock.advance(1); f.reading(45); await clock.flush(f.console_);
    await until(() => contextPushes("claude").length === 2);
    expect(contextPushes("claude").at(-1)!.reading).toMatchObject({ used: 0.45, freshness: "fresh", source: "claude_statusline" });
    // The same printed percentage with a new measurement time and a different token count does not repeat.
    clock.advance(1); f.reading(45, { context: { current_usage: { input_tokens: 90_500, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } });
    const latest = await clock.flush(f.console_); // consumed status after the file was ingested and its new epoch viewed
    expect(latest.status.peers.claude.context.tokens).toBe(90_500);
    expect(contextPushes("claude")).toHaveLength(2);
    // A printed percentage that differs prints once more.
    clock.advance(1); f.reading(90); await clock.flush(f.console_);
    await until(() => contextPushes("claude").length === 3);
    expect(contextPushes("claude").at(-1)!.reading).toMatchObject({ used: 0.9, freshness: "fresh" });
    // To unknown: a session change invalidates the current reading (known to unknown), one push.
    f.session("native-2"); await clock.flush(f.console_);
    await until(() => contextPushes("claude").length === 4);
    expect(contextPushes("claude").at(-1)!.reading).toMatchObject({ used: null, freshness: "unknown", source: "claude_statusline" });
    // Freshness again: the new session's first reading was measured two minutes ago, so it is stale (stale_min is 1
    // here; report()'s ordering guard rejects an older reading only for the same session). One push, then quiet.
    // Actual fresh-to-stale aging without another report is pinned separately with the ACP fixture below.
    f.reading(90, { sessionId: "native-2", at: Date.now() - 120_000 }); await clock.flush(f.console_);
    await until(() => contextPushes("claude").length === 5);
    expect(contextPushes("claude").at(-1)!.reading).toMatchObject({ used: null, freshness: "stale", source: "claude_statusline" });
    await clock.flush(f.console_); // another consumed tick: the stale reading does not repeat periodically either
    expect(contextPushes("claude")).toHaveLength(5);
    expect(contextPushes("other")).toHaveLength(1);
  } finally { clock.restore(); }
}, 25_000);

test("real ACP token and fraction changes stamp the printed round, then age to stale without a report and reach a late tailer once (#309)", async () => {
  const clock = contextTickClock();
  try {
    const f = await kimiFixture(0, 0.01); // six tenths of a second, advanced on the controlled context clock
    expect((await f.console_.request({ t: "start", peer: "kimi" })).ok).toBe(true);
    await until(() => f.daemon.bus.stateOf("kimi") === "idle");
    await clock.flush(f.console_);
    const pushed = () => f.pushes.filter(push => push.t === "context" && push.peer === "kimi");
    expect(pushed()).toHaveLength(1);
    let turns = 0;
    const report = async (prompt: string) => {
      clock.advance(1);
      f.daemon.bus.publish(newEnvelope(USER, prompt, { to: ["kimi"] }));
      turns++;
      await until(() => readEvents(join(f.stateDir, "events.jsonl")).filter(event => event.type === "turn_end" && event.peer === "kimi").length === turns);
      await f.flushLate(); // native consumer processed the held usage_update before its mode acknowledgement
      return clock.flush(f.console_);
    };
    const first = await report("OCCUPANCY: first report");
    expect(first.status.peers.kimi.context).toMatchObject({ used: 0.45, tokens: 90_000, freshness: "fresh" });
    expect(pushed()).toHaveLength(2);
    const near = await report("OCCUPANCY_NEAR: distinct count, same printed percentage");
    expect(near.status.peers.kimi.context).toMatchObject({ used: 0.4545, tokens: 90_900, freshness: "fresh" });
    expect(pushed()).toHaveLength(2);
    const roundUp = await report("OCCUPANCY_ROUND_UP: prints 46 percent");
    expect(roundUp.status.peers.kimi.context).toMatchObject({ used: 0.456, tokens: 91_200, freshness: "fresh" });
    expect(pushed()).toHaveLength(3); expect(pushed().at(-1).reading.used).toBe(0.456);
    const measuredAt = roundUp.status.peers.kimi.context.measuredAt;
    clock.advance(601); // age the stored reading, with no additional prompt/file/usage update
    const stale = await clock.flush(f.console_);
    expect(stale.status.peers.kimi.context).toMatchObject({ used: null, tokens: null, measuredAt, freshness: "stale" });
    expect(pushed()).toHaveLength(4); expect(pushed().at(-1).reading.freshness).toBe("stale");
    await clock.flush(f.console_); expect(pushed()).toHaveLength(4);
    expect(readEvents(join(f.stateDir, "events.jsonl")).filter(event => event.type === "turn_end" && event.peer === "kimi")).toHaveLength(3);
    const later = await ControlClient.connect(f.stateDir, { role: "console" }); cleanup.push(() => later.close());
    const latePushes: any[] = []; later.onPush = push => latePushes.push(push); later.send({ t: "tail" });
    await later.request({ t: "status" }); // consume the tail's current-state push on this connection
    expect(latePushes.filter(push => push.t === "context" && push.peer === "kimi")).toMatchObject([{ reading: { used: null, measuredAt, freshness: "stale", source: "acp_usage_update" } }]);
    later.send({ t: "tail" }); await later.request({ t: "status" });
    expect(latePushes.filter(push => push.t === "context" && push.peer === "kimi")).toHaveLength(1);
    await clock.flush(f.console_); expect(pushed()).toHaveLength(4); // starting a second tail never repeats to the first
  } finally { clock.restore(); }
}, 20_000);

test("a fabricated source-only ContextWindows view change isolates the daemon stamp contract (#309)", async () => {
  // One real peer cannot switch native context sources today. This deliberately fabricated
  // view double changes only source; it does not claim a reachable native source-switch leg.
  const clock = contextTickClock(), view = ContextWindows.prototype.view;
  try {
    const f = await fixture(0);
    await clock.flush(f.console_);
    clock.advance(1); f.reading(45);
    const before = (await clock.flush(f.console_)).status.peers.claude.context;
    const pushed = () => f.pushes.filter(push => push.t === "context" && push.peer === "claude");
    expect(pushed()).toHaveLength(2);
    ContextWindows.prototype.view = function (peer, session, attached) {
      const reading = view.call(this, peer, session, attached);
      return peer === "claude" && reading.freshness === "fresh" ? { ...reading, source: "codex_token_usage" } : reading;
    };
    const after = (await clock.flush(f.console_)).status.peers.claude.context;
    expect(after).toEqual({ ...before, source: "codex_token_usage" });
    expect(pushed()).toHaveLength(3); expect(pushed().at(-1).reading).toEqual(after);
    await clock.flush(f.console_); expect(pushed()).toHaveLength(3);
  } finally { ContextWindows.prototype.view = view; clock.restore(); }
}, 20_000);

test("#624 agy attached beside Claude gets no Claude statusline context and no Claude transcript usage", async () => {
  const f = await fixture(0.8, false, undefined, { roster: { ...DEFAULT_CONFIG.roster, agy: true } });
  const transcript = join(f.cwd, "native-1.jsonl");
  writeFileSync(transcript, JSON.stringify({ type: "assistant", sessionId: "native-1", timestamp: new Date().toISOString(), message: { id: "msg-1", stop_reason: "end_turn", usage: { input_tokens: 7, output_tokens: 3 } } }) + "\n");
  writeFileSync(join(f.cwd, "claude-session.json"), JSON.stringify({ instanceId: "context-instance", sessionId: "native-1", launchId: "launch-1", transcriptPath: transcript }));
  const agy = await ControlClient.connect(f.cwd, { role: "peer", peer: "agy", channel: false }); cleanup.push(() => agy.close());
  await until(() => f.daemon.bus.stateOf("agy") === "idle");
  f.reading(50);
  const usage = () => readEvents(join(f.cwd, "events.jsonl")).filter(e => e.type === "usage" && e.source === "claude_transcript");
  await until(() => usage().length > 0);
  for (let n = 0; n < 100 && (await f.console_.request({ t: "status" })).status.peers.claude.context?.used !== 0.5; n++) await Bun.sleep(20);
  await Bun.sleep(1100); // one more context round and one more usage round
  const peers = (await f.console_.request({ t: "status" })).status.peers;
  expect(peers.claude.context.used).toBe(0.5);
  expect(peers.agy.context?.source ?? null).toBeNull();
  expect(usage().map(e => (e as { peer?: string }).peer)).toEqual(["claude"]);
}, 20_000);

test("#624 Claude's transcript usage is never filed under agy when Claude's own session read is fenced", async () => {
  const f = await fixture(0.8, false, undefined, { roster: { ...DEFAULT_CONFIG.roster, agy: true } });
  const transcript = join(f.cwd, "native-1.jsonl");
  writeFileSync(transcript, JSON.stringify({ type: "assistant", sessionId: "native-1", timestamp: new Date().toISOString(), message: { id: "msg-1", stop_reason: "end_turn", usage: { input_tokens: 7, output_tokens: 3 } } }) + "\n");
  writeFileSync(join(f.cwd, "claude-session.json"), JSON.stringify({ instanceId: "context-instance", sessionId: "native-1", launchId: "launch-1", transcriptPath: transcript }));
  // The field path: Claude's own recovery row names another launch, so claude's read is fenced; agy has no row of its own.
  writeFileSync(join(f.cwd, "terminal-recovery.json"), JSON.stringify([{ peer: "claude", projectRoot: f.cwd, instanceId: "context-instance", launchId: "launch-other" }]));
  const agy = await ControlClient.connect(f.cwd, { role: "peer", peer: "agy", channel: false }); cleanup.push(() => agy.close());
  await until(() => f.daemon.bus.stateOf("agy") === "idle");
  await Bun.sleep(2500); // more than one 2 s usage round
  expect(readEvents(join(f.cwd, "events.jsonl")).filter(e => e.type === "usage")).toEqual([]);
}, 20_000);

const FIELDS = { done: "parser and tests", in_progress: "tool wiring", next: "rebuild the bundle", verified_by: "bun test parser", traps: "the cache is shared" };
const RENDERED = "Done:\nparser and tests\n\nIn progress:\ntool wiring\n\nNext:\nrebuild the bundle\n\nVerified by:\nbun test parser\n\nTraps:\nthe cache is shared";

test("hub task 975: a context checkpoint with structured fields is saved in the fixed order, counted by name, and a summary-only one is unchanged", async () => {
  const f = await fixture(0.8, false, undefined, { inference: { ...DEFAULT_CONFIG.inference, enabled: false, triage: false } }, false);
  const peer = f.daemon.bus.peers.get("claude");
  if (!(peer instanceof WsPeer)) throw new Error("fixture needs the attached fake WS peer");
  peer.steer = undefined; peer.nativeStarted("native-1");
  f.reading(); await until(() => !!request(f.pushes));
  const ask = request(f.pushes), id = /request_id: "([^"]+)"/.exec(ask.body)![1];
  for (const name of ["done", "in_progress", "next", "verified_by", "traps"]) expect(ask.body).toContain(`${name} (`);
  const saved = await f.claude.request({ t: "task", op: "hub_checkpoint", args: { summary: "S", ...FIELDS, request_id: id } });
  expect(saved.ok === true, String(saved.error ?? "")).toBe(true);
  expect(JSON.parse(readFileSync(join(f.cwd, "context-checkpoint-claude.json"), "utf8")).summary).toBe(`S\n\n${RENDERED}`);
  expect(f.mem.calls.some(call => call.path === "/api/memory/save" && JSON.stringify(call.body).includes("tool wiring"))).toBe(true);
  const events = readEvents(join(f.cwd, "events.jsonl")).filter(e => e.type === "checkpoint");
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({ peer: "claude", reason: "context", fields: ["done", "in_progress", "next", "verified_by", "traps"] });
  expect(JSON.stringify(events)).not.toContain("tool wiring");
}, 20_000);

test("hub task 975: an over-length field is refused with the limit named, nothing is saved, and the open request takes a corrected call", async () => {
  const f = await fixture(0.8, false, undefined, { inference: { ...DEFAULT_CONFIG.inference, enabled: false, triage: false } }, false);
  const peer = f.daemon.bus.peers.get("claude");
  if (!(peer instanceof WsPeer)) throw new Error("fixture needs the attached fake WS peer");
  peer.steer = undefined; peer.nativeStarted("native-1");
  f.reading(); await until(() => !!request(f.pushes));
  const id = /request_id: "([^"]+)"/.exec(request(f.pushes).body)![1];
  const long = await f.claude.request({ t: "task", op: "hub_checkpoint", args: { summary: "S", traps: "y".repeat(201), request_id: id } });
  expect(long.ok).toBe(false); expect(String(long.error)).toContain("checkpoint field traps line 1 has 201 characters; the limit is 200 characters per line");
  const many = await f.claude.request({ t: "task", op: "hub_checkpoint", args: { summary: "S", done: "1\n2\n3\n4\n5\n6", request_id: id } });
  expect(many.ok).toBe(false); expect(String(many.error)).toContain("the limit is 5 lines");
  expect(existsSync(join(f.cwd, "context-checkpoint-claude.json"))).toBe(false);
  expect(readEvents(join(f.cwd, "events.jsonl")).filter(e => e.type === "checkpoint")).toEqual([]);
  const ok = await f.claude.request({ t: "task", op: "hub_checkpoint", args: { summary: "only a summary", request_id: id } });
  expect(ok.ok === true, String(ok.error ?? "")).toBe(true);
  expect(JSON.parse(readFileSync(join(f.cwd, "context-checkpoint-claude.json"), "utf8")).summary).toBe("only a summary");
  expect(readEvents(join(f.cwd, "events.jsonl")).filter(e => e.type === "checkpoint")).toMatchObject([{ reason: "context", fields: [] }]);
}, 20_000);

test("hub task 975: private text in a structured field is refused like private text in the summary", async () => {
  const f = await fixture(0.8, false, undefined, { inference: { ...DEFAULT_CONFIG.inference, enabled: false, triage: false } }, false);
  const peer = f.daemon.bus.peers.get("claude");
  if (!(peer instanceof WsPeer)) throw new Error("fixture needs the attached fake WS peer");
  peer.steer = undefined; peer.nativeStarted("native-1");
  f.reading(); await until(() => !!request(f.pushes));
  const id = /request_id: "([^"]+)"/.exec(request(f.pushes).body)![1];
  const denied = await f.claude.request({ t: "task", op: "hub_checkpoint", args: { summary: "clean", traps: "PRIVATE-MARKER", request_id: id } });
  expect(denied.ok).toBe(false);
  expect(existsSync(join(f.cwd, "context-checkpoint-claude.json"))).toBe(false);
  expect(f.mem.calls.some(c => c.path === "/api/memory/save" && JSON.stringify(c.body).includes("PRIVATE-MARKER"))).toBe(false);
  expect(readFileSync(join(f.cwd, "events.jsonl"), "utf8")).not.toContain("PRIVATE-MARKER");
}, 20_000);

test("hub task 975: a quota checkpoint stores the rendered fields in the pause record and counts them by name", async () => {
  const f = await fixture(0, false, undefined, { inference: { ...DEFAULT_CONFIG.inference, enabled: false, triage: false } });
  const accepted = await f.claude.request({ t: "task", op: "hub_task_accept", args: { id: 1 } }); expect(accepted.ok === true, String(accepted.error ?? "")).toBe(true);
  const peer = f.daemon.bus.peers.get("claude");
  if (!(peer instanceof WsPeer)) throw new Error("fixture needs the attached fake WS peer");
  peer.steer = undefined; peer.nativeStarted("native-1");
  const ask = () => f.pushes.find(push => push.t === "event" && push.e?.env?.kind === "budget" && push.e.env.body.startsWith("Checkpoint request: your quota"))?.e.env;
  expect((await f.console_.request({ t: "budget", set: { peer: "claude", used: 0.999, resetsInMs: 3_600_000 } })).ok).toBe(true);
  await until(() => !!ask());
  for (const name of ["done", "in_progress", "next", "verified_by", "traps"]) expect(ask().body).toContain(`${name} (`);
  const checkpointed = Budget.prototype.checkpointed, persisted: string[] = [];
  Budget.prototype.checkpointed = function (who, summary) { persisted.push(summary); return checkpointed.call(this, who, summary); };
  try {
    const long = await f.claude.request({ t: "task", op: "hub_checkpoint", args: { summary: "S", next: "n".repeat(201) } });
    expect(long.ok).toBe(false); expect(String(long.error)).toContain("the limit is 200 characters per line");
    expect(persisted).toEqual([]);
    const saved = await f.claude.request({ t: "task", op: "hub_checkpoint", args: { summary: "S", ...FIELDS } });
    expect(saved.ok === true, String(saved.error ?? "")).toBe(true);
  } finally { Budget.prototype.checkpointed = checkpointed; }
  expect(persisted).toEqual([`S\n\n${RENDERED}`]);
  expect(readEvents(join(f.cwd, "events.jsonl")).filter(e => e.type === "checkpoint")).toMatchObject([{ peer: "claude", reason: "quota", fields: ["done", "in_progress", "next", "verified_by", "traps"] }]);
}, 30_000);
