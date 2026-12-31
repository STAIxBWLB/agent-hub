import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import plugin, { createProvider } from "../src/ui/plugin.ts";
import { guidancePanelAssets } from "../src/ui/guidance-panel.ts";
import { DASHBOARD_VIEWS, renderDashboard } from "../src/hub/ui.ts";
import type { ConsoleProvider } from "@staix/agent-console/contract";
import type { Lifecycle, ProjectRecord } from "../src/hub/manager.ts";
import { ControlClient, PROTOCOL } from "../src/hub/control-client.ts";
import { DEFAULT_CONFIG, startDaemon } from "../src/hub/daemon.ts";
import { Board } from "../src/hub/board.ts";
import { realPath } from "../src/hub/project.ts";
import { renderExecutionLineage, validateLineageReply } from "../src/cli/lineage.ts";
import { PanelElement } from "./helpers/panel-element.ts";
import { until500TriesAt10Ms as until } from "./helpers/until.ts";

// #1220 T3: the acon console reads the same admitted lineage page the CLI prints, over the console role's own
// control message, and nothing here links, probes or executes.
const task = { v: 1 as const, tool: "ahub" as const, projectKey: "fixture-project", kind: "task", id: "7" };
const attempt = { ...task, kind: "attempt", id: "ra-0123456789ab" };
const page = { state: "available" as const, nodes: [{ ref: task, state: "in_progress", strength: "host-observed" as const }, { ref: attempt, state: "failed", strength: "runner-attested" as const }],
  edges: [{ from: task, to: attempt, relation: "attempted" as const, strength: "host-observed" as const }], truncated: false };

const dirs: string[] = [];
const servers: { stop(force?: boolean): unknown }[] = [];
afterEach(async () => { for (const s of servers.splice(0).reverse()) await s.stop(true); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "ahub-lineage-console-")); dirs.push(home);
  const project: ProjectRecord = { id: "p1", root: "/tmp/lineage-project", stateDir: join(home, "state"), basePort: 4700, instanceId: "i1", pid: 42 };
  const registry = { get: (id: string) => id === project.id ? project : undefined, list: () => [project], close() {} } as any;
  const lifecycle: Lifecycle = { inspectProject: async () => ({ state: "running", status: { instanceId: "i1", peers: {} } }), startProject: async () => ({}), stopProject: async () => {} };
  const hellos: Record<string, unknown>[] = [], requests: Record<string, unknown>[] = [], actions: Record<string, unknown>[] = [];
  let reply: Record<string, unknown> = { ok: true, lineage: page };
  const hub = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req, server) { if (server.upgrade(req)) return; return new Response("no", { status: 400 }); }, websocket: {
    message(ws, data) {
      const m = JSON.parse(String(data));
      if (m.t === "hello") { hellos.push(m); return void ws.send(JSON.stringify({ rid: m.rid, t: "welcome", cwd: project.root, projectId: project.id, instanceId: "i1" })); }
      if (m.t === "lineage_show" || m.t === "evidence_show") { requests.push(m); return void ws.send(JSON.stringify({ rid: m.rid, ...reply })); }
      if (m.t === "ui_action") { actions.push(m.action); return void ws.send(JSON.stringify({ rid: m.rid, ok: true })); }
      if (m.t === "board_revision") return void ws.send(JSON.stringify({ rid: m.rid, ok: true, boardRevision: 3 }));
      return void ws.send(JSON.stringify({ rid: m.rid, ok: true, cursor: 1, peers: {}, permissions: [], tasks: [], events: [] }));
    },
  } });
  servers.push(hub);
  mkdirSync(project.stateDir, { recursive: true });
  writeFileSync(join(project.stateDir, "status.json"), JSON.stringify({ pid: process.pid, controlPort: hub.port, protocol: PROTOCOL, cwd: project.root, projectId: project.id, instanceId: "i1" }));
  writeFileSync(join(project.stateDir, "control-token"), "scripted-token");
  return { provider: createProvider({ home, registry, lifecycle }), hellos, requests, actions, setReply: (value: Record<string, unknown>) => { reply = value; } };
}

