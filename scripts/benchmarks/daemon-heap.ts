// #2128. Run on macOS with dot admit --project . -- bun scripts/benchmarks/daemon-heap.ts --synthetic
import { heapStats } from "bun:jsc";
import { Database } from "bun:sqlite";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import type { ControlClient } from "../../src/hub/control-client.ts";
import type { Tasks } from "../../src/hub/tasks.ts";
import type { Budget } from "../../src/hub/budget.ts";

const script = import.meta.path;
const project = "project", state = "state";
const fullIdle = 10 * 60 * 1000;
const reads = 20;
const watchdog = 60_000;
const phases = ["status", "queue", "board", "detail", "inbox", "console", "ready", "budget", "taskSweep", "budgetTick"] as const;
type Phase = typeof phases[number];
type RunOptions = { size: number; smol: boolean; smoke: boolean; copy: boolean };
function check(condition: unknown, label: string): asserts condition {
  if (!condition) throw new Error(label);
}

const categories = {
  code: /Executable|CodeBlock|ModuleRecord|ModuleRegistry|SourceCode|^Function$|^AsyncFunction$/,
  shapes: /Structure|PropertyTable|SymbolTable|Scope|Environment|Butterfly/,
  strings: /^string$|^String$/,
  collections: /^(?:Map|Set|WeakMap|WeakSet|Array|ArrayBuffer|Uint8Array)$/,
  objects: /^Object$/,
  other: /.*/,
};
const group = (type: string) => Object.keys(categories).find(k => categories[k as keyof typeof categories].test(type))!;
const empty = () => Object.fromEntries(Object.keys(categories).map(k => [k, 0]));
// Object type names can be application-defined. Only emit fixed JSC names, even in a synthetic run.
const types = ["Function", "string", "NativeExecutable", "FunctionExecutable", "UnlinkedFunctionExecutable",
  "Structure", "PropertyTable", "Object", "Array", "Map", "Set", "ArrayBuffer", "JSModuleEnvironment", "ModuleRecord"];

/** In-memory JSC v3 snapshot after the last timed sample. Only report counts and shallow bytes.
 * Cut all references to the actual daemon objects, then count nodes that lost every root path.
 * This excludes shared objects reachable through other paths. Keep the type and cut totals separate. */
function traceHeap(anchors: object) {
  Object.assign(globalThis, { __heapAnchors: anchors });
  const { nodes, edges, edgeNames, edgeTypes, nodeClassNames, version } = Bun.generateHeapSnapshot();
  Reflect.deleteProperty(globalThis, "__heapAnchors");
  check(version === 3 && nodes.length % 4 === 0 && edges.length % 4 === 0, "snapshot layout");
  const heads = new Map<number, number>(), next = new Int32Array(edges.length / 4);
  const names = new Set(Object.keys(anchors)), targets = new Set<number>();
  for (let i = 0; i < edges.length; i += 4) {
    const from = edges[i]!, to = edges[i + 1]!;
    next[i / 4] = heads.get(from) ?? -1;
    heads.set(from, i);
    if (edgeTypes[edges[i + 2]!] === "Property" && names.has(edgeNames[edges[i + 3]!]!)) targets.add(to);
  }
  check(targets.size === names.size, "snapshot anchors");
  function reachable(cut: boolean) {
    const seen = new Set([0]);
    for (const id of seen) {
      for (let edge = heads.get(id) ?? -1; edge !== -1; edge = next[edge / 4]!) {
        const to = edges[edge + 1]!;
        if (!cut || !targets.has(to)) seen.add(to);
      }
    }
    return seen;
  }
  const all = reachable(false), remaining = reachable(true), bytes = empty(), retained = empty();
  for (let i = 0; i < nodes.length; i += 4) {
    const id = nodes[i]!, n = nodes[i + 1]!, key = group(nodeClassNames[nodes[i + 2]!]!);
    bytes[key]! += n;
    if (all.has(id) && !remaining.has(id)) retained[key]! += n;
  }
  return { bytes, retained };
}

function counters() {
  const { heapSize, heapCapacity, extraMemorySize, objectCount, objectTypeCounts } = heapStats();
  const counts = empty();
  for (const [type, n] of Object.entries(objectTypeCounts)) counts[group(type)]! += n;
  const byType = Object.fromEntries(types.map(name => [name, objectTypeCounts[name] ?? 0]));
  return { heapSize, heapCapacity, extraMemorySize, objectCount, counts, byType };
}
function reply(value: unknown) { process.stdout.write(JSON.stringify(value) + "\n"); }

