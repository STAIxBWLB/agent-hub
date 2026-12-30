import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import plugin, { createProvider, panelAssets } from "../src/ui/plugin.ts";
import { spaceSceneProblems } from "@staix/agent-console/conformance";
import { DASHBOARD_VIEWS, renderDashboard, startDashboard } from "../src/hub/ui.ts";
import type { Lifecycle, ProjectRecord } from "../src/hub/manager.ts";
import { PROTOCOL } from "../src/hub/control-client.ts";
import { aconManifestPath, registerAconPlugin } from "../src/cli/acon-register.ts";
import { officeModel, type OfficeSnapshotInput } from "../src/ui/office-model.ts";
import { mergeSpaces, officeSpace, SPACE_CAPS } from "../src/ui/office-space.ts";

// #935: the acon console plugin over the manager's own listing and forwarding, against a scripted project hub.
const dirs: string[] = [];
const servers: { stop(force?: boolean): void }[] = [];
afterEach(() => { for (const s of servers.splice(0)) s.stop(true); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const PERMISSION = { t: "permission", id: "perm-1", peer: "kimi", title: "execute: fixture command", createdAt: 1_790_000_000_000, expiresAt: Date.now() + 60_000,
  options: [{ optionId: "yes", kind: "allow_once", name: "Allow" }, { optionId: "no", kind: "reject_once", name: "Deny" }] };

function fixture(o: { stallSnapshots?: boolean; spaceBudgetMs?: number; features?: readonly string[]; stallReview?: boolean; forwardTimeoutMs?: (action:string, nominalMs:number)=>number; olderHub?: boolean } = {}) {
  const board = { revision: 3 }, peers: Record<string, unknown> = { codex: { state: "idle" } }, boardReads: Record<string, unknown>[] = [];
  const home = mkdtempSync(join(tmpdir(), "ahub-acon-")); dirs.push(home);
  const project: ProjectRecord = { id: "p1", root: "/tmp/acon-project", stateDir: join(home, "state"), basePort: 4700, instanceId: "i1", pid: 42 };
  const projects = [project], run = { state: "running" };
  const registry = { get: (id: string) => projects.find((row) => row.id === id), list: () => projects, close() {} } as any;
  const lifecycle: Lifecycle = { inspectProject: async () => ({ state: run.state as "running", status: { instanceId: "i1", peers } }), startProject: async () => ({}), stopProject: async () => {} };
  const controls: Record<string, unknown>[] = [];
  const actions: Record<string, unknown>[] = [], snapshots: Record<string, unknown>[] = [];
  let permissions = [PERMISSION];
  const hub = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req, server) { if (server.upgrade(req)) return; return new Response("no", { status: 400 }); }, websocket: {
    message(ws, data) {
      const m = JSON.parse(String(data));
      if (m.t === "hello") return void ws.send(JSON.stringify({ rid: m.rid, t: "welcome", cwd: project.root, projectId: project.id, instanceId: "i1" }));
      if (m.t === "ui_snapshot" && o.stallSnapshots) { snapshots.push(m); return; }
      if (m.t === "board_revision") { boardReads.push(m); return void ws.send(JSON.stringify(o.olderHub ? { rid: m.rid, t: "board_revision", ok: false, error: `this hub does not know "board_revision" (restart it: ahub kill && ahub up)` } : { rid: m.rid, t: "board_revision", ok: true, boardRevision: board.revision })); }
      if (m.t === "ui_snapshot") { snapshots.push(m); return void ws.send(JSON.stringify({ rid: m.rid, ok: true, cursor: 1, peers: {}, permissions,
        status: { peers: { kimi: { state: "busy", queued: 2, permissionMode: "default" }, codex: { state: "idle" } } },
        events: [{ seq: 1, event: { t: "envelope", env: { from: "codex", to: ["kimi"], kind: "chat", priority: "status", ts: Date.now(), body: "MARKER-1012 body", refs: { task: "7" } } } }],
        tasks: [{ id: 7, title: "Review the parser", detail: "MARKER-1012 detail", class: "implement", state: "in_review", owner: "codex", reviewer: "user" }, { id: 8, title: "Other", state: "in_review", owner: "codex", reviewer: "claude" }, { id: 9, title: "Wire the space", class: "implement", state: "in_progress", owner: "kimi" }] })); }
      if (["review_comment_put", "review_comment_delete", "review_comment_send", "review_comments", "review_blob"].includes(m.t)) { controls.push(m); if(o.stallReview)return; return void ws.send(JSON.stringify({ rid: m.rid, ok: true })); }
      if (m.t === "ui_action") { actions.push(m.action); if (m.action.action === "permit") permissions = []; return void ws.send(JSON.stringify({ rid: m.rid, ok: true })); }
    },
  } });
  servers.push(hub);
  mkdirSync(project.stateDir, { recursive: true });
  writeFileSync(join(project.stateDir, "status.json"), JSON.stringify({ pid: process.pid, controlPort: hub.port, protocol: PROTOCOL, cwd: project.root, projectId: project.id, instanceId: "i1" }));
  writeFileSync(join(project.stateDir, "control-token"), "scripted-token");
  const provider = createProvider({ home, registry, lifecycle, features: o.features, forwardTimeoutMs:o.forwardTimeoutMs, ...(o.spaceBudgetMs ? { spaceBudgetMs: o.spaceBudgetMs } : {}) });
  return { home, provider, actions, snapshots, controls, board, peers, boardReads, project, projects, run };
}

