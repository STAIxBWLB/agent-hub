// #2369: a live spec inspection runs in a worker thread, so a status refresh never holds the daemon's event loop.
// #2674: the freshness of the specs one notice named is measured by the same worker, under the same single slot.
// The daemon owns the request, its policy binding and the single reply; the worker owns one read-only inspection of one
// root at one config generation, and is reclaimed after it answers.
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { parseSpecsConfig, type SpecsConfig, type SpecsFreshnessState } from "./specs.ts";
import { SpecTaskInspector, type SpecExposure, type SpecsStatus } from "./specs-task.ts";
import { MAX_SPECS, SPEC_FRESHNESS_STATES } from "./specs-telemetry.ts";

type SpecStatusRequest = { root: string; config: SpecsConfig; generation: number };
export type SpecStatusReply = { status: SpecsStatus | undefined; missingBlock: boolean | undefined };
export type SpecStatusUnavailable = "busy" | "timeout" | "failed" | "stopping";
type FailureCause = "spawn" | "worker-error" | "worker-exit" | "unexpected-output" | "invalid-reply" | "listener-setup";
type Unavailable = { ok: false; reason: "failed"; cause: FailureCause }
  | { ok: false; reason: Exclude<SpecStatusUnavailable, "failed"> };
type Outcome<Reply> = { ok: true; reply: Reply } | Unavailable;
/** One entry per requested id, in request order. Null: nothing the notice's own inputs can vouch for (see freshnessAt). */
type SpecFreshnessStates = (SpecsFreshnessState | null)[];

/** The caller's binding: false once the socket, the hub, the request or the config generation it read has changed. */
interface SpecStatusBinding { current: () => boolean; signal?: AbortSignal }

export interface SpecsStatusRunner {
  status(request: SpecStatusRequest, bind: SpecStatusBinding): Promise<Outcome<SpecStatusReply>>;
  /** #2674: the state each named spec had at the exposure (ids in the recorded form of specs-telemetry). Waiting and measuring share one timeout. */
  freshness(request: Omit<SpecStatusRequest, "root"> & { exposure: SpecExposure; ids: readonly string[] }, bind: SpecStatusBinding): Promise<Outcome<SpecFreshnessStates>>;
  /** False while a freshness request would be answered `busy` or `stopping`, so its caller need not read the exposure. */
  acceptsFreshness(): boolean;
  stop(): Promise<void>;
}

interface SpecsStatusWorkerData {
  id: number;
  root: string;
  config: SpecsConfig;
  /** Present for a freshness measurement only. */
  freshness?: { ids: string[]; exposure: SpecExposure };
  /** The exact environment the host projected; the worker refuses anything else in `process.env`. */
  env: string[];
  gate?: SharedArrayBuffer;
}

/** Trusted host fixture only: `gate` is two numeric cells (entered count, then release flag), and `timeoutMs` shortens
 * the hard timeout so a test can watch a job be reclaimed. Neither is ever read from project configuration. */
export interface SpecsStatusWorkerOptions { gate?: SharedArrayBuffer; timeoutMs?: number }

// A whole inspection must answer inside the caller's own request budget: the CLI waits 30 s and discards a late reply.
const STATUS_TIMEOUT_MS = 15_000;
const STOPPING: Unavailable = { ok: false, reason: "stopping" };

/**
 * One job runs at a time and one more may wait; further requests answer `busy` instead of extending a queue. A waiting
 * freshness measurement gives its place to a status request, which a person is waiting for; a running one keeps the slot,
 * and every job's time limit counts from its request. A job's
 * worker is terminated on every outcome, so a hang, a crash or a shutdown leaves no live inspection behind.
 */
