import { ContainerRunner, RemoteRunner, type RunnerOptions, type RunnerState, type RunReceipt } from "./check-runner.ts";
import { isDenied } from "../local/deny.ts";
import { matchesPolicy } from "./path-policy.ts";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { type Board, isClosedTaskState } from "./board.ts";
import { HUB } from "./envelope.ts";
import { realPath, hubHome } from "./project.ts";
import { type Tasks } from "./tasks.ts";
import { type Bus } from "./bus.ts";
import { newEnvelope, sanitize } from "./envelope.ts";
import { type HubConfig } from "./config.ts";
import type { DaemonOptions } from "./daemon.ts";

interface DaemonBoundedChecksScope {
  readonly board: Board;
  readonly boundedSafe: (text: string) => boolean;
  readonly bus: Bus;
  readonly checkBindings: Map<string, Pick<RunReceipt, "task" | "owner" | "generation" | "updated" | "revision">>;
  readonly config: HubConfig;
  readonly currentCheck: (receipt: { task: number; owner: string; updated: number | string; generation: number | string; revision?: number; }) => boolean;
  readonly ensureSpec: (refresh?: boolean) => Promise<void>;
  readonly log: (line: string) => void;
  readonly opts: DaemonOptions;
  readonly publicCheck: (receipt: RunReceipt) => { error?: string | undefined; exit: number | null; timed_out: boolean; cancelled: boolean; interrupted: boolean; duration_ms: number; tail: string; output_bytes: number; truncated: boolean; output_withheld: boolean; files?: string[] | undefined; run: string; task: number; status: "stale" | "queued" | "running" | "finished"; sha: string; tree: string; lockfile: string; excluded: number; runner: "container" | "remote"; image: string; platform: string; check: "test" | "typecheck"; };
  readonly startupCleanup: (() => void | Promise<void>)[];
  readonly stopping: boolean;
  readonly tasks: Tasks;
}

export function createDaemonBoundedChecks(scope: DaemonBoundedChecksScope) {
  const checkOptions: RunnerOptions = {
    projectDir: scope.opts.cwd, stateDir: scope.opts.stateDir, storageDir: join(hubHome(), "checks"),
    projectKey: createHash("sha256").update(realPath(scope.opts.cwd)).digest("hex").slice(0, 24),
    enabled: () => scope.config.checks.runner === "container" || scope.config.checks.runner === "remote",
    taskClosed: task => { const row = scope.board.get(task); return !!row && isClosedTaskState(row.state); },
    ...(scope.config.checks.runner === "remote" ? { remote: scope.config.checks.remote } : {}),
    isDenied: path => isDenied(path, scope.config.local.deny) || matchesPolicy(scope.opts.cwd, path, scope.config.pii?.paths ?? [], true),
    isCurrent: scope.currentCheck,
    onResult: async receipt => {
      if (!scope.currentCheck(receipt)) { await checkRunner.markStale(receipt.run); return; }
      // Only a screened, current-owner result is delivered; no tail enters capture or diagnostic logs.
      const view = scope.publicCheck(receipt);
      scope.checkBindings.set(receipt.run, { task: receipt.task, owner: receipt.owner, generation: receipt.generation, updated: receipt.updated, revision: receipt.revision });
      while (scope.checkBindings.size > 200) scope.checkBindings.delete(scope.checkBindings.keys().next().value!);
      if (scope.stopping || !scope.currentCheck(receipt)) { await checkRunner.markStale(receipt.run); return; }
      scope.bus.publish(newEnvelope(HUB, sanitize(JSON.stringify(view)), { to: [receipt.owner], kind: "task", refs: { task: String(receipt.task), boundedCheck: receipt.run } }));
      if (scope.currentCheck(receipt)) scope.tasks.recordCheckResult(receipt);
      scope.log(`check ${receipt.run}: exit ${receipt.exit ?? "unknown"}, bytes ${receipt.output_bytes}`);
    },
  };
  const checkRunner = scope.opts.boundedTools?.runner?.(checkOptions) ?? (scope.config.checks.runner === "remote" ? new RemoteRunner(checkOptions) : new ContainerRunner(checkOptions));
  const runnerRefreshAbort = new AbortController();
  scope.startupCleanup.push(() => { runnerRefreshAbort.abort(); void checkRunner.stopAll(); });
  // #1445: run all three checks concurrently and spend at most STARTUP_RUNNER_WAIT_MS waiting for runner availability.
  // Check and spec requests join the shared work before using its result.
  let runnerState: RunnerState = { available: false, reason: "runner probe in progress" };
  let runnerStateAt = 0, refreshingRunner: Promise<void> | undefined;
  // `stopping` is declared far below and a probe can settle during startup, so the runner keeps its own closed flag, set where `stopping` is.
  let runnerClosed = false;
  const settleRunner = (probe: Promise<RunnerState>): Promise<void> => probe.then(value => {
    if (runnerClosed || runnerRefreshAbort.signal.aborted) return;
    runnerState = value; runnerStateAt = value.checkedAt ?? Date.now();
  }, () => {
    if (runnerClosed || runnerRefreshAbort.signal.aborted) return;
    runnerState = { available: false, reason: scope.config.checks.runner === "remote" ? "remote runner unavailable" : "container unavailable" }; runnerStateAt = Date.now();
  }).finally(() => { refreshingRunner = undefined; });
  let orphanChecks: string[] | undefined;
  const orphanSweep = Promise.resolve().then(() => checkRunner.sweep(runnerRefreshAbort.signal)).then(lines => {
    if (runnerClosed || runnerRefreshAbort.signal.aborted) return;
    orphanChecks = lines.map(line => scope.boundedSafe(line) ? sanitize(line) : "orphan check: details withheld by privacy policy");
  }).catch(() => {
    if (runnerClosed || runnerRefreshAbort.signal.aborted) return;
    orphanChecks = ["orphan check: sweep unavailable"];
  });
  const firstRunnerProbe = refreshingRunner = settleRunner(checkRunner.available(runnerRefreshAbort.signal));
  const firstSpecProbe = scope.opts.boundedTools?.specAvailable || !scope.opts.config && (scope.config.pi.enabled || scope.config.checks.runner === "container" || scope.config.checks.runner === "remote")
    ? scope.ensureSpec() : undefined;
  let firstSpecSettled = firstSpecProbe === undefined;
  void firstSpecProbe?.finally(() => { firstSpecSettled = true; });
  const startupSpecPending = () => !firstSpecSettled;

  return {
    firstRunnerProbe,
    runnerRefreshAbort,
    get runnerStateAt() { return runnerStateAt; },
    set runnerStateAt(value: typeof runnerStateAt) { runnerStateAt = value; },
    get refreshingRunner() { return refreshingRunner; },
    set refreshingRunner(value: typeof refreshingRunner) { refreshingRunner = value; },
    settleRunner,
    checkRunner,
    get runnerState() { return runnerState; },
    set runnerState(value: typeof runnerState) { runnerState = value; },
    orphanSweep,
    get runnerClosed() { return runnerClosed; },
    set runnerClosed(value: typeof runnerClosed) { runnerClosed = value; },
    firstSpecProbe,
    startupSpecPending,
    get orphanChecks() { return orphanChecks; },
    set orphanChecks(value: typeof orphanChecks) { orphanChecks = value; },
  };
}