describe("acon lineage provider port (#1220 T3)", () => {
  test("atex build appears as metadata without a navigation action", async () => {
    const { provider, setReply, actions } = fixture();
    const build = { v: 1 as const, tool: "atex" as const, projectKey: "writing-project", kind: "build", id: "receipt-1", sha256: "a".repeat(64) };
    setReply({ ok: true, lineage: { ...page, nodes: [...page.nodes, { ref: build, state: "declared", strength: "declared" }] } });
    const reply = await provider.snapshot({ after: 0, panel: "lineage", projectId: "p1", instanceId: "i1", taskId: 7 });
    expect(reply.ok).toBe(true);
    const lines = (reply.lines as string[]).join("\n");
    expect(lines).toContain("atex"); expect(lines).toContain("build"); expect(lines).toContain("a".repeat(64));
    expect(actions).toEqual([]);
  });
  test("the console answers with the page the CLI prints, over the console role's own control message", async () => {
    const { provider, hellos, requests, actions } = fixture();
    const reply = await provider.snapshot({ after: 0, panel: "lineage", projectId: "p1", instanceId: "i1", taskId: 7 });
    // AC5's equivalence: the console's lines are the CLI's lines for the same admitted page.
    expect(reply).toEqual({ ok: true, panel: "lineage", lineage: page, lines: renderExecutionLineage(validateLineageReply(page)) });
    expect(hellos[0]).toMatchObject({ role: "console", projectId: "p1", instanceId: "i1" });
    // The closed selector list, and nothing this plugin or the page added: no project, instance, panel or injection.
    const { rid, ...sent } = requests[0] as Record<string, unknown>;
    expect(typeof rid).toBe("number");
    expect(sent).toEqual({ t: "lineage_show", taskId: 7 });
    expect(actions).toEqual([]);
  });

  test("lineage reading executes nothing and adds no dashboard panel or action", async () => {
    const { provider, actions } = fixture();
    expect(plugin.manifest.panels.map((panel) => panel.id)).toEqual([...DASHBOARD_VIEWS, "guidance"]);
    expect(plugin.manifest.capabilities).toMatchObject({ reads: ["lineage", "evidence"] });
    const tabs = [...renderDashboard().markup.matchAll(/data-view-target="([^"]+)"/g)].map((match) => match[1]);
    expect(tabs.length).toBeGreaterThan(0);
    expect(tabs).not.toContain("lineage");
    expect(tabs).not.toContain("evidence");
    expect((plugin.manifest.capabilities?.actions ?? []).some(name => name.startsWith("evidence"))).toBe(false);
    expect((plugin.manifest.capabilities?.actions ?? []).some((name) => name.startsWith("lineage"))).toBe(false);
    for (const query of [{ taskId: 7 }, { attemptId: attempt.id }, { root: task, task: { id: 7, created: 100 }, nodes: 5, edges: 2, bytes: 4096, cursor: "opaque_cursor" }]) {
      expect((await provider.snapshot({ after: 0, panel: "lineage", projectId: "p1", instanceId: "i1", ...query })).ok).toBe(true);
    }
    expect(actions).toEqual([]);
  });

  test("an unavailable source stays a refusal and a truncated page keeps its cursor", async () => {
    const { provider, setReply } = fixture();
    for (const value of [{ state: "unavailable" }, { state: "unavailable", reason: "withheld" }, { state: "unavailable", reason: "cursor_invalid" }]) {
      setReply({ ok: true, lineage: value });
      const reply = await provider.snapshot({ after: 0, panel: "lineage", projectId: "p1", instanceId: "i1", taskId: 7 });
      expect(reply).toMatchObject({ ok: true, panel: "lineage", lineage: value });
      const lines = (reply.lines as string[]).join("\n");
      expect(lines).not.toContain("Page complete.");
      expect(lines).not.toContain("Execution lineage (metadata only)");
      expect(reply.lines).toEqual(renderExecutionLineage(validateLineageReply(value)));
    }
    setReply({ ok: true, lineage: { ...page, truncated: true, cursor: "opaque_cursor" } });
    const truncated = await provider.snapshot({ after: 0, panel: "lineage", projectId: "p1", instanceId: "i1", taskId: 7, cursor: "opaque_cursor" });
    expect(truncated.lineage).toMatchObject({ truncated: true, cursor: "opaque_cursor" });
    expect((truncated.lines as string[]).join("\n")).toContain("same root and bounds with --cursor opaque_cursor");
  });

  test("a selector the query does not name is dropped, never forwarded or read as authority", async () => {
    const { provider, requests } = fixture();
    expect((await provider.snapshot({ after: 0, panel: "lineage", projectId: "p1", instanceId: "i1", taskId: 7, taskTitle: "private title", root: undefined })).ok).toBe(true);
    const { rid: _rid, ...sent } = requests[0] as Record<string, unknown>;
    expect(sent).toEqual({ t: "lineage_show", taskId: 7 });
    expect(sent).not.toHaveProperty("taskTitle");
    expect(sent).not.toHaveProperty("root");
    expect(sent).not.toHaveProperty("instanceId");
    expect(sent).not.toHaveProperty("panel");
  });

  test("an unknown project, a missing instance and a malformed reply are refused, never rendered", async () => {
    const { provider, requests, setReply } = fixture();
    expect(await provider.snapshot({ after: 0, panel: "lineage", projectId: "p9", instanceId: "i1", taskId: 7 })).toEqual({ ok: false, panel: "lineage", error: "unknown project" });
    expect(await provider.snapshot({ after: 0, panel: "lineage", projectId: "p1", instanceId: "", taskId: 7 })).toEqual({ ok: false, panel: "lineage", error: "expected daemon instance is required" });
    expect(requests).toEqual([]);
    setReply({ ok: false, error: "lineage read failed" });
    expect(await provider.snapshot({ after: 0, panel: "lineage", projectId: "p1", instanceId: "i1", taskId: 7 })).toEqual({ ok: false, panel: "lineage", error: "lineage read failed" });
    for (const value of [{ ...page, cursor: "cursor_on_complete" }, { ...page, truncated: true }, { state: "unavailable", hiddenCount: 1 },
      { state: "available", nodes: [], edges: [] }, { ...page, nodes: [{ ...page.nodes[0], body: "private payload" }] },
      { ...page, edges: [{ from: task, to: { ...task, tool: "ares", projectKey: "outside-project", kind: "output", id: "opaque-output" }, relation: "produced", strength: "host-observed" }] }]) {
      setReply({ ok: true, lineage: value });
      const refused = await provider.snapshot({ after: 0, panel: "lineage", projectId: "p1", instanceId: "i1", taskId: 7 });
      expect(refused.ok).toBe(false);
      expect(String(refused.error)).toContain("unsupported shape");
      expect(refused).not.toHaveProperty("lineage");
      expect(refused).not.toHaveProperty("lines");
    }
  });
});