describe("acon plugin manifest", () => {
  test("panels preserve DASHBOARD_VIEWS and add read-only Guidance, with inbox and confirm", () => {
    expect(plugin.manifest.panels.map((p) => p.id)).toEqual([...DASHBOARD_VIEWS, "guidance"]);
    expect(plugin.manifest).toMatchObject({ api: 1, tool: "ahub", title: "Hub", capabilities: { inbox: true, confirm: true } });
    expect(() => JSON.stringify(plugin.manifest)).not.toThrow();
  });
});

describe("acon plugin provider (D1)", () => {
  test("revision('board') changes on a board write and is stable without one, an undeclared scope is 0 (#1635 AC2)", async () => {
    const { provider, board } = fixture();
    const first = await provider.revision!(["board", "inbox", "nope"]);
    const again = await provider.revision!(["board"]);
    expect(again.board).toBe(first.board);
    expect(first.board).not.toBe("0");
    expect(first.board!.length).toBeLessThanOrEqual(200);
    expect(first.nope).toBe("0");
    board.revision++; // a task-board write bumps the hub's counter
    expect((await provider.revision!(["board"])).board).not.toBe(first.board);
  });
  test("revision('board') changes whenever the Board poll's own answer changes, with no board write (#1635)", async () => {
    const { provider, peers } = fixture();
    const read = async () => ({ poll: JSON.stringify(await provider.snapshot({ after: 0, panel: "board" })), value: (await provider.revision!(["board"])).board });
    const idle = await read();
    expect(await read()).toEqual(idle);
    peers.codex = { state: "busy" };
    const busy = await read();
    expect(busy.poll).not.toBe(idle.poll);
    expect(busy.value).not.toBe(idle.value);
  });
  test("revision() answers every scope it is asked for as a key of its own, `__proto__` included (#1635)", async () => {
    const out = await fixture().provider.revision!(["board", "__proto__", "constructor"]);
    expect(Object.keys(out).sort()).toEqual(["__proto__", "board", "constructor"]);
    expect(Object.values(out).every((value) => typeof value === "string")).toBe(true);
  });
  test("revision() answers at most 20 scopes and cuts each key to 200 characters (#1635)", async () => {
    const { provider } = fixture();
    const many = Array.from({ length: 30 }, (_, i) => `s${i}`);
    expect(Object.keys(await provider.revision!(many))).toHaveLength(20);
    const long = "x".repeat(500);
    const out = await provider.revision!([long]);
    expect(Object.keys(out)[0]!.length).toBe(200);
    expect(Object.values(out).every((v) => v.length <= 200)).toBe(true);
  });
  test("revision('board') reads the cheap board_revision message, never a board snapshot, per project (#1635)", async () => {
    const { provider, snapshots, boardReads } = fixture();
    await provider.revision!(["board"]);
    await provider.revision!(["board"]);
    expect(boardReads).toHaveLength(2);
    expect(snapshots).toEqual([]);
  });
  test("an older hub that does not know board_revision, or a failed read, makes a board revision that never repeats (always fetch) (#1635)", async () => {
    const older = fixture({ olderHub: true });
    const values = [await older.provider.revision!(["board"]), await older.provider.revision!(["board"])].map((out) => out.board);
    expect(new Set(values).size).toBe(2);
    expect(values).not.toContain("0");
    expect(older.snapshots).toEqual([]);
    const stalled = fixture({ stallSnapshots: true });
    expect((await stalled.provider.snapshot({ after: 0, panel: "board" })).ok).toBe(true); // a console without the revision route keeps working (AC3)
  });
  test("one unknown counter among several projects, or no running project, makes a board revision that never repeats (#1635)", async () => {
    const f = fixture();
    const read = async () => (await f.provider.revision!(["board"])).board!;
    const never = async () => { const first = await read(); expect(first).toStartWith("uncached:"); expect(await read()).not.toBe(first); };
    const known = await read(); expect(await read()).toBe(known);
    f.projects.push({ ...f.project, id: "p2", root: "/tmp/acon-project-2", stateDir: join(f.home, "state-2") }); // running, but its hub cannot be read
    await never(); expect(f.boardReads.length).toBeGreaterThan(2); // p1's counter was still read
    f.projects.pop(); expect(await read()).toBe(known);
    f.run.state = "stopped"; await never();
  });
  test("the manifest declares revision, and a declared panel or read without a cheap revision never repeats a value (#1635)", async () => {
    expect(plugin.manifest.capabilities).toMatchObject({ revision: true });
    const { provider } = fixture();
    const scopes = [...plugin.manifest.panels.map((panel) => panel.id).filter((id) => id !== "board"), ...plugin.manifest.capabilities!.reads!, "inbox", "space"];
    const first = await provider.revision!(scopes), again = await provider.revision!(scopes);
    for (const scope of scopes) { expect(first[scope]).not.toBe("0"); expect(again[scope], scope).not.toBe(first[scope]); }
  });
  test("intake forwards through the existing manager action boundary without confirmation (#1144)", async () => {
    const { provider, actions } = fixture();
    expect(plugin.manifest.capabilities?.actions).toContain("intake");
    const input = { action: "intake", projectId: "p1", instanceId: "i1", text: "Prepare report", sources: ["src:0123456789abcdef"] };
    expect((await provider.action(input)).ok).toBe(true);
    expect(actions).toEqual([input]);
  });
  test("a bare panel poll lists the registered projects; a project poll forwards ui_snapshot with the view", async () => {
    const { provider, snapshots } = fixture();
    const listing = await provider.snapshot({ after: 0, panel: "board" });
    expect(listing).toMatchObject({ ok: true, mode: "all", projects: [{ id: "p1", state: "running", instanceId: "i1" }] });
    const snap = await provider.snapshot({ after: 0, panel: "board", projectId: "p1", instanceId: "i1", view: "office" });
    expect(snap.ok).toBe(true);
    expect(snapshots.at(-1)).toMatchObject({ t: "ui_snapshot", view: "office" });
    await provider.snapshot({ after: 0, panel: "board", projectId: "p1", instanceId: "i1", view: "not-a-view" });
    expect(snapshots.at(-1)?.view).toBe("board"); // an unknown view never reaches the hub
  });

  test("the inbox lists approvals and the person's reviews, with a stable at", async () => {
    const { provider } = fixture();
    const first = (await provider.snapshot({ after: 0, panel: "inbox" })).items as any[];
    expect(first.map((i) => [i.group, i.kind, i.id])).toEqual([["decision", "approval", "perm:p1:perm-1"], ["review", "review", "review:p1:7"]]);
    expect(first[0].at).toBe(new Date(PERMISSION.createdAt).toISOString());
    expect(first[0].verbs.map((v: any) => v.id)).toEqual(["approve", "deny"]);
    expect(first.map((i) => i.link)).toEqual([{ panel: "agents", params: { project: "p1" } }, { panel: "board", params: { project: "p1" } }]);
    await Bun.sleep(20);
    const second = (await provider.snapshot({ after: 0, panel: "inbox" })).items as any[];
    expect(second.map((i) => i.at)).toEqual(first.map((i) => i.at));
  });

  test("approve answers needsConfirm, then forwards the hub's own permit with the allow option", async () => {
    const { provider, actions } = fixture();
    const preview = await provider.action({ action: "approve", id: "perm:p1:perm-1" });
    expect(preview).toMatchObject({ ok: false, needsConfirm: true });
    expect(actions).toEqual([]);
    if (!("needsConfirm" in preview)) throw new Error("expected a preview");
    const wrong = await provider.action({ action: "approve", id: "perm:p1:perm-1", confirmed: true, fingerprint: "0".repeat(64) });
    expect("needsConfirm" in wrong).toBe(true);
    const done = await provider.action({ action: "approve", id: "perm:p1:perm-1", confirmed: true, fingerprint: String(preview.fingerprint) });
    expect(done.ok).toBe(true);
    expect(actions).toEqual([{ action: "permit", projectId: "p1", instanceId: "i1", id: "perm-1", option: "yes" }]);
    expect((await provider.snapshot({ after: 0, panel: "inbox" })).items).toHaveLength(1); // the approval is gone
  });

  test("outward dashboard actions confirm first; reads and unknown actions do not reach the hub", async () => {
    const { provider, actions } = fixture();
    for (const action of ["send", "stop", "permit", "setting", "config_edit_apply", "start_peer"]) {
      const result = await provider.action({ action, projectId: "p1", instanceId: "i1", body: "hello" });
      expect("needsConfirm" in result && result.needsConfirm).toBe(true);
    }
    expect((await provider.action({ action: "shell_exec", projectId: "p1", instanceId: "i1" })).ok).toBe(false);
    expect((await provider.action({ action: "pause", projectId: "p1", instanceId: "i1", peer: "kimi" })).ok).toBe(true);
    expect(actions).toEqual([{ action: "pause", projectId: "p1", instanceId: "i1", peer: "kimi" }]);
  });
});

