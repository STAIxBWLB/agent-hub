// #2287. Replay cells for two callers the field logs left unnamed: the roadmap's spec check and the lease renewal.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isolated, isolatedRoot, observeProject, offlineDaemon, type Replay } from "./loop-stalls-background.ts";
import type { StallEvent } from "./loop-stalls-2287.ts";

/** This repository has 13 specs. The larger cell shows how the same check scales and crosses the stall floor on a fast host. */
export const SPEC_CELLS = { "specs-small": 13, "specs-large": 52 } as const;
const FILES_PER_SPEC = 24, FILE_BYTES = 4096, LEASED_TASKS = 8;
/** Longer than the telemetry's one-second log rate limit, so every drive can log its own delay line. */
const SETTLE_MS = 1_200;
type SpecCell = keyof typeof SPEC_CELLS;
type Phase = "spec-check" | "lease-renewal";
export type Drive = { label: string; wallMs: number; calls: number; spanMs: number[] };
type Cell = { drives: Drive[]; events: StallEvent[]; lost: number };

/** What each drive must have done. A daemon that quietly skipped the check would otherwise report a fast, empty result. */
export function missingControls(specs: number, cell: Cell & { freshSpecs: number }): string[] {
  const calls = (label: string) => cell.drives.filter(row => row.label === label).map(row => row.calls);
  const exactly = (label: string, rows: number, n: number) => {
    const got = calls(label);
    return got.length === rows && got.every(value => value === n) ? [] : [`${label}: ${got.join(",") || "none"}`];
  };
  return [...(cell.freshSpecs === specs ? [] : [`fresh specs: ${cell.freshSpecs}`]),
    ...exactly("other-view-poll", 1, 0), ...exactly("roadmap-poll", 3, 1), ...exactly("roadmap-edit", 1, 1),
    ...exactly("sweep-after-commit", 1, 1), ...exactly("sweep-unchanged", 1, 0)];
}

type LeaseState = { state: unknown; renewed: number };

/** Six renewals must have run, and only the ones with a ready profile may have moved a lease. */
export function missingLeaseControls(cell: { drives: Drive[]; before: LeaseState; ready: LeaseState; unavailable: LeaseState }): string[] {
  const check = (label: string, got: LeaseState, ready: boolean, renewed: number) =>
    (got.state === "ready") === ready && got.renewed === renewed ? [] : [`${label}: ${String(got.state)}, ${got.renewed} renewed`];
  const calls = cell.drives.map(row => row.calls);
  return [...(calls.length === 6 && calls.every(n => n === 1) ? [] : [`renewals: ${calls.join(",") || "none"}`]),
    ...check("before", cell.before, true, 0), ...check("ready", cell.ready, true, LEASED_TASKS), ...check("unavailable", cell.unavailable, false, 0)];
}

/** Starts one offline daemon and times every run of `phase` in it. */
async function fixtureDaemon(replay: Replay, phase: Phase, cwd: string, stateDir: string, memory: boolean) {
  const { ControlWriteTelemetry } = await import("../../src/hub/control-write-trace.ts");
  const { startDaemon, DEFAULT_CONFIG } = await import("../../src/hub/daemon.ts");
  const { ADAPTERS } = await import("../../src/adapters/registry.ts");
  const { ControlClient } = await import("../../src/hub/control-client.ts");
  const { options, config } = offlineDaemon(DEFAULT_CONFIG, ADAPTERS.map(d => d.kind));
  const spans: number[] = [];
  let read: ReturnType<typeof observeProject> | undefined, sweep: (() => void) | undefined;
  const start = ControlWriteTelemetry.prototype.start;
  ControlWriteTelemetry.prototype.start = function () {
    read = observeProject(this, "A", replay);
    const observe = this.observe.bind(this);
    this.observe = (name, guard, work, visible) => {
      const from = performance.now();
      try { return observe(name, guard, work, visible); }
      finally { if (name === phase) spans.push(performance.now() - from); }
    };
    start.call(this);
  };
  let daemon: Awaited<ReturnType<typeof startDaemon>>;
  try {
    daemon = await startDaemon({ ...options, cwd, stateDir, projectId: "synthetic-2287", agentDrift: false,
      mergeReadbackTrigger: tick => { sweep = tick; return () => {}; },
      config: { ...config, roles: {}, specs: { ...DEFAULT_CONFIG.specs, enabled: !memory },
        memory: { ...DEFAULT_CONFIG.memory, native: memory, enabled: false, sync_interval_min: 0 } } });
  } finally { ControlWriteTelemetry.prototype.start = start; }
  const person = await ControlClient.connect(stateDir, { role: "console", projectRoot: cwd });
  await Bun.sleep(SETTLE_MS);
  const from = performance.now(), drives: Drive[] = [];
  const drive = async <T>(label: string, work: () => T | Promise<T>): Promise<T> => {
    const first = spans.length, began = performance.now();
    const value = await work();
    const wallMs = replay.round(performance.now() - began);
    await Bun.sleep(SETTLE_MS);
    const seen = spans.slice(first);
    drives.push({ label, wallMs, calls: seen.length, spanMs: seen.map(ms => replay.round(ms)) });
    return value;
  };
  return { person, drive, spans, sweep: () => { if (!sweep) throw new Error("sweep was not bound"); sweep(); },
    result: (): Cell => {
      const { delays, lost } = read!();
      return { drives, events: delays.map(row => row.event).filter(event => event.expected >= from), lost };
    },
    stop: async () => { person.close(); await daemon.stop(); } };
}

