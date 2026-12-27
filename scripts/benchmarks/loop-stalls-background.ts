// #2287. Opt in separately from the A/B matrix so an old baseline never needs new labels.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { realPath } from "../../src/hub/project.ts";
import type { ControlWriteTelemetry } from "../../src/hub/control-write-trace.ts";
import type { StallEvent } from "./loop-stalls-2287.ts";

type Replay = Pick<typeof import("./loop-stalls-2287.ts"), "git" | "seedCaseA" | "GAP_MS" | "STALL_FLOOR_MS" | "lostStallCount" | "spawnReplay" | "CleanupFailed" | "privacyFindings" | "REPORT_SCHEMA" | "checkReport" | "round">;
type Label = "A" | "B";
type ProjectInterval = { project: Label; event: StallEvent };

/** Join in the parent, after both projects stop. Count only synchronous work
 * named by its own daemon on the common clock. Keep each local report intact. */
export function joinProjectIntervals(rows: ProjectInterval[]) {
  return rows.map(({ project, event }) => {
    const spans = rows.flatMap(other => {
      if (other.project === project || other.event.truncated) return [];
      return other.event.intervals.flatMap(span => {
        const start = Math.max(span.start, event.expected, other.event.expected);
        const end = Math.min(span.end, event.actual, other.event.actual);
        return end > start && !span.open && !span.async && other.event.names.includes(span.name)
          ? [{ name: other.project + "/" + span.name, start, end }] : [];
      });
    });
    return { project, overlap: spans.length > 0, event: { ...event,
      names: [...new Set([...event.names, ...spans.map(s => s.name)])], intervals: [...event.intervals, ...spans] } };
  });
}

type Trace = {
  nextSampleAt: number;
  options: { emit(line: string): void };
  recent: { kind: string; phase: string; startedAt: number; endedAt: number; async: boolean }[];
};

function observeProject(telemetry: ControlWriteTelemetry, project: Label, replay: Replay) {
  // Same emitted-line and recent-interval pairing as runChild. No observations leave the fixture process until shutdown.
  const state = telemetry as unknown as Trace, sample = telemetry.sample.bind(telemetry), write = state.options.emit;
  const delays: ProjectInterval[] = [], ticks: { expected: number; actual: number }[] = [];
  let emitted: { names: string[]; truncated?: boolean } | undefined;
  const readLine = () => emitted;
  const counts = { "memory-sync": 0, "startup-recovery": 0, "drift-tick": 0 };
  const observe = telemetry.observe.bind(telemetry);
  telemetry.observe = (phase, guard, fn, visible) => {
    if (phase === "memory-sync" || phase === "startup-recovery" || phase === "drift-tick") counts[phase]++;
    return observe(phase, guard, fn, visible);
  };
  state.options.emit = line => {
    const row = JSON.parse(line);
    if (row.type === "control_write_loop_delay") emitted = { names: row.spans.filter((s: {open?: boolean}) => !s.open)
      .map((s: {kind: string; phase: string}) => s.kind + ":" + s.phase), truncated: row.truncated };
    write(line);
  };
  telemetry.sample = () => {
    const { nextSampleAt: expected } = state;
    emitted = undefined;
    sample();
    const actual = state.nextSampleAt - replay.GAP_MS;
    ticks.push({ expected, actual });
    const line = readLine();
    if (actual - expected < replay.STALL_FLOOR_MS || !line) return;
    const intervals = state.recent.filter(s => !s.async && s.endedAt > expected && s.startedAt < actual && line.names.includes(s.kind + ":" + s.phase))
      .map(s => ({ name: s.kind + ":" + s.phase, start: s.startedAt, end: s.endedAt }));
    delays.push({ project, event: { id: project + "-" + ticks.length, expected, actual, intervals, ...line } });
  };
  return () => ({ project, counts, delays, ticks, lost: replay.lostStallCount(delays.length, telemetry.status()) });
}