/** The published console at `specifier`, serving this plugin's own module and manifest through its real loader and routes. */
async function openConsole(specifier: string) {
  const contract = import.meta.resolve(`${specifier}/contract`);
  const { version } = JSON.parse(readFileSync(new URL("../package.json", contract), "utf8"));
  const { loadPlugins } = await import(new URL("./plugins.ts", contract).href);
  const { startServer } = await import(new URL("./server.ts", contract).href);
  const home = mkdtempSync(join(tmpdir(), "ahub-lineage-acon-"));
  dirs.push(home);
  const module = fileURLToPath(new URL("../src/ui/plugin.ts", import.meta.url));
  const sha256 = createHash("sha256").update(readFileSync(module)).digest("hex");
  const plugins = await loadPlugins({ dir: home, entries: [{ tool: "ahub", file: module, module, sha256, status: "verified" }] }, { home, log: () => {} });
  const start = async () => {
    const acon = startServer({ home, plugins, pluginsDir: home, version, log: () => {} });
    servers.push(acon);
    const headers = { "Content-Type": "application/json", Origin: acon.origin };
    const login = await fetch(acon.origin + "/session", { method: "POST", headers,
      body: JSON.stringify({ ticket: new URL(acon.issue()).hash.slice(1) }) });
    expect(login.status).toBe(200);
    const cookie = login.headers.get("Set-Cookie")?.split(";")[0];
    expect(cookie).toBeDefined();
    await login.json();
    return {
      post: async (path: string, body: unknown, extra: Record<string, string> = {}) => {
        const response = await fetch(acon.origin + path, { method: "POST", headers: { ...headers, ...extra, Cookie: cookie! }, body: JSON.stringify(body) });
        return { status: response.status, data: await response.json() as any };
      },
      /** One part of the shipped shell, so a test runs its real poll gate or panel transport. */
      shellSource: async (first: string, next: string) => {
        const shell = await (await fetch(acon.origin + "/shell.js")).text();
        const from = shell.indexOf(first), end = shell.indexOf(next, from);
        expect(from).toBeGreaterThanOrEqual(0);
        expect(end).toBeGreaterThan(from);
        return shell.slice(from, end);
      },
    };
  };
  /** The real manifest and routes over a scripted hub; the provider the loader opened is closed first. */
  const script = async (provider: ConsoleProvider) => { await plugins[0].provider.close?.(); plugins[0].provider = provider; };
  return { version, plugins, start, script };
}
/** Click the generated Guidance button via the shipped shell's hostFor and the console's real routes. */
async function readLineageInPanel(acon: Awaited<ReturnType<Awaited<ReturnType<typeof openConsole>>["start"]>>, read = "lineage") {
  const document = { createElement: (tag: string): PanelElement => new PanelElement(tag, document) };
  const body = document.createElement("div"), sent: Record<string, unknown>[] = [];
  const host = runInNewContext(await acon.shellSource("function hostFor(tool, p)", "async function showTool(") + "\nhostFor(tool, p)", {
    tool: { tool: "ahub" }, p: { body, panel: "guidance", snapListeners: [], themeListeners: [] }, NODE: "local", kitFor: () => ({}), hashFor: () => "", pluginPath: (path: string) => path, staticTransport: undefined, closeSheet: () => {},
    post: async (path: string, input: Record<string, unknown>) => {
      if (input.panel === "board") return { status: 200, data: { ok: true, projects: [{ id: "p1", state: "running", instanceId: "i1" }] } };
      sent.push(input);
      return await acon.post(path, input);
    },
  });
  const panel = runInNewContext(guidancePanelAssets().js.replace("export default", "globalThis.factory =") + "\n;globalThis.factory;")(host);
  const root = body.children[0]!;
  const busy = () => root.attributes.get("aria-busy") === "true";
  panel.show("guidance", { project: "p1", taskId: "7" });
  await until(() => !busy());
  root.all().find((node) => node.tag === "button" && node.textContent === "Read " + read)!.dispatch("click");
  expect(busy()).toBe(true);
  await until(() => !busy());
  expect(sent).toEqual([{ after: 0, ...LINEAGE, panel: read }]);
  return { notice: root.all().find((node) => node.attributes.get("role") === "status")!.textContent, output: root.all().find((node) => node.tag === "pre")!.textContent };
}
const LINEAGE = { panel: "lineage", projectId: "p1", instanceId: "i1", taskId: 7 };