export function startSpecsStatusWorker(options: SpecsStatusWorkerOptions = {}): SpecsStatusRunner {
  if (options.gate && options.gate.byteLength !== 8) throw new Error("specs status fixture gate is invalid");
  if (options.timeoutMs !== undefined && (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1 || options.timeoutMs > STATUS_TIMEOUT_MS))
    throw new Error("specs status fixture timeout is invalid");
  const hardTimeoutMs = options.timeoutMs ?? STATUS_TIMEOUT_MS;
  let sequence = 0, stopping = false, stopWork: Promise<void> | undefined;
  let running: Job | undefined, queued: Job | undefined;
  const reclaimers = new Set<(outcome: Unavailable) => void>();
  const live = new Map<Worker, Promise<void>>();

  type Work<Reply> = {
    request: SpecStatusRequest;
    bind: SpecStatusBinding;
    /** Freshness only: what to measure. */
    freshness?: { ids: string[]; exposure: SpecExposure };
    /** The reply without its id, validated; undefined refuses it. */
    read: (reply: Record<string, unknown>) => Reply | undefined;
  };
  /** `expires`: when waiting plus inspecting must be over, so a job behind a slow one still answers inside its caller's budget. */
  type Job = Work<unknown> & { expires: number; resolve: (outcome: Outcome<unknown>) => void; leaveQueue?: () => void };

  const inspect = ({ request, freshness, expires, read, bind: { signal } }: Job): Promise<Outcome<unknown>> => new Promise<Outcome<unknown>>(resolve => {
    const id = ++sequence;
    let settled = false, worker: Worker | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = (outcome: Outcome<unknown>) => {
      if (settled) return;
      settled = true;
      reclaimers.delete(settle);
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      const exit = worker && live.get(worker);
      void worker?.terminate().catch(() => { /* The exit event, not the termination request, releases capacity. */ });
      if (exit) void exit.then(() => resolve(outcome));
      else resolve(outcome);
    };
    const cancel = () => settle(STOPPING);
    const fail = (cause: FailureCause) => settle({ ok: false, reason: "failed", cause });
    reclaimers.add(settle);
    if (signal?.aborted) return cancel();
    const remaining = () => expires - performance.now();
    if (remaining() <= 0) return settle({ ok: false, reason: "timeout" });
    signal?.addEventListener("abort", cancel, { once: true });
    const env = workerEnvironment();
    try {
      worker = new Worker(new URL("./specs-status-worker.js", import.meta.url), {
        env, execArgv: [], stdout: true, stderr: true,
        workerData: { id, root: request.root, config: request.config, env: Object.keys(env).sort(), ...(freshness ? { freshness } : {}), ...(options.gate ? { gate: options.gate } : {}) } satisfies SpecsStatusWorkerData,
      });
    } catch { return fail("spawn"); }
    const started = worker;
    live.set(started, new Promise<void>(done => started.once("exit", () => { live.delete(started); done(); })));
    started.on("error", () => fail("worker-error"));
    started.on("exit", () => fail("worker-exit"));
    try {
      // Never inherit or forward worker output: one inspection writes nothing, so any output invalidates the reply.
      started.stdout?.on("data", () => fail("unexpected-output"));
      started.stderr?.on("data", () => fail("unexpected-output"));
      started.on("message", (message: unknown) => {
        // A busy event loop can deliver a reply before the timer that should have refused it.
        if (remaining() <= 0) return settle({ ok: false, reason: "timeout" });
        if (!message || typeof message !== "object" || Array.isArray(message)) return fail("invalid-reply");
        const { id: answered, ...body } = message as Record<string, unknown>;
        const reply = answered === id ? read(body) : undefined;
        if (reply === undefined) return fail("invalid-reply");
        settle({ ok: true, reply });
      });
    } catch { return fail("listener-setup"); } // Return ownership even if runtime stream setup failed.
    timer = setTimeout(() => settle({ ok: false, reason: "timeout" }), Math.max(0, remaining()));
  });

  const run = (job: Job) => {
    running = job;
    void (async () => {
      const outcome = stopping || !job.bind.current() ? STOPPING : await inspect(job);
      const released = running === job;
      if (released) advance();
      job.resolve(outcome);
    })();
  };

  const advance = () => {
    running = undefined;
    const next = queued;
    queued = undefined;
    if (!next) return;
    next.leaveQueue?.();
    if (stopping || !next.bind.current()) return void next.resolve(STOPPING);
    run(next);
  };

  const enqueue = <Reply>(work: Work<Reply>): Promise<Outcome<Reply>> => {
    const { bind } = work;
    if (stopping || bind.signal?.aborted || !bind.current()) return Promise.resolve(STOPPING);
    return new Promise<Outcome<Reply>>(resolve => {
      // The queue holds both kinds; `read` is what ties a job's reply to the type its caller awaits.
      const job: Job = { ...work, expires: performance.now() + hardTimeoutMs, resolve: resolve as (outcome: Outcome<unknown>) => void };
      if (!running) return run(job);
      if (queued) {
        if (!queued.freshness || job.freshness) return resolve({ ok: false, reason: "busy" });
        queued.leaveQueue?.();
        queued.resolve({ ok: false, reason: "busy" });
      }
      queued = job;
      const cancel = () => {
        if (queued !== job) return;
        queued = undefined;
        resolve(STOPPING);
      };
      bind.signal?.addEventListener("abort", cancel, { once: true });
      job.leaveQueue = () => bind.signal?.removeEventListener("abort", cancel);
    });
  };

  return {
    status: (request, bind) => enqueue({ request, bind, read: readStatusReply }),
    freshness: ({ ids, exposure, ...request }, bind) => enqueue({ request: { ...request, root: exposure.root }, bind, freshness: { ids: [...ids], exposure: { ...exposure, specs: exposure.specs.filter(spec => ids.includes(spec.id)) } }, read: reply => readFreshnessReply(reply, ids.length) }),
    acceptsFreshness: () => !stopping && !(running && queued),
    stop() {
      if (stopWork) return stopWork;
      stopping = true;
      const job = running; running = undefined;
      const next = queued; queued = undefined;
      job?.resolve(STOPPING);
      next?.leaveQueue?.();
      next?.resolve(STOPPING);
      for (const settle of [...reclaimers]) settle(STOPPING);
      const workers = [...live.entries()];
      stopWork = (async () => {
        await Promise.allSettled(workers.map(([worker]) => worker.terminate()));
        await Promise.allSettled(workers.map(([, exit]) => exit));
        if (workers.some(([worker]) => live.has(worker))) throw new Error("specs status worker stop is unconfirmed; retry stopping the hub");
      })().catch(error => {
        stopWork = undefined; // The same owner may explicitly retry an unconfirmed join.
        throw error;
      });
      return stopWork;
    },
  };
}

