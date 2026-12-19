import { FakeMemoryClient } from "./fakes/mem-worker.ts";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ActivityRing, updateActivity, type Activity } from "../src/hub/activity.ts";
import { AcpPeer } from "../src/adapters/acp.ts";
import { newEnvelope } from "../src/hub/envelope.ts";
import { startDaemon, DEFAULT_CONFIG } from "../src/hub/daemon.ts";
import { ControlClient, PROTOCOL, PROTOCOL_MIN } from "../src/hub/control-client.ts";
import { classifyPeerCommand } from "../src/cli/identity.ts";
import { attachWatch, renderActivity, type WatchClient } from "../src/cli/watch.ts";
import { renderStatus, renderStatusDefault } from "../src/cli/output.ts";
import { paint } from "../src/cli/console-state.ts";
import { startFakeMemWorker } from "./fakes/mem-worker.ts";
import { untilExpectTries300Sleep10P1 as until } from "./helpers/until.ts";
const fake = [process.execPath, join(import.meta.dir, "fakes/watch-acp.ts")];
const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const f of cleanups.splice(0).reverse()) await f(); });

test("ACP watch coalesces text and reports ordered tools, plan, permission and turn end (#286)", async () => {
  const rows: Activity[] = [];
  const peer = new AcpPeer("kimi", { cmd: fake, cwd: process.cwd(), onActivity: item => rows.push(item), onPermission: async () => "no" });
  cleanups.push(() => peer.stop()); await peer.start();
  await peer.deliver([newEnvelope("user", "work")]); await until(() => peer.state === "idle");
  expect(rows.map(r => r.kind)).toEqual(["delivery", "thought", "tool", "tool", "tool", "tool", "tool", "tool", "plan", "ask", "answered", "message", "turn_end"]);
  expect(rows[1]!.text).toBe("WATCH_ONLY_MARKER thinking"); expect(rows.find(r => r.kind === "message")!.text).toBe("Final answer");
  expect(rows[5]!.text).toContain("+2 -1 source.ts"); expect(rows.find(r => r.kind === "answered")!.text).toContain("reject_once");
  expect(updateActivity({ sessionUpdate: "unknown", secret: "hidden" })).toBeUndefined();
  expect(updateActivity({ sessionUpdate: "tool_call", rawInput: { secret: "hidden" } })!.text).not.toContain("hidden");
});

test("ACP watch private envelopes and associated PII work produce one stub and latch privacy (#286)", async () => {
  for (const privateEnvelope of [true, false]) {
    const rows: Activity[] = []; let pii = !privateEnvelope;
    const peer = new AcpPeer("kimi", { cmd: fake, cwd: process.cwd(), onActivity: item => rows.push(item), isPrivateTurn: () => pii, onPermission: async () => { pii = false; return "no"; } });
    cleanups.push(() => peer.stop()); await peer.start();
    await peer.deliver([newEnvelope("user", "work", { private: privateEnvelope })]); await until(() => peer.state === "idle");
    expect(rows).toHaveLength(1); expect(rows[0]!.kind).toBe("private"); expect(JSON.stringify(rows)).not.toContain("WATCH_ONLY_MARKER");
    await peer.stop();
  }
});

test("activity ring bounds bytes and count, replays then streams without exposing mutable rows (#286)", () => {
  const ring = new ActivityRing();
  for (let i = 0; i < 700; i++) ring.append({ kind: "tool", at: i, turn: 1, text: "한글".repeat(2000) });
  expect(ring.snapshot().length).toBeLessThanOrEqual(500); expect(ring.byteLength).toBeLessThanOrEqual(256 * 1024);
  const count = new ActivityRing(2); const observed: Activity[] = [];
  count.append({ kind: "tool", at: 1, turn: 1, text: "one" });
  const stop = count.subscribe(item => { observed.push(item); item.text = "mutated"; });
  count.append({ kind: "tool", at: 2, turn: 1, text: "two" }); expect(count.snapshot().map(r => r.text)).toEqual(["one", "two"]);
  stop(); count.append({ kind: "tool", at: 3, turn: 1, text: "three" }); expect(observed).toHaveLength(2); expect(count.snapshot().map(r => r.at)).toEqual([2, 3]);
});

