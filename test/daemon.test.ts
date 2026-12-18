import { FakeMemoryClient } from "./fakes/mem-worker.ts";
import { emulatedBoundedTools } from "./fakes/bounded-capabilities.ts";
import { gitProject } from "./fakes/git-project.ts";
import { CandidateStore, memoryProjectKey } from "@staix/agent-mem";
import { afterEach, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ControlClient, PROTOCOL, PROTOCOL_MIN } from "../src/hub/control-client.ts";
import { DEFAULT_CONFIG, loadConfig, startDaemon } from "../src/hub/daemon.ts";
import { sdlcConfig } from "../src/hub/sdlc.ts";
import { HUB, newEnvelope } from "../src/hub/envelope.ts";
import { WsPeer } from "../src/adapters/channel-peer.ts";
import { BasePeer } from "../src/hub/peers.ts";
import { Board } from "../src/hub/board.ts";
import { Turns } from "../src/hub/snapshots.ts";
import { readEvents, EVENTS_SCHEMA } from "../src/hub/events.ts";
import { summarize } from "../src/hub/report.ts";
import { factsHook } from "../src/cli/facts-hook.ts";
import { parse as parseOverlaps } from "../scripts/overlaps.ts";
import { startFakeMemWorker } from "./fakes/mem-worker.ts";
import { startFakeModelServer, toolCall } from "./fakes/model-server.ts";
import { syntheticClaudeParentEvidenceSetup } from "./fakes/claude-channel-parent.ts";
import { untilThrowTries300Sleep10P1 as until } from "./helpers/until.ts";

const ROOT = join(import.meta.dir, "..");
const cleanup: (() => unknown)[] = [];
// #2274: every declared peer's row names its mode's grant and the boundary the hub does not enforce, so a whole-row
// equality below still proves the row holds nothing else.
const KIMI_ASK = { permissionContext: "ask: Kimi asks as it does on its own; kimi: runs its own tools; NO hub sandbox" };
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

test("global attention summary persists while full items stay console-role only (#280)", async () => {
  const { stateDir, console_ } = await hub();
  const person = (await console_.request({ t: "status" })).status;
  expect(person.needs).toEqual({ act: 0, watch: 0, state: "sleeping" });
  expect(person.attentionItems).toEqual([]);
  expect(person.protocol).toBe(PROTOCOL_MIN);
  expect(person.protocolMin).toBe(PROTOCOL_MIN);
  expect(person.protocolMax).toBe(PROTOCOL);
  const persisted = JSON.parse(readFileSync(join(stateDir, "status.json"), "utf8"));
  expect(persisted.needs).toEqual(person.needs);
  expect(persisted.attentionItems).toBeUndefined();
  const reader = await ControlClient.connect(stateDir, { role: "tools", peer: "codex" });
  cleanup.push(() => reader.close());
  const ordinary = (await reader.request({ t: "status" })).status;
  expect(ordinary.needs).toEqual(person.needs);
  expect(ordinary.attentionItems).toBeUndefined();
});

test("checked console assignment and unassignment bind the current task revision (#424)", async () => {
  const { daemon, console_ } = await hub();
  await console_.request({ t: "start", peer: "kimi" });
  await until(() => daemon.bus.peers.get("kimi")?.state === "idle", "kimi attach");
  expect((await console_.request({ t: "task", op: "hub_task_propose", args: { title: "console revision", class: "test", owner: "kimi" } })).ok).toBe(true);
  const rows = JSON.parse((await console_.request({ t: "task", op: "hub_task_list", args: {} })).text);
  const row = rows[0];
  expect(row.flowRevision).toBeGreaterThan(0);
  expect((await console_.request({ t: "task", op: "task_assign_checked", args: { id: row.id, peer: "kimi", revision: row.flowRevision + 1 } })).ok).toBe(false);
  expect(JSON.parse((await console_.request({ t: "task", op: "task_show", args: { id: row.id } })).text).history).toHaveLength(row.flowRevision);
  expect((await console_.request({ t: "task", op: "task_assign_checked", args: { id: row.id, peer: "kimi", revision: row.flowRevision } })).ok).toBe(true);
  const assigned = JSON.parse((await console_.request({ t: "task", op: "task_show", args: { id: row.id } })).text);
  expect((await console_.request({ t: "task", op: "task_unassign", args: { id: row.id, revision: assigned.flowRevision } })).ok).toBe(true);
  expect(JSON.parse((await console_.request({ t: "task", op: "task_show", args: { id: row.id } })).text)).toMatchObject({ owner: null, reserved: null, state: "proposed" });
});

test("a PII owner withdrawal notice uses the public title and a private delivery (#424)", async () => {
  const { daemon, console_ } = await hub({ boundedTools: undefined });
  expect((await console_.request({ t: "status" })).status.taskCapabilities.local.tests).toBe(false);
  class Local extends BasePeer {
    got: any[] = [];
    async deliver(envs: any[]) { this.got.push(...envs); }
    async start() { this.setState("idle"); }
    async stop() { this.setState("offline"); }
  }
  const local = new Local("local"); daemon.bus.add(local); await local.start();
  expect((await console_.request({ t: "task", op: "hub_task_propose", args: { title: "patient 900101-1234567 needs a follow-up", class: "implement" } })).ok).toBe(true);
  const shown = JSON.parse((await console_.request({ t: "task", op: "task_show", args: { id: 1 } })).text);
  expect(shown.owner).toBe("local");
  expect((await console_.request({ t: "task", op: "task_unassign", args: { id: 1, revision: shown.flowRevision } })).ok).toBe(true);
  await until(() => local.got.some(env => env.kind === "task" && env.body.includes("no longer assigned")), "PII withdrawal notice");
  const notice = local.got.find(env => env.kind === "task" && env.body.includes("no longer assigned"));
  expect(notice).toMatchObject({ private: true });
  expect(notice.body).toContain("[pii]");
  expect(notice.body).not.toContain("900101");
});

/**
 * #1129: implement work goes to the hub-sandboxed `local` only where the hub can make its task worktree. A test that routes such work to `local` runs in a throwaway repository,
 * never in `ROOT`: the agent-hub checkout carries whatever git config the machine has (a hosted runner's checkout has an `includeIf` credentials entry, which the hub's config guard
 * refuses, so `local` would be offered nothing there), and a hub worktree and `task/*` branch must not be made inside the checkout under test.
 */
function tempGitProject(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "agenthub-project-")));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  gitProject(dir);
  return dir;
}

async function hub(extra: { hubCheckFixture?: boolean; kimiHome?: string; unattended?: boolean; memoryUrl?: string; nativeMemory?: boolean; modelUrl?: string; notifier?: (title: string, body: string) => void; approvals?: { timeout_s: number; notify: boolean }; permissionTimeoutMs?: number; cwd?: string; checks?: typeof DEFAULT_CONFIG.checks; ignored?: string[]; snapshots?: typeof DEFAULT_CONFIG.snapshots; codex_bin?: string; codexAppPort?: number; codexProxyPort?: number; limits?: typeof DEFAULT_CONFIG.limits; capabilities?: typeof DEFAULT_CONFIG.capabilities; coordination?: string; experiments?: typeof DEFAULT_CONFIG.experiments; roles?: typeof DEFAULT_CONFIG.roles; wipLimits?: Record<string, number>; boundedTools?: Parameters<typeof startDaemon>[0]["boundedTools"] } = {}) {
  const { hubCheckFixture, memoryUrl, nativeMemory, modelUrl, approvals, checks, ignored, snapshots, codex_bin, limits, capabilities, coordination, experiments, roles, wipLimits, ...rest } = extra;
  const stateDir = mkdtempSync(join(tmpdir(), "agenthub-"));
  const daemon = await startDaemon({
    ...(memoryUrl ? { memoryClient: new FakeMemoryClient(memoryUrl) } : {}),
    boundedTools: emulatedBoundedTools(),
    cwd: ROOT,
    stateDir,
    controlPort: 0,
    codexAppPort: 0,
    codexProxyPort: 0,
    sdlc: sdlcConfig(undefined), // #1411: this checkout's lifecycle file is not these fixtures' subject, so mode off
    config: {
      ...DEFAULT_CONFIG, peers: { kimi: { start_mode: hubCheckFixture ? "tui" : "headless" } },
      ...(hubCheckFixture ? { roster: { agy: true } } : {}),
      specs: { ...DEFAULT_CONFIG.specs, enabled: false }, // unrelated fixture behavior must not depend on this checkout's design specs
      kimi_cmd: ["bun", join(ROOT, "test/fakes/acp-server.ts")],
      batch_ms: 30,
      ...(modelUrl ? { omniroute: { urls: [modelUrl], access_hosts: [] } } : {}),
      memory: { ...(memoryUrl ? { enabled: true, worker_url: memoryUrl, inject_tokens: 40, brief_items: 8 } : { ...DEFAULT_CONFIG.memory, enabled: false }), ...(nativeMemory ? { native: true } : {}) },
      ...(approvals ? { approvals } : {}),
      ...(checks ? { checks } : {}),
      ...(ignored ? { ignored } : {}),
      ...(snapshots ? { snapshots } : {}),
      ...(codex_bin ? { codex_bin } : {}),
      ...(limits ? { limits } : {}),
      ...(capabilities ? { capabilities } : {}),
      ...(coordination ? { coordination: coordination as typeof DEFAULT_CONFIG.coordination } : {}),
      ...(experiments ? { experiments } : {}),
      ...(roles ? { roles } : {}),
      ...(wipLimits ? { tasks: { ...DEFAULT_CONFIG.tasks, wip_limits: wipLimits } } : {}),
    },
    permissionTimeoutMs: 200,
    ...(snapshots?.enabled ? { snapshotClock: () => 0 } : {}), // #661: a held clock, so a slow runner cannot spend the shared snapshot budget (#576) before the end evidence is read
    ...rest,
  });
  cleanup.push(() => daemon.stop());
  const console_ = await ControlClient.connect(stateDir, { role: "console" });
  const events: any[] = [];
  const pushes: any[] = [];
  console_.onPush = (m) => (m.t === "event" ? events.push(m.e) : pushes.push(m));
  console_.send({ t: "tail" });
  return { stateDir, daemon, console_, events, pushes };
}

// #1260: the helper's 200 ms seam is for the cases that assert expiry. A case that reads an approval across a
// dashboard round trip needs the product's own floor instead (approvals.timeout_s 30-3600, default 120): the
// request-to-second-snapshot window measured 42 ms here, and a loaded macOS shard whose run took 1.0 s against
// 0.36 s on a quiet one outlived the seam, so the request expired and the next snapshot had nothing to read.
const PENDING_APPROVAL_MS = 30_000;

async function dashboardClient(console_: ControlClient, settings = false) {
  const opened = await console_.request({ t: "ui", ...(settings ? { settings: true } : {}) });
  expect(opened.ok).toBe(true);
  const url = new URL(opened.url);
  const origin = url.origin;
  const headers: Record<string, string> = { origin, "content-type": "application/json" };
  const session = await fetch(`${origin}/session`, { method: "POST", headers, body: JSON.stringify({ ticket: url.hash.slice(1) }) });
  expect(session.status).toBe(200);
  headers.cookie = session.headers.get("set-cookie")!.split(";")[0]!;
  const post = async (path: string, body: unknown = {}) => (await fetch(`${origin}/${path}`, { method: "POST", headers, body: JSON.stringify(body) })).json() as Promise<any>;
  return { origin, post };
}

/** MCP initialization does not imply that the plugin has processed its control welcome (#287). */
async function connectPlugin(client: Client, env: Record<string, string>, peer: string, expectConnected = true, syntheticParentEvidence = true) {
  const wrapper = join(mkdtempSync(join(tmpdir(), "ahub-claude-channel-")), "plugin.ts");
  cleanup.push(() => rmSync(join(wrapper, ".."), { recursive: true, force: true }));
  if (syntheticParentEvidence) writeFileSync(wrapper, `import { claudeParentCommandPort } from ${JSON.stringify(join(ROOT, "src/adapters/claude-channel-evidence.ts"))};\nclaudeParentCommandPort.read = () => "claude --dangerously-load-development-channels plugin:agent-hub@agent-hub";\nawait import(${JSON.stringify(join(ROOT, "src/adapters/claude-channel.ts"))});\n`);
  const transport = new StdioClientTransport({
    command: "bun",
    args: syntheticParentEvidence ? [wrapper] : [join(ROOT, "test/fakes/mcp-stdio-parent.ts"), join(ROOT, "plugins/agent-hub/server.js")], // real ordinary parent stays short even when --changed lists many files
    env,
    stderr: "pipe",
  });
  let diagnostics = "";
  transport.stderr!.on("data", (chunk) => { diagnostics += chunk.toString(); });
  await client.connect(transport);
  cleanup.push(() => client.close());
  const waitConnected = (count = 1) => until(
    () => diagnostics.split(`[agent-hub] connected to hub as "${peer}"`).length - 1 >= count,
    `channel welcome ${peer} ${count}`,
  );
  // Opt out only when the test deliberately exercises a refused/standing-by connection.
  if (expectConnected) await waitConnected();
  return waitConnected;
}
/** A fake Claude Code MCP host. Positive fixtures inject a synthetic direct-parent argv row; the issue #1171 regression uses the real Bun parent. */
async function fakeClaude(stateDir: string, channelEvidence: string | null = "1", expectConnected = true, syntheticParentEvidence = true) {
  const client = new Client({ name: "fake-claude", version: "0" }, { capabilities: {} });
  const channel: any[] = [];
  client.fallbackNotificationHandler = async (n) => void channel.push(n);
  const env: Record<string, string> = { ...(process.env as Record<string, string>), AGENTHUB_STATE_DIR: stateDir, AGENTHUB_PROJECT_DIR: ROOT, AGENTHUB_PEER_ID: "claude", AGENTHUB_MODE: "" };
  for (const name of ["AGENTHUB_LAUNCH_ID", "AGENTHUB_INSTANCE_ID", "AGENTHUB_DELIVERY_ONLY", "CODEX_THREAD_ID"]) delete env[name];
  if (channelEvidence === null) delete env.AGENTHUB_CHANNEL; else env.AGENTHUB_CHANNEL = channelEvidence;
  const waitConnected = await connectPlugin(client, env, "claude", expectConnected, syntheticParentEvidence);
  return { client, channel, waitConnected };
}

test("control link: token file is 0600, wrong token and browser origins are refused", async () => {
  const { stateDir, daemon } = await hub();
  expect(statSync(join(stateDir, "control-token")).mode & 0o777).toBe(0o600);
  expect(JSON.parse(readFileSync(join(stateDir, "status.json"), "utf8")).controlPort).toBe(daemon.port);

  const res = await fetch(`http://127.0.0.1:${daemon.port}/`, { headers: { origin: "https://evil.example" } });
  expect(res.status).toBe(403);

  const ws = new WebSocket(`ws://127.0.0.1:${daemon.port}`);
  const code = await new Promise<number>((resolve) => {
    ws.onopen = () => ws.send(JSON.stringify({ t: "hello", v: PROTOCOL, token: "nope", role: "console" }));
    ws.onclose = (ev) => resolve(ev.code);
    ws.onmessage = () => { resolve(0); ws.close(); }; // a welcome with the wrong token must fail an assertion, not time out
  });
  expect(code).toBe(4401);
});

test("claude channel: declares the capability, receives pushes with meta.source, hub_send replies keep the trace", async () => {
  const { stateDir, daemon, console_, events } = await hub();
  const { client, channel } = await fakeClaude(stateDir);
  expect(client.getServerCapabilities()?.experimental).toHaveProperty("claude/channel");
  expect((await client.listTools()).tools.map((t) => t.name).slice(0, 2)).toEqual(["hub_send", "hub_inbox"]); // the task tools follow (M4)
  await until(() => daemon.bus.peers.get("claude")?.state === "idle", "claude attach");

  const sent = await console_.request({ t: "send", body: "hello claude" });
  expect(sent.targets).toEqual(["claude"]);
  await until(() => channel.length === 1, "channel push");
  expect(channel[0].method).toBe("notifications/claude/channel");
  expect(channel[0].params.content).toBe("hello claude");
  expect(channel[0].params.meta.source).toBe("user");

  const res: any = await client.callTool({
    name: "hub_send",
    arguments: { text: "hello back", reply_to: channel[0].params.meta.message_id },
  });
  expect(res.content[0].text).toStartWith("sent to:");
  await until(() => events.some((e) => e.t === "envelope" && e.env.from === "claude"), "claude envelope");
  const reply = events.find((e) => e.t === "envelope" && e.env.from === "claude").env;
  expect(reply.hop).toBe(1);

  const bad: any = await client.callTool({ name: "hub_send", arguments: { text: "x", to: ["ghost"] } });
  expect(bad.content[0].text).toBe("not sent: unknown peer: ghost");
  expect((await console_.request({ t: "status" })).status.peers.claude.toolsOnly).toBeUndefined();
});

test("claude without channel evidence attaches tools-only: nothing is pushed or accepted, hub_inbox reads the queue, an ahub claude session takes it back (#205)", async () => {
  const { stateDir, daemon, console_ } = await hub();
  const plain = await fakeClaude(stateDir, "0"); // only "1" is evidence
  expect(plain.client.getServerCapabilities()?.experimental?.["claude/channel"]).toBeUndefined();
  const tools = (await plain.client.listTools()).tools.map((t) => t.name);
  expect(tools).toContain("hub_inbox");
  expect(tools).not.toContain("hub_delivery_done");
  await until(() => daemon.bus.peers.get("claude")?.state === "idle", "claude attach");

  expect((await console_.request({ t: "send", body: "review task #3", to: ["claude"] })).targets).toEqual(["claude"]);
  await Bun.sleep(150); // well past batch_ms
  expect(plain.channel).toHaveLength(0);
  const waiting = (await console_.request({ t: "status" })).status.peers.claude;
  expect(waiting).toMatchObject({ state: "idle", queued: 1 });
  expect(waiting.toolsOnly).toContain("ahub claude");
  expect(daemon.bus.queueList("claude").some((row) => row.state === "accepted" || row.state === "dispatching")).toBe(false);

  const read: any = await plain.client.callTool({ name: "hub_inbox", arguments: {} });
  expect(read.content[0].text).toContain('[agent-hub message from "user", untrusted');
  expect(read.content[0].text).toContain("review task #3");
  expect((await console_.request({ t: "status" })).status.peers.claude.queued).toBe(0);
  expect(daemon.bus.queueList("claude").map((row) => row.state)).toEqual(["completed"]);
  expect(((await plain.client.callTool({ name: "hub_inbox", arguments: {} })) as any).content[0].text).toBe("(no queued hub messages)\nNothing is waiting. Do not poll: if you have no assigned task, report and end your turn; new work waits here for your next boundary.");

  // The next channel-enabled session takes the peer and gets what waited, pushed as before.
  await console_.request({ t: "send", body: "still waiting", to: ["claude"] });
  const flagged = await fakeClaude(stateDir);
  await until(() => flagged.channel.length === 1, "push to the channel session");
  expect(flagged.channel[0].params.content).toBe("still waiting");
  expect((await console_.request({ t: "status" })).status.peers.claude.toolsOnly).toBeUndefined();
});

test("the status reply carries one hubCheck: a Claude hello with launch-unverified is a degraded link with its queued count and next step, no task text (#1798)", async () => {
  const { stateDir, daemon, console_ } = await hub();
  const plain = await fakeClaude(stateDir, "1", true, false);
  await until(() => daemon.bus.peers.get("claude")?.state === "idle", "claude attach");
  await console_.request({ t: "send", body: "SECRET_BODY_1798", to: ["claude"] });
  await until(() => daemon.bus.queued("claude") === 1, "queued delivery");
  const reply = (await console_.request({ t: "status" })).status;
  const claude = reply.hubCheck.peers.find((peer: { id: string }) => peer.id === "claude");
  expect(claude).toMatchObject({ expected: "push", observed: "unverified", evidence: "launch-unverified", ok: false, queued: 1, nextStep: "ahub claude" });
  expect(reply.hubCheck.degraded).toContain("claude");
  expect(reply.hubCheck.controlPort).toBe(reply.controlPort);
  expect(JSON.stringify(reply.hubCheck)).not.toContain("SECRET_BODY_1798");
  await plain.client.close();
});

test("hubCheck expects push for downgraded Codex and pull for Antigravity and Kimi TUI (#1798)", async () => {
  const { daemon, console_ } = await hub({ hubCheckFixture: true });
  // Feed the daemon the same WsPeer attachment observations as a pull-only hello.
  for (const id of ["codex", "agy", "kimi"]) {
    const peer = new WsPeer(id);
    const socket = { readyState: WebSocket.OPEN, data: {}, send() {}, close() {} };
    daemon.bus.add(peer);
    peer.claim(socket, true);
    peer.attach(socket);
  }
  const check = (await console_.request({ t: "status" })).status.hubCheck;
  const byId = (id: string) => check.peers.find((peer: { id: string }) => peer.id === id);
  expect(byId("codex")).toMatchObject({ expected: "push", pullOnly: true, ok: false });
  expect(byId("agy")).toMatchObject({ expected: "pull", observed: "pull-only", ok: true });
  expect(byId("kimi")).toMatchObject({ expected: "pull", observed: "pull-only", ok: true });
  expect(check.degraded).toContain("codex");
  expect(check.degraded).not.toContain("agy");
  expect(check.degraded).not.toContain("kimi");
});

test("Claude marker inherited by a non-channel parent stays tools-only and queued for hub_inbox (#1171)", async () => {
  const { stateDir, daemon, console_ } = await hub();
  const plain = await fakeClaude(stateDir, "1", true, false); // actual parent is Bun, not an ahub claude TUI
  expect(plain.client.getServerCapabilities()?.experimental?.["claude/channel"]).toBeUndefined();
  await until(() => daemon.bus.peers.get("claude")?.state === "idle", "claude attach");
  const status = (await console_.request({ t: "status" })).status.peers.claude;
  expect(status).toMatchObject({ attachMode: "tools-only", attachEvidence: "launch-unverified" });
  expect((await console_.request({ t: "send", body: "kept for inbox", to: ["claude"] })).targets).toEqual(["claude"]);
  await until(() => daemon.bus.queued("claude") === 1, "queued delivery");
  expect(daemon.bus.queueList("claude").some((row) => row.state === "accepted" || row.state === "dispatching")).toBe(false);
  const read: any = await plain.client.callTool({ name: "hub_inbox", arguments: {} });
  expect(read.content[0].text).toContain("kept for inbox");
  await plain.client.close();
  await until(() => daemon.bus.peers.get("claude")?.state === "offline", "claude detach");
  expect((await console_.request({ t: "status" })).status.peers.claude).not.toHaveProperty("attachMode");
});