// Never relay the child's stdout. Only take the expected numeric fields from a sample.
function numbers(row: Record<string, unknown>, keys: string[]) {
  return Object.fromEntries(keys.map(key => {
    const value = row[key];
    check(typeof value === "number" && Number.isFinite(value) && value >= 0, "invalid metric");
    return [key, value];
  }));
}

/** Runs only as a fresh isolated child. The parent drives all reads and owns the measurements. */
async function runDaemon() {
  const root = dirname(process.cwd()), cwd = join(root, project), stateDir = join(root, state);
  check(process.env.AHUB_HEAP_CHILD === "1" && process.cwd() === cwd && process.env.HOME === join(root, "home")
    && process.env.AGENTHUB_HOME === join(root, "agenthub_home") && process.env.AMEM_HOME === join(root, "amem_home")
    && !existsSync(join(stateDir, "status.json")), "child isolation");
  const { startDaemon, DEFAULT_CONFIG } = await import("../../src/hub/daemon.ts");
  const { Tasks } = await import("../../src/hub/tasks.ts");
  const { Budget } = await import("../../src/hub/budget.ts");
  const { ADAPTERS } = await import("../../src/adapters/registry.ts");
  const copy = process.env.AHUB_HEAP_COPY === "1";
  const deny = (): never => { throw new Error("disabled benchmark effect"); };
  const db = new Database(join(stateDir, "hub.db"));
  let projectId: string;
  try {
    const rows = db.query("SELECT project_id FROM delivery_meta LIMIT 2").all() as { project_id: string }[];
    check(rows.length === 1, "project identity");
    projectId = rows[0]!.project_id;
    if (copy) db.query("UPDATE delivery_meta SET project_root=?").run(cwd);
  } finally { db.close(); }

  // Observe existing instances during startup. Restore the prototype methods before any samples.
  let tasks: Tasks | undefined, budget: Budget | undefined;
  const configure = Tasks.prototype.configureSweep, restore = Budget.prototype.restore;
  Tasks.prototype.configureSweep = function(config) { tasks = this; configure.call(this, config); };
  Budget.prototype.restore = function() { budget = this; restore.call(this); };
  const daemon = await startDaemon({ cwd, stateDir, projectId, controlPort: 0, codexAppPort: 0, codexProxyPort: 0,
    configWatch: false, agentDrift: false, arevReview: false, taskSweepNow: () => 0, bandsHeld: () => true,
    memorySync: deny, webFetchTransport: deny, notifier: () => {}, piiScreen: async () => deny(),
    terminal: () => ({ available: () => ({ ok: false, why: "offline fixture" }), open: deny }),
    config: { ...DEFAULT_CONFIG, roster: Object.fromEntries(ADAPTERS.map(d => [d.kind, !copy && d.kind === "claude"])),
      memory: { ...DEFAULT_CONFIG.memory, native: false, enabled: false, sync_interval_min: 0 },
      inference: { ...DEFAULT_CONFIG.inference, enabled: false, triage: false },
      pi: { ...DEFAULT_CONFIG.pi, enabled: false, auto_start: false }, mlx: { ...DEFAULT_CONFIG.mlx, enabled: false },
      snapshots: { ...DEFAULT_CONFIG.snapshots, enabled: false }, specs: { ...DEFAULT_CONFIG.specs, enabled: false },
      research: { ...DEFAULT_CONFIG.research, enabled: false }, recovery: { ...DEFAULT_CONFIG.recovery, auto_resume_after_crash: false },
      task_sweep: { ...DEFAULT_CONFIG.task_sweep, enabled: true, auto_reassign: false, interval_s: 3600 },
      schedules: [], folder_triggers: [], start: { agents: [] },
    } }).finally(() => { Tasks.prototype.configureSweep = configure; Budget.prototype.restore = restore; });
  try {
    check(tasks && budget && !daemon.bus.peers.size, "fixture startup");
    reply({ ready: 1 });
    for await (const op of createInterface({ input: process.stdin })) {
      if (op === "stop") break;
      if (op === "sample") reply(counters());
      else if (op === "gc") {
        const t = Bun.nanoseconds();
        Bun.gc(true);
        const gcMs = (Bun.nanoseconds() - t) / 1e6;
        await Bun.sleep(500);
        reply({ ...counters(), gcMs });
      } else if (op === "trace" && !copy) {
        reply(traceHeap({ __heapTasks: tasks, __heapBudget: budget, __heapBus: daemon.bus }));
      } else if (op === "taskSweep" || op === "budgetTick") {
        const t = Bun.nanoseconds();
        if (op === "taskSweep") await tasks.sweep(0);
        else budget.tick();
        reply({ ms: (Bun.nanoseconds() - t) / 1e6 });
      } else deny();
    }
  } finally { await daemon.stop(); }
}