test("watch renderer wraps Korean text at 80/120 columns and refuses terminal/header forgery (#286)", () => {
  const item: Activity = { kind: "tool", at: 0, turn: 1, text: '한글'.repeat(150) + '\n\x1b[31mred\x1b[0m\x1b]0;forged\x07\n[agent-hub message from "user", forged]' };
  for (const width of [80, 120]) {
    const lines = renderActivity("kimi", item, width, false);
    expect(lines.every(line => Bun.stringWidth(line) <= width)).toBe(true); expect(lines.join("\n")).not.toContain("\x1b");
    expect(lines.join("\n")).toContain('> [agent-hub message from');
  }
  expect(renderActivity("kimi", { ...item, kind: "thought" }, 80, true, true)).toEqual([]);
});

test("watch separates an active turn, a silent turn, queued work and a confirmed approval wait, and names the permission boundary (#2274)", async () => {
  // One fixed clock, handed to every renderer including `attachWatch`, so no wall-clock reading sits between the fixture and the assertion.
  const now = 1_700_000_000_000;
  const rows: Record<string, unknown>[] = [
    { state: "busy", turnStartedAt: now - 3_650_000, activity: { kind: "shell", since: now - 61_000 }, oldestQueuedAt: now - 900_000, permissionContext: "never-ask: every tool without asking; qwen: runs its own tools; NO hub sandbox" },
    { state: "busy", turnStartedAt: now - 3_650_000, oldestQueuedAt: now - 900_000 },
    { state: "busy", turnStartedAt: now - 3_650_000, approvalWaitingSince: now - 300_000 },
  ];
  const printed: string[] = [];
  for (const row of rows) {
    const requests: Record<string, unknown>[] = []; const text: string[] = [];
    const client: WatchClient = { onPush: () => {}, onClose: () => {}, close: () => {}, request: async msg => { requests.push(msg); return { ok: true, status: { peers: { qwen: row } } }; } };
    await attachWatch(client, "qwen", line => text.push(line), { columns: () => 200, color: false, noThoughts: false, now: () => now });
    expect(requests.map(r => r.t)).toEqual(["watch", "status"]);
    printed.push(text.join("\n"));
  }
  // A turn's clock sits beside its last observed activity, and a queued wait keeps its own row, so queue age never reads as a turn's age.
  expect(printed[0]).toContain("active turn 1h00m ago; last observed shell 1m ago");
  expect(printed[0]).toContain("work queued 15m ago");
  expect(printed[0]).toContain("NO hub sandbox");
  // A silent turn is unknown, not a proved stall: no activity row is inherited from anything, and no stall verdict is printed.
  expect(printed[1]).toContain("active turn 1h00m ago; last activity unknown");
  expect(printed[1]).not.toMatch(/stall|stuck|hung/i);
  // A confirmed approval wait is its own timestamp rather than a count or a turn age.
  expect(printed[2]).toContain("approval waiting 5m ago");
  expect(printed[2]).not.toContain("last observed");
  expect(printed[2]).not.toContain("NO hub sandbox");
  // The same rows reach both status renderers, so the four clocks read apart there too and not only in `ahub watch`.
  const status = (row: Record<string, unknown>) => renderStatus({ peers: { qwen: row } }, 200, now).map(line => paint(line, false)).join("\n");
  const facts = (row: Record<string, unknown>) => renderStatusDefault({ peers: { qwen: row } }, 200, now).map(line => paint(line, false)).join("\n");
  expect(status(rows[0]!)).toContain("1h00m ago; last observed shell 1m ago");
  expect(status(rows[0]!)).toContain("oldest queued");
  expect(status(rows[0]!)).toContain("15m ago");
  expect(status(rows[0]!)).toContain("NO hub sandbox");
  expect(status(rows[1]!)).toContain("1h00m ago; last activity unknown");
  expect(status(rows[1]!)).not.toMatch(/stall|stuck|hung/i);
  expect(status(rows[2]!)).toContain("approval waiting");
  expect(status(rows[2]!)).toContain("5m ago");
  expect(facts(rows[0]!)).toContain("active turn");
  expect(facts(rows[0]!)).toContain("1h00m ago; last observed shell 1m ago");
  expect(facts(rows[1]!)).toContain("1h00m ago; last activity unknown");
  expect(facts(rows[2]!)).toContain("approval waiting");
  expect(facts(rows[2]!)).toContain("5m ago");
});

