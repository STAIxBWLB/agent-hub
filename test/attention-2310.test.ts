import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDaemonStatus } from "../src/hub/daemon-status.ts";
import { PROTOCOL } from "../src/hub/control-client.ts";
import { createProvider, default as plugin } from "../src/ui/plugin.ts";
import type { Lifecycle, ProjectRecord } from "../src/hub/manager.ts";

const dirs: string[] = [];
const servers: { stop(force?: boolean): void }[] = [];
afterEach(() => { for (const server of servers.splice(0)) server.stop(true); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function statusScope(approvals = 1) {
  const expiresAt = Date.now() + 60_000;
  const permissions = new Map(Array.from({ length: approvals }, (_, index) => [`permission-${index}`, {
    push: "", peer: "codex", createdAt: 100, expiresAt, done: () => true,
  }]));
  return {
    bus: { peers: new Map(), storageError: undefined, stateOf: () => "idle" },
    permissions, pendingPermissionDefaults: new Map(), taskPortsRuntime: { questionStore: { list: () => [{ set: "set-1", peer: "codex", created: 101 }] } },
    recoveryOperationId: undefined, unreadResults: () => [], paneWatch: { blocked: () => [] }, budget: { status: () => ({}) },
    windowRow: () => ({}), server: { port: 0 }, definitionOf: () => undefined, jcodeDetached: new Map(), kimiSessionMode: undefined,
    startMode: () => undefined, startCommand: () => "", starting: new Map(),
  } as any;
}

test("#2310 status keeps legacy needs.first approval and expiry beside judgment, while the ordinary JSON stays bounded", () => {
  const finish = createDaemonStatus(statusScope(10_000));
  const status = finish({ peers: {} }, [], [], [], false, false, []);
  expect(status.needs).toMatchObject({ act: 10_001, first: { kind: "approval", level: "act", peer: "codex" } });
  expect(status.needs.first.until).toBeGreaterThan(Date.now());
  expect(status.needs.first).not.toHaveProperty("class");
  expect(status).not.toHaveProperty("attentionItems");
  expect(status).not.toHaveProperty("attentionInput");
  expect(Buffer.byteLength(JSON.stringify(status))).toBeLessThan(256 * 1024);
  expect(status.needs.act).toBe(10_001); // all existing needs remain counted; the status view does not truncate them
});

test("#2310 the full console-only list remains untruncated and old inbox group values still render", async () => {
  const home = mkdtempSync(join(tmpdir(), "ahub-attention-2310-")); dirs.push(home);
  const project: ProjectRecord = { id: "p1", root: "/tmp/attention-project", stateDir: join(home, "state"), basePort: 4700, instanceId: "i1", pid: 42 };
  const registry = { get: (id: string) => id === project.id ? project : undefined, list: () => [project], close() {} } as any;
  const lifecycle: Lifecycle = { inspectProject: async () => ({ state: "running", status: { instanceId: "i1", peers: {} } }), startProject: async () => ({}), stopProject: async () => ({}) };
  const permissions = Array.from({ length: 160 }, (_, index) => ({ id: `perm-${index}`, peer: "codex", title: `permission ${index}`, createdAt: 100 + index,
    options: [{ optionId: "yes", kind: "allow_once", name: "Allow" }] }));
  const hub = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req, server) { if (server.upgrade(req)) return; return new Response("no", { status: 400 }); }, websocket: {
    message(ws, data) {
      const message = JSON.parse(String(data));
      if (message.t === "hello") return void ws.send(JSON.stringify({ rid: message.rid, t: "welcome", cwd: project.root, projectId: project.id, instanceId: "i1" }));
      if (message.t === "ui_snapshot") return void ws.send(JSON.stringify({ rid: message.rid, ok: true, cursor: 1, peers: {}, permissions, tasks: [], questions: [], results: { unread: [], moreUnread: 0 }, status: { peers: {} }, events: [] }));
    },
  } });
  servers.push(hub); mkdirSync(project.stateDir, { recursive: true });
  writeFileSync(join(project.stateDir, "status.json"), JSON.stringify({ pid: process.pid, controlPort: hub.port, protocol: PROTOCOL, cwd: project.root, projectId: "p1", instanceId: "i1" }));
  writeFileSync(join(project.stateDir, "control-token"), "fixture-token");
  const provider = createProvider({ home, registry, lifecycle });
  const inbox = await provider.snapshot({ after: 0, panel: "inbox" }) as { items: { group: string }[]; more: number };
  expect(inbox.items).toHaveLength(50);
  expect(inbox.more).toBe(110);
  expect(new Set(inbox.items.map(item => item.group))).toEqual(new Set(["decision"]));
  expect(plugin.manifest.capabilities?.inbox).toBe(true);
});
