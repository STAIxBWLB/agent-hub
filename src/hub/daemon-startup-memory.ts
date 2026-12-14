import { createHash, randomBytes } from "node:crypto";
import { looksSecret, memoryHome, memoryProjectKey, syncMemory, taskKey, type MemoryStore } from "@staix/agent-mem";
import type { Board } from "./board.ts";
import type { ControlWriteTelemetry } from "./control-write-trace.ts";
import type { DaemonOptions } from "./daemon.ts";
import type { HubConfig } from "./config.ts";
import { MEMORY_SPLIT_INCOMPLETE, memoryProjectFor, openProfileMemory, type MemoryProfileBinding } from "./memory-profile.ts";
import { promotionScreen, withoutPii } from "./memory-policy.ts";
import { hostPlacementAttestation, memorySyncErrorText, writerRefusalOf, type WriterRefusal } from "./memory-sync-attestation.ts";
import { LOCAL_SYNC_FAILURE, classifyMemorySyncFailure, effectiveMemorySyncIntervalMin, initialMemorySyncState, memorySyncDeclinedDetails, memorySyncFailureDetailHash, memorySyncNextStep,
  memorySyncPlacementCounts, memorySyncProgress, memorySyncResultFields, memorySyncStructuredFailure, reduceMemorySync, type MemorySyncBoundView, type MemorySyncFailureCategory,
  type MemorySyncFailureOrigin, type MemorySyncPhase, type MemorySyncProgressView } from "./memory-sync-state.ts";
import { createMemorySyncPolicy, inspectDeclinedMemoryRows } from "./memory-sync-policy.ts";
import { MIN_MS } from "./schedules.ts";
import type { Routing } from "./routing.ts";

interface StartupMemoryScope {
  readonly opts: DaemonOptions;
  readonly config: HubConfig;
  readonly startupCleanup: (() => void | Promise<void>)[];
  readonly board: Board;
  readonly log: (line: string) => void;
  readonly activeRouting: () => Routing;
  readonly stopping: boolean;
  readonly controlWriteTelemetry: ControlWriteTelemetry | undefined;
  memoryProblem: string | undefined;
  readonly memorySyncPolicyVersion: () => string;
  readonly quietSyncError: (error: string | undefined) => boolean;
}