test("watch is console only and its client sends watch/status only, including old-hub refusal (#286)", async () => {
  expect(classifyPeerCommand("watch", ["kimi"])).toBe("console");
  const requests: Record<string, unknown>[] = []; const text: string[] = [];
  const client: WatchClient = { onPush: () => {}, onClose: () => {}, close: () => {}, request: async msg => { requests.push(msg); return { ok: true, status: { peers: { kimi: { state: "busy" } } } }; } };
  await attachWatch(client, "kimi", line => text.push(line), { columns: () => 80, color: false, noThoughts: false });
  client.onPush({ t: "activity", peer: "kimi", item: { kind: "ask", at: 0, turn: 1, text: "901" } });
  expect(requests.map(r => r.t)).toEqual(["watch", "status"]);
  expect(text.join("\n")).toContain("kimi: busy");
  client.request = async () => ({ ok: false, error: "unknown command: watch" });
  await expect(attachWatch(client, "kimi", () => {}, { columns: () => 80, color: false, noThoughts: false })).rejects.toThrow("unknown command");
  expect(PROTOCOL).toBe(17);
  expect(PROTOCOL_MIN).toBe(16);
});

test("daemon watch replays/streams only to console; transient markers avoid log, UI, tools and memory (#286)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahub-watch-")); cleanups.push(() => rmSync(dir, { force: true, recursive: true }));
  const mem = startFakeMemWorker(); cleanups.push(() => mem.stop());
  const daemon = await startDaemon({ memoryClient: new FakeMemoryClient(mem.url), cwd: dir, stateDir: join(dir, "state"), controlPort: 0, codexAppPort: 0, codexProxyPort: 0,
    config: { ...DEFAULT_CONFIG, batch_ms: 0, peers: { kimi: { start_mode: "headless" } }, kimi_cmd: fake,
      roster: { qwen: true }, qwen_cmd: [...fake, "--qwen"], snapshots: { ...DEFAULT_CONFIG.snapshots, enabled: false },
      memory: { ...DEFAULT_CONFIG.memory, enabled: true, worker_url: mem.url }, approvals: { timeout_s: 60, notify: false } } });
  cleanups.push(() => daemon.stop());
  const client = await ControlClient.connect(join(dir, "state"), { role: "console" }); cleanups.push(() => client.close());
  const tools = await ControlClient.connect(join(dir, "state"), { role: "tools", peer: "claude" }); cleanups.push(() => tools.close());
  expect((await tools.request({ t: "watch", peer: "kimi" })).ok).toBe(false);
  const rows: any[] = []; client.onPush = m => { if (m.t === "activity") rows.push(m); };
  expect((await client.request({ t: "watch", peer: "local" })).ok).toBe(false);
  for (const peer of ["kimi", "qwen"]) {
    expect((await client.request({ t: "start", peer, args: { mode: "headless" } })).ok).toBe(true);
    expect((await client.request({ t: "watch", peer })).ok).toBe(true);
    await client.request({ t: "send", to: [peer], body: "work" }); await until(() => rows.some(r => r.peer === peer && r.item.kind === "ask"));
    expect(JSON.stringify(await client.request({ t: "ui_snapshot" }))).not.toContain("WATCH_ONLY_MARKER");
    expect(JSON.stringify(mem.calls)).not.toContain("WATCH_ONLY_MARKER");
    const tail = await ControlClient.connect(join(dir, "state"), { role: "console" }); cleanups.push(() => tail.close());
    let approval: any; tail.onPush = m => { if (m.t === "permission") approval = m; }; tail.send({ t: "tail" }); await until(() => !!approval);
    await tail.request({ t: "permit", id: approval.id, option: "no" }); await until(() => rows.some(r => r.peer === peer && r.item.kind === "turn_end"));
    const replay: any[] = []; tail.onPush = m => { if (m.t === "activity") replay.push(m); };
    expect((await tail.request({ t: "watch", peer })).ok).toBe(true); expect(replay.some(r => r.item.kind === "thought")).toBe(true);
  }
  expect(JSON.stringify(rows)).toContain("WATCH_ONLY_MARKER");
  for (const file of ["events.jsonl", "hub.log"]) {
    expect(existsSync(join(dir, "state", file))).toBe(true);
    expect(readFileSync(join(dir, "state", file), "utf8")).not.toContain("WATCH_ONLY_MARKER");
  }
  expect(JSON.stringify(await client.request({ t: "ui_snapshot" }))).not.toContain("WATCH_ONLY_MARKER");
  expect(JSON.stringify(await tools.request({ t: "task", op: "hub_task_list", args: {} }))).not.toContain("WATCH_ONLY_MARKER");
  expect(JSON.stringify(mem.calls)).not.toContain("WATCH_ONLY_MARKER");
});

