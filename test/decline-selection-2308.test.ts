import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { DEFAULT_CONFIG, startDaemon } from "../src/hub/daemon.ts";
import { ControlClient } from "../src/hub/control-client.ts";
import { realPath } from "../src/hub/project.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) await fn(); });

async function rig() {
  const root = realPath(mkdtempSync(join(tmpdir(), "ahub-decline-selection-2308-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, "state");
  const daemon = await startDaemon({ cwd: root, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0,
    config: { ...DEFAULT_CONFIG, peers: { kimi: { start_mode: "headless" } }, batch_ms: 0,
      memory: { ...DEFAULT_CONFIG.memory, enabled: false }, snapshots: { ...DEFAULT_CONFIG.snapshots, enabled: false },
      pi: { ...DEFAULT_CONFIG.pi, enabled: false }, kimi_cmd: [process.execPath, join(import.meta.dir, "fakes/acp-server.ts")] } });
  cleanups.push(() => daemon.stop());
  const console_ = await ControlClient.connect(stateDir, { role: "console" }); cleanups.push(() => console_.close());
  expect((await console_.request({ t: "start", peer: "kimi" })).ok).toBe(true);
  const tools = await ControlClient.connect(stateDir, { role: "tools", peer: "kimi" }); cleanups.push(() => tools.close());
  const op = (client: ControlClient, name: string, args: Record<string, unknown>) => client.request({ t: "task", op: name, args }, 15000);
  const show = async (id: number) => JSON.parse((await op(tools, "task_show", { id })).text) as { history: { event: string; [key: string]: unknown }[]; owner?: string; created: number };
  const history = (id: number) => {
    const db = new Database(join(stateDir, "hub.db"), { readonly: true });
    try { return JSON.parse((db.query("SELECT history FROM tasks WHERE id = ?").get(id) as { history: string }).history) as { event: string; [key: string]: unknown }[]; }
    finally { db.close(); }
  };
  const propose = async (title: string, owner: boolean) => {
    const result = await op(console_, "hub_task_propose", { title, class: "implement", ...(owner ? { owner: "kimi" } : {}) });
    expect(result.ok, String(result.error ?? result.text)).toBe(true);
    return Number(/#(\d+)/.exec(String(result.text))![1]);
  };
  const accept = async (id: number) => expect((await op(tools, "hub_task_accept", { id })).ok).toBe(true);
  return { daemon, console_, tools, op, propose, accept, show, history };
}

test("hub_task_decline rejects malformed D1 classes and order blockers before writing history", async () => {
  const r = await rig(), id = await r.propose("classify a decline", true); await r.accept(id);
  const before = JSON.stringify(r.history(id));
  for (const args of [
    { id, reason: "bad class", class: "unknown" },
    { id, reason: "bad blockers", class: "order", waits_for: ["not-an-id"] },
    { id, reason: "missing blockers", class: "order" },
  ]) {
    const refused = await r.op(r.tools, "hub_task_decline", args);
    expect(refused.ok).toBe(false);
    expect(JSON.stringify(r.history(id))).toBe(before);
  }
  const declined = await r.op(r.tools, "hub_task_decline", { id, reason: "cannot do this", class: "capability" });
  expect(declined.ok, String(declined.error ?? declined.text)).toBe(true);
  expect(r.history(id).findLast(row => row.event === "declined")).toMatchObject({ decline: { class: "capability" } });
});

test("order decline persists named blockers, leaves a sibling eligible to the automatic selector, and reads legacy capacity", async () => {
  const r = await rig();
  const blocker = await r.propose("finish prerequisite", true); await r.accept(blocker);
  const waiting = await r.propose("wait for prerequisite", true); await r.accept(waiting);
  const result = await r.op(r.tools, "hub_task_decline", { id: waiting, reason: "finish prerequisite first", class: "order", waits_for: [blocker] });
  expect(result.ok, String(result.error ?? result.text)).toBe(true);
  const record = r.history(waiting).findLast(row => row.event === "declined");
  expect(record?.decline).toMatchObject({ class: "order", waitsFor: [blocker] });

  const sibling = await r.propose("unrelated sibling", false);
  expect((await r.show(sibling)).owner).toBe("kimi");
  expect((await r.op(r.tools, "hub_task_done", { id: sibling, summary: "completed unrelated sibling" })).ok).toBe(true);

  const legacy = await r.propose("legacy capacity row", true); await r.accept(legacy);
  const capacityDecline = await r.op(r.tools, "hub_task_decline", { id: legacy, reason: "busy", capacity: true });
  expect(capacityDecline.ok, String(capacityDecline.error ?? capacityDecline.text)).toBe(true);
  const saved = r.history(legacy).findLast(entry => entry.event === "declined");
  expect(saved).toMatchObject({ capacity: true, decline: { class: "capacity" } }); // the legacy boolean is persisted as the structured capacity class
});