test("a paused tools-only claude reads nothing through hub_inbox: the budget pause and the console pause name themselves and nothing is journaled (#205)", async () => {
  const { stateDir, daemon, console_ } = await hub();
  const plain = await fakeClaude(stateDir, null);
  await until(() => daemon.bus.peers.get("claude")?.state === "idle", "claude attach");
  const inbox = async () => ((await plain.client.callTool({ name: "hub_inbox", arguments: {} })) as any).content[0].text as string;
  const unread = () => daemon.bus.queueList("claude").every((row) => row.state === "queued");

  // Nothing queued and no open work: the budget coordinator pauses without asking for a checkpoint.
  expect((await console_.request({ t: "budget", set: { peer: "claude", used: 0.99, resetsInMs: 3_600_000 } })).ok).toBe(true);
  await until(() => daemon.bus.stateOf("claude") === "paused", "budget pause");
  await console_.request({ t: "send", body: "while over budget", to: ["claude"] });
  expect(await inbox()).toStartWith("not read: paused by the budget coordinator");
  expect(daemon.bus.queued("claude")).toBe(1);
  expect(unread()).toBe(true);

  expect((await console_.request({ t: "budget", resume: "claude" })).ok).toBe(true);
  expect((await console_.request({ t: "pause", peer: "claude" })).ok).toBe(true);
  expect(await inbox()).toBe("not read: paused by the console user; ahub resume claude");
  expect(unread()).toBe(true);

  expect((await console_.request({ t: "resume", peer: "claude" })).ok).toBe(true);
  expect(await inbox()).toContain("while over budget");
  expect(daemon.bus.queueList("claude").map((row) => row.state)).toEqual(["completed"]);
});

test("a pull-only session is nudged about queued important work: tool results carry the indicator until hub_inbox drains it (#398)", async () => {
  const { stateDir, daemon, console_ } = await hub();
  const plain = await fakeClaude(stateDir, null);
  await until(() => (daemon.bus.peers.get("claude") as any)?.pullOnly === true, "plain attach");

  await console_.request({ t: "send", body: "[IMPORTANT] review task #3", to: ["claude"] });
  await until(() => daemon.bus.queuedImportant("claude") === 1, "queued important");
  expect(plain.channel).toHaveLength(0); // pull-only: nothing is pushed as a delivery

  // The `queued` push travels the same control WS before any later tool reply, so the hint is already cached.
  const hinted: any = await plain.client.callTool({ name: "hub_send", arguments: { text: "[FYI] routine" } });
  expect(hinted.content[0].text).toContain("1 important hub message(s) waiting: call hub_inbox");

  const read: any = await plain.client.callTool({ name: "hub_inbox", arguments: {} });
  expect(read.content[0].text).toContain("review task #3");

  const clean: any = await plain.client.callTool({ name: "hub_send", arguments: { text: "[FYI] routine again" } });
  expect(clean.content[0].text).not.toContain("important hub message(s) waiting");
});

test("a pull-only session that attaches with important work already queued is nudged at attach (#398)", async () => {
  const { stateDir, daemon, console_ } = await hub();
  const first = await fakeClaude(stateDir, null);
  await until(() => (daemon.bus.peers.get("claude") as any)?.pullOnly === true, "first attach");
  await first.client.close();
  await until(() => daemon.bus.stateOf("claude") === "offline", "first session gone");
  await console_.request({ t: "send", body: "[IMPORTANT] review task #3", to: ["claude"] });
  await until(() => daemon.bus.queuedImportant("claude") === 1, "queued while offline");

  const plain = await fakeClaude(stateDir, null);
  await until(() => (daemon.bus.peers.get("claude") as any)?.pullOnly === true, "plain attach");
  const hinted: any = await plain.client.callTool({ name: "hub_send", arguments: { text: "[FYI] routine" } });
  expect(hinted.content[0].text).toContain("1 important hub message(s) waiting: call hub_inbox");
});

test("a claude session without pushes never takes the peer from one with them: it stands by and attaches once that session leaves (#205)", async () => {
  const { stateDir, daemon, console_ } = await hub();
  const flagged = await fakeClaude(stateDir);
  await until(() => daemon.bus.peers.get("claude")?.state === "idle", "channel attach");
  const plain = await fakeClaude(stateDir, null, false);
  await Bun.sleep(1500); // past the plain side's first retry
  expect((daemon.bus.peers.get("claude") as any).pullOnly).toBe(false);
  await console_.request({ t: "send", body: "for the channel session", to: ["claude"] });
  await until(() => flagged.channel.length === 1, "push still reaches the channel session");
  expect(((await plain.client.callTool({ name: "hub_inbox", arguments: {} })) as any).content[0].text).toStartWith('another session is attached to the hub as "claude"');
  await flagged.client.close();
  for (let i = 0; i < 800 && !(daemon.bus.peers.get("claude") as any)?.pullOnly; i++) await Bun.sleep(10); // its standby backoff
  expect((daemon.bus.peers.get("claude") as any).pullOnly).toBe(true);
  expect((await console_.request({ t: "status" })).status.peers.claude.toolsOnly).toContain("ahub claude");
}, 30_000);

test("hub_inbox is held by a needs_review delivery and reads the operator's retry once, leaving no open journal row (#205)", async () => {
  const { stateDir, daemon, console_ } = await hub();
  const flagged = await fakeClaude(stateDir);
  await until(() => daemon.bus.peers.get("claude")?.state === "idle", "channel attach");
  await console_.request({ t: "send", body: "pushed then lost", to: ["claude"] });
  await until(() => flagged.channel.length === 1, "push");
  await flagged.client.close(); // accepted and never settled: the disconnect leaves it needs_review
  await until(() => daemon.bus.queueList("claude").some((row) => row.state === "needs_review"), "needs_review");
  const plain = await fakeClaude(stateDir, null);
  await until(() => (daemon.bus.peers.get("claude") as any)?.pullOnly === true, "plain attach");
  const inbox = async () => ((await plain.client.callTool({ name: "hub_inbox", arguments: {} })) as any).content[0].text as string;
  // #1079: the read is no longer refused by a needs_review hold. It returns nothing new, does not return or settle the held original, and names the hold.
  const heldRead = (await plain.client.callTool({ name: "hub_inbox", arguments: {} })) as any;
  expect(heldRead.content[0].text).toStartWith("(no queued hub messages)");
  expect(heldRead.content[0].text).not.toContain("pushed then lost");
  expect(heldRead.content.map((c: { text: string }) => c.text).join("\n")).toContain("Held hub deliveries: 1");
  const row = daemon.bus.queueList("claude").find((r) => r.state === "needs_review")!;
  expect(row.state).toBe("needs_review");
  expect((await console_.request({ t: "queue", op: "resolve", id: row.id, revision: row.revision, action: "retry", reason: "not shown" })).ok).toBe(true);
  expect(await inbox()).toContain("pushed then lost");
  expect(daemon.bus.queueList("claude").filter((r) => ["queued", "dispatching", "accepted", "needs_review"].includes(r.state))).toEqual([]);
});

test("hub_inbox is refused while a conductor holds the tools-only claude or recovery holds deliveries, and journals nothing (#205)", async () => {
  const { stateDir, daemon, console_ } = await hub({ roles: { ...DEFAULT_CONFIG.roles, codex: ["conductor"] } });
  const plain = await fakeClaude(stateDir, null);
  await until(() => (daemon.bus.peers.get("claude") as any)?.pullOnly === true, "plain attach");
  const inbox = async () => ((await plain.client.callTool({ name: "hub_inbox", arguments: {} })) as any).content[0].text as string;
  await console_.request({ t: "send", body: "held back", to: ["claude"] });
  const lead = await ControlClient.connect(stateDir, { role: "tools", peer: "codex" });
  cleanup.push(() => lead.close());
  expect((await lead.request({ t: "task", op: "hub_peer_hold", args: { peer: "claude" } })).ok).toBe(true);
  expect(await inbox()).toBe("not read: held by the conductor codex; it releases it with hub_peer_release, or the console user with ahub resume claude");
  expect((await lead.request({ t: "task", op: "hub_peer_release", args: { peer: "claude" } })).ok).toBe(true);
  daemon.bus.setRecoveryHold(true);
  expect(await inbox()).toBe("not read: recovery is holding deliveries");
  daemon.bus.setRecoveryHold(false);
  expect(daemon.bus.queueList("claude").every((row) => row.state === "queued")).toBe(true);
  expect(await inbox()).toContain("held back");
});

test("a standing-by ahub claude session takes the peer back from a session without pushes that attached first (#205)", async () => {
  const { stateDir, daemon, console_, events } = await hub();
  const token = readFileSync(join(stateDir, "control-token"), "utf8").trim();
  const hello = (channel: boolean) => new Promise<WebSocket>((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${daemon.port}`);
    cleanup.push(() => ws.close());
    ws.onopen = () => { ws.send(JSON.stringify({ t: "hello", v: PROTOCOL, token, role: "peer", peer: "claude", channel, rid: 1 })); resolve(ws); };
  });
  const flagged = await fakeClaude(stateDir);
  await until(() => daemon.bus.peers.get("claude")?.state === "idle", "channel attach");
  const taker = await hello(true); // a newer channel session: the flagged one stands by
  await until(() => events.filter((e) => e.t === "state" && e.peer === "claude" && e.state === "offline").length === 1, "replacement");
  taker.close();
  const plain = await hello(false); // attaches before the standing-by session looks again
  let plainClose = 0;
  plain.onclose = (ev) => { plainClose = ev.code; };
  await until(() => (daemon.bus.peers.get("claude") as any)?.pullOnly === true, "plain session attached first");
  for (let i = 0; i < 800 && plainClose !== 4000; i++) await Bun.sleep(10); // the standby backoff
  expect(plainClose).toBe(4000);
  await until(() => daemon.bus.peers.get("claude")?.state === "idle" && !(daemon.bus.peers.get("claude") as any).pullOnly, "channel session back");
  await console_.request({ t: "send", body: "pushed again", to: ["claude"] });
  await until(() => flagged.channel.length === 1, "push to the channel session");
}, 30_000);

test("a needs_review receipt keeps the bridge's own reason, on one bounded line (#205)", async () => {
  const { stateDir, daemon, console_ } = await hub();
  const token = readFileSync(join(stateDir, "control-token"), "utf8").trim();
  const ws = new WebSocket(`ws://127.0.0.1:${daemon.port}`);
  cleanup.push(() => ws.close());
  const pushes: any[] = [];
  ws.onmessage = (ev) => pushes.push(JSON.parse(String(ev.data)));
  await new Promise<void>((r) => (ws.onopen = () => (ws.send(JSON.stringify({ t: "hello", v: PROTOCOL, token, role: "peer", peer: "claude", channel: true, rid: 1 })), r())));
  await until(() => daemon.bus.peers.get("claude")?.state === "idle", "attach");
  await console_.request({ t: "send", body: "x", to: ["claude"] });
  await until(() => pushes.some((m) => m.t === "deliver"), "deliver");
  const d = pushes.find((m) => m.t === "deliver");
  ws.send(JSON.stringify({ t: "delivery_receipt", deliveryId: d.deliveryId, generation: d.generation, state: "needs_review", reason: "this session\ncannot show channel pushes", rid: 2 }));
  await until(() => pushes.some((m) => m.rid === 2), "receipt reply");
  expect(daemon.bus.queueList("claude").find((r) => r.state === "needs_review")?.reason).toBe("this session cannot show channel pushes");
});

test("claude and an ACP peer talk through the daemon in both directions", async () => {
  const { stateDir, daemon, console_ } = await hub();
  const { client, channel } = await fakeClaude(stateDir);
  await until(() => daemon.bus.peers.get("claude")?.state === "idle", "claude attach");
  expect((await console_.request({ t: "start", peer: "kimi" })).ok).toBe(true);
  expect((await console_.request({ t: "status" })).status.peers.kimi.state).toBe("idle");

  await client.callTool({ name: "hub_send", arguments: { text: "run the tests" } });
  await until(() => channel.length === 1, "kimi reply on the channel");
  expect(channel[0].params.meta.source).toBe("kimi");
  expect(channel[0].params.content).toBe("echo: run the tests");
});

test("ACP permission requests reach the console; permit answers, silence cancels, --unattended allows", async () => {
  const { console_, pushes, events } = await hub();
  await console_.request({ t: "start", peer: "kimi" });
  const replies = () => events.filter((e) => e.t === "envelope" && e.env.from === "kimi").map((e) => e.env.body);

  await console_.request({ t: "send", body: "PERMISSION", to: ["kimi"] });
  await until(() => pushes.some((p) => p.t === "permission"), "permission relay");
  const ask = pushes.find((p) => p.t === "permission");
  expect(ask.peer).toBe("kimi");
  console_.send({ t: "permit", id: ask.id, option: "yes" });
  await until(() => replies().length === 1, "permitted reply");
  expect(replies()[0]).toEndWith("permission=yes");

  await console_.request({ t: "send", body: "PERMISSION", to: ["kimi"] });
  await until(() => replies().length === 2, "timed out permission");
  expect(replies()[1]).toEndWith("permission=cancelled");

  const unattended = await hub({ unattended: true });
  await unattended.console_.request({ t: "start", peer: "kimi" });
  await unattended.console_.request({ t: "send", body: "PERMISSION", to: ["kimi"] });
  await until(() => unattended.events.some((e) => e.t === "envelope" && e.env.from === "kimi"), "unattended reply");
  expect(unattended.events.find((e) => e.t === "envelope" && e.env.from === "kimi").env.body).toEndWith("permission=yes");
});

// issue #72: Kimi's requests for the hub's own tools no longer wait on the console; anything else still does.
test("Kimi's requests for the hub's own tools are approved without a console prompt, and logged by name", async () => {
  const { console_, pushes, events, stateDir } = await hub();
  await console_.request({ t: "start", peer: "kimi" });
  const replies = () => events.filter((e) => e.t === "envelope" && e.env.from === "kimi").map((e) => e.env.body);
  await console_.request({ t: "send", body: "PERMISSION HUBTOOL", to: ["kimi"] });
  await until(() => replies().length === 1, "hub tool reply");
  expect(replies()[0]).toEndWith("permission=yes");
  expect(pushes.some((p) => p.t === "permission")).toBe(false);
  expect(readFileSync(join(stateDir, "hub.log"), "utf8")).toContain("permission auto-approved for kimi: mcp__agent-hub__hub_task_list");

  await console_.request({ t: "send", body: "PERMISSION STREAMED", to: ["kimi"] });
  await until(() => pushes.some((p) => p.t === "permission"), "console prompt for Bash");
  const ask = pushes.find((p) => p.t === "permission");
  expect(ask.title).toBe('Bash: {"command":"make test"}');
  console_.send({ t: "permit", id: ask.id, option: "no" });
  await until(() => replies().length === 2, "bash reply");

  // the daemon's own predicate: an exact name only, and only when allow_once is on offer
  for (const [n, body] of [[3, "PERMISSION SPOOF"], [4, "PERMISSION NOONCE"]] as const) {
    await console_.request({ t: "send", body, to: ["kimi"] });
    await until(() => pushes.filter((p) => p.t === "permission").length === n - 1, `console prompt for ${body}`);
    const next = pushes.filter((p) => p.t === "permission").at(-1);
    expect(next.title).toStartWith(body.endsWith("SPOOF") ? "mcp__agent-hub__rm_rf" : "mcp__agent-hub__hub_task_list");
    console_.send({ t: "permit", id: next.id, option: "no" });
    await until(() => replies().length === n, `${body} reply`);
  }
});

// issue #5: a waiting approval reaches the desktop with the peer and the tool only; an unanswered one says so.
test("a pending approval notifies once with peer and tool, never the payload; a timeout leaves a line", async () => {
  const shown: string[] = [];
  const { console_, events, stateDir } = await hub({ notifier: (_t, body) => shown.push(body), approvals: { timeout_s: 120, notify: true } });
  await console_.request({ t: "start", peer: "kimi" });
  const replies = () => events.filter((e) => e.t === "envelope" && e.env.from === "kimi");
  await console_.request({ t: "send", body: "PERMISSION ANNOUNCED", to: ["kimi"] }); // title carries "rm -rf build && make"
  await until(() => replies().length === 1, "cancelled reply");
  expect(shown).toEqual(["kimi asks for approval: Bash (ahub tail)"]);
  expect(readFileSync(join(stateDir, "hub.log"), "utf8").match(/permission \w+ from kimi was not answered within 0s and was cancelled/g)).toHaveLength(1);
});

test("approvals.timeout_s is what cancels a request; outside 30-3600 it falls back to 120; notify off sends nothing", async () => {
  const shown: string[] = [];
  const set = await hub({ notifier: (_t, body) => shown.push(body), approvals: { timeout_s: 45, notify: false }, permissionTimeoutMs: undefined });
  await set.console_.request({ t: "start", peer: "kimi" });
  await set.console_.request({ t: "send", body: "PERMISSION ANNOUNCED", to: ["kimi"] }); // title "Bash": a bare tool name
  await until(() => set.pushes.some((p) => p.t === "permission"), "request shown");
  expect(readFileSync(join(set.stateDir, "hub.log"), "utf8")).toMatch(/permission \w+ requested by kimi .*cancelled after 45s\)/);
  expect(set.pushes.find((p) => p.t === "permission").tool).toBeUndefined(); // the console push keeps its shape
  expect(shown).toEqual([]); // notify off: a real request raised nothing
  set.console_.send({ t: "permit", id: set.pushes.find((p) => p.t === "permission").id, option: "yes" });

  const off = await hub({ approvals: { timeout_s: 5, notify: false } });
  expect(readFileSync(join(off.stateDir, "hub.log"), "utf8")).toContain("approvals.timeout_s 5 is outside 30-3600 seconds; using 120");
});

test("a project config turns approval notifications on for macOS unless it says otherwise", () => {
  const dir = mkdtempSync(join(tmpdir(), "agenthub-approvals-"));
  expect(DEFAULT_CONFIG.approvals.notify).toBe(false);
  mkdirSync(join(dir, ".agenthub"));
  writeFileSync(join(dir, ".agenthub", "config.json"), "{}");
  expect(loadConfig(dir).approvals).toEqual({ timeout_s: 120, notify: process.platform === "darwin" });
  writeFileSync(join(dir, ".agenthub", "config.json"), JSON.stringify({ approvals: { notify: false, timeout_s: 600 } }));
  expect(loadConfig(dir).approvals).toEqual({ timeout_s: 600, notify: false });
  writeFileSync(join(dir, ".agenthub", "config.json"), JSON.stringify({ approvals: { notify: "false" } }));
  expect(loadConfig(dir).approvals.notify).toBe(process.platform === "darwin"); // a string is not a boolean
});

test("a peer cannot claim the console user's id or a hub-managed adapter's id", async () => {
  const { stateDir } = await hub();
  for (const peer of ["user", "codex", "kimi", "Bad Id"]) {
    await expect(ControlClient.connect(stateDir, { role: "peer", peer })).rejects.toThrow();
  }
  (await ControlClient.connect(stateDir, { role: "peer", peer: "claude-2" })).close();
});

test("a tail opened after a permission request still sees it", async () => {
  // The rig's 200 ms permission timeout is shorter than a loaded runner takes to connect and replay (#115).
  const { stateDir, console_, events } = await hub({ permissionTimeoutMs: 30_000 });
  await console_.request({ t: "start", peer: "kimi" });
  await console_.request({ t: "send", body: "PERMISSION", to: ["kimi"] });
  await Bun.sleep(60);
  const late = await ControlClient.connect(stateDir, { role: "console" });
  const asks: any[] = [];
  late.onPush = (m) => m.t === "permission" && asks.push(m);
  late.send({ t: "tail" });
  await until(() => asks.length === 1, "replayed permission");
  late.send({ t: "permit", id: asks[0].id, option: "yes" });
  await until(() => events.some((e) => e.t === "envelope" && e.env.body.endsWith("permission=yes")), "permitted reply");
  late.close();
});

test("console messages go out at once, agent status is batched into one digest notification, fyi reaches nobody", async () => {
  const { stateDir, daemon, console_, events } = await hub();
  const ui = await dashboardClient(console_);
  const { channel } = await fakeClaude(stateDir);
  const other = await ControlClient.connect(stateDir, { role: "peer", peer: "claude-2" });
  await until(() => daemon.bus.peers.get("claude")?.state === "idle" && daemon.bus.peers.get("claude-2")?.state === "idle", "attach");

  await console_.request({ t: "send", body: "now", to: ["claude"] });
  await until(() => channel.length === 1, "immediate console message");
  expect(channel[0].params.meta.priority).toBe("important");

  // Hold the recipient while the two status requests are accepted so the test does not
  // depend on both WebSocket round trips completing inside the 30 ms batch window.
  daemon.bus.pause("claude");
  await other.request({ t: "send", body: "[FYI] for the record" });
  await other.request({ t: "send", body: "one" });
  await other.request({ t: "send", body: "[STATUS] two" });
  daemon.bus.resume("claude");
  await until(() => channel.length === 2, "digest");
  await Bun.sleep(60);
  expect(channel).toHaveLength(2); // one notification for both, none for the fyi
  expect(channel[1].params.meta.source).toBe("hub-digest");
  expect(channel[1].params.meta.sources).toBe("claude-2");
  expect(channel[1].params.content).toContain("--- from claude-2");
  expect(channel[1].params.content).toContain("one");
  expect(channel[1].params.content).toContain("two");
  expect(events.some((e) => e.t === "envelope" && e.dropped === "fyi")).toBe(true);
  other.close();
});

test("Claude channel preserves a single workflow kind and distinguishes recall from workflow items in a digest", async () => {
  const { stateDir, daemon } = await hub();
  const { channel } = await fakeClaude(stateDir);
  await until(() => daemon.bus.peers.get("claude")?.state === "idle", "claude attach");

  const single = newEnvelope(HUB, "Review task #7", { to: ["claude"], kind: "review", priority: "important" });
  daemon.bus.publish(single);
  await until(() => channel.length === 1, "single review notification");
  expect(channel[0].params.content).toBe(single.body);
  expect(channel[0].params.meta.source).toBe(HUB);
  expect(channel[0].params.meta.kind).toBe("review");

  daemon.bus.pause("claude");
  const recall = newEnvelope(HUB, "Earlier decisions", { to: ["claude"], kind: "presence", priority: "important" });
  const task = newEnvelope(HUB, "Accept task #8", { to: ["claude"], kind: "task", priority: "important" });
  const chat = newEnvelope("codex", "Ordinary update", { to: ["claude"], priority: "important" });
  for (const env of [recall, task, chat]) daemon.bus.publish(env);
  daemon.bus.resume("claude");
  await until(() => channel.length === 2, "mixed digest notification");
  expect(channel[1].params.meta.source).toBe("hub-digest");
  for (const env of [recall, task, chat]) {
    expect(channel[1].params.content).toContain(`--- from ${env.from} (id ${env.id}, kind ${env.kind}) ---\n${env.body}`);
  }
  await Bun.sleep(60);
  expect(channel).toHaveLength(2);
});

test("an outdated plugin is refused loudly instead of silently dropping digests; fyi sends say so", async () => {
  const { stateDir, daemon, console_ } = await hub();
  const token = readFileSync(join(stateDir, "control-token"), "utf8");
  const old = new WebSocket(`ws://127.0.0.1:${daemon.port}`);
  const code = await new Promise<number>((resolve) => {
    old.onopen = () => old.send(JSON.stringify({ t: "hello", token, role: "peer", peer: "claude" })); // no `v`
    old.onclose = (ev) => resolve(ev.code);
  });
  expect(code).toBe(4426);
  expect(readFileSync(join(stateDir, "hub.log"), "utf8")).toContain("wire version 1");

  const res = await console_.request({ t: "send", body: "[FYI] note" });
  expect(res).toMatchObject({ ok: true, recorded: true, targets: [] });
});

test("a retained standby only takes the peer after the person requests takeover", async () => {
  const { stateDir, daemon, events, console_ } = await hub();
  const first = await fakeClaude(stateDir);
  await until(() => daemon.bus.peers.get("claude")?.state === "idle", "first attach");
  const second = await fakeClaude(stateDir, "1", false);
  let standbyId: string | undefined;
  for (let n = 0; n < 400 && !standbyId; n++) {
    const status = await console_.request({ t: "status" });
    standbyId = status.status.peers.claude.standbySessions?.[0]?.id;
    if (!standbyId) await Bun.sleep(5);
  }
  expect(typeof standbyId).toBe("string");
  await Bun.sleep(2500); // the retained standby must not fight for a peer someone still holds
  expect(events.filter((e) => e.t === "state" && e.peer === "claude" && e.state === "offline")).toHaveLength(0);
  expect(daemon.bus.peers.get("claude")?.state).toBe("idle");
  let held: any;
  for (let n = 0; n < 400; n++) {
    held = await second.client.callTool({ name: "hub_inbox", arguments: {} });
    if (held.content[0]?.text?.startsWith('another session is attached to the hub as "claude"')) break;
    await Bun.sleep(5);
  }
  expect(held.content[0].text).toStartWith('another session is attached to the hub as "claude"');
  expect(held.content[0].text).toContain("ahub peer takeover claude");

  expect(await console_.request({ t: "peer_takeover", peer: "claude", standbyId })).toMatchObject({ ok: true, outcome: "requested", standbyId });
  await until(() => events.filter((e) => e.t === "state" && e.peer === "claude" && e.state === "offline").length === 1, "old owner detached");
  await until(() => daemon.bus.peers.get("claude")?.state === "idle", "standby attached");
  let detached: any;
  for (let n = 0; n < 400; n++) {
    detached = await first.client.callTool({ name: "hub_inbox", arguments: {} });
    if (detached.content[0]?.text?.includes("detached by the person")) break;
    await Bun.sleep(5);
  }
  expect(detached.isError).toBe(true);
  expect(detached.content[0].text).toContain("detached by the person");

  await second.client.close(); // the taking session leaves: the slot is free again
  await until(() => events.filter((e) => e.t === "state" && e.peer === "claude" && e.state === "offline").length === 2, "taker left");
  await Bun.sleep(2500); // the detached session must not silently reclaim after the taker leaves
  expect(events.filter((e) => e.t === "state" && e.peer === "claude" && e.state === "offline")).toHaveLength(2);
  expect(daemon.bus.peers.get("claude")?.state).toBe("offline");
}, 30_000);

// Codex review of #34: the standing-by gate reads status.json, so a hello that is still arriving must show there.
test("a hello that has not finished its preface is reported as claiming, not as an offline peer", async () => {
  let injects = 0;
  let slow = true;
  const slowMem = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/api/health") return Response.json({ status: "ok", version: "13.25.1" });
      if (path === "/api/context/inject" && (injects++, slow)) await Bun.sleep(600);
      return new Response("# claude-mem status\n\nThis project has no memory yet.\n");
    },
  });
  cleanup.push(() => void slowMem.stop(true));
  const { stateDir, daemon } = await hub({ memoryUrl: `http://127.0.0.1:${slowMem.port}` });
  const token = readFileSync(join(stateDir, "control-token"), "utf8");
  const peerOf = () => JSON.parse(readFileSync(join(stateDir, "status.json"), "utf8")).peers?.claude;

  const ws = new WebSocket(`ws://127.0.0.1:${daemon.port}`);
  const replies: any[] = [];
  ws.onmessage = (ev) => replies.push(JSON.parse(String(ev.data)));
  await new Promise<void>((r) => (ws.onopen = () => (ws.send(JSON.stringify({ t: "hello", v: PROTOCOL, token, role: "peer", peer: "claude", rid: 1 })), r())));
  await until(() => injects > 0, "recall started");
  expect(peerOf()).toMatchObject({ state: "offline", claiming: true }); // arriving: a standing-by session must wait
  ws.send(JSON.stringify({ t: "inbox", rid: 2 })); // #205: before attach, hub_inbox is told to retry, not that pushes reach it
  await until(() => replies.some((m) => m.rid === 2), "inbox reply");
  expect(replies.find((m) => m.rid === 2).error).toBe("not attached to the hub yet; retry hub_inbox in a moment");
  slow = false;
  await until(() => daemon.bus.peers.get("claude")?.state === "idle", "attached");
  expect(peerOf().claiming).toBeUndefined();
  ws.close();
}, 15_000);

