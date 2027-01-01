// #2287. Replay cells for two callers the field logs left unnamed: the roadmap's spec check and the lease renewal.
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { isolated, isolatedRoot, observeProject, offlineDaemon, type Replay } from "./loop-stalls-background.ts";
import type { StallEvent } from "./loop-stalls-2287.ts";
import type { SpecsCheckReport } from "../../src/hub/specs.ts";

/** This repository has 13 specs. The larger cell shows how the same check scales and crosses the stall floor on a fast host. */
export const SPEC_CELLS = { "specs-small": 13, "specs-large": 52 } as const;
const FILES_PER_SPEC = 24, FILE_BYTES = 4096, LEASED_TASKS = 8;
/** Longer than the telemetry's one-second log rate limit, so every drive can log its own delay line. */
const SETTLE_MS = 1_200;
type SpecCell = keyof typeof SPEC_CELLS;
type Phase = "spec-check" | "lease-renewal";
/** `spanMs` is the interval the daemon recorded for its log. `fresh` holds, for each spec read of the drive, how many specs a check read as fresh or a list returned. A read that threw, or returned errors, counts as none. */
export type Drive = { label: string; wallMs: number; calls: number; spanMs: number[]; fresh: number[] };
type Cell = { drives: Drive[]; events: StallEvent[]; lost: number };

/** Each drive of a spec cell in order, with the spec reads it must run. The unplaced list reads the specs once to list them and once to check them. */
const SPEC_DRIVES: [label: string, checks: number][] = [["other-view-poll", 0], ["roadmap-poll", 1], ["roadmap-poll", 1], ["roadmap-poll", 1],
  ["roadmap-edit", 1], ["sweep-first", 1], ["sweep-after-commit", 1], ["sweep-unchanged", 0], ["roadmap-unplaced", 2]];

/** What each drive must have done. A daemon that quietly skipped or failed a check would otherwise report a fast, empty result. `shown` is the fresh count each roadmap poll put on the page. */
export function missingControls(specs: number, cell: { drives: Drive[]; shown: number[] }): string[] {
  const row = (label: string, checks: number, fresh: number[]) => `${label} ${checks} reads, fresh ${fresh.join(",") || "none"}`;
  const missing: string[] = [];
  for (let i = 0; i < Math.max(SPEC_DRIVES.length, cell.drives.length); i++) {
    const want = SPEC_DRIVES[i], got = cell.drives[i];
    const wanted = want ? row(want[0], want[1], Array<number>(want[1]).fill(specs)) : "no drive", seen = got ? row(got.label, got.calls, got.fresh) : "no drive";
    if (wanted !== seen) missing.push(`drive ${i + 1}: expected ${wanted}; got ${seen}`);
  }
  const wanted = Array<number>(3).fill(specs).join(","), shown = cell.shown.join(",");
  return shown === wanted ? missing : [...missing, `fresh specs on the page: expected ${wanted}; got ${shown || "none"}`];
}

/** One renewal: the profile the daemon reported after it, and how many leases were long before and after it. */
export type LeasePass = { state: string; before: number; after: number };

/** Three passes with a ready profile must each have moved every shortened lease. Three with an unavailable profile must have run and moved none. */
export function missingLeaseControls(cell: { drives: Drive[]; passes: LeasePass[] }): string[] {
  const row = (calls: number, pass: LeasePass) => `${calls} renewal, profile ${pass.state}, long leases ${pass.before} to ${pass.after}`;
  const missing: string[] = [];
  for (let i = 0; i < Math.max(6, cell.drives.length, cell.passes.length); i++) {
    const wanted = i < 3 ? row(1, { state: "ready", before: 0, after: LEASED_TASKS }) : i < 6 ? row(1, { state: "unavailable", before: 0, after: 0 }) : "no pass";
    const drive = cell.drives[i], pass = cell.passes[i], seen = drive && pass ? row(drive.calls, pass) : "no pass";
    if (wanted !== seen) missing.push(`pass ${i + 1}: expected ${wanted}; got ${seen}`);
  }
  return missing;
}

/** A control that fails inside a child. `isolated` drops the child's stderr, so the child prints this fixed text instead of its cell. */
export class MissedControl extends Error {}
type Outcome<T> = T | { missed: string };
export async function outcome<T>(run: () => Promise<T>): Promise<Outcome<T>> {
  try { return await run(); } catch (error) { if (error instanceof MissedControl) return { missed: error.message }; throw error; }
}