test("API 1 evidence read via Guidance, provider, manager and daemon returns only public evidence", async () => {
  const home = realPath(mkdtempSync(join(tmpdir(), "ahub-evidence-"))); dirs.push(home);
  const stateDir = join(home, "state"); mkdirSync(stateDir); mkdirSync(join(home, "kimi-home"));
  const board = new Board(join(stateDir, "hub.db"));
  const head = "a".repeat(40), check = "b".repeat(40);
  for (let i = 0; i < 7; i++) board.propose("user", { title: "private prompt", class: "implement" });
  board.update(7, "user", "assigned", { owner: "codex", refs: { commit: head, paths: ["/secret/path"] },
    sdlc: { stage: "implement", criteria: { id: "test", head, criteria: [{ id: "AC1", required: true, result: "verified", refs: ["sha256:" + "f".repeat(64)] }] } } });
  for (let i = 0; i < 6; i++) board.update(7, "hub", "check run passed", {}, undefined, { checkKey: "test", requestHead: check });
  const config = { ...DEFAULT_CONFIG, roster: {}, start: { agents: [] }, configWatch: false,
    memory: { ...DEFAULT_CONFIG.memory, enabled: false, native: false }, inference: { ...DEFAULT_CONFIG.inference, enabled: false },
    pi: { ...DEFAULT_CONFIG.pi, enabled: false, auto_start: false }, specs: { ...DEFAULT_CONFIG.specs, enabled: false },
    snapshots: { ...DEFAULT_CONFIG.snapshots, enabled: false }, task_sweep: { ...DEFAULT_CONFIG.task_sweep, enabled: false } };
  const daemon = await startDaemon({ cwd: home, stateDir, projectId: "p1", instanceId: "i1", kimiHome: join(home, "kimi-home"), config,
    controlPort: 0, codexAppPort: 0, codexProxyPort: 0, configWatch: false, memorySyncTrigger: () => {} });
  try {
    const project = { id: "p1", root: home, stateDir, instanceId: "i1", pid: process.pid, basePort: 4700 };
    const registry = { get: (id: string) => id === project.id ? project : undefined, list: () => [project], close() {} } as any;
    const provider = createProvider({ home, registry });
    const { script, start } = await openConsole("@staix/agent-console");
    await script(provider);
    const acon = await start(), before = board.get(7);
    const result = await readLineageInPanel(acon, "evidence");
    expect(result.notice).toBe("Evidence read.");
    expect(result.output).toContain("AC1 · execution unlinked · review verified");
    expect(result.output).toContain("owner generation 1");
    expect(result.output).toContain("Check request: " + check);
    expect(result.output).not.toMatch(/secret|prompt|passed/);
    expect(board.get(7)).toEqual(before);
    const input = { after: 0, ...LINEAGE, panel: "evidence" };
    for (const change of [{ instanceId: "wrong" }, { command: "run" }, { taskId: -1 }]) {
      expect((await provider.snapshot({ ...input, ...change })).ok).toBe(false);
    }
    for (const role of ["console", "tools"] as const) {
      const client = await ControlClient.connect(stateDir, role === "tools" ? { role, peer: "codex" } : { role });
      try {
        const reply = await client.request({ t: "evidence_show", taskId: 7, ...(role === "console" ? { unknown: true } : {}) });
        expect(reply.ok).toBe(false);
      } finally { client.close(); }
    }
    board.update(7, "user", "private", { signals: ["pii"] });
    const stub = await provider.snapshot(input);
    expect(stub.evidence).toEqual({ state: "private", taskId: 7 });
    expect(stub.lines).toEqual(["Task #7 [pii]"]);
  } finally { await daemon.stop(); board.close(); }
});