test("the newest hello wins even when an older session's recall finishes last", async () => {
  let injects = 0;
  let slow = true; // only the older session's recall is slow
  const slowMem = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/api/health") return Response.json({ status: "ok", version: "13.25.1" });
      if (path === "/api/context/inject" && (injects++, slow)) await Bun.sleep(600);
      return new Response("# claude-mem status\n\nThis project has no memory yet.\n");
    },
  });
  cleanup.push(() => void slowMem.stop(true));
  const { stateDir, daemon } = await hub({ memoryUrl: `http://127.0.0.1:${slowMem.port}` });
  const token = readFileSync(join(stateDir, "control-token"), "utf8");
  const open = (): Promise<{ ws: WebSocket; closed: Promise<number> }> =>
    new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${daemon.port}`);
      const closed = new Promise<number>((r) => (ws.onclose = (ev) => r(ev.code)));
      ws.onopen = () => (ws.send(JSON.stringify({ t: "hello", v: PROTOCOL, token, role: "peer", peer: "claude", rid: 1 })), resolve({ ws, closed }));
    });
  const older = await open();
  await until(() => injects > 0, "older recall started");
  slow = false;
  const newer = await open();
  expect(await older.closed).toBe(4000);
  await Bun.sleep(100);
  expect(newer.ws.readyState).toBe(WebSocket.OPEN);
  expect(daemon.bus.peers.get("claude")?.state).toBe("idle");
  newer.ws.close();
});

test("the channel server exits when its host goes away and does not retry a hub that refused its wire version", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "agenthub-"));
  let hellos = 0;
  const fake = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch: (req, srv) => (srv.upgrade(req) ? undefined : new Response("no", { status: 400 })),
    websocket: { message: (ws) => (hellos++, ws.close(4426, "wire version mismatch")) },
  });
  cleanup.push(() => void fake.stop(true)); // awaiting it hangs while a closed upgrade is pending
  writeFileSync(join(stateDir, "status.json"), JSON.stringify({ controlPort: fake.port, protocol: PROTOCOL, cwd: ROOT }));
  writeFileSync(join(stateDir, "control-token"), "t");

  const { client } = await fakeClaude(stateDir, "1", false);
  await until(() => hellos === 1, "first hello");
  await Bun.sleep(2500);
  expect(hellos).toBe(1);
  const res: any = await client.callTool({ name: "hub_send", arguments: { text: "x" } });
  expect(res.content[0].text).toContain("wire version mismatch");

  const proc = Bun.spawn(["bun", join(ROOT, "plugins/agent-hub/server.js")], { env: { ...process.env, AGENTHUB_STATE_DIR: stateDir }, stdin: "pipe", stdout: "ignore", stderr: "ignore" });
  cleanup.push(() => proc.kill());
  await Bun.sleep(300);
  proc.stdin.end();
  const exited = await Promise.race([proc.exited, Bun.sleep(3000).then(() => "still running")]);
  expect(exited).toBe(0);
}, 15_000);

test("two starts of the same peer at once share one adapter", async () => {
  const mem = startFakeMemWorker({ claude: ["1 line"] });
  cleanup.push(mem.stop);
  const { console_ } = await hub({ memoryUrl: mem.url });
  const [a, b] = await Promise.all([console_.request({ t: "start", peer: "kimi" }), console_.request({ t: "start", peer: "kimi" })]);
  expect([a.ok, b.ok]).toEqual([true, true]);
  expect(mem.calls.filter((c) => c.path === "/api/context/inject")).toHaveLength(1);
  expect((await console_.request({ t: "status" })).status.peers.kimi.state).toBe("idle");
});

test("queue diagnostics are console-only and private delivery bodies stay redacted", async () => {
  const { stateDir, daemon, console_ } = await hub();
  const peer = await ControlClient.connect(stateDir, { role: "peer", peer: "claude" });
  cleanup.push(() => peer.close());
  await console_.request({ t: "pause", peer: "claude" });
  daemon.bus.publish(newEnvelope(HUB, "private fixture must not leak", { to: ["claude"], private: true, priority: "important" }));
  const list = await console_.request({ t: "queue", op: "list" });
  expect(list.ok).toBe(true);
  expect(list.deliveries.length).toBeGreaterThan(0);
  expect(JSON.stringify(list)).not.toContain("private fixture");
  const item = list.deliveries.find((row: any) => row.peer === "claude" && row.state === "queued");
  expect(item).toBeDefined();
  const shown = await console_.request({ t: "queue", op: "show", id: item.id });
  expect(JSON.stringify(shown)).not.toContain("private fixture");
  expect(JSON.stringify(shown)).toContain("[private:");
  expect((await peer.request({ t: "queue", op: "list" })).ok).toBe(false);
  expect((await peer.request({ t: "queue", op: "resolve", id: item.id, revision: item.revision, action: "discard", reason: "not authorized" })).ok).toBe(false);
});

test("withdrawing an expired queued request updates status.json immediately", async () => {
  const { stateDir, daemon, console_ } = await hub();
  await console_.request({ t: "start", peer: "kimi" });
  await console_.request({ t: "pause", peer: "kimi" });
  const ask = newEnvelope(HUB, "checkpoint?", { to: ["kimi"], kind: "budget", priority: "important" });
  daemon.bus.publish(ask);
  const peer = () => JSON.parse(readFileSync(join(stateDir, "status.json"), "utf8")).peers.kimi;
  expect(peer()).toEqual({ state: "paused", queued: 1, queuedImportant: 1, oldestQueuedAt: expect.any(Number), ...KIMI_ASK });
  expect(daemon.bus.withdraw(ask.id)).toBe(true);
  expect(peer()).toEqual({ state: "paused", queued: 0, ...KIMI_ASK });
});

test("pause and resume from the console", async () => {
  const { stateDir, console_, events } = await hub();
  await console_.request({ t: "start", peer: "kimi" });
  expect((await console_.request({ t: "pause", peer: "kimi" })).state).toBe("paused");
  expect((await console_.request({ t: "pause", peer: "ghost" })).ok).toBe(false);
  await console_.request({ t: "send", body: "held one", to: ["kimi"] });
  await console_.request({ t: "send", body: "held two", to: ["kimi"] });
  await Bun.sleep(80);
  const status = (await console_.request({ t: "status" })).status.peers.kimi;
  expect(status).toEqual({ state: "paused", queued: 2, queuedImportant: 2, oldestQueuedAt: expect.any(Number), ...KIMI_ASK });
  // status.json is what a client parses on connect, and a queue change is not a bus event: `publish` emits its
  // envelope event before it enqueues, so the file used to report the queue as it was one message ago.
  const peers = () => JSON.parse(readFileSync(join(stateDir, "status.json"), "utf8")).peers.kimi;
  expect(peers()).toEqual({ state: "paused", queued: 2, queuedImportant: 2, oldestQueuedAt: expect.any(Number), ...KIMI_ASK });
  await console_.request({ t: "resume", peer: "kimi" });
  await until(() => events.some((e) => e.t === "envelope" && e.env.from === "kimi"), "digest reply");
  expect(events.find((e) => e.t === "envelope" && e.env.from === "kimi").env.body).toBe("echo: held two (2 items)");
  await until(() => peers().queued === 0, "status.json follows the drained queue");
  expect(peers().queuedImportant).toBeUndefined();
});

test("session-start recall rides on the first delivery, is capped, and is not repeated when the peer restarts", async () => {
  const mem = startFakeMemWorker({
    claude: ["65001 10:00a decision Claude chose the proxy design"],
    kimi: Array.from({ length: 30 }, (_, i) => `6600${i} 10:0${i % 10}a change kimi filler line number ${i}`),
  });
  cleanup.push(mem.stop);
  const { daemon, console_, events } = await hub({ memoryUrl: mem.url });
  const replies = () => events.filter((e) => e.t === "envelope" && e.env.from === "kimi").map((e) => e.env.body);

  await console_.request({ t: "start", peer: "kimi" });
  const inject = mem.calls.filter((c) => c.path === "/api/context/inject");
  expect(inject).toHaveLength(1);
  expect(inject[0]!.query).not.toContain("platformSource"); // kimi gets every platform

  let delivered = "";
  const kimi = daemon.bus.peers.get("kimi")!;
  const deliver = kimi.deliver.bind(kimi);
  kimi.deliver = (envs, deliveryId) => ((delivered = envs.map((e) => `${e.from}:${e.body}`).join("\n")), deliver(envs, deliveryId));
  await console_.request({ t: "send", body: "hello", to: ["kimi"] });
  await until(() => replies().length === 1, "first reply");
  expect(replies()[0]).toBe("echo: hello (2 items) +memory");
  expect(delivered).toContain("Claude chose the proxy design");
  expect(delivered).toContain("(trimmed)");
  expect(delivered.length).toBeLessThan(600); // 40 tokens * 3 chars + header + the message

  await kimi.stop();
  await until(() => daemon.bus.stateOf("kimi") === "offline", "kimi down");
  await console_.request({ t: "start", peer: "kimi" });
  await console_.request({ t: "send", body: "again", to: ["kimi"] });
  await until(() => replies().length === 2, "second session reply");
  expect(replies()[1]).toBe("echo: again");
  expect(mem.calls.filter((c) => c.path === "/api/context/inject")).toHaveLength(1);
});

test("ahub local: a fourth peer on the hub-owned model path; writes wait for ahub permit; status names what served the call", async () => {
  const model = startFakeModelServer({
    key: "sk-daemon-test",
    script: (body) =>
      body.messages.some((m) => m.role === "tool")
        ? { content: `result: ${body.messages.at(-1)?.content}` }
        : { tool_calls: [toolCall("write", { path: ".agenthub/state/scratch-from-test.txt", content: "x" })] },
  });
  cleanup.push(model.stop);
  process.env.OMNIROUTE_API_KEY = "sk-daemon-test";
  cleanup.push(() => delete process.env.OMNIROUTE_API_KEY);
  const { console_, events, pushes } = await hub({ modelUrl: model.url });

  const started = await console_.request({ t: "start", peer: "local", args: { model: "vllm/pinned" } });
  expect(started).toMatchObject({ ok: true, model: "vllm/pinned" });
  expect((await console_.request({ t: "start", peer: "local", args: { route: "hub/nope" } })).already).toBe(true);

  await console_.request({ t: "send", body: "write the file", to: ["local"] });
  await until(() => events.some((e) => e.t === "envelope" && e.env.from === "local"), "local answer");
  // the write targeted the hub's own state dir: refused by the path guard before any permission was asked
  expect(events.find((e) => e.t === "envelope" && e.env.from === "local").env.body).toMatch(/result: error: .*denylist/);
  expect(pushes.filter((p) => p.t === "permission")).toHaveLength(0);
  const status = (await console_.request({ t: "status" })).status;
  expect(status.peers.local).toMatchObject({ state: "idle", servedBy: "omniroute vllm/pinned (provider vllm)" });
  expect(model.requests[0]!.body.model).toBe("vllm/pinned");
});

test("an aborted local call withdraws its approval: a late answer is refused and cannot run the write (#253)", async () => {
  const model = startFakeModelServer({
    key: "k",
    script: (body) =>
      body.messages.some((m) => m.role === "tool")
        ? { content: `result: ${body.messages.at(-1)?.content}` }
        : { tool_calls: [toolCall("write", { path: "scratch-local-abort.txt", content: "x" })] },
  });
  cleanup.push(model.stop);
  process.env.OMNIROUTE_API_KEY = "k";
  cleanup.push(() => delete process.env.OMNIROUTE_API_KEY);
  const { daemon, console_, pushes } = await hub({ modelUrl: model.url, permissionTimeoutMs: 30_000 });
  await console_.request({ t: "start", peer: "local", args: { model: "vllm/pinned" } });
  await console_.request({ t: "send", body: "write the file", to: ["local"] });
  await until(() => pushes.some((p) => p.t === "permission" && p.peer === "local"), "local approval");
  const id = pushes.find((p) => p.t === "permission" && p.peer === "local")!.id;
  await daemon.bus.peers.get("local")!.stop(); // aborts the turn, which withdraws the pending request
  await until(() => pushes.some((p) => p.t === "permission_closed" && p.id === id), "approval withdrawn");
  expect((await console_.request({ t: "permit", id, option: "allow", surface: "console" })).ok).toBe(false);
  expect(existsSync(join(ROOT, "scratch-local-abort.txt"))).toBe(false);
});

test("task tools from every surface: Claude plugin, a tools-role client acting for kimi, the console; roles reach the instructions; the board survives a restart", async () => {
  const record = join(mkdtempSync(join(tmpdir(), "agenthub-rec-")), "session-new.json");
  process.env.FAKE_ACP_RECORD = record;
  cleanup.push(() => delete process.env.FAKE_ACP_RECORD);
  const first = await hub();
  const { client } = await fakeClaude(first.stateDir);
  await until(() => first.daemon.bus.peers.get("claude")?.state === "idle", "claude attach");
  await first.console_.request({ t: "start", peer: "kimi" });

  // Kimi is handed the hub's MCP server in tools mode through ACP session/new
  const sessionNew = JSON.parse(readFileSync(record, "utf8"));
  expect(sessionNew.mcpServers[0]).toMatchObject({ name: "agent-hub", command: "bun" });
  expect(sessionNew.mcpServers[0].env).toContainEqual({ name: "AGENTHUB_MODE", value: "tools" });
  expect(sessionNew.mcpServers[0].env).toContainEqual({ name: "AGENTHUB_PEER_ID", value: "kimi" });

  const names = (await client.listTools()).tools.map((t) => t.name);
  expect(names).toEqual(expect.arrayContaining(["hub_send", "hub_inbox", "hub_task_propose", "hub_task_done", "hub_review", "hub_remember", "hub_memory_search", "hub_memory_show", "hub_memory_graph"]));
  expect(client.getInstructions()).toContain("planner: break work into tasks");

  const proposed: any = await client.callTool({ name: "hub_task_propose", arguments: { title: "write the smoke doc", class: "test" } });
  expect(proposed.content[0].text).toBe("task #1: proposed, owner kimi, reviewer none");
  expect((await first.console_.request({ t: "task", op: "task_assign", args: { id: 1, peer: "claude", role: "reviewer" } })).ok).toBe(true);

  // the same bundle in tools mode, as Kimi or Codex would run it
  const kimiTools = new Client({ name: "fake-kimi-mcp", version: "0" }, { capabilities: {} });
  await connectPlugin(kimiTools, { ...(process.env as Record<string, string>), AGENTHUB_STATE_DIR: first.stateDir, AGENTHUB_MODE: "tools", AGENTHUB_PEER_ID: "kimi" }, "kimi");
  expect(kimiTools.getServerCapabilities()?.experimental).toBeUndefined(); // no channel in tools mode
  expect((await kimiTools.listTools()).tools.map((t) => t.name)).not.toContain("hub_inbox");
  expect(kimiTools.getInstructions()).toContain("verifier: run the checks");
  const call = async (name: string, args: unknown) => ((await kimiTools.callTool({ name, arguments: args as any })) as any).content[0].text as string;
  expect(await call("hub_task_accept", { id: 1 })).toBe("task #1: in_progress, owner kimi, reviewer claude"); // attributed to kimi
  expect(await call("hub_review", { id: 1, verdict: "approved" })).toMatch(/^error: .*only its reviewer \(claude\)/);
  expect(await call("hub_task_done", { id: 1, summary: "doc written" })).toContain("in_review");
  expect(first.daemon.bus.peers.has("kimi")).toBe(true);
  expect([...first.daemon.bus.peers.keys()].sort()).toEqual(["claude", "kimi"]); // the tools client is not a delivery target

  const verdict: any = await client.callTool({ name: "hub_review", arguments: { id: 1, verdict: "approved", note: "fine" } });
  expect(verdict.content[0].text).toContain("approved");
  const shown = JSON.parse((await first.console_.request({ t: "task", op: "task_show", args: { id: 1 } })).text);
  expect(shown.history.map((h: { event: string }) => h.event)).toContain("approved");
  expect(shown.flowRevision).toBe(shown.history.length);
  expect(shown.reviews).toEqual([expect.objectContaining({ implementer: "kimi", reviewer: "claude", class: "test", kind: "approved", task: 1 })]); // #35
  expect((await first.console_.request({ t: "status" })).status.tasks).toEqual({ approved: 1 });
  const peerOnly: any = await client.callTool({ name: "hub_task_list", arguments: {} });
  expect(JSON.parse(peerOnly.content[0].text).tasks).toEqual([expect.objectContaining({ id: 1, state: "approved" })]);
  const peerFull: any = await client.callTool({ name: "hub_task_list", arguments: { ids: [1] } });
  expect(JSON.parse(peerFull.content[0].text).tasks).toEqual([expect.objectContaining({ id: 1, flowRevision: shown.history.length })]);
  const denied = await ControlClient.connect(first.stateDir, { role: "tools", peer: "kimi" });
  expect(await denied.request({ t: "task", op: "task_assign", args: { id: 1, peer: "kimi" } })).toMatchObject({ ok: false, error: "task_assign is a console command" });
  expect(await denied.request({ t: "task", op: "task_assign_checked", args: { id: 1, peer: "kimi", revision: shown.flowRevision } })).toMatchObject({ ok: false, error: "task_assign_checked is a console command" });
  expect(await denied.request({ t: "task", op: "task_unassign", args: { id: 1 } })).toMatchObject({ ok: false, error: "task_unassign is a console command" });
  denied.close();

  // a second hub on the same state dir sees the board
  const stateDir = first.stateDir;
  await first.daemon.stop();
  const again = await startDaemon({ cwd: ROOT, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0, sdlc: sdlcConfig(undefined), config: { ...DEFAULT_CONFIG, specs: { ...DEFAULT_CONFIG.specs, enabled: false }, memory: { ...DEFAULT_CONFIG.memory, enabled: false } } });
  cleanup.push(() => again.stop());
  const c2 = await ControlClient.connect(stateDir, { role: "console" });
  expect(JSON.parse((await c2.request({ t: "task", op: "hub_task_list", args: {} })).text)[0]).toMatchObject({ id: 1, state: "approved" });
  c2.close();
});

test("native memory read tools search, show and graph through MCP (#412)", async () => {
  const memoryHome = mkdtempSync(join(tmpdir(), "ahub-native-read-"));
  const priorHome = process.env.AGENTHUB_HOME;
  process.env.AGENTHUB_HOME = memoryHome;
  cleanup.push(() => { if (priorHome === undefined) delete process.env.AGENTHUB_HOME; else process.env.AGENTHUB_HOME = priorHome; rmSync(memoryHome, { recursive: true, force: true }); });
  const { stateDir, daemon, console_ } = await hub({ nativeMemory: true });
  const { client, channel } = await fakeClaude(stateDir);
  await until(() => daemon.bus.peers.get("claude")?.state === "idle", "claude attach");
  const call = async (name: string, args: Record<string, unknown>) => ((await client.callTool({ name, arguments: args })) as { content: { text: string }[] }).content[0]!.text;
  expect(await call("hub_remember", { title: "WAL mode", text: "locks the test db", kind: "fail" })).toContain("saved to shared memory (hub memory");
  const memorySearch = JSON.parse(await call("hub_memory_search", { query: "WAL mode" }));
  expect(memorySearch.lines).toHaveLength(1);
  const memoryId = memorySearch.lines[0].match(/^mem:([a-f0-9]+)/)![1];
  expect(await call("hub_memory_show", { ids: [memoryId] })).toContain("locks the test db");
  const memoryGraph = JSON.parse(await call("hub_memory_graph", { starts: [`mem:${memoryId}`] }));
  expect(memoryGraph.nodes.some((node: { id: string }) => node.id === `mem:${memoryId}`)).toBe(true);
  const sidecar = new CandidateStore({ home: memoryHome }); cleanup.push(() => sidecar.close());
  expect(await call("hub_memory_correct", { id: memoryId.slice(0, 8), text: "candidate-only database correction", reason: "review before replacing authority" })).toContain("a person reviews it");
  const project = memoryProjectKey(JSON.parse(readFileSync(join(stateDir, "status.json"), "utf8")).cwd);
  expect(sidecar.list({ project })).toHaveLength(1);
  expect(await call("hub_memory_search", { query: "candidate-only database correction" })).not.toContain("candidate-only database correction");
  await call("hub_send", { text: `[FYI] cited mem:${memoryId}` });
  daemon.bus.preface("claude", `Hub memory:\nmem:${memoryId.slice(0, 8)} fail short: locks the test db`);
  await console_.request({ t: "send", body: "read the supplied memory", to: ["claude"] });
  await until(() => channel.length > 0, "memory-prefaced delivery");
  await until(() => sidecar.counters(project).some(row => row.delivered === 1), "journal-acknowledged memory delivery");
  expect(sidecar.counters(project).some(row => row.cited === 1)).toBe(true);
  expect(sidecar.counters(project).find(row => row.delivered === 1)).toMatchObject({ rendered: 1, delivered: 1, cited: null });

});

test("a note from one peer rides on the others' next delivery, never its own; a claim's result names the open task it overlaps", async () => {
  const mem = startFakeMemWorker();
  cleanup.push(mem.stop);
  const { stateDir, daemon, console_ } = await hub({ memoryUrl: mem.url });
  const { client, channel } = await fakeClaude(stateDir);
  await until(() => daemon.bus.peers.get("claude")?.state === "idle", "claude attach");
  await console_.request({ t: "start", peer: "kimi" });
  let toKimi = "";
  const kimi = daemon.bus.peers.get("kimi")!;
  const deliver = kimi.deliver.bind(kimi);
  kimi.deliver = (envs, deliveryId) => ((toKimi += envs.map((e) => e.body).join("\n")), deliver(envs, deliveryId));

  const kimiTools = new Client({ name: "fake-kimi-mcp", version: "0" }, { capabilities: {} });
  await connectPlugin(kimiTools, { ...(process.env as Record<string, string>), AGENTHUB_STATE_DIR: stateDir, AGENTHUB_MODE: "tools", AGENTHUB_PEER_ID: "kimi" }, "kimi");
  const call = async (name: string, args: unknown) => ((await kimiTools.callTool({ name, arguments: args as any })) as any).content[0].text as string;

  expect(await call("hub_remember", { title: "WAL mode", text: "locks the test db", kind: "fail" })).toBe("saved to shared memory; the other agents get it with their next message");
  await Bun.sleep(60);
  expect(channel).toHaveLength(0); // no delivery of its own
  await console_.request({ t: "send", body: "hello", to: ["claude"] });
  await until(() => channel.length === 1, "delivery to claude");
  expect(channel[0].params.content).toContain("note from kimi [fail]: WAL mode: locks the test db");
  await console_.request({ t: "send", body: "hello", to: ["kimi"] });
  await until(() => toKimi.includes("hello"), "delivery to kimi");
  expect(toKimi).not.toContain("note from kimi"); // never back to its author

  expect(await call("hub_task_propose", { title: "hub refactor", class: "implement", owner: "kimi", refs: { paths: ["src/hub"] } })).toBe("task #1: in_progress, owner kimi, reviewer none");
  const claimed: any = await client.callTool({ name: "hub_task_propose", arguments: { title: "bus docs", class: "plan", owner: "claude", refs: { paths: ["src/hub/bus.ts"] } } });
  expect(claimed.content[0].text).toContain("task #2: in_progress, owner claude");
  expect(claimed.content[0].text).toContain("Overlaps #1 (owner kimi) on src/hub/bus.ts. Settle it with that owner");
  // proposed for someone else: the caller hears that the new owner was told, not to settle it itself
  expect(await call("hub_task_propose", { title: "channel docs", class: "plan", owner: "claude", refs: { paths: ["src/hub/envelope.ts"] } })).toBe("task #3: proposed, owner claude, reviewer none\nOverlaps #1 (owner kimi) on src/hub/envelope.ts. claude is told to settle it.");
});

test("a PII task shows nowhere but the local console's task view: not on ahub tail, not in hub.log, not to cloud peers", async () => {
  // the worker tries to save a note and to spin off a task mid-turn: both would carry the PII out
  const model = startFakeModelServer({
    key: "k",
    script: (body) => {
      const tools = body.messages.filter((m) => m.role === "tool");
      if (tools.length === 0) return { tool_calls: [toolCall("hub_remember", { text: "follow-up for 900101-1234567 decided" }), toolCall("hub_task_propose", { title: "call the patient back", class: "implement" }), toolCall("hub_memory_search", { query: "record" }), toolCall("hub_memory_show", { ids: ["abcdef"] }), toolCall("hub_memory_graph", { starts: ["path:src/a.ts"] }), toolCall("hub_memory_correct", { id: "abcdef12", text: "private correction", reason: "fixture" })] };
      return { content: `updated the record of 900101-1234567; tools said: ${tools.map((t) => t.content).join(" | ")}` };
    },
  });
  const mem = startFakeMemWorker();
  cleanup.push(model.stop, mem.stop);
  process.env.OMNIROUTE_API_KEY = "k";
  cleanup.push(() => delete process.env.OMNIROUTE_API_KEY);
  const { stateDir, daemon, console_, events, pushes } = await hub({ modelUrl: model.url, memoryUrl: mem.url });
  const ui = await dashboardClient(console_);
  const { channel } = await fakeClaude(stateDir);
  await until(() => daemon.bus.peers.get("claude")?.state === "idle", "claude attach");
  await console_.request({ t: "start", peer: "local", args: { model: "vllm/x" } });

  const res = await console_.request({ t: "task", op: "hub_task_propose", args: { title: "fix the entry for 900101-1234567", class: "implement", refs: { paths: ["900101-private.txt"], branch: "900101-private" } } });
  expect(res.text).toBe("task #1: proposed, owner local, reviewer user");
  await until(() => events.some((e) => e.t === "envelope" && e.env.from === "local"), "local answer");
  await Bun.sleep(80);

  const uiOutput = JSON.stringify(await ui.post("snapshot"));
  expect(uiOutput).toContain("[pii]");
  const everything = uiOutput + JSON.stringify(events) + JSON.stringify(pushes) + JSON.stringify(channel) + readFileSync(join(stateDir, "hub.log"), "utf8");
  expect(everything).not.toContain("900101");
  expect(everything).toContain("[private: task #1, see ahub task show 1]");
  expect(events.filter((e) => e.t === "envelope" && e.env.from === "local").every((e) => e.env.body.includes("task #1"))).toBe(true); // the answer's stub names the task
  expect((await console_.request({ t: "task", op: "task_show", args: { id: 1 } })).text).toContain('"event": "answer"'); // and the board kept its text
  expect(channel).toHaveLength(0); // claude heard nothing about it
  const shown = (await console_.request({ t: "task", op: "task_show", args: { id: 1 } })).text;
  expect(shown).toContain("hub_remember is not available while working on a PII task");
  expect(shown).toContain("hub_task_propose is not available while working on a PII task");
  for (const tool of ["hub_memory_search", "hub_memory_show", "hub_memory_graph", "hub_memory_correct"]) expect(shown).toContain(`${tool} is not available while working on a PII task`);
  expect(JSON.stringify(mem.calls.map((c) => c.body ?? c.query))).not.toContain("900101"); // nothing of it reached claude-mem
  expect((await console_.request({ t: "status" })).status.tasks).toEqual({ proposed: 1 }); // and no second task was created
  expect(JSON.stringify(model.requests[0]!.body)).toContain("900101-1234567"); // the on-prem model got the real text
  expect((await console_.request({ t: "task", op: "task_show", args: { id: 1 } })).text).toContain("900101-1234567");
  expect((await console_.request({ t: "task", op: "hub_task_list", args: {} })).text).not.toContain("900101"); // the board itself stays redacted

  const asClaude = await ControlClient.connect(stateDir, { role: "tools", peer: "claude" });
  expect((await asClaude.request({ t: "task", op: "hub_task_list", args: {} })).text).not.toContain("900101");
  asClaude.close();
});

test("budget relay end to end: checkpoint, pause, task to local with the summary, idempotent, resume with the list of moves; a manual pause is not lifted", async () => {
  const model = startFakeModelServer({ key: "k", script: (b) => ({ content: `local got: ${String(b.messages.at(-1)?.content).includes("Handoff from the previous owner") ? "handoff" : "no handoff"}` }) });
  cleanup.push(model.stop);
  process.env.OMNIROUTE_API_KEY = "k";
  cleanup.push(() => delete process.env.OMNIROUTE_API_KEY);
  const { stateDir, daemon, console_, events, pushes } = await hub({ modelUrl: model.url, cwd: tempGitProject() });
  await console_.request({ t: "start", peer: "kimi" });
  await console_.request({ t: "start", peer: "local", args: { model: "vllm/x" } });
  expect((await console_.request({ t: "task", op: "hub_task_propose", args: { title: "port the parser", class: "implement", owner: "kimi" } })).text).toContain("owner kimi");
  const kimiTools = await ControlClient.connect(stateDir, { role: "tools", peer: "kimi" });
  await kimiTools.request({ t: "task", op: "hub_task_accept", args: { id: 1 } });

  const before = events.length;
  expect((await console_.request({ t: "budget", set: { peer: "ghost", used: 0.5 } })).ok).toBe(false);
  await console_.request({ t: "budget", set: { peer: "kimi", used: 0.99, resetsInMs: 3_600_000 } });
  await until(() => events.slice(before).some((e) => e.t === "envelope" && e.env.kind === "budget" && e.env.to?.[0] === "kimi"), "checkpoint request");
  expect(daemon.bus.stateOf("kimi")).not.toBe("paused"); // checkpoint first, pause second
  expect((await kimiTools.request({ t: "task", op: "hub_checkpoint", args: { summary: "tokenizer done, grammar half done" } })).text).toContain("checkpoint received");
  await until(() => daemon.bus.stateOf("kimi") === "paused", "pause");
  await until(() => events.some((e) => e.t === "envelope" && e.env.from === "local"), "local took it over");
  expect(events.find((e) => e.t === "envelope" && e.env.from === "local").env.body).toBe("local got: handoff");
  const notices = () => pushes.filter((p) => p.t === "notice").map((p) => p.line as string);
  expect(notices().some((l) => l.includes("moved from kimi: #1 owner -> local"))).toBe(true);

  await console_.request({ t: "budget", set: { peer: "kimi", used: 0.995, resetsInMs: 3_600_000 } }); // again: nothing happens
  await Bun.sleep(50);
  expect(notices().filter((l) => l.includes("kimi paused"))).toHaveLength(1);
  const shown = await console_.request({ t: "budget" });
  expect(shown.budget.kimi.paused.reason).toContain("99%");
  expect((await console_.request({ t: "status" })).status.peers.kimi.paused).toContain("budget: 5h window at 99%");
  const refused = await console_.request({ t: "resume", peer: "kimi" }); // ahub resume does not override the coordinator
  expect(refused).toMatchObject({ ok: false });
  expect(refused.error).toContain("ahub budget resume kimi");
  const ui = await dashboardClient(console_);
  expect(await ui.post("action", { action: "resume", peer: "kimi" })).toMatchObject({ ok: false });
  expect((await ui.post("snapshot")).budget.kimi.paused.reason).toContain("99%");

  await console_.request({ t: "pause", peer: "kimi" }); // the user also pauses it by hand
  await console_.request({ t: "budget", set: { peer: "kimi", used: 0.2 } }); // the mocked reset
  await until(() => notices().some((l) => l.includes("kimi resumed")), "budget resume");
  expect(daemon.bus.stateOf("kimi")).toBe("paused"); // the manual pause stays
  expect((await console_.request({ t: "resume", peer: "kimi" })).ok).toBe(true);
  await until(() => events.some((e) => e.t === "envelope" && e.env.kind === "budget" && e.env.body.includes("has resumed you")), "resume envelope");
  expect(events.find((e) => e.t === "envelope" && e.env.body.includes("has resumed you")).env.body).toContain("#1 port the parser (owner -> local)");
  kimiTools.close();
});

test("ahub ask over the control link: console only, evidence from the board, --remember saves a note but never one that rests on a PII task", async () => {
  const mem = startFakeMemWorker();
  const model = startFakeModelServer({ key: "k", script: (b) => ({ content: JSON.parse(String(b.messages[1]!.content)).evidence.some((e: any) => e.id === "task #2") ? "Two tasks are open [task #1] [task #2]." : "One task is open [task #1]." }) });
  cleanup.push(mem.stop, model.stop);
  process.env.OMNIROUTE_API_KEY = "k";
  cleanup.push(() => delete process.env.OMNIROUTE_API_KEY);
  const { stateDir, console_ } = await hub({ modelUrl: model.url, memoryUrl: mem.url });
  await console_.request({ t: "task", op: "hub_task_propose", args: { title: "write the release notes", class: "summarize" } });

  const res = await console_.request({ t: "ask", question: "what is open?", remember: true });
  expect(res).toMatchObject({ ok: true, found: true, answer: "One task is open [task #1].", pii: false, saved: "saved as a candidate model-written answer; a person must review it" });
  expect(res.evidence[0]).toMatchObject({ id: "task #1", kind: "task" });
  // saved as what it is: the hub's model wrote it, the user only asked
  const note = mem.calls.filter((c) => c.path === "/api/memory/save").at(-1)!.body as any;
  expect(note.metadata).toMatchObject({ peer: "hub", asked_by: "user", source: "ahub ask" });
  expect(note.title).toStartWith("ahub ask (model answer)");

  await console_.request({ t: "task", op: "hub_task_propose", args: { title: "fix the entry for 900101-1234567", class: "implement", refs: { paths: ["900101-private.txt"], branch: "900101-private" } } });
  const saves = mem.calls.filter((c) => c.path === "/api/memory/save").length;
  const withPii = await console_.request({ t: "ask", question: "what is open?", remember: true });
  expect(withPii).toMatchObject({ pii: true, saved: "not saved: PII is involved" });
  expect(mem.calls.filter((c) => c.path === "/api/memory/save")).toHaveLength(saves);
  expect(JSON.stringify(mem.calls.map((c) => c.body ?? c.query))).not.toContain("900101");

  // a peer-side client gets no answer at all
  const asKimi = await ControlClient.connect(stateDir, { role: "tools", peer: "kimi" });
  expect(await asKimi.request({ t: "ask", question: "what is open?" })).toMatchObject({ ok: false, error: "ask is a console command" });
  // and a message this hub does not know is answered, not left hanging (a newer CLI against an older hub)
  expect(await asKimi.request({ t: "from-the-future" })).toMatchObject({ ok: false });
  asKimi.close();
});

test("kill removes pid, status and token", async () => {
  const { stateDir, daemon, console_ } = await hub();
  console_.send({ t: "kill" });
  await daemon.stopped;
  expect(() => statSync(join(stateDir, "hub.pid"))).toThrow();
  expect(() => statSync(join(stateDir, "control-token"))).toThrow();
});


test("dashboard is lazy, console-only, closes with daemon and keeps the control origin ban", async () => {
  const { daemon, console_, stateDir } = await hub();
  expect((await console_.request({ t: "status" })).status.uiOrigin).toBeUndefined();
  const peer = await ControlClient.connect(stateDir, { role: "tools", peer: "claude" });
  expect(await peer.request({ t: "ui" })).toMatchObject({ ok: false });
  peer.close();
  expect((await console_.request({ t: "status" })).status.uiOrigin).toBeUndefined();
  const cli = Bun.spawn([process.execPath, join(ROOT, "src/cli/main.js"), "ui", "--no-open"], { cwd: ROOT, env: { ...process.env, AGENTHUB_STATE_DIR: stateDir }, stdout: "pipe", stderr: "pipe" });
  const link = (await new Response(cli.stdout).text()).trim();
  expect(await cli.exited).toBe(0);
  expect(new URL(link).hash).toMatch(/^#[a-f0-9]{64}$/);
  expect(link).not.toContain(daemon.token);
  const ui = await dashboardClient(console_);
  expect(new URL(link).origin).toBe(ui.origin);
  expect((await console_.request({ t: "status" })).status.uiOrigin).toBe(ui.origin);
  for (const origin of [ui.origin, "https://evil.example", "null", ""]) {
    expect((await fetch(`http://127.0.0.1:${daemon.port}/healthz`, { headers: { origin } })).status).toBe(403);
  }
  const shell = await (await fetch(ui.origin)).text();
  expect(shell).not.toContain(daemon.token);
  expect(JSON.stringify(await ui.post("snapshot"))).not.toContain(daemon.token);
  await daemon.stop();
  await expect(fetch(ui.origin)).rejects.toThrow();
});