/** The child owns all three synthetic directories. No paths or exception text in the result. */
async function backgroundChild(root: string, replay: Replay) {
  const { Host } = await import("../../src/hub/host.ts");
  const { ControlWriteTelemetry } = await import("../../src/hub/control-write-trace.ts");
  const { startDaemon, DEFAULT_CONFIG } = await import("../../src/hub/daemon.ts");
  const { ADAPTERS } = await import("../../src/adapters/registry.ts");
  const { syncMemory, MemoryStore } = await import("@staix/agent-mem");
  const remote = join(root, "remote.git");
  replay.git(root, "init", "--quiet", "--bare", remote);
  const projects = (["A", "B"] as const).map(label => {
    const cwd = join(root, label), stateDir = join(root, label + "-state");
    mkdirSync(cwd); mkdirSync(stateDir);
    replay.git(cwd, "init", "--quiet");
    return { id: label === "A" ? "synthetic-2287" : "synthetic-B", root: cwd, stateDir, basePort: 0, instanceId: null, pid: null };
  });
  const fixture = replay.seedCaseA(join(projects[0]!.stateDir, "hub.db"), projects[0]!.root, "large");
  const store = new MemoryStore();
  const lock = join(store.dir, "mutation-lock.db");
  store.close();
  if (!lock.startsWith(root + "/")) throw new Error("fixture memory escaped");
  const samples: ReturnType<typeof observeProject>[] = [];
  const syncs: { held: boolean; start: number; end: number; result: string }[] = [];
  const finished = Promise.withResolvers<void>();
  const deny = (): never => { throw new Error("disabled fixture effect"); };
  let held = false, audienceReads = 0;
  const host = new Host({ launch: async (p, options) => {
    const primary = p.id === projects[0]!.id;
    const daemon = await startDaemon({
      cwd: p.root, stateDir: p.stateDir, projectId: p.id, hostId: options.hostId, runControlWebSocket: options.runControlWebSocket,
      controlPort: 0, codexAppPort: 0, codexProxyPort: 0, configWatch: false, arevReview: false, bandsHeld: () => true,
      agentDrift: primary ? async () => [{ id: "jcode", executable: "fixture", policy: "fixture",
        verdict: { ok: false, state: "refused", version: "9.9.9", reason: "fixture" } }] : false,
      notifier: () => {}, piiScreen: async () => ({ label: "clear", ms: 0 }), webFetchTransport: deny,
      terminal: () => ({ available: () => ({ ok: false, why: "offline fixture" }), open: deny }),
      memorySync: async (memory, opts) => {
        if (!primary || join(memory.dir, "mutation-lock.db") !== lock) return deny();
        const start = performance.now();
        const result = await syncMemory(memory, { ...opts, remote, visibility: async () => "private" });
        syncs.push({ held, start, end: performance.now(), result: result.skipped ?? (result.ok ? "ok" : "failed") });
        if (syncs.length === 1) release.resolve();
        if (syncs.length === 2) finished.resolve();
        return result;
      },
      config: { ...DEFAULT_CONFIG, batch_ms: 0, roles: primary ? { claude: ["planner"] } : {},
        roster: Object.fromEntries(ADAPTERS.map(d => [d.kind, primary && d.kind === "claude"])),
        memory: { ...DEFAULT_CONFIG.memory, native: primary, enabled: false, sync_interval_min: primary ? 1 : 0 },
        inference: { ...DEFAULT_CONFIG.inference, enabled: false, triage: false }, pi: { ...DEFAULT_CONFIG.pi, enabled: false, auto_start: false },
        mlx: { ...DEFAULT_CONFIG.mlx, enabled: false }, snapshots: { ...DEFAULT_CONFIG.snapshots, enabled: false },
        specs: { ...DEFAULT_CONFIG.specs, enabled: false }, research: { ...DEFAULT_CONFIG.research, enabled: false },
        recovery: { ...DEFAULT_CONFIG.recovery, auto_resume_after_crash: false }, schedules: [], folder_triggers: [], start: { agents: [] } },
    });
    // The offline planner has no history. Its unsent notice must exercise the named audience on later ticks.
    if (primary) {
      const audience = daemon.bus.audience.bind(daemon.bus);
      daemon.bus.audience = env => {
        if (env.kind === "task" && env.body === "" && env.to?.includes("claude")) audienceReads++;
        return audience(env);
      };
    }
    return { daemon, release() {} };
  } });
  const release = Promise.withResolvers<void>();
  const original = ControlWriteTelemetry.prototype.start;
  ControlWriteTelemetry.prototype.start = function () {
    const current = projects.findIndex(p => p.id === host.currentProject());
    if (current < 0) throw new Error("missing host context");
    samples.push(observeProject(this, current === 0 ? "A" : "B", replay));
    original.call(this);
  };
  try {
    for (const project of projects) await host.add(project);
    // Nothing runs on behalf of a project to obtain the other project's evidence.
    // The first scheduled sync is at five seconds. The periodic tick is at one minute.
    const holder = Bun.spawn([process.execPath, "-e", `
      import { Database } from "bun:sqlite";
      const db = new Database(process.argv.at(-1), { create: true });
      db.run("BEGIN IMMEDIATE");
      console.log("held");
      for await (const _ of Bun.stdin.stream()) break;
      db.close();
    `, lock], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
    try {
      const ready = await holder.stdout.getReader().read();
      if (new TextDecoder().decode(ready.value).trim() !== "held") throw new Error("lock not held");
      held = true;
      await release.promise;
      if (holder.exitCode !== null) throw new Error("early unlock");
    } finally {
      await holder.stdin.end();
      if (await holder.exited !== 0) throw new Error("lock holder failed");
      held = false;
    }
    await finished.promise;
    await Bun.sleep(replay.GAP_MS * 2);
    const observed = samples.map(read => read());
    return { fixture, observed, syncs, audienceReads };
  } finally {
    ControlWriteTelemetry.prototype.start = original;
    await host.stopAll();
  }
}

// AC2 positive control. Count the JS calls inside the real snapshot trigger,
// separately from the work Git does in a subprocess.
async function walkChild(root: string, replay: Replay) {
  const { mock } = await import("bun:test");
  const fs = await import("node:fs");
  const counts = { lstatSync: 0, readdirSync: 0 };
  let prefix = "";
  const count = (key: keyof typeof counts) => {
    const real = fs[key] as (...args: unknown[]) => unknown;
    return (...args: unknown[]) => {
      if (prefix && typeof args[0] === "string" && args[0].startsWith(prefix)) counts[key]++;
      return real(...args);
    };
  };
  const wrapped = { ...fs, lstatSync: count("lstatSync"), readdirSync: count("readdirSync") };
  mock.module("node:fs", () => ({ ...wrapped, default: wrapped }));
  const { repoOf, snapshot, initShadow } = await import("../../src/hub/snapshots.ts");
  const rows = [];
  for (const shadow of [false, true]) {
    const cwd = join(root, shadow ? "shadow" : "tracked");
    mkdirSync(cwd);
    if (shadow) initShadow(cwd);
    else replay.git(cwd, "init", "--quiet");
    const repo = repoOf(cwd);
    if (!repo) throw new Error("repository not ready");
    const tree = join(cwd, "src");
    mkdirSync(tree);
    for (let i = 0; i < 512; i++) writeFileSync(join(tree, i + ".ts"), "export default " + i);
    if (!shadow) replay.git(cwd, "add", "src");
    const before = snapshot(repo);
    writeFileSync(join(tree, "0.ts"), "export default 'changed'");
    const after = snapshot(repo);
    if (!before || !after || before === after) throw new Error("snapshot trigger unverified");
    for (const enabled of [false, true]) {
      counts.lstatSync = counts.readdirSync = 0;
      prefix = (shadow ? repo.dir : tree) + "/";
      const cpu = process.cpuUsage(), start = performance.now();
      for (let i = 0; i < 5; i++) {
        if (enabled) {
          const current = repoOf(cwd);
          if (!current || snapshot(current) !== after) throw new Error("walk control unstable");
        }
        await Bun.sleep(100);
      }
      const ms = performance.now() - start, used = process.cpuUsage(cpu);
      prefix = "";
      if (shadow && enabled && (!counts.lstatSync || !counts.readdirSync)) throw new Error("walk probe inactive");
      rows.push({ enabled, directory: shadow ? ".agenthub/shadow.git" : "src", ...counts, ms: replay.round(ms),
        callsPerMinute: replay.round((counts.lstatSync + counts.readdirSync) * 60_000 / ms),
        processCpuShare: replay.round((used.user + used.system) / 1000 / ms, 4) });
    }
  }
  return rows;
}

async function isolated<T>(replay: Replay, cell: "walk" | "host"): Promise<T> {
  const { isolatedStartupEnvironment } = await import("./startup-1232.ts");
  const root = realPath(mkdtempSync(join(tmpdir(), "loop-bg-")));
  const stop = new AbortController(), abort = () => stop.abort();
  const deadline = setTimeout(abort, 120_000);
  process.once("SIGINT", abort);
  process.once("SIGTERM", abort);
  let stopped = true;
  try {
    const env = isolatedStartupEnvironment(root);
    delete env.AMEM_HOME;
    env.GIT_ALLOW_PROTOCOL = "file";
    env.AHUB_LS_BACKGROUND = cell;
    const { child, cleanup } = replay.spawnReplay(process.execPath, [import.meta.path], root, env, stop.signal);
    stopped = false;
    let output = "";
    try {
      child.stdin.end();
      child.stderr.resume();
      child.stdout.on("data", (chunk: Buffer) => {
        if (output.length + chunk.length > 512 * 1024) abort();
        else output += chunk.toString("utf8");
      });
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", resolve);
      });
      if (code !== 0 || stop.signal.aborted) throw new Error("background " + cell + " failed or timed out");
    } finally {
      stopped = await cleanup();
      if (!stopped) throw new replay.CleanupFailed("background child cleanup uncertain");
    }
    if (replay.privacyFindings(output, [root]).length) throw new Error("private replay output refused");
    return JSON.parse(output) as T;
  } finally {
    clearTimeout(deadline);
    process.off("SIGINT", abort);
    process.off("SIGTERM", abort);
    if (stopped) rmSync(root, { recursive: true, force: true });
  }
}