describe("dashboard assets (D2)", () => {
  test("ahub ui still serves the same page and CSP from renderDashboard", async () => {
    const { html } = renderDashboard();
    const dashboard = startDashboard({ snapshot: () => ({}), action: () => ({}) });
    try {
      const response = await fetch(`${dashboard.origin}/`, { headers: { host: new URL(dashboard.origin).host } });
      expect(await response.text()).toBe(html);
      const hash = (body: string) => `'sha256-${createHash("sha256").update(body).digest("base64")}'`;
      for (const script of renderDashboard().script.length ? [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]!) : []) {
        expect(response.headers.get("content-security-policy")).toContain(hash(script));
      }
    } finally { dashboard.stop(); }
  });

  test("the panel module is an ES module that routes post() to the host and never reaches the page's URL, cookies or fetch", () => {
    const { js, css } = panelAssets();
    expect(new Bun.Transpiler({ loader: "js" }).scan(js).exports).toEqual(["default"]);
    for (const bad of ["fetch(", "document.cookie", "history.replaceState", "location.hash", "document.getElementById", "innerHTML", "document.addEventListener"]) expect(js).not.toContain(bad);
    expect(js).toContain("host.snapshot(");
    expect(js).toContain("host.action(body)");
    expect(js).toContain("if (wantProject && projectList.some("); // an inbox link's project is selected on show
    expect(css.startsWith(".ahub-panel{")).toBe(true);
    expect(js).not.toMatch(/<(main|header|footer)\b/); // the shell owns the landmarks
    expect(/@import|url\(\s*["']?(https?:)?\/\//i.test(css)).toBe(false);
  });
});

describe("acon Space from the office model (#1012 Part 2)", () => {
  const MARKER = "XYZZY-MARKER-1012";
  const dirty = {
    status: { peers: { codex: { state: "busy", queued: 1, needsReview: 1, permissionMode: "acceptEdits" }, pi: { state: "idle" }, kimi: { state: "busy", paused: "budget" } } },
    tasks: [
      { id: 1, title: "[pii]", detail: `${MARKER} private detail`, class: "implement", state: "in_progress", owner: "codex", deps: [] },
      { id: 2, title: "public title", detail: `${MARKER} other detail`, class: "test", state: "proposed", deps: [] },
      { id: 3, title: "in review", class: "review", state: "in_review", owner: "pi", reviewer: "codex", deps: [] },
      { id: 4, title: "shipped", class: "implement", state: "approved", owner: "pi", deps: [] },
    ],
    permissions: [{ id: "p1", peer: "codex", title: `${MARKER} approval title`, options: [] }],
    links: [{ kind: "overlap", tasks: [1, 3], peers: ["codex", "pi"], reason: `${MARKER} overlap reason` }],
    events: [{ seq: 9, event: { t: "envelope", env: { from: "codex", to: ["pi"], kind: "chat", priority: "status", ts: 1500, body: `${MARKER} body`, refs: { task: "1" } } } }],
    budget: { codex: { windows: [], paused: null } },
  } as unknown as OfficeSnapshotInput;

  test("peers, zones, cards and links map onto the SpaceScene contract with project-prefixed ids", () => {
    const scene = officeSpace(officeModel(dirty, null, { cols: 4, now: 3000 }), { id: "p1" });
    const actor = (id: string) => scene.actors.find((a) => a.id === `p1:${id}`)!;
    expect(actor("codex")).toMatchObject({ name: "codex", state: "waiting", card: "p1:1", link: { panel: "agents" } });
    expect(actor("codex").marks?.map((m) => m.kind)).toEqual(["approval", "inbox", "mode"]);
    expect(actor("pi").state).toBe("idle");
    expect(actor("kimi").marks?.map((m) => m.kind)).toContain("paused");
    expect(scene.actors.every((a) => a.pet === undefined)).toBe(true); // the shell assigns installed pets
    expect(scene.zones.map((z) => [z.id, z.kind, z.count])).toEqual([["p1:backlog", "queue", 0], ["p1:todo", "queue", 1], ["p1:work", "work", 1], ["p1:review", "review", 1], ["p1:done", "done", 1]]);
    expect(scene.cards.find((c) => c.id === "p1:1")).toMatchObject({ title: "#1 [pii]", zone: "p1:work", owner: "p1:codex" });
    expect(scene.cards.find((c) => c.id === "p1:2")?.zone).toBe("p1:todo");
    expect(scene.actors.every((a) => JSON.stringify(a.link) === JSON.stringify({ panel: "agents", params: { project: "p1" } }))).toBe(true);
    expect(scene.cards.every((c) => JSON.stringify(c.link) === JSON.stringify({ panel: "board", params: { project: "p1" } }))).toBe(true);
    expect(scene.links).toEqual([expect.objectContaining({ kind: "overlap", from: "p1:codex", to: "p1:pi", label: "#1 #3" })]);
    // Message links come from envelope rows that arrive after the first snapshot (the office model's arcs), as on the dashboard.
    const first = officeModel(dirty, null, { cols: 4, now: 3000 });
    const flowing = officeSpace(officeModel({ ...dirty, events: [{ seq: 10, event: { t: "envelope", env: { from: "codex", to: ["pi"], kind: "chat", priority: "status", ts: 3500, body: `${MARKER} new`, refs: { task: "1" } } } }] } as OfficeSnapshotInput, first, { cols: 4, now: 4000 }), { id: "p1" });
    expect(flowing.links).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "message", from: "p1:codex", to: "p1:pi", label: "#1" })]));
    expect(JSON.stringify(flowing)).not.toContain(MARKER);
    // With the wall clock passed in, an arc whose time has passed is not forwarded (a quiet project's model clock stands still).
    const flowModel = officeModel({ ...dirty, events: [{ seq: 10, event: { t: "envelope", env: { from: "codex", to: ["pi"], kind: "chat", priority: "status", ts: 3500, body: "x", refs: { task: "1" } } } }] } as OfficeSnapshotInput, first, { cols: 4, now: 4000 });
    const arcUntil = flowModel.arcs[0]!.until;
    expect(officeSpace(flowModel, { id: "p1" }, arcUntil - 1).links?.some((l) => l.kind === "message")).toBe(true);
    expect(officeSpace(flowModel, { id: "p1" }, arcUntil).links?.some((l) => l.kind === "message")).toBe(false);
  });

  test("MARKER: no body, detail, approval title, reason or PII text reaches the mapped scene", () => {
    expect(JSON.stringify(dirty)).toContain(MARKER);
    const scene = officeSpace(officeModel(dirty, null, { cols: 4, now: 3000 }), { id: "p1", label: "proj" });
    expect(JSON.stringify(scene)).not.toContain(MARKER);
    // #1375: the project is the scene's one group, titled by the caller; actor names are bare, so no project text rides on them.
    expect(scene.groups).toEqual([{ id: "p1", title: "proj" }]);
    expect(scene.actors.map((a) => a.name).sort()).toEqual(["codex", "kimi", "pi"]);
  });

  test("#1375 AC1/AC2: every record carries its project's group and roles come from the project's configured ones", () => {
    const configured = { ...dirty, status: { ...dirty.status, roleInfo: {
      codex: { flowRoles: ["implementer", "reviewer"] }, pi: { flowRoles: [] }, kimi: { flowRoles: ["planner", "conductor", "a", "b", "c"] } } } } as OfficeSnapshotInput;
    const one = officeSpace(officeModel(configured, null, { cols: 4, now: 3000 }), { id: "p1", label: "alpha" });
    const two = officeSpace(officeModel(dirty, null, { cols: 4, now: 3000 }), { id: "p2", label: "beta" });
    const scene = mergeSpaces([one, two]);
    // A two-project scene keeps both groups distinct, and no actor, zone or card is left without its own.
    expect(scene.groups).toEqual([{ id: "p1", title: "alpha" }, { id: "p2", title: "beta" }]);
    for (const [group, part] of [["p1", one], ["p2", two]] as const) {
      expect(part.actors.length + part.zones.length + part.cards.length).toBeGreaterThan(0);
      expect(part.actors.every((a) => a.group === group)).toBe(true);
      expect(part.zones.every((z) => z.group === group)).toBe(true);
      expect(part.cards.every((c) => c.group === group)).toBe(true);
    }
    // The console shows the group itself, so no actor name repeats the project (#1375).
    expect(scene.actors.some((a) => /alpha|beta/.test(a.name))).toBe(false);
    expect(one.actors.find((a) => a.id === "p1:codex")?.roles).toEqual(["implementer", "reviewer"]);
    expect(one.actors.find((a) => a.id === "p1:pi")?.roles).toBeUndefined();
    // acon's bounds: at most 4 names of at most 32 characters, the rest dropped rather than truncated.
    expect(one.actors.find((a) => a.id === "p1:kimi")?.roles).toEqual(["planner", "conductor", "a", "b"]);
  });

  test("#1375: `since` is the open turn's start and is present only while the actor is working", () => {
    const started = 1_790_000_000_000;
    const input = { status: { peers: {
        codex: { state: "busy", turn: { since: started, task: 1 } },
        pi: { state: "busy", turn: { since: started, task: 3 } },
        kimi: { state: "idle", turn: { since: started } } } },
      tasks: [{ id: 1, title: "a", class: "implement", state: "in_progress", owner: "codex", deps: [] },
        { id: 3, title: "b", class: "review", state: "in_review", owner: "pi", deps: [] }],
      permissions: [{ peer: "pi", title: "approve a command", options: [] }] } as unknown as OfficeSnapshotInput;
    const scene = officeSpace(officeModel(input, null, { cols: 4, now: 3000 }), { id: "p1" });
    expect(scene.actors.find((a) => a.id === "p1:codex")?.since).toBe(new Date(started).toISOString());
    // An open approval puts the desk in `waiting`, which its turn start does not date, so no time is claimed for it.
    expect(scene.actors.find((a) => a.id === "p1:pi")?.state).toBe("waiting");
    expect(scene.actors.find((a) => a.id === "p1:pi")?.since).toBeUndefined();
    expect(scene.actors.find((a) => a.id === "p1:kimi")?.since).toBeUndefined();
  });

  test("#1375 AC4: the merged scene passes acon's own conformance kit, and every cap we trim to is acon's", () => {
    const scene = mergeSpaces([officeSpace(officeModel(dirty, null, { cols: 4, now: 3000 }), { id: "p1", label: "alpha" }),
      officeSpace(officeModel(dirty, null, { cols: 4, now: 3000 }), { id: "p2", label: "beta" })]);
    expect(spaceSceneProblems(scene)).toEqual([]);
    // Pin our copy of acon's bounds against acon's own checker: the last value inside a bound conforms, and the next one fails
    // naming acon's own number as ours, so a drift in either direction fails here rather than at a person's console.
    const actors = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `a${i}`, name: `a${i}`, state: "idle", link: { panel: "agents" } }));
    const links = (n: number) => Array.from({ length: n }, () => ({ kind: "overlap", from: "a0", to: "a1" }));
    const cards = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `c${i}`, title: "a card", zone: "z", link: { panel: "board" } }));
    const groups = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `g${i}`, title: `G${i}` }));
    const zones = [{ id: "z", title: "Zone", count: 0 }];
    expect(spaceSceneProblems({ actors: actors(SPACE_CAPS.actors), zones, cards: [] })).toEqual([]);
    expect(spaceSceneProblems({ actors: actors(SPACE_CAPS.actors + 1), zones, cards: [] })).toEqual([`scene.actors exceeds ${SPACE_CAPS.actors}`]);
    expect(spaceSceneProblems({ actors: actors(2), zones, cards: cards(SPACE_CAPS.cards) })).toEqual([]);
    expect(spaceSceneProblems({ actors: actors(2), zones, cards: cards(SPACE_CAPS.cards + 1) })).toEqual([`scene.cards exceeds ${SPACE_CAPS.cards}`]);
    expect(spaceSceneProblems({ actors: actors(2), zones, cards: [], links: links(SPACE_CAPS.links) })).toEqual([]);
    expect(spaceSceneProblems({ actors: actors(2), zones, cards: [], links: links(SPACE_CAPS.links + 1) })).toEqual([`scene.links exceeds ${SPACE_CAPS.links}`]);
    expect(spaceSceneProblems({ groups: groups(SPACE_CAPS.groups), actors: [], zones: [], cards: [] })).toEqual([]);
    expect(spaceSceneProblems({ groups: groups(SPACE_CAPS.groups + 1), actors: [], zones: [], cards: [] })).toEqual([`scene.groups exceeds ${SPACE_CAPS.groups}`]);
  });

  test("#1375 AC4: a project past the group bound loses its group reference instead of failing conformance", () => {
    const one = officeSpace(officeModel(dirty, null, { cols: 4, now: 3000 }), { id: "p" });
    const scene = (i: number) => ({ ...one, groups: [{ id: `g${i}`, title: `G${i}` }],
      actors: one.actors.map((a) => ({ ...a, id: `${i}:${a.id}`, group: `g${i}` })),
      zones: one.zones.map((z) => ({ ...z, id: `${i}:${z.id}`, group: `g${i}` })),
      cards: one.cards.map((c) => ({ ...c, id: `${i}:${c.id}`, group: `g${i}` })) });
    const past = SPACE_CAPS.groups;
    const merged = mergeSpaces(Array.from({ length: past + 1 }, (_, i) => scene(i)));
    expect(merged.groups!.length).toBe(past);
    expect(merged.groups!.some((g) => g.id === `g${past}`)).toBe(false);
    // The last project's records survive the zone list, so they are the ones a dangling reference would have failed on.
    const last = merged.zones.filter((z) => z.id.startsWith(`${past}:`));
    expect(last.length).toBe(one.zones.length);
    expect(last.every((z) => !("group" in z))).toBe(true);
    expect(spaceSceneProblems(merged)).toEqual([]);
  });

  test("#1375 AC5: the manifest declares acon's snapshot max-age bounds, and Space's is its own poll interval", () => {
    expect(plugin.manifest.capabilities).toMatchObject({ inbox: true, inboxMaxAgeMs: 1000, space: true });
    // Reuse for longer than one poll interval would show the page older data than the poll it replaces, so the two are one value.
    expect(plugin.manifest.capabilities?.spaceMaxAgeMs).toBe(plugin.manifest.pollMs);
    for (const value of [plugin.manifest.capabilities?.inboxMaxAgeMs, plugin.manifest.capabilities?.spaceMaxAgeMs]) {
      expect(Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 60_000).toBe(true);
    }
  });

  test("phase 5 backlog wall maps to a queue zone and its public cards retain that placement", () => {
    const snapshot = { ...dirty, tasks: [...dirty.tasks!, { id: 5, title: "[pii]", state: "backlog", detail: MARKER, reserved: "codex", pinned: true, lifecycle: { note: MARKER }, codeGroup: { symbols: [MARKER] } }] } as OfficeSnapshotInput;
    const scene = officeSpace(officeModel(snapshot, null, { cols: 4, now: 3000 }), { id: "p1" });
    expect(scene.zones.find(zone => zone.id === "p1:backlog")).toMatchObject({ title: "Backlog", kind: "queue", count: 1 });
    expect(scene.cards.find(card => card.id === "p1:5")).toMatchObject({ title: "#5 [pii]", zone: "p1:backlog", link: { panel: "board", params: { project: "p1" } } });
    expect(JSON.stringify(scene)).not.toContain(MARKER);
  });

  test("merged scenes stay within acon's caps", () => {
    const one = officeSpace(officeModel(dirty, null, { cols: 4, now: 3000 }), { id: "p" });
    const scene = (i: number) => ({ ...one, actors: one.actors.map((a) => ({ ...a, id: `${i}:${a.id}` })), links: Array.from({ length: 8 }, () => ({ ...one.links![0]!, from: `${i}:${one.links![0]!.from}`, to: `${i}:${one.links![0]!.to}` })) });
    const many = mergeSpaces(Array.from({ length: 40 }, (_, i) => scene(i)));
    expect(many.actors.length).toBe(SPACE_CAPS.actors);
    expect(many.links!.length).toBe(SPACE_CAPS.links);
  });

  test("Codex thread 4: after the caps, links, card owners and actor cards point only inside what was kept", () => {
    const one = officeSpace(officeModel(dirty, null, { cols: 4, now: 3000 }), { id: "p" });
    // Projects of 3 actors each, one past the actor cap: that project's actors are cut. Its links come last (newest) and must
    // not crowd out the kept ones, which is why the reference filter runs before the link cap.
    const CUT = Math.ceil(SPACE_CAPS.actors / one.actors.length);
    const scenes = Array.from({ length: CUT + 1 }, (_, i) => ({ actors: one.actors.map((a) => ({ ...a, id: `${i}:${a.id}`, ...(a.card ? { card: `${i}:${a.card}` } : {}) })), zones: [],
      cards: one.cards.map((c) => ({ ...c, id: `${i}:${c.id}`, ...(c.owner ? { owner: `${i}:${c.owner}` } : {}) })),
      links: Array.from({ length: i === CUT ? SPACE_CAPS.links : 2 }, () => ({ ...one.links![0]!, from: `${i}:p:codex`, to: `${i}:p:pi` })) }));
    const merged = mergeSpaces(scenes);
    const actors = new Set(merged.actors.map((a) => a.id)), cards = new Set(merged.cards.map((c) => c.id));
    expect(merged.actors.length).toBe(SPACE_CAPS.actors);
    expect(merged.links!.length).toBe(CUT * 2);
    expect(merged.links!.every((l) => actors.has(l.from) && actors.has(l.to))).toBe(true);
    expect(merged.cards.every((c) => !c.owner || actors.has(c.owner))).toBe(true);
    expect(merged.cards.some((c) => c.id.startsWith(`${CUT}:`) && c.owner === undefined)).toBe(true);
    expect(merged.actors.every((a) => !a.card || cards.has(a.card))).toBe(true);
    const tight = mergeSpaces([{ ...scenes[0]!, cards: [] }]);
    expect(tight.actors.every((a) => a.card === undefined)).toBe(true);
  });

  test("Codex thread 1: the actor card is only the bubble's attributed task, with no single-card fallback", () => {
    // pi owns in-progress #5 but its open turn is attributed to reviewing #3: the card is #3, never #5.
    const input = { ...dirty, status: { peers: { ...(dirty as any).status.peers, pi: { state: "busy", turn: { task: 3 } } } },
      tasks: [...(dirty as any).tasks, { id: 5, title: "own work", class: "implement", state: "in_progress", owner: "pi", deps: [] }] } as unknown as OfficeSnapshotInput;
    const scene = officeSpace(officeModel(input, null, { cols: 4, now: 3000 }), { id: "p1" });
    expect(scene.actors.find((a) => a.id === "p1:pi")?.card).toBe("p1:3");
    // An open turn without an attributed task gives an empty bubble: no card, even with one in-progress task.
    const idle = officeSpace(officeModel({ ...input, status: { peers: { ...(dirty as any).status.peers, pi: { state: "busy", turn: {} } } } } as unknown as OfficeSnapshotInput, null, { cols: 4, now: 3000 }), { id: "p1" });
    expect(idle.actors.find((a) => a.id === "p1:pi")?.card).toBeUndefined();
  });

  test("#1038: a peer attributed to a task past the room's visible cards gets that card in the scene, a [pii] one as a stub", () => {
    const review = Array.from({ length: 10 }, (_, i) => ({ id: 20 + i, title: i === 9 ? "[pii]" : `review ${i}`, detail: `${MARKER} detail ${i}`, class: "review", state: "in_review", owner: "codex", reviewer: "pi", deps: [] }));
    const input = (task: number) => ({ status: { peers: { pi: { state: "busy", turn: { task } }, codex: { state: "idle" } } }, tasks: review }) as unknown as OfficeSnapshotInput;
    // #28 and #29 are past the room's eight visible cards.
    const model = officeModel(input(28), null, { cols: 4, now: 3000 });
    expect(model.rooms.find((r) => r.id === "review")!.cards.map((c) => c.id)).not.toContain(28);
    const scene = officeSpace(model, { id: "p1" });
    expect(scene.actors.find((a) => a.id === "p1:pi")?.card).toBe("p1:28");
    expect(scene.cards.find((c) => c.id === "p1:28")).toMatchObject({ title: "#28 review 8", zone: "p1:review", owner: "p1:codex", link: { panel: "board" } });
    expect(scene.cards.filter((c) => c.id === "p1:28")).toHaveLength(1);
    expect(scene.cards).toHaveLength(9); // eight visible cards plus the attributed one, nothing else
    const pii = officeSpace(officeModel(input(29), null, { cols: 4, now: 3000 }), { id: "p1" });
    expect(pii.cards.find((c) => c.id === "p1:29")?.title).toBe("#29 [pii]");
    expect(pii.actors.find((a) => a.id === "p1:pi")?.card).toBe("p1:29");
    expect(JSON.stringify(pii)).not.toContain(MARKER);
    expect(JSON.stringify(scene)).not.toContain(MARKER);
    // A visible card is not added twice, and an attributed task that is not on the floor still gives no card.
    expect(officeModel(input(21), null, { cols: 4, now: 3000 }).attributedCards).toEqual([]);
    expect(officeModel(input(999), null, { cols: 4, now: 3000 }).attributedCards).toEqual([]);
    // The merged scene keeps the attributed card inside SPACE_CAPS.cards.
    expect(mergeSpaces([scene]).actors.find((a) => a.id === "p1:pi")?.card).toBe("p1:28");
  });

  test("Codex thread 2: a broadcast arc (empty to) links the sender to every other visible desk", () => {
    const first = officeModel(dirty, null, { cols: 4, now: 3000 });
    const next = officeModel({ ...dirty, events: [{ seq: 10, event: { t: "envelope", env: { from: "codex", to: [], kind: "chat", priority: "status", ts: 3500, body: `${MARKER} all` } } }] } as unknown as OfficeSnapshotInput, first, { cols: 4, now: 4000 });
    const scene = officeSpace(next, { id: "p1" });
    const messages = scene.links!.filter((l) => l.kind === "message");
    expect(messages.map((l) => [l.from, l.to]).sort()).toEqual([["p1:codex", "p1:kimi"], ["p1:codex", "p1:pi"]]);
    expect(JSON.stringify(scene)).not.toContain(MARKER);
  });

  test("the provider's space panel aggregates running projects through ui_snapshot and leaks no marker", async () => {
    const { provider, snapshots } = fixture();
    const { scene } = await provider.snapshot({ after: 0, panel: "space" }) as { scene: any };
    expect(snapshots.at(-1)).toMatchObject({ t: "ui_snapshot", view: "office" });
    expect(scene.actors.map((a: any) => a.id).sort()).toEqual(["p1:codex", "p1:kimi"]);
    expect(scene.actors.find((a: any) => a.id === "p1:kimi")).toMatchObject({ state: "waiting", card: "p1:9", marks: expect.arrayContaining([{ kind: "approval", text: "1 approval" }]) });
    expect(scene.cards.map((c: any) => c.id)).toEqual(expect.arrayContaining(["p1:7", "p1:9"]));
    expect(JSON.stringify(scene)).not.toContain("MARKER-1012");
    expect(plugin.manifest.capabilities?.space).toBe(true);
    expect(plugin.manifest.pollMs).toBeLessThan(3000); // acon treats a sample gap over 3000 ms as a break in message links
  });

  test("a project that never answers is left out of the space poll within the budget", async () => {
    const { provider } = fixture({ stallSnapshots: true, spaceBudgetMs: 200 });
    const started = Date.now();
    const { scene } = await provider.snapshot({ after: 0, panel: "space" }) as { scene: any };
    expect(Date.now() - started).toBeLessThan(2000);
    expect(scene).toEqual({ groups: [], actors: [], zones: [], cards: [], links: [] });
  });
});