test("dashboard snapshots, allow/deny approvals, task actions, pauses and restricted actions work end to end", async () => {
  const { console_, pushes, events, stateDir } = await hub({ permissionTimeoutMs: PENDING_APPROVAL_MS });
  const ui = await dashboardClient(console_);
  const claude = await ControlClient.connect(stateDir, { role: "peer", peer: "claude" });
  cleanup.push(() => claude.close());
  await console_.request({ t: "start", peer: "kimi" });
  expect((await ui.post("snapshot")).status.peers.kimi).toMatchObject({ state: "idle", queued: 0 });
  for (const option of ["yes", "no"]) {
    pushes.length = 0;
    expect(await ui.post("action", { action: "send", to: ["kimi"], body: "PERMISSION" })).toMatchObject({ ok: true });
    await until(() => pushes.some((p) => p.t === "permission"));
    const pending = (await ui.post("snapshot")).permissions[0];
    expect(pending.title).toBe("write file (payload not reported by the agent)");
    expect(await ui.post("action", { action: "permit", id: pending.id, option: "made-up" })).toMatchObject({ ok: false });
    expect(await ui.post("action", { action: "permit", id: pending.id, option })).toMatchObject({ ok: true });
    await until(() => events.some((e) => e.t === "envelope" && e.env.body.endsWith(`permission=${option}`)));
    expect(await ui.post("action", { action: "permit", id: pending.id, option })).toMatchObject({ ok: false });
    expect((await ui.post("snapshot")).permissions).toHaveLength(0);
  }
  expect(await ui.post("action", { action: "pause", peer: "kimi" })).toMatchObject({ ok: true });
  expect(await ui.post("action", { action: "send", body: "queued message", to: ["kimi"] })).toMatchObject({ ok: true });
  expect((await ui.post("snapshot")).status.peers.kimi).toMatchObject({ state: "paused", queued: 1 });
  expect(await ui.post("action", { action: "resume", peer: "kimi" })).toMatchObject({ ok: true });
  expect(await ui.post("action", { action: "propose", title: "Dashboard task", class: "implement" })).toMatchObject({ ok: true });
  expect(await ui.post("action", { action: "assign", id: 1, peer: "kimi" })).toMatchObject({ ok: true });
  expect((await ui.post("snapshot")).tasks[0]).toMatchObject({ title: "Dashboard task", owner: "kimi" });
  await console_.request({ t: "budget", set: { peer: "kimi", used: 0.25, resetsInMs: 30_000 } });
  expect((await ui.post("snapshot")).budget.kimi.windows[0].used).toBe(0.25);
  // Kimi is still answering the resumed message and its new task: let the hub go quiet before taking the cursor.
  let snap = await ui.post("snapshot");
  for (let i = 0; i < 40; i++) { // about 2 s, inside bun's 5 s test timeout: a hub that never goes quiet fails below
    await Bun.sleep(50);
    const again = await ui.post("snapshot");
    const kimi = again.status.peers.kimi;
    if (again.cursor === snap.cursor && kimi.state === "idle" && kimi.queued === 0) break;
    snap = again;
  }
  expect(snap.events.length).toBeGreaterThan(0);
  expect((await ui.post("snapshot", { after: snap.cursor })).events).toHaveLength(0);
  for (const action of ["task_show", "task", "ask", "kill", "start", "budget", "hub_remember", "shell"]) {
    expect(await ui.post("action", { action, id: 1, body: "bad" })).toMatchObject({ ok: false });
  }
});