test("a daemon without a task evidence read gets no evidence request", async () => {
  const { provider, requests, actions } = fixture();
  const reply = await provider.snapshot({ after: 0, ...LINEAGE, panel: "evidence" });
  expect(reply.ok).toBe(false);
  expect(reply.error).toContain("upgrade");
  expect(requests).toEqual([]); expect(actions).toEqual([]);
});

test("acon 0.4.4 admits the lineage read and serves the provider's lineage page, with no lineage tab (#1632)", async () => {
  const { version, plugins, start, script } = await openConsole("@staix/agent-console");
  expect(version).toBe("0.4.4");
  expect(plugins[0]?.status).toBe("ready");
  const scripted = fixture();
  await script(scripted.provider);
  const acon = await start();
  const reply = await acon.post("/p/ahub/snapshot", LINEAGE);
  expect(reply.status).toBe(200);
  expect(reply.data).toMatchObject({ ok: true, panel: "lineage", lineage: page });
  expect(reply.data.lines).toEqual(renderExecutionLineage(page));
  expect(scripted.requests).toHaveLength(1);
  expect(await readLineageInPanel(acon)).toEqual({ notice: "Lineage read.", output: renderExecutionLineage(page).join("\n") });
  expect((await acon.post("/p/ahub/snapshot", { ...LINEAGE, panel: "not-declared" })).status).toBe(400);
  const tool = (await acon.post("/tools", {})).data.tools.find((value: { tool: string }) => value.tool === "ahub");
  expect(tool.panels.map((panel: { id: string }) => panel.id)).toEqual([...DASHBOARD_VIEWS, "guidance"]);
});

