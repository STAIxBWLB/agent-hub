import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { personEnv } from "../src/hub/child-process.ts";
import { ControlClient } from "../src/hub/control-client.ts";
import { DEFAULT_CONFIG, startDaemon } from "../src/hub/daemon.ts";
import type { Envelope } from "../src/hub/envelope.ts";
import { BasePeer } from "../src/hub/peers.ts";
import { realPath } from "../src/hub/project.ts";
import { Registry } from "../src/hub/registry.ts";
import { until8000MsAt20MsWithLabel as until } from "./helpers/until.ts";

class Recipient extends BasePeer {
  received: Envelope[] = [];
  async start() { this.setState("idle"); }
  async stop() { this.setState("offline"); }
  async deliver(envs: Envelope[], id?: string) {
    this.received.push(...envs);
    if (id) this.delivery({ id, state: "completed" });
  }
}

const wait = "waiting for conductor triage";
const task = (client: ControlClient, op: string, args: Record<string, unknown> = {}) => client.request({ t: "task", op, args });

async function target(root: string, projectId: string) {
  const stateDir = join(root, ".agenthub", "state");
  const daemon = await startDaemon({ cwd: root, stateDir, projectId, controlPort: 0, codexAppPort: 0, codexProxyPort: 0, configWatch: false, notifier: () => {},
    config: { ...DEFAULT_CONFIG, roles: { claude: ["conductor", "planner"], codex: ["implementer"] }, batch_ms: 0,
      memory: { ...DEFAULT_CONFIG.memory, enabled: false, native: false }, snapshots: { ...DEFAULT_CONFIG.snapshots, enabled: false },
      inference: { ...DEFAULT_CONFIG.inference, enabled: false }, mlx: { ...DEFAULT_CONFIG.mlx, enabled: false },
      pi: { ...DEFAULT_CONFIG.pi, enabled: false, auto_start: false }, research: { ...DEFAULT_CONFIG.research, enabled: false },
      task_sweep: { ...DEFAULT_CONFIG.task_sweep, enabled: false }, approvals: { ...DEFAULT_CONFIG.approvals, notify: false } } });
  const clients: ControlClient[] = [];
  const connect = async (peer?: string) => {
    const client = await ControlClient.connect(stateDir, peer ? { role: "tools", peer, projectRoot: root } : { role: "console", projectRoot: root });
    clients.push(client);
    return client;
  };
  const close = async () => { for (const client of clients) client.close(); await daemon.stop(); };
  try {
    const lead = new Recipient("claude"), worker = new Recipient("codex");
    for (const peer of [lead, worker]) { daemon.bus.add(peer); await peer.start(); }
    const person = await connect(), conductor = await connect("claude"), codex = await connect("codex");
    const show = async () => JSON.parse((await task(person, "task_show", { id: 1 })).text);
    return { person, conductor, codex, lead, worker, show, close };
  } catch (error) { await close(); throw error; }
}

async function cli(root: string, ...args: string[]) {
  const env = personEnv({ ...process.env, NO_COLOR: "1", COLUMNS: "80" });
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli/main.ts"), "--project", root, ...args],
    { cwd: root, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  expect(await proc.exited, stderr).toBe(0);
  return stdout;
}

test("#2498 target daemon, CLI and tools agree on the hold, including after a restart and key replay", async () => {
  const base = realPath(mkdtempSync(join(tmpdir(), "ahub-triage-2498-")));
  const root = join(base, "target"), home = join(base, "AGENTHUB_HOME");
  const keys = ["AGENTHUB_HOME", "HOME", "CLAUDE_CONFIG_DIR", "AMEM_HOME", "KIMI_CODE_HOME"] as const;
  const saved = keys.map(key => [key, process.env[key]] as const);
  let b: Awaited<ReturnType<typeof target>> | undefined;
  try {
    for (const key of keys) { process.env[key] = join(base, key); mkdirSync(join(base, key)); }
    mkdirSync(join(root, ".agenthub", "state"), { recursive: true });
    writeFileSync(join(root, ".agenthub", "config.json"), "{}");
    const registry = new Registry(join(home, "registry.db"));
    const { id } = registry.register(root);
    registry.close();
    const request = { t: "task_handoff", origin: { projectId: "other-project", peer: "jcode" },
      request: { class: "implement", title: "An incoming change whose title is too long for the board column", handoffKey: crypto.randomUUID() } };
    b = await target(root, id);
    expect(await b.person.request(request)).toMatchObject({ ok: true, task: 1, state: "proposed", note: expect.stringContaining(wait) });
    await until(() => b!.lead.received.some(env => env.kind === "task" && env.body.includes(wait)), "initial handoff notice");
    expect(b.lead.received.filter(env => env.kind === "task" && env.body.includes(wait))).toHaveLength(1);
    const before = await b.show();
    expect(before).toMatchObject({ owner: null, planner: "claude", handoffTriage: expect.stringContaining(wait) });
    for (const args of [{}, { detail: true }]) {
      const page = JSON.parse((await task(b.conductor, "hub_task_list", args)).text);
      expect(page.tasks).toMatchObject([{ id: 1, handoffTriage: expect.stringContaining(wait) }]);
    }
    for (const op of ["hub_task_accept", "hub_task_assign"]) {
      const refused = await task(b.codex, op, { id: 1, ...(op === "hub_task_assign" ? { peer: "codex" } : {}) });
      expect(refused.ok).toBe(false);
      expect(refused.error).toContain(wait);
    }
    expect((await b.show()).history).toEqual(before.history);
    expect(await cli(root, "task", "show", "1")).toContain(wait);
    expect(await cli(root, "board")).toContain(wait);
    expect(JSON.parse(await cli(root, "task", "show", "1", "--json")).handoffTriage).toContain(wait);
    expect(b.worker.received.some(env => env.refs?.taskOffer)).toBe(false);
    await b.close();
    b = undefined;
    b = await target(root, id);
    expect(await b.person.request(request)).toMatchObject({ ok: true, task: 1, state: "proposed", replayed: true, note: expect.stringContaining(wait) });
    expect(await b.show()).toMatchObject({ owner: null, handoffTriage: expect.stringContaining(wait) });
    expect(b.lead.received.some(env => env.kind === "task" && env.body.includes(wait))).toBe(false);
    expect(b.worker.received.some(env => env.refs?.taskOffer)).toBe(false);
    const assigned = await task(b.conductor, "hub_task_assign", { id: 1, peer: "codex" });
    expect(assigned.ok, assigned.error).toBe(true);
    const after = await b.show();
    expect(after.owner).toBe("codex");
    expect(after.handoffTriage).toBeUndefined();
  } finally {
    await b?.close();
    for (const [key, value] of saved) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    rmSync(base, { recursive: true, force: true });
  }
}, 60_000);