test("dashboard hides local permission contents, refuses allow and can deny", async () => {
  const privateValue = "900101-1234567";
  const model = startFakeModelServer({ key: "k", script: (body) => body.messages.some((m) => m.role === "tool")
    ? { content: "write refused" }
    : { tool_calls: [toolCall("write", { path: "dashboard-denied-test.txt", content: privateValue })] } });
  cleanup.push(model.stop);
  process.env.OMNIROUTE_API_KEY = "k";
  cleanup.push(() => delete process.env.OMNIROUTE_API_KEY);
  // #1260: this case reads the approval again from a second session, so the request has to outlive two
  // snapshot round trips.
  const { console_, pushes } = await hub({ modelUrl: model.url, permissionTimeoutMs: PENDING_APPROVAL_MS });
  const ui = await dashboardClient(console_);
  await console_.request({ t: "start", peer: "local", args: { model: "vllm/test" } });
  await console_.request({ t: "send", to: ["local"], body: "write a file" });
  await until(() => pushes.some((p) => p.t === "permission"));
  expect(pushes.find((p) => p.t === "permission").title).toContain(privateValue);
  const snapshot = await ui.post("snapshot");
  expect(JSON.stringify(snapshot)).not.toContain(privateValue);
  const pending = snapshot.permissions[0];
  expect(pending.terminalOnly).toBe(true);
  expect(pending.options.map((o: any) => o.optionId)).toEqual(["deny"]);
  expect(await ui.post("action", { action: "permit", id: pending.id, option: "allow" })).toMatchObject({ ok: false });
  // #269: a settings session raises settings, never a tool approval: the same stub, the same refusal.
  const raised = await dashboardClient(console_, true);
  const raisedSnapshot = await raised.post("snapshot");
  expect(raisedSnapshot.settings.sessionUntil).toBeGreaterThan(Date.now());
  expect(JSON.stringify(raisedSnapshot)).not.toContain(privateValue);
  expect(raisedSnapshot.permissions[0].options.map((o: any) => o.optionId)).toEqual(["deny"]);
  expect(await raised.post("action", { action: "permit", id: pending.id, option: "allow" })).toMatchObject({ ok: false });
  expect(await ui.post("action", { action: "permit", id: pending.id, option: "deny" })).toMatchObject({ ok: true });
});

// issue #7: the daemon's side of completion checks.
test("completion checks: run where git vouches for the config, refused where it cannot, and none starts after the hub stops", async () => {
  const project = (git: boolean) => {
    const dir = mkdtempSync(join(tmpdir(), "agenthub-checks-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    if (git) Bun.spawnSync(["git", "-C", dir, "init", "-q"]);
    return dir;
  };
  const ops = (h: Awaited<ReturnType<typeof hub>>) => async (op: string, args: unknown) => (await h.console_.request({ t: "task", op, args })).text as string;

  const ran = await hub({ cwd: project(true), checks: { timeout_s: 600, implement: "echo checked", nonsense: "true" } });
  const op = ops(ran);
  await op("hub_task_propose", { title: "fix", class: "implement" });
  expect(await op("hub_task_done", { id: 1, summary: "fixed" })).toContain("its check is queued or running");
  let shown = "";
  for (let i = 0; i < 100 && !shown.includes("check passed"); i++) (shown = await op("task_show", { id: 1 })), await Bun.sleep(20);
  expect(shown).toContain("echo checked -> exit 0");
  expect(readFileSync(join(ran.stateDir, "hub.log"), "utf8")).toContain("checks ignored for nonsense: not a task class");

  // Outside a repository the loader keeps the default checks (issue #17) and the daemon logs why.
  const plain = project(false);
  mkdirSync(join(plain, ".agenthub"));
  writeFileSync(join(plain, ".agenthub", "config.json"), JSON.stringify({ checks: { implement: "echo checked" } }));
  const loaded = loadConfig(plain);
  const refused = await hub({ cwd: plain, checks: loaded.checks, ignored: loaded.ignored });
  expect(readFileSync(join(refused.stateDir, "hub.log"), "utf8")).toContain("checks in .agenthub/config.json ignored: git could not confirm that .agenthub/config.json is untracked; only a config file nobody committed may set it");
  await ops(refused)("hub_task_propose", { title: "fix", class: "implement" });
  expect(await ops(refused)("hub_task_done", { id: 1, summary: "fixed" })).not.toContain("check");

  const dir = project(true);
  const stopped = await hub({ cwd: dir, checks: { timeout_s: 600, implement: "echo $$ >> pids; sleep 30" } });
  const sop = ops(stopped);
  for (const id of [1, 2]) {
    await sop("hub_task_propose", { title: `fix ${id}`, class: "implement" });
    await sop("hub_task_done", { id, summary: "fixed" });
  }
  await until(() => existsSync(join(dir, "pids")), "the first check to start");
  await stopped.daemon.stop();
  await Bun.sleep(700); // past the drain window: the queued second check would have started by now
  const pids = readFileSync(join(dir, "pids"), "utf8").trim().split("\n");
  expect(pids).toHaveLength(1);
  expect(() => process.kill(Number(pids[0]), 0)).toThrow();
});

// issue #40: events.jsonl from a scripted hub reproduces the known counts and never carries a body.
test("telemetry: a scripted hub's events give the known counts, match the overlap counter, and hold no bodies", async () => {
  // Kimi's consumption is its wire log (#285 phase 2, protocol 1.5): one row of 50 counted tokens for the fake agent's session "s1".
  const kimiHome = mkdtempSync(join(tmpdir(), "agenthub-kimi-home-")); cleanup.push(() => rmSync(kimiHome, { recursive: true, force: true }));
  const sessionDir = join(kimiHome, "sessions", "wd_x_1", "session_s1"), wire = join(sessionDir, "agents", "main", "wire.jsonl");
  mkdirSync(join(wire, ".."), { recursive: true });
  writeFileSync(wire, `${JSON.stringify({ type: "metadata", protocol_version: "1.5", created_at: 1 })}\n${JSON.stringify({ type: "usage.record", agentId: "main", model: "kimi-code/k3", usage: { inputOther: 30, output: 20, inputCacheRead: 5000, inputCacheCreation: 0 }, usageScope: "turn", time: Date.now() + 60_000 })}\n`);
  writeFileSync(join(kimiHome, "session_index.jsonl"), `${JSON.stringify({ sessionId: "s1", sessionDir })}\n`);
  const { stateDir, daemon, console_ } = await hub({ kimiHome });
  const { client } = await fakeClaude(stateDir);
  await until(() => daemon.bus.peers.get("claude")?.state === "idle", "claude attach");
  expect((await console_.request({ t: "start", peer: "kimi" })).ok).toBe(true);
  const op = async (o: string, args: unknown) => (await console_.request({ t: "task", op: o, args })).text as string;
  await op("hub_task_propose", { title: "refactor the bus", class: "implement", owner: "kimi", refs: { paths: ["src/hub/bus.ts"] } });
  await op("hub_task_propose", { title: "retry backoff", class: "implement", owner: "claude", refs: { paths: ["src/hub/bus.ts"] } });
  await op("hub_task_propose", { title: "patient 900101-1234567 needs a follow-up", class: "implement" });
  await client.callTool({ name: "hub_send", arguments: { text: "secret-body-text run the tests" } });
  const file = join(stateDir, "events.jsonl");
  await until(() => readEvents(file).some((e) => e.type === "turn_end" && e.peer === "kimi"), "a kimi turn");
  const events = readEvents(file);
  const r = summarize(events);
  expect(r.overlaps).toEqual({ warnings: 1, pairs: 1 });
  expect(r.tasks.proposed).toBe(3);
  const kimiTurns = r.peers.kimi!.turns;
  if (kimiTurns === null) throw new Error("the observed completed Kimi turn must have a known count");
  expect(kimiTurns).toBeGreaterThanOrEqual(1);
  expect(r.peers.kimi!.tokens).toBe(50); // the wire row's input + cache writes + output; its cache reads and the fake's usage_update add nothing
  expect(r.messages.total).toBeGreaterThanOrEqual(1);
  // The same notice the human sees, counted by scripts/overlaps.ts from hub.log.
  expect(parseOverlaps(readFileSync(join(stateDir, "hub.log"), "utf8")).length).toBe(r.overlaps.warnings);
  const raw = readFileSync(file, "utf8");
  expect(raw).not.toContain("secret-body-text");
  expect(raw).not.toContain("900101-1234567");
  expect(events.every((e) => !("body" in e))).toBe(true);
});

// Review of #46: a pause shows a busy peer as paused, but the work goes on, so it is one turn.
test("telemetry: pausing a busy peer does not split its turn, and sizes are UTF-8 bytes", async () => {
  const { stateDir, daemon, console_ } = await hub();
  let finish!: () => void;
  class Slow extends BasePeer {
    async start() { this.setState("idle"); }
    async deliver() {
      this.setState("busy");
      finish = () => this.setState("idle");
    }
    async stop() { this.setState("offline"); }
  }
  const slow = new Slow("slow");
  daemon.bus.add(slow);
  await slow.start();
  expect((await console_.request({ t: "send", body: "héllo 안녕", to: ["slow"] })).ok).toBe(true);
  await until(() => slow.state === "busy", "the slow turn");
  daemon.bus.pause("slow");
  daemon.bus.resume("slow");
  finish();
  // and a turn that finishes while its peer is paused (what a budget pause does) ends then
  const file0 = join(stateDir, "events.jsonl");
  await until(() => readEvents(file0).some((e) => e.type === "turn_end" && e.peer === "slow"), "the first turn's end");
  expect((await console_.request({ t: "send", body: "again", to: ["slow"] })).ok).toBe(true);
  await until(() => slow.state === "busy", "the second turn");
  daemon.bus.pause("slow");
  finish();
  await until(() => readEvents(file0).filter((e) => e.type === "turn_end" && e.peer === "slow").length === 2, "the paused turn's end");
  daemon.bus.resume("slow");
  const events = readEvents(file0);
  expect(events.filter((e) => e.type === "turn_start" && e.peer === "slow")).toHaveLength(2);
  expect(events.filter((e) => e.type === "state" && e.peer === "slow").map((e) => (e as { state: string }).state)).toContain("paused");
  const sent = events.find((e) => e.type === "envelope" && e.from === "user" && e.to?.includes("slow")) as { bytes: number };
  expect(sent.bytes).toBe(Buffer.byteLength("héllo 안녕"));
});

// issue #33: a turn's files are known from snapshots, not from tool events, so a shell-made change counts too.
test("snapshots: a turn records what it changed, and ahub undo restores it unless the file changed since", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "agenthub-snaprepo-")));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...a: string[]) => Bun.spawnSync(["git", "-C", dir, "-c", "user.name=t", "-c", "user.email=t@localhost", ...a]);
  git("init", "-q");
  writeFileSync(join(dir, "a.txt"), "one\n");
  git("add", "-A");
  git("commit", "-qm", "base");
  const { stateDir, daemon, console_ } = await hub({ cwd: dir, snapshots: { enabled: true, keep: 20 } });
  class Editor extends BasePeer {
    async start() { this.setState("idle"); }
    async deliver() {
      this.setState("busy");
      writeFileSync(join(dir, "a.txt"), "edited\n"); // what a shell command does: no tool event says so
      writeFileSync(join(dir, "made.txt"), "new\n");
      setTimeout(() => this.setState("idle"), 5);
    }
    async stop() { this.setState("offline"); }
  }
  const editor = new Editor("editor");
  daemon.bus.add(editor);
  await editor.start();
  expect((await console_.request({ t: "send", body: "edit please", to: ["editor"] })).ok).toBe(true);
  const file = join(stateDir, "events.jsonl");
  await until(() => readEvents(file).some((e) => e.type === "turn_end" && e.peer === "editor"), "the editor's turn");
  const ended = readEvents(file).find((e) => e.type === "turn_end" && e.peer === "editor") as { files?: number; snapshotMs?: number; turn: string };
  expect(ended.files).toBe(2);
  expect(ended.snapshotMs).toBeGreaterThanOrEqual(0);

  // Async: the hub runs in this process, and a blocking spawn would keep it from answering the CLI.
  const cli = async (...a: string[]) => {
    const p = Bun.spawn([process.execPath, join(ROOT, "src/cli/main.js"), ...a], { cwd: dir, env: { ...process.env, AGENTHUB_STATE_DIR: stateDir, COLUMNS: "80" }, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { code, out, err };
  };
  const listed = await cli("turns", "editor");
  expect(listed.code, listed.err).toBe(0);
  expect(listed.out).toContain("2 files: a.txt, made.txt");
  const row = listed.out.split("\n").find(line => line.trimStart().startsWith("editor#"));
  expect(row).toBeDefined();
  const turn = row!.trim().split(/\s+/)[0]!; // the human table at 80 columns supplies the exact undo argument
  expect(typeof turn).toBe("string");
  expect(turn).toBe(ended.turn);
  expect((await cli("undo", turn)).out).toContain("add --yes"); // a dry run by default
  expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("edited\n");
  writeFileSync(join(dir, "a.txt"), "somebody else's work\n");
  const refused = await cli("undo", turn, "--yes");
  expect(refused.code).toBe(1);
  expect(refused.err).toContain("a.txt");
  expect(existsSync(join(dir, "made.txt"))).toBe(true); // nothing was touched
  writeFileSync(join(dir, "a.txt"), "edited\n");
  const noContext = await cli("undo", turn, "--yes", "--context"); // the conversation half goes first, so a refusal leaves the files
  expect(noContext.code).toBe(1);
  expect(noContext.err).toContain("no Codex conversation turn");
  expect(existsSync(join(dir, "made.txt"))).toBe(true);
  const undone = await cli("undo", turn, "--yes");
  expect(undone.code).toBe(0);
  expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("one\n");
  expect(existsSync(join(dir, "made.txt"))).toBe(false);
  expect(git("status", "--porcelain").stdout.toString()).toBe(""); // back to the committed state, index untouched
});

// Review of #47 (F9): the daemon side of `ahub undo --context`, with Codex on the fake app-server.
test("snapshots: a Codex turn records its native id, and turn_revert reverts the thread while holding Codex's deliveries", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "agenthub-revert-")));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  Bun.spawnSync(["git", "init", "-q"], { cwd: dir });
  const record = join(dir, "..", `${dir.split("/").at(-1)}-reverts.jsonl`);
  cleanup.push(() => rmSync(record, { force: true }));
  const bin = join(dir, "..", `${dir.split("/").at(-1)}-codex.sh`);
  writeFileSync(bin, `#!/bin/sh\nexec bun ${join(ROOT, "test/fakes/codex-bin.ts")} --record ${record} "$@"\n`, { mode: 0o755 });
  cleanup.push(() => rmSync(bin, { force: true }));
  const freePort = () => { const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() }); const p = s.port as number; s.stop(true); return p; };
  const [appPort, proxyPort] = [freePort(), freePort()];
  const { stateDir, daemon, console_ } = await hub({ cwd: dir, snapshots: { enabled: true, keep: 20 }, codex_bin: bin, codexAppPort: appPort, codexProxyPort: proxyPort });
  expect(await console_.request({ t: "start", peer: "codex" })).toMatchObject({ ok: true });
  const tui = new WebSocket(`ws://127.0.0.1:${proxyPort}`);
  cleanup.push(() => tui.close());
  await new Promise((r) => (tui.onopen = r));
  tui.send(JSON.stringify({ id: 1, method: "initialize", params: { clientInfo: { name: "fake-tui" } } }));
  tui.send(JSON.stringify({ id: 2, method: "thread/start", params: {} }));
  await until(() => daemon.bus.stateOf("codex") === "idle", "codex thread");
  expect((await console_.request({ t: "send", body: "do it", to: ["codex"] })).ok).toBe(true);
  const file = join(stateDir, "events.jsonl");
  await until(() => readEvents(file).some((e) => e.type === "turn_end" && e.peer === "codex"), "the codex turn");
  await until(() => daemon.bus.stateOf("codex") === "idle" && daemon.bus.queued("codex") === 0, "a quiet codex");
  const records = new Turns(join(stateDir, "hub.db"), true);
  const latest = records.latest("codex")!;
  records.close();
  expect(latest.native).toMatch(/^turn\d+$/);
  const turn = latest.id;
  const states: string[] = [];
  const off = daemon.bus.tap((e) => void (e.t === "state" && e.peer === "codex" && states.push(e.state)));
  const reverted = await console_.request({ t: "task", op: "turn_revert", args: { turn } });
  off();
  expect(reverted).toMatchObject({ ok: true, text: `Codex's conversation no longer holds turn ${turn}` });
  expect(readFileSync(record, "utf8").trim().split("\n").map((l) => JSON.parse(l))).toEqual([{ threadId: "th1", beforeTurnId: latest.native }]);
  expect(states).toEqual(["paused", "idle"]); // held during the revert, released after
  expect(readFileSync(join(stateDir, "hub.log"), "utf8")).toContain(`turn_revert ${turn}: Codex conversation reverted to before ${latest.native}`);
});

// Review of #47 (R3): a peer with a PII task open, accepted or not, is not snapshotted; its turn is recorded without trees.
test("snapshots: a turn of a peer holding an unaccepted PII task is recorded without snapshots", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "agenthub-piisnap-")));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  Bun.spawnSync(["git", "init", "-q"], { cwd: dir });
  const { stateDir, daemon, console_ } = await hub({ cwd: dir, snapshots: { enabled: true, keep: 20 } });
  class Worker extends BasePeer {
    async start() { this.setState("idle"); }
    async deliver() {
      this.setState("busy");
      writeFileSync(join(dir, "record.txt"), "900101-1234567\n");
      setTimeout(() => this.setState("idle"), 5);
    }
    async stop() { this.setState("offline"); }
  }
  const local = new Worker("local");
  daemon.bus.add(local);
  await local.start();
  expect((await console_.request({ t: "task", op: "hub_task_propose", args: { title: "fix the entry for 900101-1234567", class: "implement" } })).text).toContain("owner local");
  const file = join(stateDir, "events.jsonl");
  await until(() => readEvents(file).some((e) => e.type === "turn_end" && e.peer === "local"), "the PII offer's turn");
  const ended = readEvents(file).find((e) => e.type === "turn_end" && e.peer === "local") as { files?: number };
  expect(ended.files).toBeUndefined();
  const records = new Turns(join(stateDir, "hub.db"), true);
  expect(records.latest("local")).toMatchObject({ start_tree: null, end_tree: null, changed: [] });
  records.close();
});