/** The cell, or an error that names the control it missed and where to look. */
export function accepted<T extends object>(label: string, got: Outcome<T>, missing: (cell: T) => string[]): T {
  const missed = "missed" in got ? [got.missed] : missing(got);
  if (missed.length) throw new Error(`${label} missed a control, so its times are not reported: ${missed.join("; ")}. Inspect that caller in src/hub and the fixture in scripts/benchmarks/loop-stalls-roadmap.ts, then run --roadmap again.`);
  return got as T;
}

/** Every delay the probe logged, startup included: one that no span covers must fail the report, not leave it. */
export const loggedStalls = ({ delays, lost }: ReturnType<ReturnType<typeof observeProject>>): Pick<Cell, "events" | "lost"> =>
  ({ events: delays.map(row => row.event), lost });

/** Starts one offline daemon and times every run of `phase` in it. */
async function fixtureDaemon(replay: Replay, phase: Phase, cwd: string, stateDir: string, memory: boolean) {
  const { ControlWriteTelemetry } = await import("../../src/hub/control-write-trace.ts");
  const { startDaemon, DEFAULT_CONFIG } = await import("../../src/hub/daemon.ts");
  const { ADAPTERS } = await import("../../src/adapters/registry.ts");
  const { ControlClient } = await import("../../src/hub/control-client.ts");
  const { options, config } = offlineDaemon(DEFAULT_CONFIG, ADAPTERS.map(d => d.kind));
  const spans: { ms: number; fresh: number }[] = [];
  let read: ReturnType<typeof observeProject> | undefined, sweep: (() => void) | undefined;
  const start = ControlWriteTelemetry.prototype.start;
  ControlWriteTelemetry.prototype.start = function () {
    read = observeProject(this, "A", replay);
    const observe = this.observe.bind(this);
    const { recent } = this as unknown as { recent: { phase: string; startedAt: number; endedAt: number }[] };
    this.observe = (name, guard, work, visible) => {
      const last = recent.at(-1);
      let fresh = 0;
      try {
        const value = observe(name, guard, work, visible), report = value as Partial<SpecsCheckReport & { specs: unknown[] }> | undefined;
        if (name === "spec-check" && report?.errors === 0 && !report.truncated) fresh = (report.freshness?.filter(spec => spec.state === "fresh") ?? report.specs)?.length ?? 0;
        return value;
      } finally {
        // The interval ends before the daemon writes its log line. A read the daemon did not record is not counted, so its drive misses the control.
        const span = recent.at(-1);
        if (name === phase && span !== last && span?.phase === phase) spans.push({ ms: span.endedAt - span.startedAt, fresh });
      }
    };
    start.call(this);
  };
  let daemon: Awaited<ReturnType<typeof startDaemon>>;
  try {
    daemon = await startDaemon({ ...options, cwd, stateDir, projectId: "synthetic-2287", agentDrift: false,
      roadmapGh: async () => ({ code: 0, stdout: "[]" }), mergeReadbackTrigger: tick => { sweep = tick; return () => {}; },
      config: { ...config, roles: {}, specs: { ...DEFAULT_CONFIG.specs, enabled: !memory },
        memory: { ...DEFAULT_CONFIG.memory, native: memory, enabled: false, sync_interval_min: 0 } } });
  } finally { ControlWriteTelemetry.prototype.start = start; }
  const person = await ControlClient.connect(stateDir, { role: "console", projectRoot: cwd });
  await Bun.sleep(SETTLE_MS);
  const drives: Drive[] = [];
  const drive = async <T>(label: string, work: () => T | Promise<T>): Promise<T> => {
    const first = spans.length, began = performance.now();
    const value = await work();
    const wallMs = replay.round(performance.now() - began);
    await Bun.sleep(SETTLE_MS);
    const seen = spans.slice(first);
    drives.push({ label, wallMs, calls: seen.length, spanMs: seen.map(span => replay.round(span.ms)), fresh: seen.map(span => span.fresh) });
    return value;
  };
  return { person, drive, spans, sweep: () => { if (!sweep) throw new MissedControl("the hub did not bind its sweep"); sweep(); },
    result: (): Cell => ({ drives, ...loggedStalls(read!()) }),
    stop: async () => { person.close(); await daemon.stop(); } };
}

