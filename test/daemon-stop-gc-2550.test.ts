import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Budget } from "../src/hub/budget.ts";
import { CompletionStore } from "../src/hub/completions-store.ts";
import { ControlClient } from "../src/hub/control-client.ts";
import { DEFAULT_CONFIG, startDaemon, type DaemonOptions } from "../src/hub/daemon.ts";
import { HUB, newEnvelope } from "../src/hub/envelope.ts";
import { MemoryClient } from "../src/memory/client.ts";
import { InvocationLedger } from "../src/hub/invocations.ts";
import { BasePeer } from "../src/hub/peers.ts";
import { realPath } from "../src/hub/project.ts";
import { QuestionStore } from "../src/hub/questions.ts";
import { idFor, Registry, type Project } from "../src/hub/registry.ts";
import { ProposalStore } from "../src/hub/supervision-proposals.ts";
import { UsageRollup } from "../src/hub/usage-rollup.ts";
import { runCompanionCli } from "./helpers/cli-rig.ts";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const undo of cleanup.splice(0).reverse()) undo(); });

function fixture() {
  const base = realPath(mkdtempSync(join(tmpdir(), "ahub-stop-gc-")));
  const home = join(base, "home");
  const previous = process.env.AGENTHUB_HOME;
  process.env.AGENTHUB_HOME = home;
  cleanup.push(() => {
    if (previous === undefined) delete process.env.AGENTHUB_HOME;
    else process.env.AGENTHUB_HOME = previous;
    rmSync(base, { recursive: true, force: true });
  });
  const registry = new Registry(join(home, "registry.db"));
  cleanup.push(() => registry.close());
  const add = (name: string) => {
    const root = join(base, name);
    mkdirSync(join(root, ".agenthub", "state"), { recursive: true });
    const project = registry.register(root);
    writeFileSync(join(project.stateDir, "project.json"), JSON.stringify({ root, projectId: project.id }));
    return project;
  };
  return { base, home, registry, add };
}

function start(project: Project, piiScreen?: DaemonOptions["piiScreen"]) {
  return startDaemon({
    piiScreen, cwd: project.root, stateDir: project.stateDir, projectId: project.id,
    controlPort: 0, codexAppPort: 0, codexProxyPort: 0, configWatch: false, notifier() {},
    config: {
      ...DEFAULT_CONFIG, batch_ms: 0,
      memory: { ...DEFAULT_CONFIG.memory, enabled: false, native: false },
      snapshots: { ...DEFAULT_CONFIG.snapshots, enabled: false },
      inference: { ...DEFAULT_CONFIG.inference, enabled: false },
      pi: { ...DEFAULT_CONFIG.pi, enabled: false, auto_start: false },
      research: { ...DEFAULT_CONFIG.research, enabled: false },
      task_sweep: { ...DEFAULT_CONFIG.task_sweep, enabled: false },
      approvals: { ...DEFAULT_CONFIG.approvals, notify: false },
    },
  });
}

async function files(project: Project) {
  // Let the stop call stack unwind before collection. The last close can remove the WAL.
  const db = await stat(join(project.stateDir, "hub.db"), { bigint: true });
  const wal = statSync(join(project.stateDir, "hub.db-wal"), { bigint: true, throwIfNoEntry: false });
  const stamp = ({ size, ino, mtimeNs }: typeof db) => ({ size, ino, mtimeNs });
  return { db: stamp(db), wal: wal && stamp(wal) };
}

test("collecting a stopped daemon leaves both hub.db and its WAL unchanged (#2550)", async () => {
  const project = fixture().add("source");
  await (await start(project)).stop();
  const before = await files(project);
  expect(before.db.size).toBeGreaterThan(0n);
  Bun.gc(true);
  expect(await files(project)).toEqual(before);
});

const connect = (project: Project) => ControlClient.connect(project.stateDir, {
  role: "console", projectRoot: project.root, projectId: project.id,
});

async function handoff(origin: Project, target: Project) {
  const source = await start(origin);
  try {
    const destination = await start(target);
    try {
      const client = await connect(origin);
      try {
        const reply = await client.request({ t: "task", op: "hub_task_handoff", args: {
          project: target.id, title: "Survives collection", class: "implement",
        } });
        expect(reply.ok, JSON.stringify(reply)).toBe(true);
      } finally { client.close(); }
    } finally { await destination.stop(); }
  } finally { await source.stop(); }
}