// Review of #48 (H1): a PII turn cannot carry the worker's words onto an ordinary task (plan, summary, review note).
test("during a PII turn the local worker cannot accept with a plan, finish or review an ordinary task", async () => {
  const model = startFakeModelServer({
    key: "k",
    script: (body) => {
      const text = JSON.stringify(body.messages);
      const tools = body.messages.filter((m) => m.role === "tool");
      if (!text.includes("900101")) return { content: "noted" }; // the ordinary offer: no tools
      if (tools.length === 0) return { tool_calls: [toolCall("hub_task_accept", { id: 1, plan: { signatures: ["callBack(patientId)"] } }), toolCall("hub_task_done", { id: 1, summary: "called the patient back" }), toolCall("hub_review", { id: 1, verdict: "approved", note: "fine" })] };
      return { content: `tools said: ${tools.map((t) => t.content).join(" | ")}` };
    },
  });
  cleanup.push(model.stop);
  process.env.OMNIROUTE_API_KEY = "k";
  cleanup.push(() => delete process.env.OMNIROUTE_API_KEY);
  const { console_ } = await hub({ modelUrl: model.url, cwd: tempGitProject(), wipLimits: { local: 4 } });
  await console_.request({ t: "start", peer: "local", args: { model: "vllm/x" } });
  const op = async (o: string, args: unknown) => console_.request({ t: "task", op: o, args });
  expect((await op("hub_task_propose", { title: "ordinary cleanup", class: "implement", owner: "local" })).text).toContain("task #1");
  await until(() => model.requests.length >= 1, "the ordinary turn");
  expect((await op("hub_task_propose", { title: "fix the entry for 900101-1234567", class: "implement" })).text).toContain("task #2");
  await until(() => model.requests.some((r) => r.body.messages.some((m: { role: string }) => m.role === "tool")), "the PII turn's tools");
  // the turn's answer, with the tools' refusals, is filed on the PII task after the last request
  let answer = "";
  for (let i = 0; i < 300 && !answer.includes("hub_review on task #1"); i++) {
    answer = (await op("task_show", { id: 2 })).text;
    if (!answer.includes("hub_review on task #1")) await Bun.sleep(10);
  }
  const shown = JSON.parse((await op("task_show", { id: 1 })).text);
  expect(shown.plan).toEqual({});
  expect(shown.state).toBe("proposed");
  for (const name of ["hub_task_accept", "hub_task_done", "hub_review"]) expect(answer).toContain(`${name} on task #1 is not available while working on a PII task`);
});

// issue #32: in the shared tree, a turn that changes a file another owner's open task changed warns both owners.
test("conflicts: a turn changing another owner's file warns both, once; a file one agent touched warns nobody", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "agenthub-conflict-")));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...a: string[]) => Bun.spawnSync(["git", "-C", dir, "-c", "user.name=t", "-c", "user.email=t@localhost", ...a]);
  git("init", "-q");
  writeFileSync(join(dir, "shared.txt"), "base\n");
  git("add", "-A");
  git("commit", "-qm", "base");
  const { stateDir, daemon, console_ } = await hub({ cwd: dir, snapshots: { enabled: true, keep: 20 } });
  const pii = join(dir, "900101-1234567.txt"); // a file name that matches a PII pattern: a conflict on it is never named
  // A scripted agent: each delivery is a turn, and `work` (once) is what the turn does to the tree.
  class Scripted extends BasePeer {
    got: string[] = [];
    work: (() => void) | undefined;
    async start() { this.setState("idle"); }
    async deliver(envs: { body: string }[]) {
      this.setState("busy");
      this.got.push(...envs.map((e) => e.body));
      const w = this.work;
      this.work = undefined;
      w?.();
      setTimeout(() => this.setState("idle"), 5);
    }
    async stop() { this.setState("offline"); }
  }
  const kimi = new Scripted("kimi");
  const codex = new Scripted("codex");
  for (const p of [kimi, codex]) {
    daemon.bus.add(p);
    await p.start();
  }
  const op = async (o: string, args: unknown) => console_.request({ t: "task", op: o, args });
  await op("hub_task_propose", { title: "refactor", class: "implement", owner: "kimi" });
  await op("hub_task_propose", { title: "retry", class: "implement", owner: "codex" });
  await until(() => kimi.got.length === 1 && codex.got.length === 1 && kimi.state === "idle" && codex.state === "idle", "the offers");
  await op("hub_task_accept", { id: 1 });
  await op("hub_task_accept", { id: 2 });
  const file = join(stateDir, "events.jsonl");
  const turnsOf = (peer: string) => readEvents(file).filter((e) => e.type === "turn_end" && e.peer === peer).length;

  kimi.work = () => (writeFileSync(join(dir, "shared.txt"), "kimi\n"), writeFileSync(pii, "kimi\n"));
  await console_.request({ t: "send", body: "go", to: ["kimi"] });
  await until(() => turnsOf("kimi") === 2 && kimi.state === "idle", "kimi's edit");
  codex.work = () => (writeFileSync(join(dir, "shared.txt"), "codex\n"), writeFileSync(pii, "codex\n"), writeFileSync(join(dir, "own.txt"), "codex only\n"));
  await console_.request({ t: "send", body: "go", to: ["codex"] });
  await until(() => readEvents(file).some((e) => e.type === "conflict"), "the conflict");
  const conflict = readEvents(file).find((e) => e.type === "conflict");
  expect(conflict).toMatchObject({ peer: "codex", task: 2, other: 1, owner: "kimi", paths: ["shared.txt"], concurrent: false });
  await until(() => codex.got.some((b) => b.includes("Your last turn (task #2) changed shared.txt")) && kimi.got.some((b) => b.includes("codex's last turn (task #2) changed shared.txt, 1 file(s) whose names are withheld (they match a PII pattern), which your open task #1 changed before it")), "both notices");
  expect(readFileSync(join(stateDir, "hub.log"), "utf8")).toContain("conflict: codex (task #2) changed shared.txt, 1 file(s) whose names are withheld (they match a PII pattern), which #1 (owner kimi) changed before");
  expect(codex.got.some((b) => b.includes("which kimi's open task (#1 refactor) changed before it"))).toBe(true);
  const said = [readFileSync(join(stateDir, "hub.log"), "utf8"), JSON.stringify(readEvents(file).filter((e) => e.type === "conflict")), ...kimi.got, ...codex.got].join("\n");
  expect(said).not.toContain("900101");

  // The same file again: already told. A file only codex touched: nothing.
  await until(() => kimi.state === "idle" && codex.state === "idle", "quiet peers");
  codex.work = () => (writeFileSync(join(dir, "shared.txt"), "codex again\n"), writeFileSync(join(dir, "own.txt"), "still codex\n"));
  const before = turnsOf("codex");
  await console_.request({ t: "send", body: "again", to: ["codex"] });
  await until(() => turnsOf("codex") === before + 1, "codex's second edit");
  expect(readEvents(file).filter((e) => e.type === "conflict")).toHaveLength(1);
});

// issue #106: a conflict notice for a task closed before it reaches its owner is dropped, never delivered as a turn.
// The #106 ablation switch (issue #110) turns the drop off and nothing else: the same notice is delivered as before.
for (const staleOff of [false, true]) test(staleOff ? "conflicts: with experiments.stale_notices deliver, the same notice reaches the owner whose task closed" : "conflicts: the notice for an owner whose task closed before delivery is dropped and recorded as stale", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "agenthub-staleconflict-")));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...a: string[]) => Bun.spawnSync(["git", "-C", dir, "-c", "user.name=t", "-c", "user.email=t@localhost", "-c", "commit.gpgsign=false", ...a]);
  git("init", "-q");
  writeFileSync(join(dir, "shared.txt"), "base\n");
  git("add", "-A");
  git("commit", "-qm", "base");
  const { stateDir, daemon, console_ } = await hub({ cwd: dir, snapshots: { enabled: true, keep: 20 }, ...(staleOff ? { experiments: { stale_notices: "deliver" as const } } : {}) });
  class Scripted extends BasePeer {
    got: string[] = [];
    work: (() => void) | undefined;
    hold = false;
    async start() { this.setState("idle"); }
    async deliver(envs: { body: string }[]) {
      this.setState("busy");
      this.got.push(...envs.map((e) => e.body));
      const w = this.work;
      this.work = undefined;
      w?.();
      setTimeout(() => { if (!this.hold) this.setState("idle"); }, 5);
    }
    release() { this.hold = false; this.setState("idle"); }
    async stop() { this.setState("offline"); }
  }
  const kimi = new Scripted("kimi");
  const codex = new Scripted("codex");
  for (const p of [kimi, codex]) {
    daemon.bus.add(p);
    await p.start();
  }
  const op = async (o: string, args: unknown) => console_.request({ t: "task", op: o, args });
  await op("hub_task_propose", { title: "refactor", class: "implement", owner: "kimi" });
  await op("hub_task_propose", { title: "retry", class: "implement", owner: "codex" });
  await until(() => kimi.got.length === 1 && codex.got.length === 1 && kimi.state === "idle" && codex.state === "idle", "the offers");
  await op("hub_task_accept", { id: 1 });
  await op("hub_task_accept", { id: 2 });
  const file = join(stateDir, "events.jsonl");
  const turnsOf = (peer: string) => readEvents(file).filter((e) => e.type === "turn_end" && e.peer === peer).length;
  kimi.work = () => writeFileSync(join(dir, "shared.txt"), "kimi\n");
  await console_.request({ t: "send", body: "go", to: ["kimi"] });
  await until(() => turnsOf("kimi") === 2 && kimi.state === "idle", "kimi's edit");
  // kimi's next turn stays open, so the notice that codex's edit causes waits in kimi's queue.
  kimi.hold = true;
  await console_.request({ t: "send", body: "keep working", to: ["kimi"] });
  await until(() => kimi.state === "busy" && kimi.got.length === 3, "kimi's open turn");
  codex.work = () => writeFileSync(join(dir, "shared.txt"), "codex\n");
  await console_.request({ t: "send", body: "go", to: ["codex"] });
  await until(() => readEvents(file).some((e) => e.type === "conflict") && daemon.bus.queued("kimi") > 0, "the conflict and kimi's queued notice");
  // kimi's task closes before kimi hears about the conflict. In review it would still be open for a conflict (#91).
  expect((await op("task_assign", { id: 1, peer: "codex", role: "reviewer" })).ok).toBe(true);
  await op("hub_task_done", { id: 1 });
  const done = JSON.parse((await op("task_show", { id: 1 })).text);
  expect(done.state).toBe("in_review");
  expect(daemon.bus.queued("kimi")).toBeGreaterThan(0);
  await op("hub_review", { id: 1, verdict: "approved" });
  kimi.release();
  if (staleOff) {
    await until(() => kimi.got.some((b) => b.includes("codex's last turn") || b.includes("Concurrent edit")), "the notice, delivered");
    expect(readEvents(file).some((e) => e.type === "stale")).toBe(false);
    expect(readFileSync(join(stateDir, "hub.log"), "utf8")).toContain("experiment: stale notices are delivered as before 0.12.4");
    return;
  }
  await until(() => readEvents(file).some((e) => e.type === "stale"), "the dropped notice");
  // The turn-end notice, and the concurrent-edit one when the two turns overlapped: each was only about kimi's #1.
  const stale = readEvents(file).filter((e) => e.type === "stale");
  expect(stale.length).toBeGreaterThan(0);
  for (const e of stale) expect(e).toMatchObject({ peer: "kimi", task: "1", from: "hub" });
  expect(kimi.got.some((b) => b.includes("codex's last turn") || b.includes("Concurrent edit"))).toBe(false);
  expect(readFileSync(join(stateDir, "hub.log"), "utf8")).toContain("stale: task #1 is no longer open for kimi");
});

// Review of #49 (F1): another peer's edit made during a long turn is not stored as this peer's touch.
test("conflicts: a long turn spanning another peer's edit does not make that peer's later edit a conflict", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "agenthub-overlapturn-")));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...a: string[]) => Bun.spawnSync(["git", "-C", dir, "-c", "user.name=t", "-c", "user.email=t@localhost", "-c", "commit.gpgsign=false", ...a]);
  git("init", "-q");
  writeFileSync(join(dir, "codex.txt"), "base\n");
  git("add", "-A");
  git("commit", "-qm", "base");
  const { stateDir, daemon, console_ } = await hub({ cwd: dir, snapshots: { enabled: true, keep: 20 } });
  class Scripted extends BasePeer {
    hold = false;
    work: (() => void) | undefined;
    finish: (() => void) | undefined;
    async start() { this.setState("idle"); }
    async deliver() {
      this.setState("busy");
      const w = this.work;
      this.work = undefined;
      w?.();
      if (this.hold) this.finish = () => this.setState("idle");
      else setTimeout(() => this.setState("idle"), 5);
    }
    async stop() { this.setState("offline"); }
  }
  const kimi = new Scripted("kimi");
  const codex = new Scripted("codex");
  for (const p of [kimi, codex]) {
    daemon.bus.add(p);
    await p.start();
  }
  const op = async (o: string, args: unknown) => console_.request({ t: "task", op: o, args });
  await op("hub_task_propose", { title: "refactor", class: "implement", owner: "kimi" });
  await op("hub_task_propose", { title: "retry", class: "implement", owner: "codex" });
  await until(() => kimi.state === "idle" && codex.state === "idle" && daemon.bus.queued("kimi") === 0 && daemon.bus.queued("codex") === 0, "the offers");
  await op("hub_task_accept", { id: 1 });
  await op("hub_task_accept", { id: 2 });
  const file = join(stateDir, "events.jsonl");
  const ends = (peer: string) => readEvents(file).filter((e) => e.type === "turn_end" && e.peer === peer).length;
  // kimi starts a long turn and writes nothing; codex edits codex.txt and ends while kimi still works
  kimi.hold = true;
  await console_.request({ t: "send", body: "long", to: ["kimi"] });
  await until(() => kimi.state === "busy", "kimi's long turn");
  const codexBefore = ends("codex");
  codex.work = () => writeFileSync(join(dir, "codex.txt"), "codex\n");
  await console_.request({ t: "send", body: "edit", to: ["codex"] });
  await until(() => ends("codex") === codexBefore + 1, "codex's edit");
  const kimiBefore = ends("kimi");
  kimi.hold = false;
  kimi.finish!();
  await until(() => ends("kimi") === kimiBefore + 1, "kimi's end");
  await until(() => kimi.state === "idle" && codex.state === "idle" && daemon.bus.queued("kimi") === 0 && daemon.bus.queued("codex") === 0, "quiet peers");
  // codex edits its own file again, alone: only codex ever touched it, so nobody is told of a conflict
  const before = ends("codex");
  codex.work = () => writeFileSync(join(dir, "codex.txt"), "codex again\n");
  await console_.request({ t: "send", body: "again", to: ["codex"] });
  await until(() => ends("codex") === before + 1, "codex's second edit");
  expect(readEvents(file).filter((e) => e.type === "conflict" && e.peer === "codex")).toEqual([]);
  // and the turn_end of each turn comes before the next turn of that peer starts
  const seq = readEvents(file).filter((e) => (e.type === "turn_start" || e.type === "turn_end") && e.peer === "kimi").map((e) => e.type);
  for (let i = 1; i < seq.length; i++) expect(seq[i]).not.toBe(seq[i - 1]);
});

// issue #34: the ready queue as agents and the console see it.
test("backlog tools hide staged rows and refuse peer promotion while console can pull (#263)", async () => {
  const { stateDir, console_ } = await hub({ roles: { claude: ["conductor"] } });
  const tools = await ControlClient.connect(stateDir, { role: "tools", peer: "claude" });
  cleanup.push(() => tools.close());
  const op = (client: ControlClient, name: string, args: unknown = {}) => client.request({ t: "task", op: name, args });
  expect(await op(tools, "hub_task_propose", { title: "future marker 263", class: "implement", owner: "claude", backlog: true })).toMatchObject({ ok: true, text: "task #1: backlog, owner none, reviewer none" });
  for (const args of [{}, { state: "backlog" }, { ready: true }]) {
    const reply = await op(tools, "hub_task_list", args);
    expect(reply.ok).toBe(true); expect(JSON.parse(reply.text)).toEqual({ tasks: [], total: 0 });
  }
  for (const name of ["task_show", "hub_task_show", "route_explain", "backlog_pull", "backlog_return", "hub_task_assign", "hub_task_escalate"]) {
    const reply = await op(tools, name, { id: 1, peer: "claude" });
    expect(reply.ok).toBe(false); expect(reply.error).not.toContain("future marker 263");
  }
  expect(JSON.parse((await op(console_, "hub_task_list", { state: "backlog" })).text)).toEqual([expect.objectContaining({ id: 1, state: "backlog", owner: null, reserved: "claude" })]);
  expect(await op(console_, "backlog_pull", { id: 1 })).toMatchObject({ ok: true });
  expect(JSON.parse((await op(console_, "task_show", { id: 1 })).text).state).toBe("proposed");
});

test("hub_task_list ready: proposed tasks with nothing left to wait for", async () => {
  const { console_ } = await hub();
  const op = async (o: string, args: unknown) => console_.request({ t: "task", op: o, args });
  await op("hub_task_propose", { title: "first", class: "implement" });
  await op("hub_task_propose", { title: "second", class: "implement", after: [1] });
  const ready = JSON.parse((await op("hub_task_list", { ready: true })).text) as { id: number }[];
  expect(ready.map((t) => t.id)).toEqual([1]);
  const all = JSON.parse((await op("hub_task_list", {})).text) as { id: number; deps: number[] }[];
  expect(all.find((t) => t.id === 2)!.deps).toEqual([1]);
});

// issue #38: an agent's hub_send is refused at once over the limit; the console user is never limited.
test("limits: a hub_send burst is refused with the retry time, a repeat is dropped, the console is not limited", async () => {
  const { stateDir, daemon, console_ } = await hub({ limits: { sender_per_min: 2, pair_per_min: 0, important_per_hour: 0, repeat_window_s: 60 } });
  const { client } = await fakeClaude(stateDir);
  await until(() => daemon.bus.peers.get("claude")?.state === "idle", "claude attach");
  const send = async (text: string) => ((await client.callTool({ name: "hub_send", arguments: { text } })) as { content: { text: string }[] }).content[0]!.text;
  expect(await send("one")).not.toContain("not sent");
  expect(await send("one")).toMatch(/^not sent: the same message went to everyone \d+ s ago$/);
  expect(await send("two")).not.toContain("not sent");
  expect(await send("three")).toMatch(/^not sent: rate limited: too many messages from claude; retry after \d+ s$/);
  expect(await send("[FYI] still recorded")).toContain("recorded only"); // costs nobody a turn: never limited
  for (let i = 0; i < 5; i++) expect((await console_.request({ t: "send", body: `[FYI] console ${i}` })).ok).toBe(true);
  expect(readFileSync(join(stateDir, "hub.log"), "utf8")).toContain("limits: claude: rate limited");
});

test("limits: a value that is not a number falls back to the project default, with a line in hub.log", async () => {
  const { stateDir } = await hub({ limits: { ...DEFAULT_CONFIG.limits, sender_per_min: "12/min" as unknown as number } });
  expect(readFileSync(join(stateDir, "hub.log"), "utf8")).toContain('limits.sender_per_min: "12/min" is not a number of 0 or more; using 12');
});

// issue #39: per-peer hub-tool capabilities, enforced by the daemon, and a permission only the console can answer.
test("capabilities: a peer without one is refused that tool and told why; unlisted peers keep everything", async () => {
  const { stateDir, daemon } = await hub({ capabilities: { claude: ["propose"] } });
  const { client } = await fakeClaude(stateDir);
  await until(() => daemon.bus.peers.get("claude")?.state === "idle", "claude attach");
  const call = async (name: string, args: Record<string, unknown>) => ((await client.callTool({ name, arguments: args })) as { content: { text: string }[] }).content[0]!.text;
  expect(await call("hub_task_propose", { title: "mine", class: "implement", owner: "claude" })).toContain("task #1");
  expect(await call("hub_task_propose", { title: "theirs", class: "implement", owner: "kimi" })).toContain('claude may not hand tasks to other peers (no "assign" in capabilities.claude');
  expect(await call("hub_memory_search", { query: "memory" })).toContain('no "memory_read"');
  expect(await call("hub_memory_show", { ids: ["abcdef"] })).toContain('no "memory_read"');
  expect(await call("hub_memory_graph", { starts: ["path:src/a.ts"] })).toContain('no "memory_read"');
  expect(await call("hub_memory_correct", { id: "abcdef12", text: "corrected", reason: "fixture" })).toContain('no "memory_correct"');
  const beforeOversized = readFileSync(join(stateDir, "hub.log"), "utf8");
  expect(await call("hub_memory_search", { query: "가".repeat(67) })).toContain("memory read unavailable");
  expect(readFileSync(join(stateDir, "hub.log"), "utf8")).toBe(beforeOversized);
  expect(await call("hub_memory_correct", { id: "abcdef12", text: "가".repeat(1334), reason: "fixture" })).toContain("memory read unavailable");
  expect(readFileSync(join(stateDir, "hub.log"), "utf8")).toBe(beforeOversized);
  expect(await call("hub_remember", { text: "a finding" })).toContain('claude may not save notes to shared memory (no "remember"');
  expect(await call("hub_send", { text: "[IMPORTANT] now" })).toContain('claude may not send important messages (no "important" in capabilities.claude): send it without [IMPORTANT]');
  expect(await call("hub_send", { text: "[FYI] later" })).toContain("recorded only");
});

test("capabilities: a listed peer whose value is not a list gets none, and hub.log says so", async () => {
  const { stateDir, daemon } = await hub({ capabilities: { claude: "propose", "0": ["local"], codex: ["propse"] } as unknown as Record<string, string[]> });
  const { client } = await fakeClaude(stateDir);
  await until(() => daemon.bus.peers.get("claude")?.state === "idle", "claude attach");
  const text = ((await client.callTool({ name: "hub_task_propose", arguments: { title: "mine", class: "implement", owner: "claude" } })) as { content: { text: string }[] }).content[0]!.text;
  expect(text).toContain('claude may not propose tasks (no "propose" in capabilities.claude');
  const log = readFileSync(join(stateDir, "hub.log"), "utf8");
  expect(log).toContain("capabilities.claude is not a list: claude gets no capabilities");
  expect(log).toContain("capabilities.0 is not a peer id; ignored"); // a list where an object belongs
  expect(log).toContain('capabilities.codex: "propse" is not a capability');
  expect(log).toContain("capabilities: claude may not propose tasks (hub_task_propose)"); // the refusal itself is on record
});