function project(root: string, replay: Replay) {
  const cwd = join(root, "project"), stateDir = join(root, "project-state");
  mkdirSync(cwd); mkdirSync(stateDir);
  replay.git(cwd, "init", "--quiet", "--initial-branch=main");
  // Asynchronous, so a commit between two drives does not block the daemon that shares this thread.
  const git = (...args: string[]) => promisify(execFile)("/usr/bin/git", ["-C", cwd, ...args], { env: replay.GIT_ENV, timeout: 30_000 });
  const commit = async () => {
    await git("add", "-A");
    await git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--quiet", "--allow-empty", "-m", "fixture");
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
  const verified = await commit();
  mkdirSync(join(cwd, "docs/specs"), { recursive: true });
  for (let i = 0; i < specs; i++) writeFileSync(join(cwd, `docs/specs/area-${i}.md`),
    ["---", `id: area-${i}`, "type: module", `title: Area ${i}`, "status: active", `paths: [src/area-${i}]`, `verified-against: ${verified}`, "---", "", "Synthetic.", ""].join("\n"));
  await commit();
  const board = new Board(join(stateDir, "hub.db"));
  const milestone = board.newMilestone({ title: "Synthetic milestone", outcome: "Synthetic outcome" }, "user");
  for (let i = 0; i < specs; i++) board.linkMilestone(milestone.id, "spec", `area-${i}`, "user", board.milestone(milestone.id)!.revision);
  const revision = board.milestone(milestone.id)!.revision;
  board.close();
  const hub = await fixtureDaemon(replay, "spec-check", cwd, stateDir, false);
  try {
    const poll = async (view: string) => {
      const page = await hub.person.request({ t: "ui_snapshot", after: 0, view });
      if (page.ok !== true || (page.roadmap !== undefined) !== (view === "roadmap")) throw new MissedControl(`the ${view} poll did not return its own page`);
      return page;
    };
    await hub.drive("other-view-poll", () => poll("board"));
    const shown: number[] = [];
    for (let i = 0; i < 3; i++) {
      const page = await hub.drive("roadmap-poll", () => poll("roadmap"));
      shown.push(page.roadmap?.milestones?.[0]?.rollup?.specs?.fresh ?? 0);
    }
    const edited = await hub.drive("roadmap-edit", () => hub.person.request({ t: "task", op: "hub_roadmap_edit", args: { op: "edit", id: milestone.id, revision, fields: { title: "Edited milestone" } } }));
    if (edited.ok !== true) throw new MissedControl("the hub refused the roadmap edit");
    // The first sweep fills the hub's cached answer, so the one after the commit shows that the repository key dropped it.
    await hub.drive("sweep-first", () => hub.sweep());
    await commit();
    await Bun.sleep(SETTLE_MS);
    await hub.drive("sweep-after-commit", () => hub.sweep());
    await hub.drive("sweep-unchanged", () => hub.sweep());
    const unplaced = await hub.drive("roadmap-unplaced", () => hub.person.request({ t: "task", op: "hub_roadmap_unplaced", args: { repo: "example/repo" } }));
    if (unplaced.ok !== true) throw new MissedControl("the hub refused the unplaced list");
    return { ...hub.result(), specs, filesPerSpec: FILES_PER_SPEC, shown };
  } finally { await hub.stop(); }
}

async function leaseChild(root: string, replay: Replay) {
  const { Board } = await import("../../src/hub/board.ts");
  const { MemoryStore, memoryProjectKey, taskKey } = await import("@staix/agent-mem");
  const { cwd, stateDir, commit } = project(root, replay);
  await commit();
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
    const startup = hub.spans.map(span => replay.round(span.ms));
    const renew = () => { for (const work of timers) work(); };
    const shorten = () => { for (const id of goals) store.take(id, "user", { ms: 60_000 }); };
    const long = () => store.goals(key).filter(goal => goal.lease.until && Date.parse(goal.lease.until) - Date.now() > 3_600_000).length;
    const state = async () => {
      const reply = await hub.person.request({ t: "status" });
      return reply.ok === false || !reply.status ? "no status reply" : String(reply.status.memoryProfile?.state);
    };
    const passes: LeasePass[] = [];
    const pass = async (label: string) => {
      shorten();
      const before = long();
      await hub.drive(label, renew);
      passes.push({ state: await state(), before, after: long() });
    };
    for (let i = 0; i < 3; i++) await pass("renew-ready");
    process.env.AMEM_HOME = join(root, "moved-memory");
    for (let i = 0; i < 3; i++) await pass("renew-unavailable");
    return { ...hub.result(), tasks: LEASED_TASKS, startup, passes };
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
    keep(label, accepted(label, await isolated<Outcome<Awaited<ReturnType<typeof specsChild>>>>(replay, label, import.meta.path), cell => missingControls(specs, cell)));
  }
  keep("leases", accepted("leases", await isolated<Outcome<Awaited<ReturnType<typeof leaseChild>>>>(replay, "leases", import.meta.path), missingLeaseControls));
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
  console.log(JSON.stringify(await outcome<object>(() => cell === "leases" ? leaseChild(root, replay) : specsChild(root, replay, SPEC_CELLS[cell as SpecCell]))));
}