test("acon 0.4.4 skips a panel fetch on a repeated revision, \"0\" included, so a declared panel without one never repeats (#1635)", async () => {
  const { start, script } = await openConsole("@staix/agent-console");
  await script(fixture().provider);
  const acon = await start();
  const source = await acon.shellSource("async function pollPanel()", "// ---------- actions and confirm");
  const polls = async (panel: string, revision?: string) => {
    let snapshots = 0;
    const revisions: { status: number; data: any }[] = [];
    const state = { instance: {}, banner: { hidden: true }, gen: 0, cursor: 0, next: 0, version: "", lastSig: "", lastFullAt: 0, snapListeners: [] };
    const context = {
      state: { route: { area: "tool", tool: "ahub", panel, params: {} }, panels: new Map([["ahub", state]]) },
      document: { visibilityState: "visible" }, toolById: () => ({ title: "agent-hub", capabilities: plugin.manifest.capabilities }),
      adaptivePollMs: () => 0, safe: () => {}, queueMicrotask,
      post: async (path: string, body: unknown, headers?: Record<string, string>) => {
        if (path.endsWith("/revision")) { revisions.push(revision === undefined ? await acon.post(path, body) : { status: 200, data: { [panel]: revision } }); return revisions.at(-1)!; }
        snapshots++;
        return await acon.post(path, body, headers);
      },
    };
    for (let i = 0; i < 2; i++) { state.next = 0; await runInNewContext(source + "\npollPanel()", context); }
    expect(state.lastSig).not.toBe("");
    return { snapshots, revisions };
  };
  expect((await polls("settings", "0")).snapshots).toBe(1); // the shell has no special "0": answering it would freeze the panel for up to 60 s
  for (const [panel, fetches] of [["settings", 2], ["board", 1]] as const) {
    const real = await polls(panel); // the plugin's own answers over the console's real revision route
    expect(real.snapshots).toBe(fetches);
    expect(real.revisions.map((answer) => answer.status)).toEqual([200, 200]);
    const values = real.revisions.map((answer) => answer.data[panel]);
    expect(values.every((value) => typeof value === "string" && value !== "0")).toBe(true);
    expect(new Set(values).size).toBe(fetches);
  }
});

test("acon 0.2.0 still loads the manifest and the Guidance panel shows its lineage refusal in one line (#1632)", async () => {
  const { version, plugins, start } = await openConsole("acon-0-2");
  expect(version).toBe("0.2.0");
  expect(plugins[0]?.status).toBe("ready");
  expect(plugins[0]?.manifest.capabilities).toMatchObject({ reads: ["lineage", "evidence"], revision: true });
  const acon = await start();
  const refusal = await acon.post("/p/ahub/snapshot", LINEAGE);
  expect(refusal.status).toBe(400);
  expect(refusal.data).toEqual({ ok: false, error: "unknown panel" });

  // AC3: the Guidance panel that issues the read, through this shell's own transport, shows the refusal as one line.
  const panel = await readLineageInPanel(acon);
  expect(panel.notice).toBe("Lineage unavailable: this agent-console refuses the lineage read (unknown panel). Upgrade agent-console or run ahub lineage show --task 7 in the project directory.");
  expect(panel.output).toBe("");
  const evidence = await readLineageInPanel(acon, "evidence");
  expect(evidence.output).toBe("");
  expect(evidence.notice).toContain("Upgrade agent-console");
  expect(evidence.notice).not.toContain("\n");
});