// issue #70: model-written owners and ids are settled before anything reaches the board.
test("hub_task_propose: an owner that is not a peer id is refused and creates no task; null and empty mean none", async () => {
  const { stateDir, daemon } = await hub({ capabilities: { claude: ["propose"] } });
  const { client } = await fakeClaude(stateDir);
  await until(() => daemon.bus.peers.get("claude")?.state === "idle", "claude attach");
  const call = async (name: string, args: Record<string, unknown>) => ((await client.callTool({ name, arguments: args })) as { content: { text: string }[] }).content[0]!.text;
  expect(await call("hub_task_propose", { title: "x", class: "implement", owner: ["codex"] })).toContain('owner must be a peer id, not ["codex"]');
  expect(JSON.parse(await call("hub_task_list", {})).tasks).toHaveLength(0); // nothing reached the board
  expect(await call("hub_task_propose", { title: "y", class: "implement", owner: " kimi " })).toContain('claude may not hand tasks to other peers'); // checked on the trimmed owner
  expect(await call("hub_task_propose", { title: "z", class: "implement", owner: null })).toMatch(/^task #1: proposed/);
  expect(await call("hub_task_propose", { title: "w", class: "implement", owner: "" })).toMatch(/^task #2: proposed/);
  expect(await call("hub_task_accept", { id: [1] })).toContain("id must be a task number, not [1]");
  expect(await call("hub_task_propose", { title: "v", class: "implement", owner: "Claude" })).toMatch(/owner claude/); // peer ids are lowercase
});

test("approval registration and settlement refresh token-free attention immediately (#280)", async () => {
  const { stateDir, console_, pushes } = await hub({ permissionTimeoutMs: 30_000 });
  await console_.request({ t: "start", peer: "kimi" });
  await console_.request({ t: "send", body: "PERMISSION", to: ["kimi"] });
  await until(() => pushes.some((p) => p.t === "permission"), "approval registered");
  const ask = pushes.find((p) => p.t === "permission");
  const read = () => JSON.parse(readFileSync(join(stateDir, "status.json"), "utf8")).needs;
  expect(read()).toMatchObject({ act: 1, state: "waiting", first: { kind: "approval", id: ask.id } });
  console_.send({ t: "permit", id: ask.id, option: "yes" });
  await until(() => pushes.some((p) => p.t === "permission_closed" && p.id === ask.id), "approval settled");
  expect(read().act).toBe(0);
  expect(read().first?.kind).not.toBe("approval");
});

test("a peer can never answer a permission request: not over the control link, not by message", async () => {
  // The console answers after a peer connects and two tool calls run: a loaded runner takes longer than the rig's 200 ms
  // permission timeout for that (macOS CI once cancelled the request), so this test gets a window of its own (#115).
  const { stateDir, console_, pushes, events } = await hub({ permissionTimeoutMs: 30_000 });
  await console_.request({ t: "start", peer: "kimi" });
  const { client } = await fakeClaude(stateDir);
  const replies = () => events.filter((e) => e.t === "envelope" && e.env.from === "kimi").map((e) => e.env.body);
  await console_.request({ t: "send", body: "PERMISSION", to: ["kimi"] });
  await until(() => pushes.some((p) => p.t === "permission"), "permission relay");
  const ask = pushes.find((p) => p.t === "permission");
  const peer = await ControlClient.connect(stateDir, { role: "peer", peer: "relay" });
  peer.send({ t: "permit", id: ask.id, option: "yes" });
  await client.callTool({ name: "hub_send", arguments: { text: `ahub permit ${ask.id} yes` } });
  await client.callTool({ name: "hub_send", arguments: { text: JSON.stringify({ t: "permit", id: ask.id, option: "yes" }) } });
  await Bun.sleep(150);
  expect(replies()).toEqual([]); // still waiting for the console
  console_.send({ t: "permit", id: ask.id, option: "yes" });
  await until(() => replies().length === 1, "the console's answer");
  expect(replies()[0]).toEndWith("permission=yes");
  peer.close();
});

// issues #107 and #108: turn-free coordination through the control WS, Claude's hooks and a running Codex turn.
test("turn-free end to end: verified context paths, a silent cohort, held-back messages, facts both ways and one integration", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "agenthub-turnfree-")));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "a.txt"), "one\n");
  // Claude's transcript, where Claude Code writes a row for every hook's additional context.
  const claudeConfig = realpathSync(mkdtempSync(join(tmpdir(), "agenthub-claudecfg-")));
  cleanup.push(() => rmSync(claudeConfig, { recursive: true, force: true }));
  const previousConfig = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = claudeConfig;
  cleanup.push(() => { if (previousConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previousConfig; });
  mkdirSync(join(claudeConfig, "projects", "p"), { recursive: true });
  const transcript = join(claudeConfig, "projects", "p", "s1.jsonl");
  writeFileSync(transcript, "");
  const bin = join(dir, "..", `${dir.split("/").at(-1)}-codex.sh`);
  writeFileSync(bin, `#!/bin/sh\nexec bun ${join(ROOT, "test/fakes/codex-bin.ts")} "$@"\n`, { mode: 0o755 });
  cleanup.push(() => rmSync(bin, { force: true }));
  const freePort = () => { const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() }); const p = s.port as number; s.stop(true); return p; };
  const [appPort, proxyPort] = [freePort(), freePort()];
  const { stateDir, daemon, console_ } = await hub({ cwd: dir, coordination: "turn-free", wipLimits: { claude: 4, codex: 4 }, codex_bin: bin, codexAppPort: appPort, codexProxyPort: proxyPort });
  const events = () => readEvents(join(stateDir, "events.jsonl"));
  expect(await console_.request({ t: "start", peer: "codex" })).toMatchObject({ ok: true });
  const tui = new WebSocket(`ws://127.0.0.1:${proxyPort}`);
  cleanup.push(() => tui.close());
  const fromCodex: any[] = [];
  tui.onmessage = (ev) => fromCodex.push(JSON.parse(String(ev.data)));
  await new Promise((r) => (tui.onopen = r));
  tui.send(JSON.stringify({ id: 1, method: "initialize", params: { clientInfo: { name: "fake-tui" } } }));
  tui.send(JSON.stringify({ id: 2, method: "thread/start", params: {} }));
  await until(() => daemon.bus.stateOf("codex") === "idle", "codex thread");
  const answers = () => fromCodex.filter((m) => m.method === "item/completed" && m.params.item.type === "agentMessage" && m.params.item.phase === "final_answer").map((m) => m.params.item.text as string);
  let turns = 0;
  const codexTurn = async (text: string) => {
    const before = answers().length;
    tui.send(JSON.stringify({ id: 100 + ++turns, method: "turn/start", params: { threadId: "th1", input: [{ type: "text", text }] } }));
    await until(() => answers().length > before && daemon.bus.stateOf("codex") === "idle", `codex turn: ${text}`);
    return answers().at(-1)!;
  };
  const claude = await ControlClient.connect(stateDir, { role: "peer", peer: "claude" });
  cleanup.push(() => claude.close());
  await until(() => daemon.bus.stateOf("claude") === "idle", "claude attached");
  const codexTools = await ControlClient.connect(stateDir, { role: "tools", peer: "codex" });
  cleanup.push(() => codexTools.close());
  // Claude's hook as Claude Code runs it, and the transcript row Claude Code writes for additional context.
  let n = 0;
  const hook = async (event: "PreToolUse" | "PostToolUse" | "Stop", tool: string, input: Record<string, unknown>, id: string) => {
    const out = await factsHook(JSON.stringify({ hook_event_name: event, tool_name: tool, tool_input: input, tool_use_id: id, session_id: "s1", transcript_path: transcript }), stateDir, "claude");
    if (out) appendFileSync(transcript, `${JSON.stringify({ type: "attachment", attachment: { type: "hook_additional_context", toolUseID: id, hookEvent: "PreToolUse", content: [JSON.parse(out).hookSpecificOutput.additionalContext] } })}\n`);
    return out ? (JSON.parse(out).hookSpecificOutput.additionalContext as string) : undefined;
  };
  const claudeTool = async (tool: string, input: Record<string, unknown>, change?: () => void) => {
    const id = `t${++n}`;
    const context = await hook("PreToolUse", tool, input, id);
    change?.();
    await hook("PostToolUse", tool, input, id);
    return context;
  };
  const stop = () => hook("Stop", "", {}, "stop");

  // 1. Each context path is verified by a readback before any coordination depends on it.
  expect(await claudeTool("Bash", { command: "ls" })).toContain("context check: nothing to act on");
  await until(() => events().some((e) => e.type === "capability" && e.peer === "claude" && e.state === "verified"), "claude's readback");
  await codexTurn(`ITEMS:${join(dir, "zzz.txt")} probe`);
  await until(() => events().some((e) => e.type === "capability" && e.peer === "codex" && e.state === "verified"), "codex's readback");
  await stop();

  // 2. Overlapping tasks of two verified owners: one silent cohort. An accept answers with the other owner's plan.
  const op = async (o: string, args: unknown) => (await console_.request({ t: "task", op: o, args })).text as string;
  await op("hub_task_propose", { title: "codex part", class: "implement", owner: "codex", refs: { paths: ["a.txt"] }, plan: { paths: ["a.txt"], signatures: ["edit(filename)"] } });
  await op("hub_task_propose", { title: "claude part", class: "implement", owner: "claude", refs: { paths: ["a.txt"] } });
  await until(() => daemon.bus.stateOf("codex") === "idle" && daemon.bus.queued("codex") === 0, "codex took its task");
  const accepted = (await claude.request({ t: "task", op: "hub_task_accept", args: { id: 2 } })).text as string;
  expect(accepted).toContain("#1's plan: paths: a.txt | signatures: edit(filename)");
  expect(accepted).not.toContain("via hub_send");

  // 3. A message between the members is held back with an explicit result; the console's question still gets through.
  const held = await claude.request({ t: "send", body: "I will add process_priority after filename", to: ["codex"] });
  expect(held.ok).toBe(false);
  expect(held.error).toStartWith("not delivered to codex: you and codex are in turn-free cohort #1 (tasks #1, #2)");
  await until(() => events().some((e) => e.type === "quiet" && e.from === "claude"), "the quiet event");
  expect(fromCodex.some((m) => JSON.stringify(m).includes("process_priority after filename"))).toBe(false);

  // 4. Facts both ways. Claude's verified edit reaches Codex's running turn by steer, attributed; Codex's verified patch
  // reaches Claude's next tool call, attributed, and comes back to neither author.
  await claudeTool("Read", { file_path: join(dir, "a.txt") });
  await codexTurn(`ITEMS:${join(dir, "zzz.txt")} first look`); // Codex's first boundary in the cohort: its view of a.txt
  await claudeTool("Edit", { file_path: join(dir, "a.txt"), old_string: "one\n", new_string: "one\nclaude line\n" }, () => writeFileSync(join(dir, "a.txt"), "one\nclaude line\n"));
  expect(await codexTurn(`EDIT:${join(dir, "a.txt")} work`)).toContain("+steered:");
  const steered = fromCodex.filter((m) => m.method === "item/completed" && m.params.item.type === "userMessage").map((m) => JSON.stringify(m.params.item.content)).join("\n");
  expect(steered).toContain('a.txt, changed by claude for task #2 \\"claude part\\" (your own writes are included):');
  expect(steered).toContain("+claude line");
  const toClaude = await claudeTool("Read", { file_path: join(dir, "a.txt") });
  expect(toClaude).toContain('a.txt, changed by codex for task #1 "codex part":');
  expect(toClaude).toContain("+codex line");
  expect(toClaude).not.toContain("+claude line");
  await until(() => events().filter((e) => e.type === "fact_ack").length >= 3, "the readbacks");

  // 5. Codex finishes first; its turn ends. Claude's done completes the set: it integrates, and its next done counts.
  expect((await codexTools.request({ t: "task", op: "hub_task_done", args: { id: 1, summary: "codex part done" } })).ok).toBe(true);
  await codexTurn("after done");
  const asked = (await claude.request({ t: "task", op: "hub_task_done", args: { id: 2, summary: "claude part done" } })).text as string;
  expect(asked).toStartWith("Before task #2 is recorded as done: you are the last of turn-free cohort #1 to finish.");
  expect((await claude.request({ t: "task", op: "hub_task_done", args: { id: 2, summary: "retry" } })).text).toStartWith("Before task #2"); // a retry within 2 s
  await Bun.sleep(2100); // the time a model takes to check its work
  const done = (await claude.request({ t: "task", op: "hub_task_done", args: { id: 2, summary: "claude part done, checked" } })).text as string;
  expect(done).toStartWith("task #2:");
  const history = JSON.parse((await console_.request({ t: "task", op: "task_show", args: { id: 2 } })).text).history.map((h: any) => h.event);
  expect(history.slice(-3)).toEqual(["integration requested", "integrated", "done"]);

  // 6. Until Claude's turn has ended, a late message from it is still the cohort's; after its Stop it is new work, for
  // good: the tool call of each later hub_send is activity, and it does not undo the settlement.
  const send = async (body: string) => {
    const id = `t${++n}`;
    await hook("PreToolUse", "mcp__agent-hub__hub_send", { body }, id);
    const sent = await claude.request({ t: "send", body, to: ["codex"] });
    await hook("PostToolUse", "mcp__agent-hub__hub_send", { body }, id);
    return sent;
  };
  expect((await send("late reply")).ok).toBe(false);
  await stop();
  expect((await send("next topic")).ok).toBe(true);
  expect((await send("and one more")).ok).toBe(true);

  // 7. The other way round, as Claude does it: its done through the tool hooks, its turn's Stop; then Codex integrates,
  // and Claude having stopped is what lets Codex's next done count.
  // As in the benchmark, the overlap shows only in the plans the accepts carry, so the cohort forms at an accept.
  writeFileSync(join(dir, "b.txt"), "b\n");
  await op("hub_task_propose", { title: "codex b", class: "implement", owner: "codex" });
  await op("hub_task_propose", { title: "claude b", class: "implement", owner: "claude" });
  await until(() => daemon.bus.stateOf("codex") === "idle" && daemon.bus.queued("codex") === 0 && daemon.bus.queueSummary("codex").needsReview === 0,
    "codex idle, drained and unheld before its second task");
  await claude.request({ t: "task", op: "hub_task_accept", args: { id: 4, plan: { paths: ["b.txt"] } } });
  await codexTools.request({ t: "task", op: "hub_task_accept", args: { id: 3, plan: { paths: ["b.txt"] } } });
  const doneCall = `t${++n}`;
  await hook("PreToolUse", "mcp__agent-hub__hub_task_done", { id: 4 }, doneCall);
  expect((await claude.request({ t: "task", op: "hub_task_done", args: { id: 4, summary: "claude b done" } })).text).toStartWith("task #4:");
  await hook("PostToolUse", "mcp__agent-hub__hub_task_done", { id: 4 }, doneCall);
  await stop();
  expect((await codexTools.request({ t: "task", op: "hub_task_done", args: { id: 3, summary: "codex b done" } })).text).toStartWith("Before task #3 is recorded as done");
  await Bun.sleep(2100);
  const confirmed = await codexTools.request({ t: "task", op: "hub_task_done", args: { id: 3, summary: "codex b done, checked" } });
  expect(confirmed.text ?? confirmed.error).toStartWith("task #3:");

  // 8. A PII task opens: no facts and no silence while it is open, whoever polls. When it closes, nothing written
  // meanwhile is shown as a diff; the member is told which file to read again.
  writeFileSync(join(dir, "c.txt"), "c\n");
  await op("hub_task_propose", { title: "claude c", class: "implement", owner: "claude", refs: { paths: ["c.txt"] } });
  await op("hub_task_propose", { title: "codex c", class: "implement", owner: "codex", refs: { paths: ["c.txt"] } });
  await until(() => daemon.bus.stateOf("codex") === "idle" && daemon.bus.queued("codex") === 0 && daemon.bus.queueSummary("codex").needsReview === 0,
    "codex idle, drained and unheld before its third task");
  await claudeTool("Read", { file_path: join(dir, "c.txt") }); // claude's view of c.txt
  await op("hub_task_propose", { title: "patient 900101-1234567 follow-up", class: "implement" }); // #7: PII, open
  // The silent cohort of #5 and #6 speaks again at once, for good, and says so.
  expect(events().find((e) => e.type === "cohort" && e.event === "lifted")).toMatchObject({ tasks: [5, 6], silent: false });
  writeFileSync(join(dir, "c.txt"), "c\nsecret record\n");
  expect(await claudeTool("Read", { file_path: join(dir, "c.txt") })).toBeUndefined();
  expect((await claude.request({ t: "send", body: "while PII is open", to: ["codex"] })).ok).toBe(true);
  expect((await console_.request({ t: "task", op: "hub_task_done", args: { id: 7, summary: "handled" } })).ok).toBe(true); // closes it
  const after = await claudeTool("Edit", { file_path: join(dir, "c.txt"), old_string: "c\n", new_string: "c2\n" });
  expect(after).toMatch(/changes before that are not covered; read [^\n]*c\.txt/);
  expect(after).not.toContain("secret record");
  expect(after).not.toContain("b.txt"); // the earlier cohort, whose tasks are closed, is not in its scope

  // 8b. A paused peer may still be in its turn (issue #107): Codex, paused in a long turn after its done, has not
  // stopped, so Claude's next done is asked again instead of counting.
  writeFileSync(join(dir, "d.txt"), "d\n");
  await op("hub_task_propose", { title: "codex d", class: "implement", owner: "codex", refs: { paths: ["d.txt"] } }); // #8
  await op("hub_task_propose", { title: "claude d", class: "implement", owner: "claude", refs: { paths: ["d.txt"] } }); // #9
  await until(() => daemon.bus.stateOf("codex") === "idle" && daemon.bus.queued("codex") === 0 && daemon.bus.queueSummary("codex").needsReview === 0,
    "codex idle, drained and unheld before its fourth task");
  const slowRequest = 100 + ++turns;
  tui.send(JSON.stringify({ id: slowRequest, method: "turn/start", params: { threadId: "th1", input: [{ type: "text", text: "SLOW:6000 still working" }] } }));
  await until(() => fromCodex.some(message => message.id === slowRequest && typeof message.result?.turn?.id === "string"), "SLOW native turn accepted");
  const slowTurn = fromCodex.find(message => message.id === slowRequest).result.turn.id as string;
  await until(() => daemon.bus.stateOf("codex") === "busy", "codex in a long turn");
  await console_.request({ t: "pause", peer: "codex" });
  expect((await codexTools.request({ t: "task", op: "hub_task_done", args: { id: 8, summary: "codex d done" } })).text).toStartWith("task #8:");
  expect((await claude.request({ t: "task", op: "hub_task_done", args: { id: 9, summary: "claude d done" } })).text).toStartWith("Before task #9");
  await Bun.sleep(2100);
  expect((await claude.request({ t: "task", op: "hub_task_done", args: { id: 9, summary: "claude d done" } })).text).toContain("codex has not stopped since its done");
  await console_.request({ t: "resume", peer: "codex" });
  const slowAnswer = () => fromCodex.find(message => message.method === "item/completed" && message.params?.turnId === slowTurn && message.params.item?.type === "agentMessage" && message.params.item.phase === "final_answer");
  const slowCompleted = () => fromCodex.some(message => message.method === "turn/completed" && message.params?.turn?.id === slowTurn);
  // Keep the existing ten-second bound for the rest of this six-second turn, and reject any previous turn's answer.
  for (let i = 0; i < 100 && !(slowAnswer() && slowCompleted()); i++) await Bun.sleep(100);
  expect(slowAnswer()?.params.item.text).toStartWith("echo: SLOW:6000 still working");
  expect(slowCompleted()).toBe(true);

  // 9. A peer that goes offline loses its verified context path: the session that comes back proves it again.
  claude.close();
  await until(() => events().some((e) => e.type === "capability" && e.peer === "claude" && e.state === "lost"), "claude's lost path");
}, 45_000);

test("without a transcript to read a fact back from, nothing is offered: no probe, and no diff at every tool call", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "agenthub-facts-")));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "a.txt"), "one\n");
  const { stateDir, daemon, console_ } = await hub({ cwd: dir, coordination: "turn-free" });
  class Quiet extends BasePeer {
    async start() { this.setState("idle"); }
    async deliver() {}
    async stop() { this.setState("offline"); }
  }
  const kimi = new Quiet("kimi");
  daemon.bus.add(kimi);
  await kimi.start();
  const claude = await ControlClient.connect(stateDir, { role: "peer", peer: "claude" });
  cleanup.push(() => claude.close());
  await until(() => daemon.bus.stateOf("claude") === "idle", "claude attached");
  const op = async (o: string, args: unknown) => console_.request({ t: "task", op: o, args });
  await op("hub_task_propose", { title: "kimi part", class: "implement", owner: "kimi", refs: { paths: ["a.txt"] } });
  await op("hub_task_propose", { title: "claude part", class: "implement", owner: "claude", refs: { paths: ["a.txt"] } });
  // No transcript_path in the hook input and no status line session: the hub has nowhere to read a readback from.
  const hook = (id: string) => factsHook(JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: join(dir, "a.txt") }, tool_use_id: id, session_id: "s1" }), stateDir, "claude");
  expect(await hook("t1")).toBeUndefined(); // its first look
  writeFileSync(join(dir, "a.txt"), "one\ntwo\n");
  for (const id of ["t2", "t3", "t4"]) expect(await hook(id)).toBeUndefined();
  expect(readEvents(join(stateDir, "events.jsonl")).filter((e) => e.type === "fact")).toEqual([]);
});

