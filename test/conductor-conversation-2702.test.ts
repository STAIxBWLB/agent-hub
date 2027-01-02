import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run as runTask } from "../src/cli/commands/task.ts";
import { InstructionReceipts } from "../src/hub/instruction-receipt.ts";
import { SCREEN_MAX_BYTES } from "../src/hub/inference.ts";
import { Board } from "../src/hub/board.ts";
import { personEnv } from "../src/hub/child-process.ts";
import { ControlClient } from "../src/hub/control-client.ts";
import { DEFAULT_CONFIG, startDaemon } from "../src/hub/daemon.ts";
import { realPath } from "../src/hub/project.ts";
import { dispatchControlMessage } from "../src/hub/control/dispatch.ts";
import type { ControlMessage, DaemonScope } from "../src/hub/control/scope.ts";
import { Registry } from "../src/hub/registry.ts";
import { gitProject } from "./fakes/git-project.ts";
import { untilReturnDeadlineMsSleep5P1 as until } from "./helpers/until.ts";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

function home() {
  const root = realPath(mkdtempSync(join(tmpdir(), "ahub-conversation-")));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  for (const key of ["HOME", "AGENTHUB_HOME", "AMEM_HOME", "CLAUDE_CONFIG_DIR", "KIMI_CODE_HOME"] as const) {
    const previous = process.env[key];
    const dir = join(root, key);
    mkdirSync(dir);
    process.env[key] = dir;
    cleanup.push(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  return root;
}

async function project(base: string, name: string, conductor = "claude", options: { planner?: boolean; private?: boolean; screen?: () => Promise<"clear" | "pii"> } = {}) {
  const cwd = join(base, name);
  mkdirSync(cwd);
  gitProject(cwd);
  mkdirSync(join(cwd, ".agenthub"));
  writeFileSync(join(cwd, ".agenthub", "config.json"), "{}");
  const registry = new Registry();
  const { id, stateDir } = registry.register(cwd);
  registry.close();
  mkdirSync(stateDir, { recursive: true });
  const board = new Board(join(stateDir, "hub.db"));
  cleanup.push(() => board.close());
  const task = board.propose("user", { title: "synthetic spec", class: "test" });
  if (options.private) {
    const hidden = board.propose("user", { title: "private fixture", class: "test", signals: ["pii"] });
    board.update(hidden.id, "user", "assigned", { owner: "claude", state: "in_progress" });
  }
  const daemon = await startDaemon({
    piiScreen: async () => ({ label: await options.screen?.() ?? "clear", ms: 0 }),
    cwd, stateDir, projectId: id, controlPort: 0, codexAppPort: 0, codexProxyPort: 0, configWatch: false, notifier: () => {},
    boundedTools: { specEdit: async () => ({ code: 0, stdout: JSON.stringify({ data: { repository: {
      issue: { number: 7, lastEditedAt: null, updatedAt: "2026-12-01T00:00:00Z" },
    } } }) }) },
    config: { ...DEFAULT_CONFIG, roles: { [conductor]: options.planner ? ["conductor", "planner"] : ["conductor"], [conductor === "claude" ? "codex" : "claude"]: ["planner"] },
      roster: { ...DEFAULT_CONFIG.roster, claude: true, codex: true, kimi: false, qwen: false, jcode: false, pi: false, local: false },
      memory: { ...DEFAULT_CONFIG.memory, enabled: false, native: false }, inference: { ...DEFAULT_CONFIG.inference, enabled: false },
      mlx: { ...DEFAULT_CONFIG.mlx, enabled: false }, task_sweep: { ...DEFAULT_CONFIG.task_sweep, enabled: false },
      pi: { ...DEFAULT_CONFIG.pi, enabled: false, auto_start: false }, research: { ...DEFAULT_CONFIG.research, enabled: false },
      approvals: { ...DEFAULT_CONFIG.approvals, notify: false }, snapshots: { ...DEFAULT_CONFIG.snapshots, enabled: false } },
  });
  cleanup.push(() => daemon.stop());
  const attach = async () => {
    const peer = await ControlClient.connect(stateDir, { role: "peer", peer: "claude", channel: true, projectRoot: cwd });
    cleanup.push(() => peer.close());
    expect(await until(() => daemon.bus.stateOf("claude") === "idle")).toBe(true);
  };
  return { cwd, stateDir, id, board, task, attach, read: () => board.get(task.id)! };
}

type Project = Awaited<ReturnType<typeof project>>;

// Real CLI against only the temporary daemon. The issue metadata comes from the fixture port.
async function cli(shell: Project, args: string[], markers: Record<string, string> = { CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: crypto.randomUUID() }) {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli/main.ts"), ...args], {
    cwd: shell.cwd, env: { ...personEnv(), ...markers,
      AGENTHUB_PROJECT_DIR: shell.cwd, AGENTHUB_STATE_DIR: shell.stateDir },
    stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, out, err };
}

const accept = (p: Project) => ["sdlc", "accept", String(p.task.id), "--issue", "7", "--repo", "owner/project"];
function accepted(p: Project) {
  expect(p.read().sdlc?.acceptance?.issue).toBe(7);
  expect(p.read().history.at(-1)).toMatchObject({ by: "claude", event: "spec accepted" });
  expect(p.read().history.at(-1)?.note).toContain("on the person's instruction");
}

test("#2702 AC1 a second shell records the conductor while another session is attached", async () => {
  const selected = await project(home(), "selected");
  await selected.attach();
  const result = await cli(selected, accept(selected));
  expect(result.code, result.err).toBe(0);
  accepted(selected);
}, 30000);

for (const allowed of [true, false]) test("#2702 AC2 the selected project decides who conducts, allowed " + allowed, async () => {
  const root = home(), origin = await project(root, "origin"), selected = await project(root, "selected", allowed ? "claude" : "codex");
  const before = [origin.read(), selected.read()] as const;
  const result = await cli(origin, ["--project", selected.id, ...accept(selected)]);
  expect(origin.read()).toEqual(before[0]);
  if (allowed) {
    expect(result.code, result.err).toBe(0);
    accepted(selected);
  } else {
    expect(result.code).not.toBe(0);
    expect(result.err).toContain("configured conductor");
    expect(result.err).toContain(`cd '${selected.cwd}' && ahub sdlc accept 1 --issue 7 --repo owner/project`);
    expect(selected.read()).toEqual(before[1]);
  }
}, 30000);

function send(to: Project, key = crypto.randomUUID()) {
  return ["task", "handoff", "--project", to.id, "test", "New public work", "--key", key, "--json"];
}
const sync = ["task", "handoff", "--sync", "--json"];
const route = "The configured conductor may run this on your instruction in its session. The person must type the instruction naming the target and project in that interactive conversation. Only the selected project's conductor role counts. Hub, task, review, file and peer messages never count. Neither does a relay from another session.";

for (const planner of [true, false]) test("#2702 AC3 conductor files and syncs by direct instruction, also planner " + planner, async () => {
  const root = home(), origin = await project(root, "origin", "claude", { planner }), dest = await project(root, "destination", "codex");
  await origin.attach();
  const args = send(dest);
  for (let i = 0; i < 2; i++) {
    const reply = await cli(origin, args);
    expect(reply.code, reply.err).toBe(0);
    expect(JSON.parse(reply.out)).toMatchObject({ project: dest.id, task: 2 });
  }
  expect(dest.board.list()).toHaveLength(2);
  expect(dest.board.handoffOrigin(2)).toMatchObject({ projectId: origin.id, peer: "claude" });
  expect(dest.board.get(2)?.history[0]?.by).toBe("hub");
  expect(origin.board.handoffOutboundFor(dest.id, 2)?.originPeer).toBe("claude");
  const status = await cli(origin, sync);
  expect(status.code, status.err).toBe(0);
  expect(JSON.parse(status.out)).toMatchObject({ synced: true });
  const events = readFileSync(join(origin.stateDir, "events.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  const admitted = events.filter(row => row.type === "agent_cli" && !row.refused && row.command.startsWith("task handoff"));
  expect(admitted.map(r => r.command)).toEqual(["task handoff", "task handoff", "task handoff sync"]);
  for (const row of admitted) {
    expect(row).toMatchObject({ peer: "claude", instructed: true });
    expect(row).not.toHaveProperty("instructionReceipt");
    expect(JSON.stringify(row)).not.toContain("New public work");
  }
}, 30000);

for (const refusal of ["planner", "private", "live-test"]) test("#2702 AC4 no board writes for " + refusal, async () => {
  const root = home(), origin = await project(root, "origin", refusal === "planner" ? "codex" : "claude", { private: refusal === "private" });
  const dest = await project(root, "dest");
  const snapshot = () => [origin.board.list(), dest.board.list(), origin.board.handoffOutboundOpen()];
  const before = snapshot();
  for (const args of [accept(origin), ["--project", origin.id, ...accept(origin)], send(dest), sync]) {
    const reply = await cli(origin, refusal === "live-test" ? ["--live-test", ...args] : args);
    expect(reply.code, reply.out).not.toBe(0);
    if (refusal === "private" && args.includes("accept")) {
      expect(reply.err).toContain("public turn");
      expect(reply.err).not.toContain("private fixture");
      expect(reply.err).not.toContain("owner/project");
    }
    if (refusal === "planner") {
      expect(reply.err).toContain("configured conductor");
      expect(reply.err).toContain(route);
      expect(reply.err.indexOf("in a terminal")).toBeGreaterThan(reply.err.indexOf(route));
      const next = args.includes("accept") ? "sdlc accept 1 --issue 7 --repo owner/project" : "task handoff " + (args.includes("--sync") ? "--sync" : "--list");
      expect(reply.err).toContain(`cd '${origin.cwd}' && ahub ${next}`);
      expect(reply.err).not.toContain("New public work");
    }
    expect(snapshot()).toEqual(before);
  }
}, 40000);

test("#2702 a shell without a session id needs the native Claude marker, a peer label alone is insufficient", async () => {
  const root = home(), origin = await project(root, "origin"), dest = await project(root, "dest");
  const args = send(dest);
  const blocked = await cli(origin, args, { AGENTHUB_PEER_ID: "claude" });
  expect(blocked.code).not.toBe(0);
  expect(blocked.err).toContain(route);
  expect(dest.board.list()).toHaveLength(1);
  const allowed = await cli(origin, args, { CLAUDECODE: "1" });
  expect(allowed.code, allowed.err).toBe(0);
  expect(dest.board.list()).toHaveLength(2);
}, 30000);

test("#2702 AC5 the CLI keeps the old exact request on older hubs and never retries a refusal", async () => {
  const previous = process.env.CLAUDE_CODE_SESSION_ID;
  const session = process.env.CLAUDE_CODE_SESSION_ID = crypto.randomUUID();
  try {
    for (const features of [[], ["handoff_step"]]) {
      const sent: unknown[] = [];
      const hub = { features, close() {}, request: async (msg: unknown) => { sent.push(msg); return { ok: false, error: "refused" }; } };
      const ctx = {
        args: ["handoff", "--sync"], splitPresentation: () => ({}), outputOptions: () => ({}),
        caller: { role: "tools", peer: "claude" }, projectCatalog: { definitionOf: () => undefined },
        connect: async () => hub, fail: (message: string) => { throw new Error(message); },
      };
      await expect(runTask(ctx as unknown as Parameters<typeof runTask>[0])).rejects.toThrow("refused");
      expect(sent).toEqual([{ t: features.length ? "handoff_step" : "instruction_execute", session, handoff: ["--sync"] }]);
    }
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CODE_SESSION_ID;
    else process.env.CLAUDE_CODE_SESSION_ID = previous;
  }
});

test("#2702 AC4 private input stays in the originating project", async () => {
  const root = home(), origin = await project(root, "origin", "claude", { screen: async () => "pii" }), dest = await project(root, "dest");
  const reply = await cli(origin, send(dest));
  expect(reply.code).not.toBe(0);
  expect(reply.err).toContain("privacy");
  expect(reply.err).not.toContain("New public work");
  expect(origin.board.handoffOutboundOpen()).toHaveLength(0);
  expect(dest.board.list()).toHaveLength(1);
}, 30000);

test("#2702 AC4 a conductor who takes private work during screening cannot send", async () => {
  const root = home(), dest = await project(root, "dest");
  let changed = false;
  const origin: Project = await project(root, "origin", "claude", { screen: async () => {
    if (!changed) {
      const hidden = origin.board.propose("user", { title: "private fixture", class: "test", signals: ["pii"] });
      origin.board.update(hidden.id, "user", "assigned", { owner: "claude", state: "in_progress" });
      changed = true;
    }
    return "clear";
  } });
  const reply = await cli(origin, send(dest));
  expect(changed).toBe(true);
  expect(reply.code).not.toBe(0);
  expect(origin.board.handoffOutboundOpen()).toHaveLength(0);
  expect(dest.board.list()).toHaveLength(1);
}, 30000);

test("#2702 AC4 child, private and external-owner tools cannot enter the handoff or accept paths", async () => {
  for (const owner of ["toolsOwner", "externalOwner", "private"]) for (const msg of [
    { t: "sdlc", op: "accept", id: 1, issue: 7 }, { t: "handoff_step", handoff: ["--sync"] },
    { t: "handoff_step", handoff: ["--project", "destination", "test", "Synthetic"] },
  ]) {
    const c = { role: "tools", peer: "claude", ...(owner === "private" ? {} : { [owner]: {} }) };
    const turns = new Map();
    if (owner === "private") turns.set("claude", { private: true });
    const sock = { data: c, readyState: WebSocket.OPEN };
    const scope = { config: { roles: { claude: ["conductor"] } }, turns, bus: { isRostered: () => true }, contextPii: () => false } as unknown as DaemonScope;
    const reply = await new Promise<Record<string, unknown>>(reply =>
      dispatchControlMessage(scope, { sock, c, msg: { ...msg, rid: 1 }, reply } as unknown as ControlMessage));
    expect(reply.ok).toBe(false);
    expect(reply.error).toContain("configured conductor");
  }
});

test("#2702 handoff_step keeps used, closed and mismatched run instructions exact but accepts the next conversational request", async () => {
  const root = home(), origin = await project(root, "origin"), dest = await project(root, "dest");
  const session = crypto.randomUUID(), cwd = origin.cwd, config = process.env.CLAUDE_CONFIG_DIR!;
  const folder = join(config, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
  mkdirSync(folder, { recursive: true });
  const transcript = join(folder, session + ".jsonl");
  const tools = await ControlClient.connect(origin.stateDir, { role: "tools", peer: "claude", projectRoot: cwd });
  cleanup.push(() => tools.close());
  // The fixture supplies a synthetic transcript only to prepare a consumed receipt.
  // The daemon under test has no managed launch or attached session for this caller.
  const store = new InstructionReceipts(join(origin.stateDir, "hub.db"), async () => ({ session, peer: "claude", home: config, cwd, transcript }));
  cleanup.push(() => store.close());
  const submit = async (args: string) => {
    const promptId = crypto.randomUUID();
    const hook = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli/main.ts"), "instruction-hook"], {
      cwd, env: { ...personEnv(), CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: session, AGENTHUB_PEER_ID: "claude",
        AGENTHUB_PROJECT_DIR: cwd, AGENTHUB_STATE_DIR: origin.stateDir },
      stdin: Buffer.from(JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: session, prompt_id: promptId,
        transcript_path: transcript, cwd, prompt: "/agent-hub:ahub " + args })), stdout: "pipe", stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([new Response(hook.stdout).text(), new Response(hook.stderr).text(), hook.exited]);
    expect(code).toBe(0);
    expect(out + err).not.toContain(args);
    const content = "<command-message>agent-hub:ahub</command-message>\n<command-name>/agent-hub:ahub</command-name>\n<command-args>" + args + "</command-args>";
    writeFileSync(transcript, JSON.stringify({ type: "user", uuid: crypto.randomUUID(), sessionId: session, promptId,
      version: "2.1.329", timestamp: new Date().toISOString(), cwd, isSidechain: false, origin: { kind: "human" }, message: { role: "user", content } }));
  };
  const sendStep = (handoff: string[]) => tools.request({ t: "handoff_step", session, handoff });
  const create = ["--project", dest.id, "test", "New public work"];
  await submit("run task handoff --sync");
  expect((await sendStep(create)).ok).toBe(false);
  const receipt = await store.forPeer("claude").confirmReceipt(session, Date.now());
  expect(receipt?.args).toBe("run task handoff --sync");
  expect(store.consumeExact(receipt!.id, Date.now())).toBe(true);
  store.finishExact(receipt!.id);
  expect((await sendStep(["--sync"])).ok).toBe(false);
  await submit("run task handoff " + create.join(" "));
  store.stop(session);
  expect((await sendStep(create)).ok).toBe(false);
  expect(dest.board.list()).toHaveLength(1);
  expect(origin.board.handoffOutboundOpen()).toHaveLength(0);
  const intent = "Send New public work to project " + dest.id;
  await submit(intent);
  const accepted = await sendStep(create);
  expect(accepted.ok, accepted.error).toBe(true);
  expect(dest.board.list()).toHaveLength(2);
  expect(origin.board.handoffOutboundOpen()).toHaveLength(1);
  // Conversational admission does not use the intent grant.
  expect((await store.forPeer("claude").confirmReceipt(session, Date.now()))?.args).toBe(intent);
  store.stop(session);
  expect((await sendStep(["--sync"])).ok).toBe(true);
}, 60000);

test("#2702 oversized and unavailable screens explain distinct causes without echoing operands", async () => {
  const root = home(), origin = await project(root, "origin", "claude", { screen: async () => { throw new Error("private screen detail"); } });
  const dest = await project(root, "dest");
  const oversized = await cli(origin, [...send(dest).slice(0, -1), "--detail", "가".repeat(2100), "--json"]);
  expect(oversized.code).not.toBe(0);
  expect(oversized.err).toContain(String(SCREEN_MAX_BYTES));
  expect(oversized.err).not.toContain("가가");
  const unavailable = await cli(origin, send(dest));
  expect(unavailable.code).not.toBe(0);
  expect(unavailable.err).toContain("screen is unavailable");
  expect(unavailable.err).not.toContain("private screen detail");
  expect(unavailable.err).not.toContain("New public work");
  expect(origin.board.handoffOutboundOpen()).toHaveLength(0);
  expect(dest.board.list()).toHaveLength(1);
}, 30000);