describe("ahub setup registration", () => {
  test("writes ahub.json with the module sha256 in a 0700 directory, idempotently", () => {
    const home = mkdtempSync(join(tmpdir(), "ahub-acon-reg-")); dirs.push(home);
    const module = join(import.meta.dir, "..", "src", "ui", "plugin.ts");
    const first = registerAconPlugin(home, module);
    expect(first).toEqual({ path: aconManifestPath(home), changed: true });
    const written = JSON.parse(readFileSync(aconManifestPath(home), "utf8"));
    expect(written).toEqual({ api: 1, tool: "ahub", module, sha256: createHash("sha256").update(readFileSync(module)).digest("hex") });
    expect(statSync(join(home, "console", "plugins")).mode & 0o777).toBe(0o700);
    expect(registerAconPlugin(home, module)).toEqual({ path: aconManifestPath(home), changed: false });
    expect(registerAconPlugin(home, join(home, "missing.ts"))).toHaveProperty("error");
    expect(existsSync(`${aconManifestPath(home)}.${process.pid}.tmp`)).toBe(false);
  });
});


describe("anchored review person bridge (#1056)", () => {
  const person = { identity: "access:verified-person", node: "fixture-node", via: "console" as const };
  const target = { projectId: "p1", instanceId: "i1", task: 7 };
  test("review writes use direct console control and only second-argument person metadata", async () => {
    const f = fixture({ features: ["action.meta"] });
    await f.provider.action({ ...target, action: "review_comment_put", body: "review body" }, person);
    const remove = { ...target, action: "review_comment_delete", id: "comment-1", revision: 1 };
    const removePreview = await f.provider.action(remove, person);
    expect(removePreview).toMatchObject({ ok: false, needsConfirm: true, preview: ["Delete or dismiss this review comment on task #7."] });
    if (!("fingerprint" in removePreview) || typeof removePreview.fingerprint !== "string") throw new Error("missing delete confirmation");
    await f.provider.action({ ...remove, confirmed: true, fingerprint: removePreview.fingerprint }, person);
    const send = { ...target, action: "review_comment_send", ids: ["comment-2"] };
    const preview = await f.provider.action(send, person);
    expect(preview).toMatchObject({ ok: false, needsConfirm: true });
    expect(f.controls).toHaveLength(2);
    if (!("fingerprint" in preview) || typeof preview.fingerprint !== "string") throw new Error("missing review confirmation");
    await f.provider.action({ ...send, confirmed: true, fingerprint: preview.fingerprint }, person);
    expect(f.actions).toEqual([]);
    expect(f.controls.map(row => row.t)).toEqual(["review_comment_put", "review_comment_delete", "review_comment_send"]);
    for (const row of f.controls) expect(row.personMeta).toEqual(person);
    expect(f.controls[0]).toMatchObject({ instanceId: "i1", task: 7, body: "review body" });
    expect(f.controls[0]).not.toHaveProperty("action");
    await f.provider.close?.();
  });
  test("old consoles, absent metadata and page-supplied identity never reach a write", async () => {
    const old = fixture();
    expect(await old.provider.action({ ...target, action: "review_comment_put" }, person)).toMatchObject({ ok: false });
    expect(old.controls).toEqual([]);
    const f = fixture({ features: ["action.meta"] });
    expect(await f.provider.action({ ...target, action: "review_comment_put" })).toMatchObject({ ok: false });
    for (const key of ["author", "meta", "personMeta", "at", "state", "sentAt"]) {
      expect(await f.provider.action({ ...target, action: "review_comment_put", [key]: "forged" }, person)).toMatchObject({ ok: false });
    }
    expect(await f.provider.action({ ...target, projectId: "missing", action: "review_comment_put" }, person)).toMatchObject({ ok: false });
    expect(await f.provider.action({ ...target, instanceId: "stale-instance", action: "review_comment_put" }, person)).toMatchObject({ ok: false });
    expect(f.controls).toEqual([]);
    expect(f.actions).toEqual([]);
    await old.provider.close?.(); await f.provider.close?.();
  });
  test("review material is a pinned read without accepting page person metadata", async () => {
    const f = fixture();
    expect(await f.provider.snapshot({ after: 0, panel: "review_blob", ...target, path: "draft.md", side: "head", personMeta: person })).toMatchObject({ ok: true });
    expect(f.controls).toHaveLength(1);
    expect(f.controls[0]).toMatchObject({ t: "review_blob", instanceId: "i1", task: 7, path: "draft.md", side: "head" });
    expect(f.controls[0]).not.toHaveProperty("personMeta");
    expect(f.actions).toEqual([]);
    await f.provider.close?.();
  });
});


test("review timeout stays unconfirmed and the production dashboard shows task readback guidance",async()=>{
  const f=fixture({features:["action.meta"],stallReview:true,forwardTimeoutMs:()=>5});
  try{
    const result=await f.provider.action({action:"review_comment_put",projectId:"p1",instanceId:"i1",task:7,body:"bounded"},{identity:"local",node:"fixture",via:"console"});
    expect(result).toMatchObject({ok:false,unconfirmed:true,text:"Review result is unconfirmed. Refresh and check the task before retrying."});
    const html=readFileSync(new URL("../src/ui/index.html",import.meta.url),"utf8"),start=html.indexOf("async function action("),end=html.indexOf("function button(",start),notices:unknown[]=[];
    const action=runInNewContext(html.slice(start,end)+";action",{stopped:false,managerMode:false,canMutate:()=>true,context:()=>({generation:1}),post:async()=>result,notice:(text:unknown)=>notices.push(text)} ) as (payload:unknown)=>Promise<boolean>;
    expect(await action({action:"review_comment_put"})).toBe(false);
    expect(notices).toEqual(["Review result is unconfirmed. Refresh and check the task before retrying."]);
  }finally{await f.provider.close?.();}
});