test("GC between CLI preview and confirmation preserves the two-daemon move and handoff (#2550)", async () => {
  const { base, home, registry, add } = fixture();
  const origin = add("origin"), target = add("target");
  await handoff(origin, target);
  const moved = join(base, "moved");
  renameSync(target.root, moved);
  const args = ["projects", "move", target.id, moved];
  const preview = await runCompanionCli(home, base, args);
  expect(preview.code, preview.stderr).toBe(0);
  const token = /--confirm (\S+)/.exec(preview.stdout)?.[1];
  expect(token).toBeDefined();
  Bun.gc(true);
  const confirm = await runCompanionCli(home, base, [...args, "--confirm", token!]);
  expect(confirm.code, confirm.stderr).toBe(0);
  const next = registry.get(idFor(moved))!;
  expect(next.basePort).toBe(target.basePort);
  const destination = await start(next);
  try {
    const client = await connect(next);
    try {
      const result = await client.request({ t: "task", op: "task_show", args: { id: 1 } });
      expect(JSON.parse(result.text)).toMatchObject({ title: "Survives collection" });
    } finally { client.close(); }
    const source = await start(origin);
    try {
      const list = await runCompanionCli(home, base, ["--project", origin.id, "task", "handoff", "--list", "--json"]);
      expect(list.code, list.stderr).toBe(0);
      expect(JSON.parse(list.stdout).handoffs).toEqual([expect.objectContaining({ remoteProject: next.id, reach: "reachable" })]);
    } finally { await source.stop(); }
  } finally { await destination.stop(); }
}, 30_000);

for (const failing of [Budget, CompletionStore]) {
  test(`stop drains peers and closes each store once even when ${failing.name}.close throws (#2550)`, async () => {
    const daemon = await start(fixture().add("source"));
    const events: string[] = [];
    class Peer extends BasePeer {
      async deliver() {}
      async start() { this.setState("idle"); }
      async stop() { this.setState("offline"); events.push("peer drained"); }
    }
    const peer = new Peer("kimi");
    daemon.bus.add(peer);
    await peer.start();
    const stores = [Budget, CompletionStore, InvocationLedger, QuestionStore, UsageRollup, ProposalStore];
    for (const store of stores) {
      const original = store.prototype.close;
      store.prototype.close = function () {
        events.push(store.name);
        original.call(this);
        if (store === failing) throw new Error("fixture close failed");
      };
      cleanup.push(() => { store.prototype.close = original; });
    }
    await Promise.all([daemon.stop(), daemon.stop(), daemon.stopped]);
    expect(events[0]).toBe("peer drained");
    expect(events.slice(1).sort()).toEqual(stores.map(store => store.name).sort());
  });
}

test("stop withholds a pending answer before closing the ledger and ignores a late clear verdict (#2550)", async () => {
  const project = fixture().add("source");
  writeFileSync(join(project.root, ".agenthub", "routing.toml"),
    '[local]\nroute = "hub/stage"\nfixed_model = "coding"\n[signals]\npii_screen = "local"\n[constraints]\npii = "local_only"\n');
  const verdict = Promise.withResolvers<{ label: "clear"; ms: number }>();
  const answer = "pending-answer-marker";
  let entered = false;
  const daemon = await start(project, async text => {
    if (text !== answer) return { label: "clear", ms: 1 };
    entered = true;
    return verdict.promise;
  });
  const request = newEnvelope(HUB, "read", { kind: "invocation", to: ["kimi"] });
  request.refs = { invocation: request.id };
  const ledger = new InvocationLedger(join(project.stateDir, "hub.db"));
  try {
    ledger.open({ id: request.id, trace: request.trace, caller: "codex", target: "kimi", capability: "read",
      digest: "a".repeat(64), class: "read", args: {}, timeoutMs: 60_000 });
    ledger.markDelivered(request.id);
    expect(daemon.bus.onAnswer!("kimi", answer, [request])).toBe(true);
    expect(entered).toBe(true);
    await daemon.stop();
    const stopped = ledger.get(request.id);
    expect(stopped).toMatchObject({ outcome: "withheld", resultBytes: 0 });
    verdict.resolve({ label: "clear", ms: 1 });
    await stat(join(project.stateDir, "hub.db"));
    expect(ledger.get(request.id)).toEqual(stopped);
    for (const filename of ["events.jsonl", "hub.log"]) {
      expect(readFileSync(join(project.stateDir, filename), "utf8")).not.toContain(answer);
    }
  } finally {
    verdict.resolve({ label: "clear", ms: 1 });
    ledger.close();
    await daemon.stop();
  }
});

test("a memory close error does not strand later stores or disclose private error text (#2550)", async () => {
  const project = fixture().add("source");
  const daemon = await start(project);
  const memory = MemoryClient.prototype.close, ledger = InvocationLedger.prototype.close;
  let count = 0;
  MemoryClient.prototype.close = function () {
    memory.call(this);
    throw Object.assign(new Error("private-close-marker"), { code: "SQLITE_BUSY" });
  };
  InvocationLedger.prototype.close = function () { count++; ledger.call(this); };
  try { await daemon.stop(); }
  finally { MemoryClient.prototype.close = memory; InvocationLedger.prototype.close = ledger; }
  expect(count).toBe(1);
  const log = readFileSync(join(project.stateDir, "hub.log"), "utf8");
  expect(log).toMatch(/MemoryClient.*SQLITE_BUSY.*[Cc]heck/);
  expect(log).not.toContain("private-close-marker");
});