/** The one read one worker performs. The worker re-validates its own payload before touching the repository. */
function prepareSpecsStatusWorker(root: string, config: SpecsConfig): SpecStatusReply {
  const inspector = new SpecTaskInspector(root, () => config);
  return { status: inspector.status(), missingBlock: inspector.missingBlock() };
}

function workerEnvironment(): Record<string, string> {
  // `env: {}` replaces the worker's whole process.env, and the inspection shells out to git, which needs these to resolve
  // a binary, a data home and its configuration. Do not project repository redirection,
  // per-command config injection or tracing. The read uses the same safe Git options as the in-process inspector.
  const env: Record<string, string> = {};
  for (const key of ["HOME", "PATH", "XDG_CONFIG_HOME", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM",
    "LANG", "LC_ALL", "LC_CTYPE", "LC_MESSAGES", "TZ"]) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

function readStatusReply(reply: Record<string, unknown>): SpecStatusReply | undefined {
  const { status, missingBlock } = reply;
  if (Object.keys(reply).sort().join() !== "missingBlock,status" || !isSpecsStatus(status)
    || !(missingBlock === null || typeof missingBlock === "boolean")) return undefined;
  return { status: status ?? undefined, missingBlock: missingBlock ?? undefined };
}

function readFreshnessReply(reply: Record<string, unknown>, count: number): SpecFreshnessStates | undefined {
  const { states } = reply;
  return Object.keys(reply).join() === "states" && Array.isArray(states) && states.length === count
    && states.every(state => state === null || SPEC_FRESHNESS_STATES.has(state)) ? states : undefined;
}

function isFreshnessRequest(value: SpecsStatusWorkerData["freshness"], root: string): boolean {
  const ids = value?.ids, exposure = value?.exposure;
  return Array.isArray(ids) && ids.length > 0 && ids.length <= MAX_SPECS && ids.every(id => typeof id === "string" && id)
    && exposure?.root === root && Number.isFinite(exposure.at) && [exposure.head, exposure.index, exposure.shallow, exposure.untracked].every(part => typeof part === "string" && part)
    && Array.isArray(exposure.specs) && new Set(exposure.specs.map(spec => spec?.id)).size === exposure.specs.length
    && exposure.specs.every(spec => ids.includes(spec?.id) && typeof spec.path === "string" && spec.path);
}

function isCount(value: unknown): value is number { return typeof value === "number" && Number.isSafeInteger(value) && value >= 0; }

function isSpecsStatus(value: unknown): value is SpecsStatus | null {
  if (value === null) return true;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const status = value as Record<string, unknown>;
  return Object.keys(status).sort().join() === "documents,errors,specCount,stale,truncated"
    && isCount(status.specCount) && isCount(status.documents) && isCount(status.errors) && isCount(status.stale)
    && typeof status.truncated === "boolean";
}

if (!isMainThread) {
  const port = parentPort;
  const data = workerData as Partial<SpecsStatusWorkerData> | undefined;
  const environment = data?.env;
  // The host owns every binding: any other environment variable is a leak that invalidates the inspection.
  if (!port || !Array.isArray(environment) || process.execArgv.length !== 0
    || Object.keys(process.env).sort().join() !== [...environment].sort().join())
    throw new Error("specs status worker environment is invalid");
  if (typeof data?.id !== "number" || !Number.isSafeInteger(data.id) || data.id < 1 || typeof data.root !== "string" || !data.root)
    throw new Error("specs status worker request is invalid");
  if (data.freshness !== undefined && !isFreshnessRequest(data.freshness, data.root))
    throw new Error("specs status worker request is invalid");
  const config = parseSpecsConfig(data.config);
  const gate = data.gate === undefined ? undefined : new Int32Array(data.gate);
  if (gate && gate.length !== 2) throw new Error("specs status fixture gate is invalid");
  if (gate) {
    Atomics.add(gate, 0, 1); Atomics.notify(gate, 0);
    while (Atomics.load(gate, 1) === 0) Atomics.wait(gate, 1, 0);
  }
  if (data.freshness) port.postMessage({ id: data.id, states: new SpecTaskInspector(data.root, () => config).freshnessAt(data.freshness.exposure, data.freshness.ids) });
  else {
    const reply = prepareSpecsStatusWorker(data.root, config);
    port.postMessage({ id: data.id, missingBlock: reply.missingBlock ?? null, status: reply.status ?? null });
  }
}
