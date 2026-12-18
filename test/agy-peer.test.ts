import { until3000MsAt10Ms as until } from "./helpers/until.ts";
import { FakeMemoryClient } from "./fakes/mem-worker.ts";
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { appendFileSync, linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ADAPTERS, definitionOf, isSupportedPeer } from "../src/adapters/registry.ts";
import { factsHook } from "../src/cli/facts-hook.ts";
import { assign, loadRouting } from "../src/hub/routing.ts";
import { DEFAULT_CONFIG, startDaemon } from "../src/hub/daemon.ts";
import { newEnvelope } from "../src/hub/envelope.ts";
import { readEvents } from "../src/hub/events.ts";
import { ControlClient } from "../src/hub/control-client.ts";


test("agy is a real optional implementer, with no cloud PII or reviewer admission", () => {
  expect(ADAPTERS.some(adapter => adapter.kind === "agy")).toBe(true); expect(isSupportedPeer("agy")).toBe(true);
  expect(isSupportedPeer("agy-placeholder", { "agy-placeholder": { kind: "agy", roles: ["reviewer"], start_mode: "headless" } })).toBe(false);
  const definition = definitionOf("agy")!;
  expect(definition.roles).toEqual(["implementer", "verifier"]); expect(definition.defaultOnRoster).toBe(false);
  expect(definition.budget).toBeUndefined(); expect(definition.trust).toEqual({ onPrem: false, hubSandboxed: false });
  expect(definition.reviewerVariant?.reviewer?.unavailable).toBe("agy is an implementer peer (#485)");
  const root = mkdtempSync(join(tmpdir(), "ahub-agy-pii-"));
  try {
    const routed = assign({ class: "implement", signals: ["pii"], reserved: "agy" }, { agy: "idle" }, loadRouting(root), { namedOwner: "agy", candidates: ["agy"], roles: { agy: ["implementer", "verifier"] } });
    expect(routed.owner).toBeUndefined();
    for (const className of ["plan", "review"] as const) expect(assign({ class: className, signals: [], reserved: "agy" }, { agy: "idle" }, loadRouting(root), { namedOwner: "agy", namedReviewer: "agy", candidates: ["agy"], roles: { agy: ["planner", "reviewer"] } }).owner).toBeUndefined();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("agy pull attach and native hooks are bound to person launch, daemon, session and socket generation", async () => {
  const root = mkdtempSync(join(tmpdir(), "ahub-agy-peer-")), stateDir = join(root, "state"), savedHome = process.env.HOME;
  process.env.HOME = root;
  const session = "ee5ab2ab-7319-4a81-82ca-bf2fc84678d0";
  const logs = join(root, ".gemini/antigravity-cli/brain", session, ".system_generated/logs"), transcript = join(logs, "transcript_full.jsonl");
  mkdirSync(logs, { recursive: true }); writeFileSync(transcript, "");
  mkdirSync(join(root, ".agenthub")); writeFileSync(join(root, ".agenthub/config.json"), JSON.stringify({ roster: { agy: true }, memory: { enabled: false, native: false }, snapshots: { enabled: false }, pi: { enabled: false, auto_start: false }, inference: { enabled: false, triage: false }, mlx: { enabled: false } }));
  const daemon = await startDaemon({ cwd: root, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0, config: {
    ...DEFAULT_CONFIG, roster: { agy: true }, batch_ms: 0, memory: { ...DEFAULT_CONFIG.memory, enabled: false, native: false },
    inference: { ...DEFAULT_CONFIG.inference, enabled: false, triage: false }, pi: { ...DEFAULT_CONFIG.pi, enabled: false, auto_start: false },
    snapshots: { ...DEFAULT_CONFIG.snapshots, enabled: false }, mlx: { ...DEFAULT_CONFIG.mlx, enabled: false },
  } });
  const person = await ControlClient.connect(stateDir, { role: "console" });
  const tools = await ControlClient.connect(stateDir, { role: "tools", peer: "agy" });
  let peer: ControlClient | undefined;
  try {
    expect((await tools.request({ t: "native_hook_launch", op: "begin", peer: "agy" })).ok).toBe(false);
    let pushClient: ControlClient | undefined;
    let pushRefused = false;
    try { pushClient = await ControlClient.connect(stateDir, { role: "peer", peer: "agy", channel: true }); }
    catch { pushRefused = true; }
    finally { pushClient?.close(); }
    expect(pushRefused).toBe(true);
    const launcher = await ControlClient.connect(stateDir, { role: "console" });
    const abandoned = await launcher.request({ t: "native_hook_launch", op: "begin", peer: "agy" });
    expect(abandoned.ok).toBe(true);
    expect((await person.request({ t: "native_hook_launch", op: "begin", peer: "agy" })).ok).toBe(false);
    launcher.close();
    let admission: any;
    const reconnectDeadline = Date.now() + 3000;
    do {
      admission = await person.request({ t: "native_hook_launch", op: "begin", peer: "agy" });
      if (admission.ok) break;
      await Bun.sleep(10);
    } while (Date.now() < reconnectDeadline);
    expect(admission.ok).toBe(true);
    expect(admission.launchId).not.toBe(abandoned.launchId);
    peer = await ControlClient.connect(stateDir, { role: "peer", peer: "agy", channel: false });
    await until(() => daemon.bus.peers.get("agy")?.state === "idle");
    daemon.bus.publish(newEnvelope("user", "pull-only fixture", { to: ["agy"] }));
    expect(daemon.bus.queued("agy")).toBe(1); expect((await peer.request({ t: "inbox" })).envs.some((env: any) => env.body === "pull-only fixture")).toBe(true);
    const payload = { conversationId: session, transcriptPath: transcript, workspacePaths: [root], invocationNum: 0 };
    const facts = (event: string, extra = {}, overrides = {}) => tools.request({ t: "native_facts", event, payload: { ...payload, ...extra }, nativeInstanceId: admission.instanceId, nativeLaunchId: admission.launchId, ...overrides });
    expect((await facts("PreInvocation", {}, { nativeLaunchId: "stale" })).ok).toBe(false);
    expect((await facts("PreInvocation", { workspacePaths: ["/outside"] })).ok).toBe(false);
    const otherRoot = join(root, "other-workspace"); mkdirSync(otherRoot);
    expect((await facts("PreInvocation", { workspacePaths: [root, otherRoot] })).ok).toBe(false);
    expect(daemon.bus.peers.get("agy")?.state).toBe("idle");
    // #1280 P2: a model boundary tells the pull-only peer that mail waits (counts only, never the body), and says nothing when the queue is empty.
    daemon.bus.publish(newEnvelope("user", "secret body must not leak", { to: ["agy"] }));
    const hinted = await facts("PreInvocation");
    expect(hinted.ok).toBe(true); expect(daemon.bus.peers.get("agy")?.state).toBe("busy");
    expect(hinted.text).toContain("[agent-hub: 1 message(s) waiting"); expect(hinted.text).toContain("hub_inbox"); expect(hinted.text).not.toContain("secret body");
    expect((await peer.request({ t: "inbox" })).envs.some((env: any) => env.body === "secret body must not leak")).toBe(true);
    expect((await facts("PreInvocation", { invocationNum: 1 })).text).toBeUndefined();
    for (const phase of ["stop", "start", "session", "pre", "post"]) expect((await tools.request({ t: "facts", phase })).ok).toBe(false);
    expect(daemon.bus.peers.get("agy")?.state).toBe("busy");
    expect((await facts("Stop", { fullyIdle: false, terminationReason: "NO_TOOL_CALL" })).ok).toBe(false);
    writeFileSync(transcript, JSON.stringify({ step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", content: "complete" }) + "\n");
    expect((await facts("Stop", { fullyIdle: true, terminationReason: "NO_TOOL_CALL" })).ok).toBe(true);
    await until(() => daemon.bus.peers.get("agy")?.state === "idle");
    const ordinaryEvents = readEvents(join(stateDir, "events.jsonl"));
    expect(ordinaryEvents.filter((ev: any) => ev.type === "turn_end").length).toBe(ordinaryEvents.filter((ev: any) => ev.type === "turn_start").length);
    // #1280: terminal non-normal Stop reasons (USER_CANCELED, ERROR, MAX_INVOCATIONS) with fullyIdle=true return agy to idle without a new completion row.
    for (const reason of ["USER_CANCELED", "ERROR", "MAX_INVOCATIONS"] as const) {
      expect((await facts("PreInvocation", { invocationNum: 0 })).ok).toBe(true);
      expect(daemon.bus.peers.get("agy")?.state).toBe("busy");
      expect((await facts("Stop", { fullyIdle: false, terminationReason: reason })).ok).toBe(false);
      expect(daemon.bus.peers.get("agy")?.state).toBe("busy");
      expect((await facts("Stop", { fullyIdle: true, terminationReason: reason })).ok).toBe(true);
      expect(daemon.bus.peers.get("agy")?.state).toBe("idle");
    }
    const ended = readEvents(join(stateDir, "events.jsonl")).filter((ev: any) => ev.type === "native_turn_end" && ev.peer === "agy");
    expect(ended.map((ev: any) => [typeof ev.id === "string", ev.reason ?? null])).toEqual([
      [true, null],
      [false, "user_canceled"],
      [false, "error"],
      [false, "max_invocations"],
    ]);
    const removed = await person.request({ t: "settings_set", key: "roster.agy", value: false, confirm: "agy" });
    expect(removed).toMatchObject({ ok: true });
    expect((await person.request({ t: "native_hook_launch", op: "end", peer: "agy", launchId: admission.launchId })).ok).toBe(true);
    expect((await facts("PreInvocation")).ok).toBe(false);
  } finally {
    peer?.close(); tools.close(); person.close(); await daemon.stop();
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    rmSync(root, { recursive: true, force: true });
  }
}, 10000);

for (const [version, name, args] of [["1.4.2", "view_file", (file: string) => ({ AbsolutePath: file })], ["1.4.3", "read_file", (file: string) => ({ Path: file })]] as const) test(`agy ${version}'s native ${name} read is a peer fact: a later change to the file is offered at its next invocation (#555)`, async () => {
  const root = mkdtempSync(join(tmpdir(), "ahub-agy-facts-")), stateDir = join(root, "state"), savedHome = process.env.HOME;
  process.env.HOME = root;
  const session = "ee5ab2ab-7319-4a81-82ca-bf2fc84678d0";
  const logs = join(root, ".gemini/antigravity-cli/brain", session, ".system_generated/logs"), transcript = join(logs, "transcript_full.jsonl");
  mkdirSync(logs, { recursive: true }); writeFileSync(transcript, "");
  writeFileSync(join(root, "a.txt"), "x\n"); const file = join(root, "b.txt"); writeFileSync(file, "one\ntwo\nthree\n"); // the tasks name a.txt only; b.txt is covered only through agy's read
  const config = { ...DEFAULT_CONFIG, roster: { agy: true, claude: true }, batch_ms: 0, coordination: "turn-free" as const, profile: "dev" as const,
    memory: { ...DEFAULT_CONFIG.memory, enabled: false, native: false },
    inference: { ...DEFAULT_CONFIG.inference, enabled: false, triage: false }, pi: { ...DEFAULT_CONFIG.pi, enabled: false, auto_start: false },
    snapshots: { ...DEFAULT_CONFIG.snapshots, enabled: false }, mlx: { ...DEFAULT_CONFIG.mlx, enabled: false } };
  mkdirSync(join(root, ".agenthub")); writeFileSync(join(root, ".agenthub/config.json"), JSON.stringify(config));
  const daemon = await startDaemon({ cwd: root, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0, config });
  const person = await ControlClient.connect(stateDir, { role: "console" });
  const tools = await ControlClient.connect(stateDir, { role: "tools", peer: "agy" });
  let peer: ControlClient | undefined;
  const cleanup: (() => void)[] = [];
  try {
    const admission = await person.request({ t: "native_hook_launch", op: "begin", peer: "agy" }); expect(admission.ok).toBe(true);
    peer = await ControlClient.connect(stateDir, { role: "peer", peer: "agy", channel: false });
    await until(() => daemon.bus.peers.get("agy")?.state === "idle");
    // Facts cover a peer that owns an open task overlapping another owner's: a cohort of agy and claude on a.txt.
    const claude = await ControlClient.connect(stateDir, { role: "peer", peer: "claude" }); cleanup.push(() => claude.close());
    const op = async (client: ControlClient, name: string, args: unknown) => (await client.request({ t: "task", op: name, args })).text as string;
    await op(person, "hub_task_propose", { title: "agy part", class: "implement", owner: "agy", refs: { paths: ["a.txt"] } });
    await op(person, "hub_task_propose", { title: "claude part", class: "implement", owner: "claude", refs: { paths: ["a.txt"] } });
    await op(peer, "hub_task_accept", { id: 1 }); await op(claude, "hub_task_accept", { id: 2 });
    // #792 S0: the unavailable reviewer slot must not fence agy's own task reads as if it were a running reviewer.
    const shown = await peer.request({ t: "task", op: "hub_task_show", args: { id: 1 } });
    expect(shown.error).toBeUndefined(); expect(shown.ok).toBe(true); expect(shown.text).toContain("agy part");
    const hook = (event: string, extra: Record<string, unknown> = {}) => tools.request({ t: "native_facts", event,
      payload: { conversationId: session, transcriptPath: transcript, workspacePaths: [root], invocationNum: 0, ...extra },
      nativeInstanceId: admission.instanceId, nativeLaunchId: admission.launchId });
    const call = { name, args: args(file) };
    await peer.request({ t: "inbox" }); // the task notices queued so far are read, so no inbox hint rides on the fact assertions below
    expect((await hook("PreInvocation")).ok).toBe(true);
    expect((await hook("PreToolUse", { toolCall: call, stepIdx: 5 })).ok).toBe(true);
    expect((await hook("PostToolUse", { toolCall: call, stepIdx: 5 })).ok).toBe(true);
    writeFileSync(file, "one\nTWO\nthree\n"); // another peer's (or a shell's) change after agy read the file
    const next = await hook("PreInvocation", { invocationNum: 1 });
    expect(next.ok).toBe(true);
    expect(next.text).toContain("b.txt");
    expect(next.text).toContain("+TWO");
    const firstFactId = /^agent-hub facts \[([^\]]+)\]:/.exec(next.text)![1]!;
    // #1280: even when a > 64 KiB step follows the injected fact row before PreToolUse, incremental scan widens back to sinceOffset and acknowledges the fact.
    appendFileSync(transcript, [
      JSON.stringify({ step_index: 6, source: "SYSTEM_SDK", type: "EPHEMERAL_MESSAGE", status: "DONE", content: next.text }),
      JSON.stringify({ step_index: 7, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", content: "x".repeat(70 * 1024), tool_calls: [{ name }] }),
    ].join("\n") + "\n");
    expect((await hook("PreToolUse", { invocationNum: 1, toolCall: call, stepIdx: 7 })).ok).toBe(true);
    expect(readEvents(join(stateDir, "events.jsonl")).some((ev: any) => ev.type === "fact_ack" && ev.peer === "agy" && ev.id === firstFactId && ev.via === "native-hook")).toBe(true);
    // #1280: a fact row that lands in transcript_full.jsonl during the 2 s Stop poll wait is acknowledged before launch.transcriptOffset advances.
    writeFileSync(file, "one\nTWO\nTHREE\n");
    const next2 = await hook("PreInvocation", { invocationNum: 2 });
    expect(next2.ok).toBe(true);
    const secondFactId = /^agent-hub facts \[([^\]]+)\]:/.exec(next2.text)![1]!;
    const stopping = hook("Stop", { invocationNum: 2, fullyIdle: true, terminationReason: "NO_TOOL_CALL" });
    await Bun.sleep(15);
    appendFileSync(transcript, [
      JSON.stringify({ step_index: 8, source: "SYSTEM_SDK", type: "EPHEMERAL_MESSAGE", status: "DONE", content: next2.text }),
      JSON.stringify({ step_index: 9, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", content: "complete 2" }),
    ].join("\n") + "\n");
    expect((await stopping).ok).toBe(true);
    await until(() => daemon.bus.peers.get("agy")?.state === "idle");
    expect(readEvents(join(stateDir, "events.jsonl")).some((ev: any) => ev.type === "fact_ack" && ev.peer === "agy" && ev.id === secondFactId && ev.via === "native-hook")).toBe(true);
    // #1280 P1: native write_file and edit_file credit agy as author, advance agy's view, acknowledge 1.5.x SYSTEM_MESSAGE facts, bind nativeSession, and emit agy_transcript usage events.
    expect((daemon.bus.peers.get("agy") as any)?.nativeSession).toBe(session);
    const writeCall = { name: "write_file", args: { Path: file, Content: "alpha\nbeta\n" } };
    expect((await hook("PreInvocation", { invocationNum: 3 })).text).toBeUndefined();
    expect((await hook("PreToolUse", { invocationNum: 3, toolCall: writeCall, stepIdx: 10 })).ok).toBe(true);
    writeFileSync(file, "alpha\nbeta\n");
    expect((await hook("PostToolUse", { invocationNum: 3, toolCall: writeCall, stepIdx: 10 })).ok).toBe(true);
    const editCall = { name: "edit_file", args: { Path: file, Target: "beta", Replacement: "BETA" } };
    expect((await hook("PreToolUse", { invocationNum: 3, toolCall: editCall, stepIdx: 11 })).ok).toBe(true);
    writeFileSync(file, "alpha\nBETA\n");
    expect((await hook("PostToolUse", { invocationNum: 3, toolCall: editCall, stepIdx: 11 })).ok).toBe(true);
    // agy's own credited write_file and edit_file moved its view, so its next invocation offers no self-diff.
    expect((await hook("PreInvocation", { invocationNum: 4 })).text).toBeUndefined();
    writeFileSync(file, "alpha\nBETA\ngamma\n");
    const next3 = await hook("PreInvocation", { invocationNum: 5 });
    expect(next3.text).toContain("+gamma");
    const thirdFactId = /^agent-hub facts \[([^\]]+)\]:/.exec(next3.text)![1]!;
    appendFileSync(transcript, [
      JSON.stringify({ step_index: 12, source: "SYSTEM_SDK", type: "SYSTEM_MESSAGE", status: "DONE", content: next3.text }),
      JSON.stringify({ step_index: 13, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-07T12:05:00Z", input_tokens: 400, output_tokens: 50, cache_read_tokens: 1000, content: "complete 3" }),
    ].join("\n") + "\n");
    expect((await hook("Stop", { invocationNum: 5, fullyIdle: true, terminationReason: "NO_TOOL_CALL" })).ok).toBe(true);
    await until(() => daemon.bus.peers.get("agy")?.state === "idle");
    // Late flush after the task-1 turn ended, then task 1 is cancelled and task 3 is accepted before a new turn starts:
    // leftover usage row 14 stays attributed to task 1 (the turn that produced it), never task 3 open at read time.
    appendFileSync(transcript, JSON.stringify({ step_index: 14, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-07T12:06:00Z", input_tokens: 100, output_tokens: 20, content: "late flush from task 1 turn" }) + "\n");
    await op(person, "hub_task_cancel", { id: 1, reason: "done testing task 1" });
    await op(person, "hub_task_propose", { title: "agy second task", class: "implement", owner: "agy", refs: { paths: ["a.txt"] } });
    await op(peer, "hub_task_accept", { id: 3 });
    expect((await hook("PreInvocation", { invocationNum: 0 })).ok).toBe(true);
    appendFileSync(transcript, JSON.stringify({ step_index: 15, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-07T12:07:00Z", input_tokens: 200, output_tokens: 30, content: "task 3 turn complete" }) + "\n");
    expect((await hook("Stop", { invocationNum: 0, fullyIdle: true, terminationReason: "NO_TOOL_CALL" })).ok).toBe(true);
    await until(() => daemon.bus.peers.get("agy")?.state === "idle");
    const eventsAfter = readEvents(join(stateDir, "events.jsonl"));
    expect(eventsAfter.some((ev: any) => ev.type === "fact_ack" && ev.peer === "agy" && ev.id === thirdFactId && ev.via === "native-hook")).toBe(true);
    expect(eventsAfter.filter((ev: any) => ev.type === "usage" && ev.peer === "agy" && ev.source === "agy_transcript")).toMatchObject([
      { type: "usage", peer: "agy", source: "agy_transcript", inputTokens: 400, outputTokens: 50, cacheReadTokens: 1000, totalTokens: 1450, task: 1, attribution: "single_open", measuredAt: "2026-11-07T12:05:00Z" },
      { type: "usage", peer: "agy", source: "agy_transcript", inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, totalTokens: 120, task: 1, attribution: "single_open", measuredAt: "2026-11-07T12:06:00Z" },
      { type: "usage", peer: "agy", source: "agy_transcript", inputTokens: 200, outputTokens: 30, cacheReadTokens: 0, totalTokens: 230, task: 3, attribution: "single_open", measuredAt: "2026-11-07T12:07:00Z" },
    ]);
    expect(eventsAfter.filter((ev: any) => ev.type === "tokens" && ev.peer === "agy")).toMatchObject([
      { type: "tokens", peer: "agy", n: 1450, task: 1, attribution: "single_open" },
      { type: "tokens", peer: "agy", n: 120, task: 1, attribution: "single_open" },
      { type: "tokens", peer: "agy", n: 230, task: 3, attribution: "single_open" },
    ]);
  } finally {
    for (const close of cleanup) close();
    peer?.close(); tools.close(); person.close(); await daemon.stop();
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    rmSync(root, { recursive: true, force: true });
  }
}, 10000);

async function claimingHooks(run: (fixture: {
  daemon: Awaited<ReturnType<typeof startDaemon>>; owner: { state: string; claiming: boolean }; tools: ControlClient;
  person: ControlClient; peer: ControlClient; admission: any; stateDir: string; transcript: string;
  release(): void; facts(event: string, extra?: Record<string, unknown>): Promise<any>;
}) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "ahub-agy-claim-")), stateDir = join(root, "state"), savedHome = process.env.HOME;
  process.env.HOME = root;
  const session = "ee5ab2ab-7319-4a81-82ca-bf2fc84678d0";
  const directory = join(root, ".gemini/antigravity-cli/brain", session, ".system_generated/logs"), transcript = join(directory, "transcript_full.jsonl");
  mkdirSync(directory, { recursive: true }); writeFileSync(transcript, "");
  let release!: () => void, began!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; }), seen = new Promise<void>(resolve => { began = resolve; });
  const memory = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    if (new URL(req.url).pathname === "/api/context/inject") { began(); await gate; return new Response("# [fixture]\n### Today\ncontext"); }
    return Response.json({ status: "ok" });
  } });
  const config = { ...DEFAULT_CONFIG, roster: { agy: true }, batch_ms: 0,
    memory: { ...DEFAULT_CONFIG.memory, enabled: true, native: false, worker_url: `http://127.0.0.1:${memory.port}` },
    inference: { ...DEFAULT_CONFIG.inference, enabled: false, triage: false }, pi: { ...DEFAULT_CONFIG.pi, enabled: false, auto_start: false },
    snapshots: { ...DEFAULT_CONFIG.snapshots, enabled: false }, mlx: { ...DEFAULT_CONFIG.mlx, enabled: false } };
  mkdirSync(join(root, ".agenthub")); writeFileSync(join(root, ".agenthub/config.json"), JSON.stringify(config));
  const daemon = await startDaemon({ memoryClient: new FakeMemoryClient(`http://127.0.0.1:${memory.port}`), cwd: root, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0, config });
  let person: ControlClient | undefined, tools: ControlClient | undefined, peer: ControlClient | undefined;
  try {
    person = await ControlClient.connect(stateDir, { role: "console" });
    tools = await ControlClient.connect(stateDir, { role: "tools", peer: "agy" });
    const admission = await person.request({ t: "native_hook_launch", op: "begin", peer: "agy" }); expect(admission.ok).toBe(true);
    peer = await ControlClient.connect(stateDir, { role: "peer", peer: "agy", channel: false }); await seen;
    const owner = daemon.bus.peers.get("agy")! as any; expect(owner.claiming).toBe(true);
    const facts = (event: string, extra = {}) => tools!.request({ t: "native_facts", event,
      payload: { conversationId: session, transcriptPath: transcript, workspacePaths: [root], invocationNum: 0, ...extra },
      nativeInstanceId: admission.instanceId, nativeLaunchId: admission.launchId });
    await run({ daemon, owner, tools, person, peer, admission, stateDir, transcript, release, facts });
  } finally {
    release(); await until(() => !!daemon.bus.snapshot().prefaces.agy);
    peer?.close(); tools?.close(); person?.close(); await daemon.stop(); memory.stop(true);
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    rmSync(root, { recursive: true, force: true });
  }
}

test("agy first SessionStart and PreInvocation wait for the claimed socket and track its tool-free Stop", async () => {
  await claimingHooks(async ({ owner, tools, transcript, release, facts }) => {
    let sessionSettled = false, startSettled = false;
    const session = facts("SessionStart").then(result => { sessionSettled = true; return result; });
    const start = facts("PreInvocation").then(result => { startSettled = true; return result; });
    await tools.request({ t: "status" }); // consume both requests while the memory response still holds attach
    expect(sessionSettled).toBe(false); expect(startSettled).toBe(false);
    release(); expect((await session).ok).toBe(true); expect((await start).ok).toBe(true);
    expect(owner.claiming).toBe(false); expect(owner.state).toBe("busy");
    writeFileSync(transcript, JSON.stringify({ step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", content: "complete" }) + "\n");
    expect((await facts("Stop", { fullyIdle: true, terminationReason: "NO_TOOL_CALL" })).ok).toBe(true);
    await until(() => owner.state === "idle");
  });
}, 10000);

for (const changed of ["launch", "socket", "detach"] as const) test(`agy queued first-turn hook refuses a changed ${changed} before attach`, async () => {
  await claimingHooks(async ({ owner, tools, person, peer, admission, stateDir, release, facts }) => {
    const start = facts("PreInvocation"); await tools.request({ t: "status" });
    let replacement: ControlClient | undefined;
    try {
      if (changed === "launch") expect((await person.request({ t: "native_hook_launch", op: "end", peer: "agy", launchId: admission.launchId })).ok).toBe(true);
      else if (changed === "socket") replacement = await ControlClient.connect(stateDir, { role: "peer", peer: "agy", channel: false });
      else { peer.close(); await until(() => !owner.claiming); }
      release(); expect((await start).ok).toBe(false);
      if (changed !== "detach") await until(() => owner.state === "idle");
      expect(owner.state).not.toBe("busy");
    } finally { replacement?.close(); }
  });
}, 10000);

test("agy queued start preserves its observation baseline when the turn finishes before attach", async () => {
  await claimingHooks(async ({ owner, tools, transcript, release, facts }) => {
    const start = facts("PreInvocation"); await tools.request({ t: "status" });
    writeFileSync(transcript, JSON.stringify({ step_index: 3, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", content: "finished during recall" }) + "\n");
    const stop = facts("Stop", { fullyIdle: true, terminationReason: "NO_TOOL_CALL" }); await tools.request({ t: "status" });
    release(); expect((await start).ok).toBe(true); expect((await stop).ok).toBe(true);
    await until(() => !owner.claiming && owner.state === "idle");
  });
}, 10000);


test("agy claiming hook waiters are capped and every admitted request settles after attach", async () => {
  await claimingHooks(async ({ tools, release, facts }) => {
    const waiting = Array.from({ length: 64 }, () => facts("SessionStart"));
    await tools.request({ t: "status" });
    expect((await facts("SessionStart")).ok).toBe(false);
    release(); expect((await Promise.all(waiting)).every(result => result.ok === true)).toBe(true);
  });
}, 10000);

test("agy PreToolUse enforces protected paths and always-ask, updates DOING, and keeps idle attribution (#1280)", async () => {
  const home = mkdtempSync(join(tmpdir(), "ahub-agy-policy-doing-")), root = join(home, "project"), stateDir = join(home, "state"), savedHome = process.env.HOME;
  const savedEnv = {
    AGENTHUB_STATE_DIR: process.env.AGENTHUB_STATE_DIR,
    AGENTHUB_PEER_ID: process.env.AGENTHUB_PEER_ID,
    AGENTHUB_INSTANCE_ID: process.env.AGENTHUB_INSTANCE_ID,
    AGENTHUB_LAUNCH_ID: process.env.AGENTHUB_LAUNCH_ID,
    AGENTHUB_HOOK_PURPOSE: process.env.AGENTHUB_HOOK_PURPOSE,
  };
  process.env.HOME = home;
  const session = "ee5ab2ab-7319-4a81-82ca-bf2fc84678d0";
  const logs = join(home, ".gemini/antigravity-cli/brain", session, ".system_generated/logs"), transcript = join(logs, "transcript_full.jsonl");
  const artifact = join(home, ".gemini/antigravity-cli/brain", session, "notes.md");
  mkdirSync(logs, { recursive: true }); writeFileSync(transcript, "");
  mkdirSync(join(root, ".agenthub"), { recursive: true });
  expect(spawnSync("git", ["-C", root, "init", "-q"]).status).toBe(0);
  const routing = (await Bun.file(join(import.meta.dir, "../templates/routing.toml")).text())
    .replace(/^pii_patterns = .*$/m, 'pii_patterns = ["PRIVATE-MARKER"]')
    .replace(/^pi_backend = "mlx"$/gm, 'pi_backend = "dgx"');
  writeFileSync(join(root, ".agenthub/routing.toml"), routing);
  writeFileSync(join(root, "GEMINI.md"), "# rules\n");
  writeFileSync(join(root, "ro.txt"), "readonly\n");
  writeFileSync(join(root, "hard.txt"), "original\n");
  linkSync(join(root, "hard.txt"), join(root, "hard-alias.txt"));
  linkSync(join(root, "hard.txt"), join(home, "outside-hard-alias.txt"));
  symlinkSync(join(root, ".git", "new-config"), join(root, "dangling"));   // a dangling alias of a protected path (#1280 AREV round 3)
  const config = {
    ...DEFAULT_CONFIG,
    roster: { agy: true },
    batch_ms: 0,
    protect_instruction_files: false,
    action_policy: { enabled: true, always_ask: ["publish", "external-write", "destroy", "install"] satisfies ("publish" | "external-write" | "destroy" | "install")[], budgets: { publish: 1, "external-write": 5, destroy: 3, install: 2 } },
    data: { ...DEFAULT_CONFIG.data, readonly: ["ro.txt"] },
    memory: { ...DEFAULT_CONFIG.memory, enabled: false, native: false },
    inference: { ...DEFAULT_CONFIG.inference, enabled: false, triage: false },
    pi: { ...DEFAULT_CONFIG.pi, enabled: false, auto_start: false },
    snapshots: { ...DEFAULT_CONFIG.snapshots, enabled: false },
    mlx: { ...DEFAULT_CONFIG.mlx, enabled: false },
  };
  writeFileSync(join(root, ".agenthub/config.json"), JSON.stringify(config));
  const daemon = await startDaemon({ cwd: root, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0, config });
  const person = await ControlClient.connect(stateDir, { role: "console" });
  const tools = await ControlClient.connect(stateDir, { role: "tools", peer: "agy" });
  let peer: ControlClient | undefined;
  try {
    const admission = await person.request({ t: "native_hook_launch", op: "begin", peer: "agy" });
    expect(admission.ok).toBe(true);
    peer = await ControlClient.connect(stateDir, { role: "peer", peer: "agy", channel: false });
    await until(() => daemon.bus.peers.get("agy")?.state === "idle");
    expect((await person.request({ t: "status" })).status.actionPolicyInfo.agy).toMatchObject({
      enforceable: false,
      note: expect.stringContaining("no live native pre-tool hook session"),
    });

    process.env.AGENTHUB_STATE_DIR = stateDir;
    process.env.AGENTHUB_PEER_ID = "agy";
    process.env.AGENTHUB_INSTANCE_ID = admission.instanceId;
    process.env.AGENTHUB_LAUNCH_ID = admission.launchId;
    process.env.AGENTHUB_HOOK_PURPOSE = "facts";

    const basePayload = { conversationId: session, transcriptPath: transcript, workspacePaths: [root], invocationNum: 0 };
    const runHook = async (event: string, extra: Record<string, unknown> = {}) => {
      const out = await factsHook(JSON.stringify({ ...basePayload, ...extra }), stateDir, "agy", 2000, event);
      return out ? JSON.parse(out) : undefined;
    };

    expect(await runHook("PreInvocation")).toBeUndefined();
    expect((await person.request({ t: "status" })).status.actionPolicyInfo.agy).toMatchObject({
      enforceable: false,
      note: expect.stringContaining("workspace hooks fail open and native prompt enforcement is unverified"),
    });

    // Protected project paths return deny with a next step; outside brain artifacts and normal project files do not.
    for (const [target, next] of [
      [join(root, ".git/config"), "choose an unprotected target"],
      [join(root, ".agenthub/config.json"), "choose an unprotected target"],
      [join(root, ".agents/plugins/agent-hub/hooks.json"), "choose an unprotected target"],
      [join(root, "ro.txt"), "ask the person to change the read-only setting"],
      [join(root, "hard-alias.txt"), "choose an unprotected target"],
      [join(home, "outside-hard-alias.txt"), "choose an unprotected target"],
    ] as const) {
      const deniedWrite = await runHook("PreToolUse", { stepIdx: 1, toolCall: { name: "write_file", args: { Path: target, Content: "x" } } });
      expect(deniedWrite?.decision, target).toBe("deny");
      expect(deniedWrite?.reason, target).toContain(next);
      expect(deniedWrite?.reason.length, target).toBeLessThan(512);
      const deniedMulti = await runHook("PreToolUse", { stepIdx: 2, toolCall: { name: "edit_file", args: { Path: target, Edits: [{ Target: "a", Replacement: "b" }] } } });
      expect(deniedMulti?.decision, `${target} multi`).toBe("deny");
    }
    const unverifiable = await runHook("PreToolUse", { stepIdx: 2, toolCall: { name: "write_file", args: { Path: `${root}/bad\0path`, Content: "x" } } });
    expect(unverifiable?.decision).toBe("deny");
    expect(unverifiable?.reason).toContain("inspect the target before retrying");
    expect(unverifiable?.reason.length).toBeLessThan(512);
    expect(await runHook("PreToolUse", { stepIdx: 3, toolCall: { name: "write_file", args: { Path: artifact, Content: "# plan\n" } } })).toBeUndefined();
    expect(await runHook("PreToolUse", { stepIdx: 4, toolCall: { name: "write_file", args: { Path: join(root, "normal.txt"), Content: "ok\n" } } })).toBeUndefined();

    for (const [command, next] of [
      ["printf x > .git/config", "choose an unprotected target"],
      ["printf x >> .agenthub/config.json", "choose an unprotected target"],
      ["printf x > .agents/plugins/agent-hub/hooks.json", "choose an unprotected target"],
      ["printf x > ro.txt", "ask the person to change the read-only setting"],
      ["printf x > hard-alias.txt", "choose an unprotected target"],
      [`printf x > ${join(home, "outside-hard-alias.txt")}`, "choose an unprotected target"],
      ["sh -x -c 'printf x > .git/config'", "choose an unprotected target"],
      ["bash -e -o pipefail -c 'printf x > .git/config'", "choose an unprotected target"],
    ] as const) {
      const deniedShell = await runHook("PreToolUse", { stepIdx: 4, cwd: root, toolCall: { name: "run_command", args: { CommandLine: command } } });
      expect(deniedShell?.decision, command).toBe("deny");
      expect(deniedShell?.reason, command).toContain(next);
      expect(deniedShell?.reason.length, command).toBeLessThan(512);
    }
    // A command that only names a protected path asks instead of denying: the hub infers no write position, so a reader asks too.
    for (const [command, next] of [
      ["cp normal.txt .git/config", "choose an unprotected target"],
      ["echo x | tee -a .agenthub/config.json", "choose an unprotected target"],
      ["cp normal.txt .agents/plugins/agent-hub/hooks.json", "choose an unprotected target"],
      ["cp normal.txt ro.txt", "ask the person to change the read-only setting"],
      ["cp normal.txt dangling", "inspect the target before retrying"],
      ["sh build.sh", "inspect the target before retrying"],
      ['printf x > "$TARGET"', "inspect the target before retrying"],
      // Round 5: the checker judges a line only when every part of it is a shape it reads (allowlist, #1280).
      ["printf x <> .git/config", "inspect the target before retrying"],
      ["printf x > .g?t/config", "inspect the target before retrying"],
      ["eval 'printf x > .git/config'", "inspect the target before retrying"],
      ["cd -P .. && printf x > t.txt", "inspect the target before retrying"],
      ["git -Csub config user.name x", "inspect the target before retrying"],
      ["echo $(cd sub; pwd) > .git/config", "inspect the target before retrying"],
    ] as const) {
      const askedShell = await runHook("PreToolUse", { stepIdx: 4, cwd: root, toolCall: { name: "run_command", args: { CommandLine: command } } });
      expect(askedShell?.decision, command).toBe("force_ask");
      expect(askedShell?.reason, command).toContain(next);
      expect(askedShell?.reason.length, command).toBeLessThan(512);
    }
    // A command whose write targets the hub cannot read at all (over the parser's 16 KiB bound) asks rather than denies.
    const unreadableShell = await runHook("PreToolUse", { stepIdx: 4, cwd: root, toolCall: { name: "run_command", args: { CommandLine: `printf x > out.txt; ${"# ".repeat(9000)}` } } });
    expect(unreadableShell?.decision).toBe("force_ask");
    expect(unreadableShell?.reason).toContain("inspect the target before retrying");
    expect(await runHook("PreToolUse", { stepIdx: 4, cwd: root, toolCall: { name: "run_command", args: { CommandLine: "printf x > normal-shell.txt" } } })).toBeUndefined();
    expect(await runHook("PreToolUse", { stepIdx: 4, cwd: root, toolCall: { name: "run_command", args: { CommandLine: "cp normal.txt normal-copy.txt" } } })).toBeUndefined();
    // Allowlist controls: a settled line, a cd the checker reads, and a redirect form it accepts all still pass.
    expect(await runHook("PreToolUse", { stepIdx: 4, cwd: root, toolCall: { name: "run_command", args: { CommandLine: "cd sub && echo x >> t.txt" } } })).toBeUndefined();
    expect(await runHook("PreToolUse", { stepIdx: 4, cwd: root, toolCall: { name: "run_command", args: { CommandLine: "bun test 2>&1 | tail -5" } } })).toBeUndefined();
    // A form the tokenizer cannot read past, and a write inside a shell wrapper, are judged too (#1280 AREV round 2).
    const hereDocShell = await runHook("PreToolUse", { stepIdx: 4, cwd: root, toolCall: { name: "run_command", args: { CommandLine: "cat <<EOF\nx\nEOF\nprintf x > .git/config" } } });
    expect(hereDocShell?.decision).toBe("force_ask");
    expect(hereDocShell?.reason).toContain("inspect the target before retrying");
    const wrappedShell = await runHook("PreToolUse", { stepIdx: 4, cwd: root, toolCall: { name: "run_command", args: { CommandLine: "sh -c 'printf x > .git/config'" } } });
    expect(wrappedShell?.decision).toBe("deny");
    expect(wrappedShell?.reason).toContain("choose an unprotected target");
    expect(await runHook("PreToolUse", { stepIdx: 4, cwd: root, toolCall: { name: "run_command", args: { CommandLine: "sh -c 'cat normal.txt'" } } })).toBeUndefined();
    // Round 4: the line's cwd is tracked per command (stepCwd), so a redirect after a cd is judged where it lands.
    for (const command of ["cd sub && printf x >> ../.git/config", "sh -c 'cd sub && echo x >> ../.git/config'"]) {
      const cdDenied = await runHook("PreToolUse", { stepIdx: 4, cwd: root, toolCall: { name: "run_command", args: { CommandLine: command } } });
      expect(cdDenied?.decision, command).toBe("deny");
      expect(cdDenied?.reason, command).toContain("choose an unprotected target");
    }
    // An unknown cd, pushd/popd and a program-level directory switch leave the target unsettled: the call asks.
    for (const command of ['cd "$X" && echo x >> .git/config', "pushd sub; echo x > ../.git/config", "git -C .. config user.name x"]) {
      const cdAsked = await runHook("PreToolUse", { stepIdx: 4, cwd: root, toolCall: { name: "run_command", args: { CommandLine: command } } });
      expect(cdAsked?.decision, command).toBe("force_ask");
      expect(cdAsked?.reason, command).toContain("inspect the target before retrying");
    }

    // Instruction files are allowed when protect_instruction_files is false and denied once scoped_grants.protect_instructions is enabled.
    expect(await runHook("PreToolUse", { stepIdx: 5, toolCall: { name: "edit_file", args: { Path: join(root, "GEMINI.md"), Target: "# rules", Replacement: "# updated" } } })).toBeUndefined();
    expect((await person.request({ t: "settings_set", key: "scoped_grants.protect_instructions", value: true })).ok).toBe(true);
    const deniedInstruction = await runHook("PreToolUse", { stepIdx: 5, toolCall: { name: "write_file", args: { Path: join(root, "GEMINI.md"), Content: "# blocked\n" } } });
    expect(deniedInstruction?.decision).toBe("deny");
    expect(deniedInstruction?.reason).toContain("choose an unprotected target");
    expect(deniedInstruction?.reason.length).toBeLessThan(512);
    const deniedShellInstruction = await runHook("PreToolUse", { stepIdx: 5, cwd: root, toolCall: { name: "run_command", args: { CommandLine: "printf x > GEMINI.md" } } });
    expect(deniedShellInstruction?.decision).toBe("deny");
    expect(deniedShellInstruction?.reason).toContain("choose an unprotected target");

    // A rejected cwd must survive normalization as uncertainty, without echoing the rejected value.
    const fromSub = { stepIdx: 5, toolCall: { name: "run_command", args: { CommandLine: "printf x > ../GEMINI.md" } } };
    // Append has no independent destroy classification to mask a dropped cwd.
    const append = await runHook("PreToolUse", { stepIdx: 5, cwd: "sub", toolCall: { name: "run_command", args: { CommandLine: "printf x >> ../GEMINI.md" } } });
    expect(append?.decision).toBe("force_ask");
    for (const cwd of ["sub", "", null, 42, "/" + "a".repeat(4096)]) {
      const asked = await runHook("PreToolUse", { ...fromSub, cwd });
      expect(asked?.decision).toBe("force_ask");
      expect(asked?.reason).toContain("working directory");
      expect(asked?.reason).not.toContain("sub");
    }
    expect((await runHook("PreToolUse", { ...fromSub, cwd: join(root, "sub") }))?.decision).toBe("deny");
    expect(await runHook("PreToolUse", { stepIdx: 5, toolCall: { name: "run_command", args: { CommandLine: "git status" } } })).toBeUndefined();

    // Only the hook sees these strings. A parent of the linked cwd is the physical parent of .git/objects.
    const link = join(root, "link");
    symlinkSync(join(root, ".git", "objects"), link);
    const shellHook = (cwd: string, command: string) => runHook("PreToolUse", {
      stepIdx: 5, cwd, toolCall: { name: "run_command", args: { CommandLine: command } },
    });
    const linked = await shellHook(link, "printf x >> ../config");
    expect(linked?.decision).toBe("deny");
    expect(linked?.reason).toContain("choose an unprotected target");
    expect((await shellHook(root, "printf x >> link/../config"))?.decision).toBe("deny");
    mkdirSync(join(root, "sub"), { recursive: true });
    const builtin = await shellHook(root, "builtin cd sub && printf x >> ../GEMINI.md");
    expect(builtin?.decision).toBe("force_ask");
    expect(builtin?.reason).toContain("inspect the target before retrying");
    expect((await shellHook(root, "cd sub && printf x >> ../GEMINI.md"))?.decision).toBe("deny");
    expect(await shellHook(join(root, "sub"), "printf x >> ../ordinary.txt")).toBeUndefined();

    // Always-ask action classes return force_ask on PreToolUse; ordinary shell commands return nothing.
    const forcedGit = await runHook("PreToolUse", { stepIdx: 6, cwd: root, toolCall: { name: "run_command", args: { CommandLine: "git push --force origin main" } } });
    expect(forcedGit).toEqual({ decision: "force_ask", reason: "agent-hub always-ask: publish; approve it, or revise the command" });
    const forcedNpm = await runHook("PreToolUse", { stepIdx: 7, cwd: root, toolCall: { name: "run_command", args: { CommandLine: "npm publish" } } });
    expect(forcedNpm).toEqual({ decision: "force_ask", reason: "agent-hub always-ask: publish; approve it, or revise the command" });
    expect(await runHook("PreToolUse", { stepIdx: 8, cwd: root, toolCall: { name: "run_command", args: { CommandLine: "git status" } } })).toBeUndefined();

    // update_steps drives DOING (screened for PII) and SessionStart resets it.
    expect(await runHook("PreToolUse", {
      stepIdx: 9,
      toolCall: { name: "update_steps", args: { steps: [{ title: "Completed step", status: "done" }, { title: "Implement hook floor", status: "in_progress" }] } },
    })).toBeUndefined();
    expect((await person.request({ t: "status" })).status.peers.agy.doing).toMatchObject({ text: "Implement hook floor", source: "todo" });

    expect(await runHook("PreToolUse", {
      stepIdx: 10,
      toolCall: { name: "update_steps", args: { steps: [{ title: "Handle PRIVATE-MARKER data", status: "in_progress" }] } },
    })).toBeUndefined();
    expect((await person.request({ t: "status" })).status.peers.agy.doing).toMatchObject({ text: "[private]", source: "todo" });

    expect(await runHook("PreToolUse", {
      stepIdx: 11,
      toolCall: { name: "update_steps", args: { steps: [{ title: "All done", status: "done" }] } },
    })).toBeUndefined();
    expect((await person.request({ t: "status" })).status.peers.agy.doing).toBeUndefined();

    expect(await runHook("PreToolUse", {
      stepIdx: 12,
      toolCall: { name: "update_steps", args: { steps: [{ title: "Keep working", status: "in_progress" }] } },
    })).toBeUndefined();
    expect((await person.request({ t: "status" })).status.peers.agy.doing).toMatchObject({ text: "Keep working", source: "todo" });
    expect(await runHook("SessionStart")).toBeUndefined();
    expect((await person.request({ t: "status" })).status.peers.agy.doing).toBeUndefined();

    // PostToolUse arriving while idle must not overwrite previous turn's attribution for a late-flushed usage row.
    const op = async (client: ControlClient, name: string, args: unknown) => (await client.request({ t: "task", op: name, args })).text as string;
    await op(person, "hub_task_propose", { title: "agy first", class: "implement", owner: "agy" });
    await op(peer, "hub_task_accept", { id: 1 });
    await tools.request({ t: "native_facts", event: "PreInvocation", payload: basePayload, nativeInstanceId: admission.instanceId, nativeLaunchId: admission.launchId });
    writeFileSync(transcript, JSON.stringify({ step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", content: "turn 1 done" }) + "\n");
    await tools.request({ t: "native_facts", event: "Stop", payload: { ...basePayload, fullyIdle: true, terminationReason: "NO_TOOL_CALL" }, nativeInstanceId: admission.instanceId, nativeLaunchId: admission.launchId });
    await until(() => daemon.bus.peers.get("agy")?.state === "idle");

    await op(person, "hub_task_cancel", { id: 1, reason: "switch task" });
    await op(person, "hub_task_propose", { title: "agy second", class: "implement", owner: "agy" });
    await op(peer, "hub_task_accept", { id: 2 });
    await tools.request({ t: "native_facts", event: "PostToolUse", payload: { ...basePayload, stepIdx: 13, toolCall: { name: "read_file", args: { Path: join(root, "normal.txt") } } }, nativeInstanceId: admission.instanceId, nativeLaunchId: admission.launchId });
    appendFileSync(transcript, JSON.stringify({ step_index: 3, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-15T00:00:00Z", input_tokens: 150, output_tokens: 25, content: "late flush" }) + "\n");
    await tools.request({ t: "native_facts", event: "PreInvocation", payload: basePayload, nativeInstanceId: admission.instanceId, nativeLaunchId: admission.launchId });
    const usage = readEvents(join(stateDir, "events.jsonl")).filter((ev: any) => ev.type === "usage" && ev.peer === "agy" && ev.source === "agy_transcript");
    expect(usage).toMatchObject([{ inputTokens: 150, outputTokens: 25, totalTokens: 175, task: 1, attribution: "single_open" }]);

    expect((await person.request({ t: "native_hook_launch", op: "end", peer: "agy", launchId: admission.launchId })).ok).toBe(true);
    expect((await person.request({ t: "status" })).status.actionPolicyInfo.agy).toMatchObject({
      enforceable: false,
      note: expect.stringContaining("no live native pre-tool hook session"),
    });
  } finally {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    peer?.close(); tools.close(); person.close(); await daemon.stop();
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    rmSync(home, { recursive: true, force: true });
  }
}, 10000);