export function createDaemonStartupMemory(scope: StartupMemoryScope) {
  const { opts, config, startupCleanup, log, activeRouting, quietSyncError } = scope;
  // #258: the hub's own store, machine-wide in ~/.agenthub/memory. Entries are filed under the project's memory key (its
  // normalized origin remote, the same on every machine; without one, its path). Fail-open: without it the hub works as before.
  // Daemon start never depends on the memory home: an unresolvable home falls back to the raw key.
  const memoryProjectRaw = memoryProjectKey(opts.cwd);
  const executionLineageProjectKey = `ahub-${createHash("sha256").update(memoryProjectRaw).digest("hex")}`;
  const executionLineageCursorKey = randomBytes(32).toString("hex");
  const memoryProject = (() => { try { return memoryProjectFor(opts.cwd); } catch { return memoryProjectRaw; } })();
  let memoryStore: MemoryStore | undefined;
  let memoryBinding: MemoryProfileBinding | undefined;
  const syncStop = new AbortController();
  let memoryNotice = (line: string) => log(line);
  const memoryUnavailable = (reason: string) => {
    scope.memoryProblem = reason;
    syncStop.abort();
    memoryNotice(`hub native memory disabled: ${reason}`);
  };
  const memorySyncHostScreen = (row: Record<string, unknown>) => {
    const title = typeof row.title === "string" ? row.title : "";
    const text = typeof row.text === "string" ? row.text : "";
    const about = Array.isArray(row.about) ? row.about.filter((node): node is string => typeof node === "string") : [];
    const extraText = JSON.stringify(Object.fromEntries(Object.entries(row).filter(([key]) => !["title", "text", "about", "task", "project"].includes(key))));
    const task = typeof row.task === "string" ? row.task : null;
    const rowProject = typeof row.project === "string" ? row.project : undefined;
    const taskMatch = rowProject === memoryProject && task?.startsWith(`${memoryProject}#`) ? /#(\d+)@(\d+)$/.exec(task) : null;
    const item = taskMatch ? scope.board.get(Number(taskMatch[1])) : undefined;
    const taskPaths = item && String(item.created) === taskMatch?.[2] && taskKey(memoryProject, item) === task ? [...(item.refs.paths ?? []), ...(item.plan?.paths ?? [])] : [];
    const candidate = { title, text: `${text}\n${extraText}`, about: [...about, ...taskPaths.map(path => `path:${path}`)], task, project: rowProject };
    if (looksSecret(`${title}\n${text}\n${extraText}`)) return { ok: false, rule: "hub privacy policy: PII pattern or private path" };
    if (!withoutPii([candidate], activeRouting(), opts.cwd, config.pii?.paths ?? []).length) return { ok: false, rule: "hub privacy policy: PII pattern or private path" };
    return { ok: true };
  };
  const currentMemorySyncPolicy = () => createMemorySyncPolicy({
    home: memoryBinding?.home ?? memoryHome(), cwd: opts.cwd,
    denyPaths: config.local.deny, piiPatterns: activeRouting().signals.pii_patterns,
    hostScreen: memorySyncHostScreen,
  });
  if (config.memory.native) {
    try { const opened = openProfileMemory({ project: memoryProject, projectKey: memoryProjectRaw, ttlMs: (config.memory.short_ttl_days ?? 14) * 24 * 3600_000, log, screen: promotionScreen(memoryProject, opts.cwd, () => activeRouting(), () => config.pii?.paths ?? [], (key) => {
      const m = /#(\d+)@(\d+)$/.exec(key), t = m ? scope.board.get(Number(m[1])) : undefined;
      return t && String(t.created) === m![2] ? [...(t.refs.paths ?? []), ...(t.plan?.paths ?? [])] : [];
    }, () => currentMemorySyncPolicy()) }, memoryUnavailable); memoryStore = opened.store; memoryBinding = opened.binding; startupCleanup.push(() => opened.store.close()); }
    catch (error) { if (!scope.memoryProblem) memoryUnavailable(error instanceof Error && error.message === MEMORY_SPLIT_INCOMPLETE ? error.message : "memory profile unavailable; inspect the selector and generation, then restart the hub"); }
  }
  // ponytail: operation-entry fencing is not atomic with an in-flight cross-process cutover.
  // Quiesce/close handles before migration; a public agent-mem pre-write hook is the upgrade path.
  const checkMemory = () => memoryBinding?.assertCurrent();
  let syncRun: Promise<void> | undefined;
  let memorySyncState = initialMemorySyncState();
  /** Machine sync, when a person set a remote; one log line per failure, never a blocked turn. Stopping aborts and awaits it. */
  function syncNow(): Promise<void> {
    if (!memoryStore || syncRun || scope.stopping) return syncRun ?? Promise.resolve();
    let attestation: ReturnType<typeof hostPlacementAttestation> | undefined;
    type Failure = ReturnType<typeof classifyMemorySyncFailure> & { declinedIdsFingerprint?: string; declinedIdsKnown?: false; failureDetailHash?: string; placementActive?: false;
      writerCategory?: string; writerCauseClass?: string; category?: MemorySyncFailureCategory; phase?: MemorySyncPhase; origin?: MemorySyncFailureOrigin;
      bound?: MemorySyncBoundView; progress?: MemorySyncProgressView };
    const recordFailure = (cause: Failure, errorText?: string, allowQuiet = true) => {
      if (allowQuiet && cause.cause !== "writer" && quietSyncError(errorText)) {
        const state = errorText?.startsWith("stopped") ? "stopped" : "not-configured";
        memorySyncState = reduceMemorySync(memorySyncState, { type: "quiet", at: Date.now(), state }).state;
        return;
      }
      const reduced = reduceMemorySync(memorySyncState, { type: "failure", at: Date.now(), ...cause });
      memorySyncState = reduced.state;
      if (reduced.logFailure) {
        const details = [cause.origin, cause.category ? `category ${cause.category}` : undefined, cause.phase ? `phase ${cause.phase}` : undefined,
          cause.bound ? `bound ${cause.bound.kind} (${cause.bound.observed}/${cause.bound.limit})` : undefined,
          cause.progress?.mayHavePublished ? "some data may already have been published" : undefined,
          cause.progress?.entries !== undefined ? `${cause.progress.entries} entries processed` : undefined,
          cause.progress?.publications !== undefined && cause.progress.completedPublications !== undefined
            ? `${cause.progress.completedPublications}/${cause.progress.publications} publications complete` : undefined].filter(Boolean).join("; ");
        const summary = cause.cause === "declined" ? ` (${cause.declinedCount ?? 0} declined)`
          : cause.cause === "writer" ? ` (${cause.writerCategory ?? "unknown"}, ${cause.writerCauseClass ?? "unavailable"}); next: ${memorySyncNextStep("writer")}` : "";
        log(`hub memory sync failed: ${cause.cause}${summary}${details ? `; ${details}` : ""}${cause.cause === "writer" ? "" : `; next: ${memorySyncNextStep(cause.cause, cause.category)}`}`);
      }
    };
    /** #1173: a refused writer attestation is its own closed cause with its category and next step, never a silent skip or a generic unknown. */
    const writerFailure = (refusal: WriterRefusal) => ({ cause: "writer" as const, category: "writer-pin" as const, writerCategory: refusal.category, writerCauseClass: refusal.causeClass });
    const recordUnexpectedFailure = (error: unknown) => {
      const refusal = attestation?.refusal() ?? writerRefusalOf(error);
      if (refusal) { recordFailure({ ...writerFailure(refusal), origin: "thrown" }, undefined); return; }
      const errorText = memorySyncErrorText(error);
      if (quietSyncError(errorText)) {
        recordFailure({ ...classifyMemorySyncFailure(errorText), origin: "thrown" }, errorText);
        return;
      }
      recordFailure({ ...LOCAL_SYNC_FAILURE, failureDetailHash: memorySyncFailureDetailHash(errorText) });
    };
    const run = async () => {
      try {
        memorySyncState = reduceMemorySync(memorySyncState, { type: "started", at: Date.now() }).state;
        checkMemory();
        const policy = currentMemorySyncPolicy();
        const policyVersion = scope.memorySyncPolicyVersion();
        // Fresh per pass: agent-mem re-measures every writer install on each check; the legacy transport ignores it.
        attestation = hostPlacementAttestation(memoryStore!.profile.home);
        const result = await (opts.memorySync ?? syncMemory)(memoryStore!, {
          signal: syncStop.signal,
          ifRecentOkWithinMs: effectiveMemorySyncIntervalMin(config.memory.sync_interval_min) * MIN_MS,
          placementAttestation: attestation.attest,
          placementCheckpoint: true,
          screen: row => policy.screen(row, true).ok,
          policyVersion: () => scope.memorySyncPolicyVersion(),
        });
        const refused = attestation.refusal();
        const r = memorySyncResultFields(result);
        const progress = memorySyncProgress(result);
        if (refused) {
          const phase = memorySyncStructuredFailure(result)?.phase;
          recordFailure({ ...writerFailure(refused), origin: "returned", phase, progress });
          return;
        }
        if (scope.memorySyncPolicyVersion() !== policyVersion) {
          recordFailure({ cause: "binding", origin: "returned", progress }, "binding changed");
          return;
        }
        checkMemory();
        const structured = !r.ok ? memorySyncStructuredFailure(result) : undefined;
        if (structured) {
          if (structured.cause === "stopped" && !progress?.mayHavePublished) {
            memorySyncState = reduceMemorySync(memorySyncState, { type: "quiet", at: Date.now(), state: "stopped" }).state;
            return;
          }
          recordFailure({ ...structured, origin: "returned", progress, failureDetailHash: memorySyncFailureDetailHash(r.error) }, r.error, false);
          return;
        }
        if (r.ok && r.skipped !== undefined) {
          const reason = r.skipped;
          memorySyncState = reduceMemorySync(memorySyncState, { type: "skipped", at: Date.now(), reason, ...(progress ? { progress } : {}) }).state;
          log(`hub memory sync skipped: ${reason}`);
          return;
        }
        if (r.ok) {
          memorySyncState = reduceMemorySync(memorySyncState, { type: "success", at: Date.now(), ...memorySyncPlacementCounts(r.placementPublication) }).state;
          if (r.warning) log("hub memory sync completed with a warning");
        } else {
          const failure = classifyMemorySyncFailure(r.error);
          if (failure.cause === "declined") {
            const inspected = inspectDeclinedMemoryRows(memoryStore!, policy, scope.memorySyncPolicyVersion);
            recordFailure({ ...memorySyncDeclinedDetails(failure, inspected), origin: "returned", ...(progress ? { progress } : {}),
              ...(memoryStore!.profile.publicationFormat !== "agent-mem.sync-placement/v1" ? { placementActive: false as const } : {}) }, r.error);
          } else recordFailure({ ...failure, origin: "returned", ...(progress ? { progress } : {}), failureDetailHash: memorySyncFailureDetailHash(r.error) }, r.error);
        }
      } catch (error) { recordUnexpectedFailure(error); }
    };
    // Publish the single-flight promise before invoking policy construction or telemetry: either can fail before `run` reaches its first await.
    let settle!: () => void;
    const flight = new Promise<void>(resolve => { settle = resolve; }).finally(() => {
      if (syncRun === flight) syncRun = undefined;
    });
    syncRun = flight;
    try {
      const observed = scope.controlWriteTelemetry ? scope.controlWriteTelemetry.observe("memory", () => !scope.stopping, run) : run();
      void Promise.resolve(observed).then(settle, error => {
        try { recordUnexpectedFailure(error); } finally { settle(); }
      }).catch(() => {});
    } catch (error) {
      try { recordUnexpectedFailure(error); } finally { settle(); }
    }
    return flight;
  }

  return {
    memoryProjectRaw, memoryProject, executionLineageProjectKey, executionLineageCursorKey,
    memoryStore, memoryBinding, memoryUnavailable, syncStop, checkMemory, currentMemorySyncPolicy, syncNow,
    set memoryNotice(notice: (line: string) => void) { memoryNotice = notice; },
    get memorySyncState() { return memorySyncState; },
    get syncRun() { return syncRun; },
  };
}