export async function runBackgroundCells(replay: Replay): Promise<number> {
  const walks = await isolated<Awaited<ReturnType<typeof walkChild>>>(replay, "walk");
  const { observed, fixture, syncs, audienceReads } = await isolated<Awaited<ReturnType<typeof backgroundChild>>>(replay, "host");
  const a = observed.find(row => row.project === "A"), b = observed.find(row => row.project === "B");
  if (!a || !b || audienceReads < 2 || !a.counts["startup-recovery"] || a.counts["drift-tick"] < 3 || a.counts["memory-sync"] < 2 ||
    !syncs[0]?.held || syncs[0].result !== "busy" || syncs[1]?.held !== false || syncs[1].result !== "ok") {
    throw new Error("missing drift, recovery, contention or no-lock control");
  }
  const local = observed.flatMap(row => row.delays);
  const joined = joinProjectIntervals(local);
  const lostEvents = observed.reduce((sum, row) => sum + row.lost, 0);
  const coverage = { schema: replay.REPORT_SCHEMA, case: "background", events: joined.map(row => row.event), lostEvents };
  const peerDelay = syncs.map(sync => {
    const overlap = b.ticks.filter(tick => tick.expected < sync.end && tick.actual > sync.start);
    const prior = b.ticks.filter(tick => tick.actual < sync.start && tick.expected >= sync.start - 2000);
    if (!prior.length || (sync.held && !overlap.length)) throw new Error("missing peer timing control");
    const maxDelay = (rows: typeof prior) => rows.length ? replay.round(Math.max(0, ...rows.map(row => row.actual - row.expected))) : null;
    return { ...sync, syncMs: replay.round(sync.end - sync.start), lockWaitMs: null,
      peerSamples: overlap.length, peerMaxDelayMs: maxDelay(overlap), priorSamples: prior.length, priorMaxDelayMs: maxDelay(prior) };
  });
  const report = { ...coverage, fixture, walks, peerDelay, audienceReads, observations: a.counts,
    local: replay.checkReport({ ...coverage, events: local.map(row => row.event) }), shared: replay.checkReport(coverage),
    intervals: local.map((row, i) => ({ ...row, overlap: joined[i]!.overlap })) };
  const text = JSON.stringify(report);
  if (replay.privacyFindings(text).length) throw new Error("private report refused");
  console.log(text);
  return report.shared.status === "pass" ? 0 : report.shared.status === "fail" ? 1 : 3;
}

if (import.meta.main) {
  const root = process.cwd(), cell = process.env.AHUB_LS_BACKGROUND;
  if (!root.startsWith(dirname(root) + "/loop-bg-") || process.env.HOME !== join(root, "home") ||
      process.env.AGENTHUB_HOME !== join(root, "agenthub_home") || process.env.AMEM_HOME ||
      process.env.GIT_ALLOW_PROTOCOL !== "file" || (cell !== "walk" && cell !== "host")) throw new Error("child isolation");
  const replay = await import("./loop-stalls-2287.ts");
  const result = cell === "walk" ? await walkChild(root, replay) : await backgroundChild(root, replay);
  console.log(JSON.stringify(result));
}