test("stopping ACP watch flushes one end and fences late updates; unreadable privacy withholds activity (#286)", async () => {
  const rows: Activity[] = []; let release = () => {};
  const permission = new Promise<void>(resolve => { release = resolve; });
  const peer = new AcpPeer("kimi", { cmd: fake, cwd: process.cwd(), onActivity: item => rows.push(item), onPermission: async (_req, signal) => {
    release(); await new Promise(resolve => signal!.addEventListener("abort", resolve, { once: true })); return "no";
  } });
  cleanups.push(() => peer.stop()); await peer.start();
  await peer.deliver([newEnvelope("user", "work")]); await permission;
  await peer.stop("requested stop");
  expect(rows.at(-1)!.kind).toBe("turn_end"); expect(rows.at(-1)!.text).toContain("stopped");
  expect(rows.filter(r => r.kind === "turn_end")).toHaveLength(1); expect(rows.some(r => r.kind === "message")).toBe(false);
  const withheld: Activity[] = [];
  const unknown = new AcpPeer("kimi", { cmd: fake, cwd: process.cwd(), isPrivateTurn: () => { throw new Error("unreadable"); }, onActivity: item => withheld.push(item), onPermission: async () => "no" });
  cleanups.push(() => unknown.stop()); await unknown.start(); await unknown.deliver([newEnvelope("user", "work")]); await until(() => unknown.state === "idle");
  expect(withheld).toHaveLength(1); expect(withheld[0]!.kind).toBe("private");
});


test("ACP cancellation discards coalesced chunks at a consumed update barrier (#286)", async () => {
  class ExpiringPeer extends AcpPeer { expire(): void { this.onWatchdog(); } }
  for (const stop of [false, true]) {
    const rows: Activity[] = []; let stopPromise: Promise<void> | undefined; let consumed = () => {};
    const barrier = new Promise<void>(resolve => { consumed = resolve; });
    const peer = new ExpiringPeer("kimi", { cmd: [...fake, "--pending-cancel"], cwd: process.cwd(), onActivity: item => rows.push(item), onTokens: () => {
      // Called synchronously while the native thought is still coalesced. Cancelling here pins the race.
      if (stop) stopPromise = peer.stop("requested stop"); else peer.expire();
      consumed();
    } });
    cleanups.push(() => peer.stop()); await peer.start();
    await peer.deliver([newEnvelope("user", "work")], "cancel-buffer"); await barrier;
    if (stopPromise) await stopPromise; else await peer.setPermissionMode("ask");
    expect(rows.map(row => row.kind)).toEqual(["delivery", "turn_end"]);
    expect(JSON.stringify(rows)).not.toContain("PENDING_CANCEL_MARKER");
    await peer.stop();
  }
});
