// #2369: a live spec inspection runs in a worker thread, so a status refresh never holds the daemon's event loop.
// The daemon owns the request, its policy binding and the single reply; the worker owns one read-only inspection of one
// root at one config generation, and is reclaimed after it answers.
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { parseSpecsConfig, type SpecsConfig } from "./specs.ts";
import { SpecTaskInspector, type SpecsStatus } from "./specs-task.ts";

type SpecStatusRequest = { root: string; config: SpecsConfig; generation: number };
export type SpecStatusReply = { status: SpecsStatus | undefined; missingBlock: boolean | undefined };
export type SpecStatusUnavailable = "busy" | "timeout" | "failed" | "stopping";
type FailureCause = "spawn" | "worker-error" | "worker-exit" | "unexpected-output" | "invalid-reply" | "listener-setup";
type SpecStatusOutcome = { ok: true; reply: SpecStatusReply }
  | { ok: false; reason: "failed"; cause: FailureCause }
  | { ok: false; reason: Exclude<SpecStatusUnavailable, "failed"> };

/** The caller's binding: false once the socket, the hub, the request or the config generation it read has changed. */
interface SpecStatusBinding { current: () => boolean; signal?: AbortSignal }

export interface SpecsStatusRunner {
  status(request: SpecStatusRequest, bind: SpecStatusBinding): Promise<SpecStatusOutcome>;
  stop(): Promise<void>;
}

interface SpecsStatusWorkerData {
  id: number;
  root: string;
  config: SpecsConfig;
  /** The exact environment the host projected; the worker refuses anything else in `process.env`. */
  env: string[];
  gate?: SharedArrayBuffer;
}

/** Trusted host fixture only: `gate` is two numeric cells (entered count, then release flag), and `timeoutMs` shortens
 * the hard timeout so a test can watch a job be reclaimed. Neither is ever read from project configuration. */
export interface SpecsStatusWorkerOptions { gate?: SharedArrayBuffer; timeoutMs?: number }

// A whole inspection must answer inside the caller's own request budget: the CLI waits 30 s and discards a late reply.
const STATUS_TIMEOUT_MS = 15_000;
const STOPPING: SpecStatusOutcome = { ok: false, reason: "stopping" };

/**
 * One job runs at a time and one more may wait; further requests answer `busy` instead of extending a queue. A job's
 * worker is terminated on every outcome, so a hang, a crash or a shutdown leaves no live inspection behind.
 */
export function startSpecsStatusWorker(options: SpecsStatusWorkerOptions = {}): SpecsStatusRunner {
  if (options.gate && options.gate.byteLength !== 8) throw new Error("specs status fixture gate is invalid");
  if (options.timeoutMs !== undefined && (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1 || options.timeoutMs > STATUS_TIMEOUT_MS))
    throw new Error("specs status fixture timeout is invalid");
  const hardTimeoutMs = options.timeoutMs ?? STATUS_TIMEOUT_MS;
  let sequence = 0, stopping = false, stopWork: Promise<void> | undefined;
  let running: Job | undefined, queued: Job | undefined;
  const reclaimers = new Set<(outcome: SpecStatusOutcome) => void>();
  const live = new Map<Worker, Promise<void>>();

  type Job = { request: SpecStatusRequest; bind: SpecStatusBinding; resolve: (outcome: SpecStatusOutcome) => void; leaveQueue?: () => void };

  const inspect = (request: SpecStatusRequest, signal?: AbortSignal): Promise<SpecStatusOutcome> => new Promise<SpecStatusOutcome>(resolve => {
    const id = ++sequence;
    let settled = false, worker: Worker | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = (outcome: SpecStatusOutcome) => {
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
    signal?.addEventListener("abort", cancel, { once: true });
    const env = workerEnvironment();
    try {
      worker = new Worker(new URL("./specs-status-worker.js", import.meta.url), {
        env, execArgv: [], stdout: true, stderr: true,
        workerData: { id, root: request.root, config: request.config, env: Object.keys(env).sort(), ...(options.gate ? { gate: options.gate } : {}) } satisfies SpecsStatusWorkerData,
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
        if (!message || typeof message !== "object" || Array.isArray(message)) return fail("invalid-reply");
        const reply = message as Record<string, unknown>;
        if (Object.keys(reply).sort().join() !== "id,missingBlock,status" || reply.id !== id) return fail("invalid-reply");
        if (!isSpecsStatus(reply.status) || !(reply.missingBlock === null || typeof reply.missingBlock === "boolean")) return fail("invalid-reply");
        settle({ ok: true, reply: { status: reply.status === null ? undefined : reply.status, missingBlock: reply.missingBlock === null ? undefined : reply.missingBlock } });
      });
    } catch { return fail("listener-setup"); } // Return ownership even if runtime stream setup failed.
    timer = setTimeout(() => settle({ ok: false, reason: "timeout" }), hardTimeoutMs);
  });

  const run = (job: Job) => {
    running = job;
    void (async () => {
      const outcome = stopping || !job.bind.current() ? STOPPING : await inspect(job.request, job.bind.signal);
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

  return {
    status(request, bind) {
      if (stopping || bind.signal?.aborted || !bind.current()) return Promise.resolve(STOPPING);
      return new Promise<SpecStatusOutcome>(resolve => {
        const job: Job = { request, bind, resolve };
        if (!running) return run(job);
        if (queued) return resolve({ ok: false, reason: "busy" });
        queued = job;
        const cancel = () => {
          if (queued !== job) return;
          queued = undefined;
          resolve(STOPPING);
        };
        bind.signal?.addEventListener("abort", cancel, { once: true });
        job.leaveQueue = () => bind.signal?.removeEventListener("abort", cancel);
      });
    },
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
  const config = parseSpecsConfig(data.config);
  const gate = data.gate === undefined ? undefined : new Int32Array(data.gate);
  if (gate && gate.length !== 2) throw new Error("specs status fixture gate is invalid");
  if (gate) {
    Atomics.add(gate, 0, 1); Atomics.notify(gate, 0);
    while (Atomics.load(gate, 1) === 0) Atomics.wait(gate, 1, 0);
  }
  const reply = prepareSpecsStatusWorker(data.root, config);
  port.postMessage({ id: data.id, missingBlock: reply.missingBlock ?? null, status: reply.status ?? null });
}