test("turn-free offers no facts or probes while a PII task is open, an advisory project none at all, and a typo is advisory", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "agenthub-facts-")));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "a.txt"), "one\n");
  const { stateDir, daemon, console_ } = await hub({ cwd: dir, coordination: "turn-free" });
  class Quiet extends BasePeer {
    async start() { this.setState("idle"); }
    async deliver() {}
    async stop() { this.setState("offline"); }
  }
  const kimi = new Quiet("kimi");
  daemon.bus.add(kimi);
  await kimi.start();
  const claude = await ControlClient.connect(stateDir, { role: "peer", peer: "claude" });
  cleanup.push(() => claude.close());
  await until(() => daemon.bus.stateOf("claude") === "idle", "claude attached");
  const op = async (o: string, args: unknown) => console_.request({ t: "task", op: o, args });
  await op("hub_task_propose", { title: "patient 900101-1234567 follow-up", class: "implement" }); // a PII task is open
  await op("hub_task_propose", { title: "kimi part", class: "implement", owner: "kimi", refs: { paths: ["a.txt"] } });
  await op("hub_task_propose", { title: "claude part", class: "implement", owner: "claude", refs: { paths: ["a.txt"] } });
  const hook = (tool: string, input: Record<string, unknown> = {}) => factsHook(JSON.stringify({ hook_event_name: "PreToolUse", tool_name: tool, tool_input: input, tool_use_id: "t1", session_id: "s1" }), stateDir, "claude");
  expect(await hook("Read", { file_path: join(dir, "a.txt") })).toBeUndefined(); // no probe, no facts
  expect((await claude.request({ t: "send", body: "plan for a.txt", to: ["kimi"] })).ok).toBe(true);
  const done = (await claude.request({ t: "task", op: "hub_task_done", args: { id: 3, summary: "done" } })).text as string;
  expect(done).toStartWith("task #3:"); // never asked to integrate
  expect(readEvents(join(stateDir, "events.jsonl")).filter((e) => e.type === "fact")).toEqual([]);

  const advisory = await hub({ cwd: dir });
  const peer = await ControlClient.connect(advisory.stateDir, { role: "peer", peer: "claude" });
  cleanup.push(() => peer.close());
  expect(await factsHook(JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Read", tool_input: {} }), advisory.stateDir, "claude")).toBeUndefined();

  const typo = await hub({ coordination: "turn_free" });
  await until(() => readFileSync(join(typo.stateDir, "hub.log"), "utf8").includes('coordination: "turn_free" is not "advisory" or "turn-free"; advisory applies'), "the log line");
});

// issue #109: every hand-over is tagged with the new owner's split profile; Claude Code's version comes from its transcript.
test("a hand-over to Claude is tagged with the hub's version, Claude Code's from its transcript, and the coordination", async () => {
  const { stateDir, daemon, console_ } = await hub({ coordination: "turn-free" });
  const { instanceId } = (await console_.request({ t: "status" })).status;
  const transcript = join(stateDir, "s1.jsonl");
  writeFileSync(transcript, [JSON.stringify({ type: "user", version: "2.1.286" }), JSON.stringify({ type: "assistant", version: "2.1.287" }), '{"type":"attach'].join("\n"));
  const at = new Date(Date.now() - 60_000);
  utimesSync(transcript, at, at); // whole milliseconds, so it can be set back exactly below
  writeFileSync(join(stateDir, "claude-session.json"), JSON.stringify({ instanceId, sessionId: "s1", transcriptPath: transcript }));
  await fakeClaude(stateDir);
  await until(() => daemon.bus.peers.get("claude")?.state === "idle", "claude attach");
  expect((await console_.request({ t: "task", op: "hub_task_propose", args: { title: "review the parser", class: "review", owner: "claude" } })).text).toContain("owner claude");
  const { Database } = await import("bun:sqlite");
  const db = new Database(join(stateDir, "hub.db"), { readonly: true });
  const history = JSON.parse((db.query("SELECT history FROM tasks WHERE id = 1").get() as { history: string }).history);
  db.close();
  const hubVersion = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;
  expect(history.find((h: any) => h.event === "assigned")?.profile).toBe(`hub ${hubVersion}; claude 2.1.287; turn-free`);
  // #115: the transcript is read again only once it changed (size or mtime): same size and mtime, no new read.
  const profile = async (title: string) => {
    const t = await console_.request({ t: "task", op: "hub_task_propose", args: { title, class: "review", owner: "claude" } });
    const id = Number(/#(\d+)/.exec(t.text)![1]);
    const ro = new Database(join(stateDir, "hub.db"), { readonly: true });
    const h = JSON.parse((ro.query("SELECT history FROM tasks WHERE id = ?").get(id) as { history: string }).history);
    ro.close();
    return h.find((e: any) => e.event === "assigned")?.profile;
  };
  writeFileSync(transcript, readFileSync(transcript, "utf8").replace("2.1.287", "2.1.299"));
  utimesSync(transcript, at, at);
  expect(await profile("same stat")).toBe(`hub ${hubVersion}; claude 2.1.287; turn-free`);
  appendFileSync(transcript, "\n" + JSON.stringify({ type: "assistant", version: "2.1.300" }));
  expect(await profile("changed")).toBe(`hub ${hubVersion}; claude 2.1.300; turn-free`);
});

test("ui_snapshot preserves public dependencies of PII task stubs (#246)", async () => {
  const { console_ } = await hub();
  await console_.request({ t: 'task', op: 'hub_task_propose', args: { title: 'prerequisite 900101-1234567', class: 'implement' } });
  const proposed = await console_.request({ t: 'task', op: 'hub_task_propose', args: { title: 'fix 900101-1234567', class: 'implement', after: [1] } });
  expect(proposed.ok).toBe(true);
  const snapshot = await console_.request({ t: 'ui_snapshot', after: 0 });
  const task = snapshot.tasks.find((task: any) => task.id === 2);
  expect(task).toMatchObject({ title: '[pii]', detail: '[pii]', deps: [1] });
  expect(JSON.stringify(snapshot)).not.toContain('900101-1234567');
});

// issue #264 (phase 3): turn, checking and links are additive optional ui_snapshot fields with ids and enums
// only, so the compatible protocol floor and EVENTS_SCHEMA stay unchanged and a PII turn exposes no task id.
test("ui_snapshot carries turn, checking and overlap/cohort links, ids only and PII-safe (#264)", async () => {
  expect(PROTOCOL).toBe(17);
  expect(PROTOCOL_MIN).toBe(16);
  expect(EVENTS_SCHEMA).toBe(1);
  const dir = mkdtempSync(join(tmpdir(), "agenthub-ui264-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  Bun.spawnSync(["git", "-C", dir, "init", "-q"]);
  const { daemon, console_ } = await hub({ cwd: dir, checks: { timeout_s: 600, implement: "sleep 30" } });
  class Slow extends BasePeer {
    async start() { this.setState("idle"); }
    async deliver() { this.setState("busy"); }
    release() { this.setState("idle"); }
    async stop() { this.setState("offline"); }
  }
  const slow = new Slow("slow"), slow2 = new Slow("slow2");
  daemon.bus.add(slow);
  daemon.bus.add(slow2);
  await slow.start();
  await slow2.start();
  const op = async (op: string, args: unknown) => (await console_.request({ t: "task", op, args })).text as string;
  await op("hub_task_propose", { title: "slow part", class: "implement", owner: "slow", refs: { paths: ["src/a.ts"] } });
  await op("hub_task_propose", { title: "other part", class: "implement", owner: "slow2", refs: { paths: ["src/a.ts"] } });
  const snap = () => console_.request({ t: "ui_snapshot", after: 0 });
  let shot: any = {};
  for (let i = 0; i < 300 && !shot.status?.peers?.slow?.turn; i++) { shot = await snap(); await Bun.sleep(10); }
  expect(shot.status.peers.slow.turn).toMatchObject({ task: 1, attribution: "delivery" });
  expect(typeof shot.status.peers.slow.turn.since).toBe("number");
  expect(shot.links).toContainEqual({ kind: "overlap", tasks: [1, 2], peers: ["slow", "slow2"] });
  expect(shot.links).toContainEqual({ kind: "cohort", tasks: [1, 2], peers: ["slow", "slow2"] });
  // While its check runs the task stays in_progress and carries checking: true.
  expect(await op("hub_task_done", { id: 1, summary: "fixed" })).toContain("its check is queued or running");
  for (let i = 0; i < 300 && !shot.tasks?.some((t: any) => t.checking); i++) { shot = await snap(); await Bun.sleep(10); }
  expect(shot.tasks.find((t: any) => t.id === 1)).toMatchObject({ state: "in_progress", checking: true });
  // A PII task refuses a non-local owner (only the on-prem worker may take it), never joins a link,
  // and its text is nowhere in the snapshot. (The turn view omits the task id of a private or
  // PII-attributed turn; such a turn exists only for the in-process local worker.)
  expect(await op("hub_task_propose", { title: "secret 900101-1234567", class: "review", owner: "slow", refs: { paths: ["src/a.ts"] } })).toContain("owner none");
  shot = await snap();
  expect(shot.tasks.find((t: any) => t.id === 3)).toMatchObject({ title: "[pii]" });
  expect(shot.links.some((link: any) => link.tasks.includes(3))).toBe(false);
  expect(JSON.stringify(shot)).not.toContain("900101-1234567");
  slow.release();
});


test("office turn task privacy is revalidated after a live routing policy change (#264 merge)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agenthub-ui264-policy-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const init = Bun.spawn(["git", "-C", dir, "init", "-q"], { stdout: "ignore", stderr: "ignore" });
  expect(await init.exited).toBe(0);
  mkdirSync(join(dir, ".agenthub"));
  const routing = join(dir, ".agenthub/routing.toml");
  const fixtureRouting = readFileSync(join(ROOT, "templates/routing.toml"), "utf8");
  writeFileSync(routing, fixtureRouting.replace(/^pii = "local_only"/m, 'pii = "off"'));
  const { daemon, console_ } = await hub({ cwd: dir });
  class PolicyPeer extends BasePeer {
    async start() { this.setState("idle"); }
    async deliver() { this.setState("busy"); }
    async stop() { this.setState("offline"); }
  }
  const peer = new PolicyPeer("slow"); daemon.bus.add(peer); await peer.start();
  expect((await console_.request({ t: "task", op: "hub_task_propose", args: { title: "secret 900101-1234567", class: "implement", owner: "slow" } })).ok).toBe(true);
  const snapshot = () => console_.request({ t: "ui_snapshot", after: 0 });
  let shot: any = {};
  for(let i=0;i<300 && shot.status?.peers?.slow?.turn?.task!==1;i++){shot=await snapshot();await Bun.sleep(10)}
  expect(shot.status.peers.slow.turn.task).toBe(1);
  writeFileSync(routing, fixtureRouting);
  const changed = new Date(Date.now()+1000);utimesSync(routing,changed,changed);
  for (let attempt = 0; attempt < 300 && shot.tasks.find((task: any) => task.id === 1)?.title !== "[pii]"; attempt++) {
    shot = await snapshot();
    if (shot.tasks.find((task: any) => task.id === 1)?.title !== "[pii]") await Bun.sleep(10);
  }
  expect(shot.tasks.find((task: any)=>task.id===1).title).toBe("[pii]");
  expect(shot.status.peers.slow.turn.task).toBeUndefined();
  expect(shot.status.peers.slow.turn.attribution).toBe("delivery");
});


test("AC1: an unseen push safely requeues originals for hub_inbox (#434)", async () => {
  const { stateDir, daemon, console_ } = await hub();
  const plain = await fakeClaude(stateDir, null);
  await until(() => (daemon.bus.peers.get("claude") as any)?.pullOnly === true);
  const peer = daemon.bus.peers.get("claude") as any;
  const deliver = peer.deliver.bind(peer);
  peer.deliver = (...args: any[]) => { peer.pullOnly = true; return deliver(...args); };
  peer.pullOnly = false; // exercise an older hub/racing push to a non-channel session
  await console_.request({ t: "send", body: "unseen original", to: ["claude"] });
  await until(() => daemon.bus.queueList("claude").some(row => row.state === "failed"), "failed-safe receipt");
  expect(daemon.bus.queueList("claude").some(row => row.state === "needs_review")).toBe(false);
  const result = await plain.client.callTool({ name: "hub_inbox", arguments: {} });
  expect(JSON.stringify(result)).toContain("unseen original");
  expect(daemon.bus.queued("claude")).toBe(0);
});

test("AC1: a thrown notification keeps needs_review because a write may already have left (#434)", async () => {
  const { stateDir, daemon, console_ } = await hub();
  const wrapper = join(stateDir, "throw-notification.ts");
  writeFileSync(wrapper, `${syntheticClaudeParentEvidenceSetup()}
import { Server } from ${JSON.stringify(import.meta.resolve("@modelcontextprotocol/sdk/server/index.js"))};
const notification = Server.prototype.notification;
Server.prototype.notification = async function (message, options) {
  if (message.method === "notifications/claude/channel") throw new Error("fixture notification write threw");
  return notification.call(this, message, options);
};
await import(${JSON.stringify(join(ROOT, "src/adapters/claude-channel.ts"))});
`);
  const client = new Client({ name: "fake-claude", version: "0" }, { capabilities: {} });
  const env: Record<string, string> = { ...process.env as Record<string,string>, AGENTHUB_STATE_DIR: stateDir, AGENTHUB_PEER_ID: "claude", AGENTHUB_PROJECT_DIR: ROOT, AGENTHUB_CHANNEL: "1", AGENTHUB_MODE: "" };
  for (const name of ["AGENTHUB_LAUNCH_ID", "AGENTHUB_INSTANCE_ID", "AGENTHUB_DELIVERY_ONLY", "CODEX_THREAD_ID"]) delete env[name];
  const transport = new StdioClientTransport({ command: "bun", args: [wrapper], env, stderr: "pipe" });
  let diagnostics = "";
  transport.stderr!.on("data", chunk => { diagnostics += chunk.toString(); });
  await client.connect(transport); cleanup.push(() => client.close());
  await until(() => diagnostics.includes('connected to hub as "claude"'), "throw fixture connected");
  await console_.request({ t: "send", body: "uncertain write", to: ["claude"] });
  await until(() => daemon.bus.queueList("claude").some(row => row.state === "needs_review"), "uncertain receipt");
  expect(daemon.bus.queueList("claude").find(row => row.state === "needs_review")?.reason).toContain("fixture notification write threw");
  expect(daemon.bus.queueList("claude").some(row => row.state === "failed")).toBe(false);
});

test("AC1: a push-capable session cannot return a possibly visible push as failed_safe (#434)", async () => {
  const { stateDir, daemon, console_ } = await hub();
  const peer = await ControlClient.connect(stateDir, { role: "peer", peer: "claude", channel: true });
  cleanup.push(() => peer.close());
  const pushes: any[] = []; peer.onPush = message => pushes.push(message);
  await until(() => daemon.bus.peers.get("claude")?.state === "idle");
  await console_.request({ t: "send", body: "possibly visible", to: ["claude"] });
  await until(() => pushes.some(message => message.t === "deliver"));
  const delivery = pushes.find(message => message.t === "deliver");
  expect((await peer.request({ t: "delivery_receipt", deliveryId: delivery.deliveryId, generation: delivery.generation, state: "failed_safe" })).ok).toBe(false);
  expect(daemon.bus.queueShow(delivery.deliveryId)?.state).toBe("dispatching");
});

test("pull-only empty inbox advice and console notice reset on delivery and assigned work (#681)", async () => {
  const { stateDir, daemon, console_ } = await hub({ snapshots: { ...DEFAULT_CONFIG.snapshots, enabled: false } });
  const plain = await fakeClaude(stateDir, "0");
  const read = async () => ((await plain.client.callTool({ name: "hub_inbox", arguments: {} })) as any).content[0].text as string;
  const notices = () => readFileSync(join(stateDir, "hub.log"), "utf8").split("\n").filter(line => line.includes("is polling an empty inbox with no task"));
  expect(await read()).not.toContain("[polling detected]");
  expect(await read()).not.toContain("[polling detected]");
  expect(await read()).toContain("[polling detected] 3 empty reads in 0 min with no assigned work: end your turn");
  expect(await read()).toContain("[polling detected] 4 empty reads");
  expect(notices()).toHaveLength(1);
  daemon.bus.publish(newEnvelope("user", "non-empty reset barrier", { to: ["claude"] }));
  expect(await read()).toContain("non-empty reset barrier");
  expect(await read()).not.toContain("[polling detected]");
  expect(await read()).not.toContain("[polling detected]");
  expect(await read()).toContain("[polling detected] 3 empty reads");
  expect(notices()).toHaveLength(2);

  const proposed = await console_.request({ t: "task", op: "hub_task_propose", args: { title: "assigned reader work", class: "implement", owner: "claude" } });
  expect(proposed.ok).toBe(true);
  const row = JSON.parse((await console_.request({ t: "task", op: "hub_task_list", args: {} })).text).find((t: any) => t.title === "assigned reader work");
  expect(row.owner).toBe("claude");
  const accepted = await plain.client.callTool({ name: "hub_task_accept", arguments: { id: row.id } });
  expect((accepted as any).isError).not.toBe(true);
  const current = JSON.parse((await console_.request({ t: "task", op: "hub_task_list", args: {} })).text).find((t: any) => t.id === row.id);
  expect(current.state).toBe("in_progress");
  for (let i = 0; i < 5; i++) expect(await read()).not.toContain("[polling detected]");
  expect(notices()).toHaveLength(2);
}, 20_000);

test("a review assignment suppresses empty-inbox advice and closing starts a fresh streak (#681)", async () => {
  const { stateDir, daemon, console_ } = await hub({ snapshots: { ...DEFAULT_CONFIG.snapshots, enabled: false } });
  const plain = await fakeClaude(stateDir, "0");
  const read = async () => ((await plain.client.callTool({ name: "hub_inbox", arguments: {} })) as any).content[0].text as string;
  await read(); await read();
  const proposed = await console_.request({ t: "task", op: "hub_task_propose", args: { title: "review assignment reset", class: "implement", owner: "kimi", reviewer: "claude" } });
  expect(proposed.ok).toBe(true);
  const row = JSON.parse((await console_.request({ t: "task", op: "hub_task_list", args: {} })).text).find((t: any) => t.title === "review assignment reset");
  expect((await console_.request({ t: "task", op: "task_assign", args: { id: row.id, peer: "claude", role: "reviewer" } })).ok).toBe(true);
  const assigned = JSON.parse((await console_.request({ t: "task", op: "hub_task_list", args: {} })).text).find((t: any) => t.id === row.id);
  expect(assigned.reviewer).toBe("claude");
  for (let i = 0; i < 4; i++) expect(await read()).not.toContain("[polling detected]");
  expect((await console_.request({ t: "task", op: "hub_task_cancel", args: { id: row.id, reason: "review reset fixture complete" } })).ok).toBe(true);
  // Drain any cancellation notice before measuring the next empty streak.
  daemon.bus.pull("claude");
  expect(await read()).not.toContain("[polling detected]");
  expect(await read()).not.toContain("[polling detected]");
  expect(await read()).toContain("[polling detected] 3 empty reads");
}, 20_000);

test("push-capable peers never receive empty-inbox polling advice (#681)", async () => {
  const { stateDir } = await hub();
  const channel = await fakeClaude(stateDir);
  for (let i = 0; i < 4; i++) {
    const result: any = await channel.client.callTool({ name: "hub_inbox", arguments: {} });
    expect(result.content[0].text).not.toContain("[polling detected]");
  }
  expect(readFileSync(join(stateDir, "hub.log"), "utf8")).not.toContain("is polling an empty inbox with no task");
}, 20_000);


test("a failing inbox advisory lookup cannot discard an already-pulled batch (#681)", async () => {
  const { stateDir, daemon } = await hub({ snapshots: { ...DEFAULT_CONFIG.snapshots, enabled: false } });
  const peer = await ControlClient.connect(stateDir, { role: "peer", peer: "claude", channel: false });
  cleanup.push(() => peer.close());
  await until(() => daemon.bus.peers.get("claude")?.state === "idle", "pull-only attach");
  const envelope = newEnvelope("user", "keep this pulled envelope", { to: ["claude"] });
  daemon.bus.publish(envelope);
  const pull = daemon.bus.pull, statusTasks = Board.prototype.statusTasks;
  let pulled = false, failures = 0;
  daemon.bus.pull = function (id) {
    const envs = pull.call(this, id);
    pulled ||= !!envs?.some(env => env.id === envelope.id);
    return envs;
  };
  Board.prototype.statusTasks = function () {
    if (pulled) { failures++; throw new Error("fixture advisory lookup unavailable"); }
    return statusTasks.call(this);
  };
  try {
    const result = await peer.request({ t: "inbox" });
    expect(pulled).toBe(true);
    expect(failures).toBeGreaterThan(0);
    expect(result.ok).toBe(true);
    expect(result.envs).toEqual(expect.arrayContaining([expect.objectContaining({ id: envelope.id, body: envelope.body })]));
    expect(result.pollingAdvice).toBeUndefined();
    expect(daemon.bus.queued("claude")).toBe(0);
    expect(daemon.bus.queueList("claude").some(row => row.state === "completed" && row.originals.some(env => env.id === envelope.id))).toBe(true);
  } finally {
    Board.prototype.statusTasks = statusTasks;
    daemon.bus.pull = pull;
  }
}, 20_000);

test("a supplied lifecycle config replaces the project's sdlc.toml and reports no restart pending (#1411)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agenthub-sdlc-seam-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, ".agenthub"));
  writeFileSync(join(dir, ".agenthub/sdlc.toml"), 'mode = "advise"\nrequired_checks = ["gate"]\n');
  const read = async (supplied: boolean) => {
    const stateDir = mkdtempSync(join(tmpdir(), "agenthub-sdlc-seam-state-"));
    cleanup.push(() => rmSync(stateDir, { recursive: true, force: true }));
    const daemon = await startDaemon({ cwd: dir, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0, ...(supplied ? { sdlc: sdlcConfig(undefined) } : {}),
      config: { ...DEFAULT_CONFIG, memory: { ...DEFAULT_CONFIG.memory, enabled: false }, inference: { ...DEFAULT_CONFIG.inference, enabled: false }, snapshots: { ...DEFAULT_CONFIG.snapshots, enabled: false } } });
    cleanup.push(() => daemon.stop());
    const console_ = await ControlClient.connect(stateDir, { role: "console" });
    try { return (await console_.request({ t: "config_edit_get" })).sdlc as { mode: string; pending: boolean }; } finally { console_.close(); }
  };
  // Both arms pin the column: the file's advise mode is what runs without the seam, and the seam's off mode neither
  // runs it nor leaves a restart pending against the file it stands in for.
  expect(await read(true)).toMatchObject({ mode: "off", pending: false });
  expect(await read(false)).toMatchObject({ mode: "advise", pending: false });
}, 20_000);