async function runClient(client: ControlClient, inbox: ControlClient | undefined, phase: Phase, size: number, taskId: number) {
  const messages = {
    status: { t: "status" }, queue: { t: "queue", op: "list" }, inbox: { t: "inbox" }, budget: { t: "budget" },
    board: { t: "task", op: "hub_task_list", args: { limit: 50 } }, console: { t: "task", op: "hub_task_list", args: {} }, detail: { t: "task", op: "task_show", args: { id: taskId } },
    ready: { t: "task", op: "hub_task_list", args: { ready: true } },
  };
  check(phase !== "taskSweep" && phase !== "budgetTick", "unexpected client phase");
  const t = Bun.nanoseconds();
  const result = await (phase === "inbox" ? inbox! : client).request(messages[phase]);
  const ms = (Bun.nanoseconds() - t) / 1e6;
  if (phase === "status") check(result.status?.version, "status reply");
  else if (phase === "queue") check(result.ok && Array.isArray(result.deliveries) && (size < 0 || result.deliveries.length === size), "queue reply");
  else if (phase === "inbox") check(result.ok && Array.isArray(result.envs), "inbox reply");
  else if (phase === "budget") check(result.ok !== false && result.t === "budget", "budget reply");
  else {
    check(result.ok && typeof result.text === "string", "task reply");
    const parsed = JSON.parse(result.text);
    if (phase === "detail") check(parsed.id === taskId, "detail reply");
    else if (phase === "board") check(Array.isArray(parsed.tasks) && (size < 0 || parsed.total === size), "board reply");
    else check(Array.isArray(parsed) && (phase !== "console" || size < 0 || parsed.length === size), "console reply");
  }
  return ms;
}

async function bounded<T>(promise: Promise<T>, ms = watchdog): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("child timeout")), ms);
    })]);
  } finally { clearTimeout(timer); }
}

// No free-form paths or live descriptors. Only this checkout's inherited project database can be copied.
async function vacuumCopy(destination: string): Promise<string> {
  const { realPath } = await import("../../src/hub/project.ts");
  const repo = realPath(resolve(import.meta.dir, "../.."));
  const parent = process.env.AGENTHUB_PROJECT_DIR, dir = process.env.AGENTHUB_STATE_DIR;
  check(parent && dir, "no project binding");
  const sourceRoot = realPath(parent);
  check(repo === sourceRoot || dirname(repo) === join(sourceRoot, ".worktrees"), "unrelated checkout");
  const projectState = realPath(dir);
  check(projectState === join(sourceRoot, ".agenthub", "state"), "unexpected state directory");
  const source = join(projectState, "hub.db");
  check(lstatSync(source).isFile() && !existsSync(destination), "copy source");
  const db = new Database(source, { readonly: true });
  try { db.query("VACUUM INTO ?").run(destination); } finally { db.close(); }
  const copy = new Database(destination, { readonly: true });
  try { check(copy.query("SELECT 1 FROM delivery_meta WHERE project_root=?").get(sourceRoot), "project binding"); }
  finally { copy.close(); }
  return projectState;
}

class HeapExitUnconfirmed extends Error {
  constructor(root: string) { super("Benchmark child exit unconfirmed, scratch retained at " + root); }
}