function project(root: string, replay: Replay) {
  const cwd = join(root, "project"), stateDir = join(root, "project-state");
  mkdirSync(cwd); mkdirSync(stateDir);
  replay.git(cwd, "init", "--quiet", "--initial-branch=main");
  const commit = () => {
    replay.git(cwd, "add", "-A");
    replay.git(cwd, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--quiet", "--allow-empty", "-m", "fixture");
    return readFileSync(join(cwd, ".git/refs/heads/main"), "utf8").trim();
  };
  return { cwd, stateDir, commit };
}

async function specsChild(root: string, replay: Replay, specs: number) {
  const { Board } = await import("../../src/hub/board.ts");
  const { cwd, stateDir, commit } = project(root, replay);
  for (let i = 0; i < specs; i++) {
    mkdirSync(join(cwd, `src/area-${i}`), { recursive: true });
    for (let n = 0; n < FILES_PER_SPEC; n++) writeFileSync(join(cwd, `src/area-${i}/file-${n}.ts`), `${i}/${n}\n`.padEnd(FILE_BYTES, "x"));
  }
  const verified = commit();
  mkdirSync(join(cwd, "docs/specs"), { recursive: true });
  for (let i = 0; i < specs; i++) writeFileSync(join(cwd, `docs/specs/area-${i}.md`),
    ["---", `id: area-${i}`, "type: module", `title: Area ${i}`, "status: active", `paths: [src/area-${i}]`, `verified-against: ${verified}`, "---", "", "Synthetic.", ""].join("\n"));
  commit();
  const board = new Board(join(stateDir, "hub.db"));
  const milestone = board.newMilestone({ title: "Synthetic milestone", outcome: "Synthetic outcome" }, "user");
  for (let i = 0; i < specs; i++) board.linkMilestone(milestone.id, "spec", `area-${i}`, "user", board.milestone(milestone.id)!.revision);
  const revision = board.milestone(milestone.id)!.revision;
  board.close();
  const hub = await fixtureDaemon(replay, "spec-check", cwd, stateDir, false);
  try {
    const poll = (view: string) => hub.person.request({ t: "ui_snapshot", after: 0, view });
    await hub.drive("other-view-poll", () => poll("tasks"));
    let freshSpecs = 0;
    for (let i = 0; i < 3; i++) {
      const page = await hub.drive("roadmap-poll", () => poll("roadmap"));
      freshSpecs = page.roadmap?.milestones?.[0]?.rollup?.specs?.fresh ?? 0;
    }
    const edited = await hub.drive("roadmap-edit", () => hub.person.request({ t: "task", op: "hub_roadmap_edit", args: { op: "edit", id: milestone.id, revision, fields: { title: "Edited milestone" } } }));
    if (edited.ok !== true) throw new Error("roadmap edit refused");
    commit();
    await hub.drive("sweep-after-commit", () => hub.sweep());
    await hub.drive("sweep-unchanged", () => hub.sweep());
    return { ...hub.result(), specs, filesPerSpec: FILES_PER_SPEC, freshSpecs };
  } finally { await hub.stop(); }
}

async function leaseChild(root: string, replay: Replay) {
  const { Board } = await import("../../src/hub/board.ts");
  const { MemoryStore, memoryProjectKey, taskKey } = await import("@staix/agent-mem");
  const { cwd, stateDir, commit } = project(root, replay);
  commit();
  const key = memoryProjectKey(cwd), board = new Board(join(stateDir, "hub.db")), store = new MemoryStore();
  if (!store.dir.startsWith(root + "/")) throw new Error("fixture memory escaped");
  const goals: string[] = [];
  for (let i = 0; i < LEASED_TASKS; i++) {
    const task = board.propose("user", { title: `Synthetic ${i}`, class: "plan" });
    board.update(task.id, "user", "accepted", { owner: "claude", state: "in_progress" });
    const goal = store.goal({ project: key, scope: "project", title: `Synthetic ${i}`, milestones: [], dependsOn: [], actor: "user" });
    store.goalLink(goal, taskKey(key, board.get(task.id)!), "user");
    goals.push(goal);
  }
  board.close();
  // The ten-minute timer is the only one with this delay that runs the renewal; the phase count below proves which one it was.
  const timers: (() => void)[] = [], every = globalThis.setInterval;
  globalThis.setInterval = ((work: () => void, ms?: number, ...rest: unknown[]) => {
    if (ms === 10 * 60_000) timers.push(work);
    return every(work, ms, ...rest as []);
  }) as typeof setInterval;
  let hub: Awaited<ReturnType<typeof fixtureDaemon>>;
  try { hub = await fixtureDaemon(replay, "lease-renewal", cwd, stateDir, true); } finally { globalThis.setInterval = every; }
  try {
    const startup = hub.spans.map(ms => replay.round(ms));
    const renew = () => { for (const work of timers) work(); };
    const shorten = () => { for (const id of goals) store.take(id, "user", { ms: 60_000 }); };
    const renewed = () => store.goals(key).filter(goal => goal.lease.until && Date.parse(goal.lease.until) - Date.now() > 3_600_000).length;
    const state = async () => (await hub.person.request({ t: "status" })).status?.memoryProfile?.state as unknown;
    shorten();
    const before = { state: await state(), renewed: renewed() };
    for (let i = 0; i < 3; i++) { shorten(); await hub.drive("renew-ready", renew); }
    const ready = { state: await state(), renewed: renewed() };
    shorten();
    process.env.AMEM_HOME = join(root, "moved-memory");
    for (let i = 0; i < 3; i++) await hub.drive("renew-unavailable", renew);
    const unavailable = { state: await state(), renewed: renewed() };
    return { ...hub.result(), tasks: LEASED_TASKS, startup, before, ready, unavailable };
  } finally { delete process.env.AMEM_HOME; await hub.stop(); store.close(); }
}

export async function runRoadmapCells(replay: Replay): Promise<number> {
  const cells: Record<string, unknown> = {}, events: StallEvent[] = [];
  let lostEvents = 0;
  const keep = (label: string, cell: Cell) => {
    events.push(...cell.events.map(event => ({ ...event, id: `${label}/${event.id}` })));
    lostEvents += cell.lost;
    const { events: _events, ...rest } = cell;
    cells[label] = rest;
  };
  for (const [label, specs] of Object.entries(SPEC_CELLS)) {
    const cell = await isolated<Awaited<ReturnType<typeof specsChild>>>(replay, label, import.meta.path);
    const missing = missingControls(specs, cell);
    if (missing.length) throw new Error(`${label} missed a control: ${missing.join("; ")}`);
    keep(label, cell);
  }
  const lease = await isolated<Awaited<ReturnType<typeof leaseChild>>>(replay, "leases", import.meta.path);
  const missingLease = missingLeaseControls(lease);
  if (missingLease.length) throw new Error(`leases missed a control: ${missingLease.join("; ")}`);
  keep("leases", lease);
  const coverage = { schema: replay.REPORT_SCHEMA, case: "roadmap", events, lostEvents };
  const check = replay.checkReport(coverage);
  const text = JSON.stringify({ ...coverage, check, observed: cells });
  if (replay.privacyFindings(text).length) throw new Error("private report refused");
  console.log(text);
  return check.status === "pass" ? 0 : check.status === "fail" ? 1 : 3;
}

if (import.meta.main) {
  const root = isolatedRoot(), cell = process.env.AHUB_LS_BACKGROUND ?? "";
  if (cell !== "leases" && !(cell in SPEC_CELLS)) throw new Error("child isolation");
  const replay = await import("./loop-stalls-2287.ts");
  console.log(JSON.stringify(cell === "leases" ? await leaseChild(root, replay) : await specsChild(root, replay, SPEC_CELLS[cell as SpecCell])));
}