export async function measureRun(options: RunOptions, signal: AbortSignal,
  launch?: (cwd: string, env: NodeJS.ProcessEnv) => ChildProcessWithoutNullStreams, readinessMs = watchdog) {
  const { isolatedStartupEnvironment, databaseProfile } = await import("./startup-1232.ts");
  const { seedHeapFixture, parseFootprint } = await import("./daemon-heap-fixture.ts");
  const { realPath } = await import("../../src/hub/project.ts");
  const { processLiveness, processSignature } = await import("../../src/pi/process-signature.ts");
  const { ControlClient, readControl } = await import("../../src/hub/control-client.ts");
  const { sbplString } = await import("../../src/local/deny.ts");
  const root = realPath(mkdtempSync(join(tmpdir(), "ahub-heap-")));
  const cwd = join(root, project), stateDir = join(root, state), file = join(stateDir, "hub.db");
  const { size, copy, smol, smoke } = options;
  let active = false;
  try {
    for (let d = root; d !== dirname(d); d = dirname(d)) check(!existsSync(join(d, ".git")), "scratch in repository");
    mkdirSync(cwd); mkdirSync(stateDir);
    const env = isolatedStartupEnvironment(root);
    env.AHUB_HEAP_CHILD = "1";
    const rules = ["(version 1)", "(allow default)", "(deny network-outbound)",
      "(deny file-write* (require-not (require-any (subpath " + sbplString(root) + ") (literal \"/dev/null\"))))"];
    if (copy) {
      env.AHUB_HEAP_COPY = "1";
      rules.push("(deny file-read* file-write* (subpath " + sbplString(await vacuumCopy(file)) + "))");
    } else seedHeapFixture(root, size);
    const profile = databaseProfile(file);
    const db = new Database(file, { readonly: true });
    let taskId: number;
    try { taskId = (db.query("SELECT MIN(id) AS id FROM tasks").get() as { id: number | null }).id ?? 0; }
    finally { db.close(); }

    const started = performance.now();
    const child = launch && smoke && !copy ? launch(cwd, env)
      : spawn("/usr/bin/sandbox-exec", ["-p", rules.join("\n"), process.execPath, ...(smol ? ["--smol"] : []), script, "--child"],
        { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    active = child.pid !== undefined;
    const exited = new Promise<number | null>(done => {
      child.once("exit", code => { active = false; done(code); });
      // A signal error is not an exit. Only a failed spawn has no child to reap.
      child.on("error", () => { if (child.pid === undefined) done(null); });
    });
    let client: ControlClient | undefined, inbox: ControlClient | undefined;
    const pid = child.pid!;
    // The direct child is ours across sandbox-exec's exec. Once Bun is identified,
    // every sample and signal must also match that signature.
    let signature: string | undefined;
    const owned = () => active && child.exitCode === null && child.signalCode === null
      && (signature === undefined || processLiveness(pid, signature) === "live");
    try {
      child.stderr.resume();
      child.stdin.on("error", () => child.stdin.destroy());
      const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
      const command = async (op?: string) => {
        signal.throwIfAborted();
        if (op) child.stdin.write(op + "\n");
        const line = await bounded(lines.next(), op === undefined ? readinessMs : watchdog);
        check(!line.done, "child ended");
        return JSON.parse(line.value);
      };
      check((await command()).ready === 1, "child readiness");
      signature = processSignature(pid);
      check(signature && owned(), "child identity");
      const startupMs = performance.now() - started;
      const descriptor = readControl(stateDir);
      check(descriptor?.pid === pid && descriptor.cwd === cwd && descriptor.instanceId, "fixture descriptor");
      const identity = { instanceId: descriptor.instanceId, projectRoot: cwd };
      client = await ControlClient.connect(stateDir, { role: "console", ...identity });
      const take = async (op: "sample" | "gc") => {
        check(owned(), "child disappeared");
        const sample = await command(op);
        const metrics = numbers(sample, ["heapSize", "heapCapacity", "extraMemorySize", "objectCount", ...(op === "gc" ? ["gcMs"] : [])]);
        // Bun's process.memoryUsage.rss() can coincide with phys_footprint on Darwin. Read the resident set independently.
        const ps = spawnSync("/bin/ps", ["-o", "rss=", "-p", String(pid)], { encoding: "utf8", timeout: 10_000 });
        const rss = Number(ps.stdout.trim()) * 1024;
        check(ps.status === 0 && Number.isSafeInteger(rss) && rss > 0, "resident set");
        const raw = spawnSync("/usr/bin/footprint", ["--format", "bytes", "--pid", String(pid)], { encoding: "utf8", timeout: 10_000 });
        check(raw.status === 0 && owned(), "physical footprint");
        return { ...metrics, counts: numbers(sample.counts, Object.keys(categories)), byType: numbers(sample.byType, types),
          rss, ...parseFootprint(raw.stdout) };
      };
      const pair = async () => ({ before: await take("sample"), after: await take("gc") });
      const start = await pair();
      const idleStart = performance.now();
      await sleep(smoke ? 100 : fullIdle, undefined, { signal });
      const idleMs = performance.now() - idleStart;
      const idle = await pair();
      const steps: Record<string, unknown> = {};
      for (const phase of phases) {
        if (phase === "detail" && !taskId || phase === "inbox" && copy) continue;
        if (phase === "inbox") inbox = await ControlClient.connect(stateDir, { role: "peer", peer: "claude", channel: false, ...identity });
        const baseline = await take("gc");
        const latencies: number[] = [];
        for (let i = 0; i < (smoke ? 2 : reads); i++) {
          signal.throwIfAborted();
          latencies.push(phase === "taskSweep" || phase === "budgetTick" ? numbers(await command(phase), ["ms"]).ms!
            : await runClient(client, inbox, phase, size, taskId));
        }
        steps[phase] = { baseline, latencies, ...await pair() };
        if (phase === "inbox") { inbox?.close(); inbox = undefined; }
      }
      const trace = copy ? undefined : await command("trace");
      client.close();
      child.stdin.end("stop\n");
      check(await bounded(exited) === 0, "daemon shutdown");
      return { ...options, profile, startupMs, start, idleMs, idle, steps, trace };
    } finally {
      client?.close(); inbox?.close();
      if (active && !child.stdin.writableEnded) child.stdin.end();
      for (const stop of ["SIGTERM", "SIGKILL"] as const) {
        if (!active) break;
        if (owned()) {
          try { child.kill(stop); } catch { /* Only the exit event confirms termination. */ }
        }
        try { await bounded(exited, stop === "SIGTERM" ? 1000 : 2000); }
        catch { /* Recheck ownership before escalating. */ }
      }
      if (active) {
        // An unconfirmed child and its pipes must not keep the failed runner alive.
        child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy();
        child.unref();
      }
    }
  } finally {
    if (active) throw new HeapExitUnconfirmed(root);
    rmSync(root, { recursive: true, force: true });
    check(!existsSync(root), "scratch cleanup");
  }
}

export function heapMatrix(args: string[]) {
  const [mode, extra] = args;
  check(args.length <= 2 && ["--synthetic", "--smoke", "--project-copy"].includes(mode!), "usage");
  const smoke = mode === "--smoke", copy = mode === "--project-copy";
  check(extra === undefined || smoke && /^(0|[1-9][0-9]{0,3})$/.test(extra) && Number(extra) <= 2048, "smoke size");
  const sizes = smoke ? [Number(extra ?? 16)] : copy ? [-1] : [0, 128, 768, 2048];
  const matrix: (RunOptions & { trial: number })[] = [];
  for (let trial = 1; trial <= (smoke || copy ? 1 : 3); trial++) {
    for (const size of sizes) {
      for (const smol of size === 2048 ? [false, true] : [false]) {
        matrix.push({ trial, size, smol, smoke, copy });
      }
    }
  }
  return matrix;
}

async function runMatrix() {
  check(process.platform === "darwin" && !process.env.AGENTHUB_INSTRUCTED_IPC && !process.env.AHUB_CONTROL_WRITE_TIMING, "offline macOS only");
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.on("SIGINT", cancel);
  process.on("SIGTERM", cancel);
  try {
    for (const options of heapMatrix(process.argv.slice(2))) {
      controller.signal.throwIfAborted();
      console.log(JSON.stringify(await measureRun(options, controller.signal)));
    }
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
  }
}

if (import.meta.main) {
  const child = process.argv[2] === "--child";
  try { await (child ? runDaemon() : runMatrix()); }
  catch (error) {
    if (error instanceof HeapExitUnconfirmed) console.error(error.message);
    else if (process.argv[2] === "--smoke" || child && process.env.AHUB_HEAP_COPY !== "1") console.error(error);
    else console.error("Measurement stopped. Check the isolated home, child and footprint permissions.");
    process.exitCode = 1;
  } finally { if (child) process.stdin.destroy(); }
}
