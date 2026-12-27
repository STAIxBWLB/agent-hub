import { createHash, randomBytes } from "node:crypto";
import { declaredRowScreen, looksSecret, memoryHome, memoryProjectKey, syncMemory, taskKey, type MemoryStore } from "@staix/agent-mem";
import type { Board } from "./board.ts";
import type { ControlWriteTelemetry } from "./control-write-trace.ts";
import type { DaemonOptions } from "./daemon.ts";
import type { HubConfig } from "./config.ts";
import { memoryCause, memoryProjectFor, openProfileMemory, type MemoryLatchCause, type MemoryProfileBinding } from "./memory-profile.ts";
import { promotionScreen, withoutPii } from "./memory-policy.ts";
import { hostPlacementAttestation, memorySyncErrorText, writerRefusalOf, type WriterRefusal } from "./memory-sync-attestation.ts";
import { LOCAL_SYNC_FAILURE, classifyMemorySyncFailure, effectiveMemorySyncIntervalMin, initialMemorySyncState, memorySyncDeclinedDetails, memorySyncFailureDetailHash, memorySyncFailureLine,
  memorySyncPlacementCounts, memorySyncProgress, memorySyncResultFields, memorySyncStructuredFailure, reduceMemorySync, type MemorySyncBoundView, type MemorySyncCause, type MemorySyncFailureCategory,
  type MemorySyncFailureOrigin, type MemorySyncPhase, type MemorySyncProgressView } from "./memory-sync-state.ts";
import { createMemorySyncPolicy, inspectDeclinedMemoryRows } from "./memory-sync-policy.ts";
import { pinSyncIdentity, syncScreenIdentity } from "./memory-sync-identity.ts";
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
  const memoryUnavailable = (reason: string, cause?: MemoryLatchCause) => {
    scope.memoryProblem = reason;
    syncStop.abort();
    memoryNotice(`hub native memory disabled: ${reason}${cause ? ` [cause: ${cause}]` : ""}`);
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
    catch (error) { if (!scope.memoryProblem) memoryUnavailable(memoryCause(error) ?? "memory profile unavailable; inspect the selector and generation, then restart the hub"); }
  }
  // ponytail: operation-entry fencing is not atomic with an in-flight cross-process cutover.
  // Quiesce/close handles before migration; a public agent-mem pre-write hook is the upgrade path.
  const checkMemory = () => memoryBinding?.assertCurrent();
  // #2573: a sync pass publishes what the placement journal says, so its two fences never reuse an earlier pass.
  const checkMemoryInFull = () => memoryBinding?.assertCurrentInFull();
  let syncRun: Promise<void> | undefined;
  let memorySyncState = initialMemorySyncState();
  const intervalMs = () => effectiveMemorySyncIntervalMin(config.memory.sync_interval_min) * MIN_MS;
  const clearBackoff = () => {
    // Keep the last automatic receipt, even if a separate manual pass succeeded.
    const { backoff, failureSignature, ...history } = memorySyncState;
    memorySyncState = history;
  };
  function currentBackoff() {
    const { backoff } = memorySyncState;
    if (backoff) {
      try {
        if (backoff.policyVersion !== scope.memorySyncPolicyVersion()) clearBackoff();
      } catch { /* An unreadable policy is not evidence of a new version. */ }
    }
    return memorySyncState.backoff;
  }
  function manualSyncSucceeded(homeHash: unknown) {
    if (!memoryBinding || homeHash !== createHash("sha256").update(memoryBinding.home).digest("hex")) return false;
    checkMemory();
    clearBackoff();
    return true;
  }
  function syncIfDue(): Promise<void> {
    if (!memoryStore || scope.stopping || intervalMs() <= 0 || syncRun) return syncRun ?? Promise.resolve();
    const backoff = currentBackoff();
    if (backoff?.blocked || (backoff?.retryAt !== undefined && Date.now() < backoff.retryAt)) return Promise.resolve();
    return syncNow();
  }

  /** Machine sync, when a person set a remote; one log line per failure, never a blocked turn. Stopping aborts and awaits it. */
  function syncNow(): Promise<void> {
    if (!memoryStore || syncRun || scope.stopping) return syncRun ?? Promise.resolve();
    let policyVersion: string | undefined;
    const schedule = () => policyVersion === undefined ? undefined : { policyVersion, intervalMs: intervalMs() };
    let attestation: ReturnType<typeof hostPlacementAttestation> | undefined;
    let identityMoved = false;
    type Failure = { cause: MemorySyncCause; declinedCount?: number; declinedIdsFingerprint?: string; declinedIdsKnown?: false; failureDetailHash?: string; placementActive?: false;
      writerCategory?: string; writerCauseClass?: string; category?: MemorySyncFailureCategory; phase?: MemorySyncPhase; origin?: MemorySyncFailureOrigin;
      bound?: MemorySyncBoundView; progress?: MemorySyncProgressView };
    const recordFailure = (cause: Failure, errorText?: string, allowQuiet = true) => {
      if (allowQuiet && cause.cause !== "writer" && quietSyncError(errorText)) {
        const state = errorText?.startsWith("stopped") ? "stopped" : "not-configured";
        if (state !== "stopped" || !cause.progress?.mayHavePublished) {
          memorySyncState = reduceMemorySync(memorySyncState, { type: "quiet", at: Date.now(), state }, schedule()).state;
          return;
        }
        cause = { ...cause, cause: "stopped" };
      }
      const reduced = reduceMemorySync(memorySyncState, { type: "failure", at: Date.now(), ...cause }, schedule());
      memorySyncState = reduced.state;
      if (reduced.logFailure && memorySyncState.outcome.state === "failed") log(memorySyncFailureLine(memorySyncState.outcome));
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
        checkMemoryInFull();
        // #2483: pin the screen identity before the policy is built, so a change between the two fails the first identity read.
        // A set `pii.paths` makes the verdict depend on filesystem state no identity covers: that pass keeps the plain screen.
        // The `pii.paths` check is made inside the identity read, so the decision and the identity use one read of the config.
        const identity = pinSyncIdentity(() => syncScreenIdentity({
          tag: "daemon", home: memoryBinding?.home ?? memoryHome(), cwd: opts.cwd, project: memoryProject,
          host: () => { if ((config.pii?.paths ?? []).length) throw new Error("memory sync policy input unreadable"); return scope.memorySyncPolicyVersion(); },
          board: () => scope.board.memoryPathsDigest(),
        }), () => { identityMoved = true; });
        const policy = currentMemorySyncPolicy();
        policyVersion = scope.memorySyncPolicyVersion();
        const hostScreen = (row: Record<string, unknown>) => policy.screen(row, true).ok;
        // Fresh per pass: agent-mem re-measures every writer install on each check; the legacy transport ignores it.
        attestation = hostPlacementAttestation(memoryStore!.profile.home);
        const result = await (opts.memorySync ?? syncMemory)(memoryStore!, {
          signal: syncStop.signal,
          // #2585: agent-mem yields while waiting for placement locks before a push, within one budget per publication.
          placementLockWaitMs: 3_000,
          ifRecentOkWithinMs: intervalMs(),
          placementAttestation: attestation.attest,
          placementCheckpoint: true,
          screen: identity ? declaredRowScreen(hostScreen, { identity }) : hostScreen,
          policyVersion: () => scope.memorySyncPolicyVersion(),
        });
        const refused = attestation.refusal();
        const r = memorySyncResultFields(result);
        const progress = memorySyncProgress(result);
        const structured = memorySyncStructuredFailure(result);
        const phase = structured?.phase;
        // #2573: every returned result takes the closing full fence, whichever outcome is recorded below.
        let bound = true;
        try { checkMemoryInFull(); } catch { bound = false; }
        if (refused) {
          recordFailure({ ...writerFailure(refused), origin: "returned", phase, progress });
          return;
        }
        // After the transport returns, a lost binding must not discard its publication evidence.
        const bindingChanged = () => recordFailure({ cause: "binding", origin: "returned", phase, progress }, "binding changed");
        if (!bound || scope.memorySyncPolicyVersion() !== policyVersion) return bindingChanged();
        if (!r.ok && structured) {
          if (structured.cause === "stopped" && !progress?.mayHavePublished) {
            memorySyncState = reduceMemorySync(memorySyncState, { type: "quiet", at: Date.now(), state: "stopped" }, schedule()).state;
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
      // The refusal is recorded, but a moved input is not a blocked policy: the next pass reads the new rules.
      finally { if (identityMoved) clearBackoff(); }
    };
    // Publish the single-flight promise before invoking policy construction or telemetry: either can fail before `run` reaches its first await.
    let settle!: () => void;
    const previousBackoff = memorySyncState.backoff;
    const flight = new Promise<void>(resolve => { settle = resolve; }).finally(() => {
      if (syncRun === flight) syncRun = undefined;
      if (periodic && previousBackoff !== memorySyncState.backoff) rescheduleMemorySync(false);
    });
    syncRun = flight;
    try {
      const observed = scope.controlWriteTelemetry ? scope.controlWriteTelemetry.observe("memory-sync", () => !scope.stopping, run) : run();
      void Promise.resolve(observed).then(settle, error => {
        try { recordUnexpectedFailure(error); } finally { settle(); }
      }).catch(() => {});
    } catch (error) {
      try { recordUnexpectedFailure(error); } finally { settle(); }
    }
    return flight;
  }

  let wake: ReturnType<typeof setTimeout> | undefined;
  let periodic: ReturnType<typeof setInterval> | undefined;
  const clearMemorySyncTimers = () => {
    clearTimeout(wake);
    clearInterval(periodic);
    wake = periodic = undefined;
  };
  function rescheduleMemorySync(firstPass: boolean) {
    clearMemorySyncTimers();
    const every = intervalMs();
    if (!memoryStore || opts.memorySyncTrigger || every <= 0 || scope.stopping) return;
    // Ordinary ticks observe policy changes. A deadline measured from completion
    // can fall between two ticks, including the first retry after a long pass.
    const syncNow = syncIfDue;
    periodic = setInterval(() => void syncNow(), every);
    periodic.unref?.();
    const pending = currentBackoff();
    if (pending?.retryAt !== undefined) {
      const remaining = Math.max(0, pending.retryAt - Date.now());
      if (!remaining || remaining % every) {
        wake = setTimeout(() => {
          if (currentBackoff() === pending) void syncNow();
        }, remaining);
      }
    } else if (firstPass) wake = setTimeout(() => void syncNow(), 5_000);
    wake?.unref?.();
  }
  startupCleanup.push(clearMemorySyncTimers);

  return {
    manualSyncSucceeded, syncIfDue, clearMemorySyncTimers, rescheduleMemorySync,
    memoryProjectRaw, memoryProject, executionLineageProjectKey, executionLineageCursorKey,
    memoryStore, memoryBinding, memoryUnavailable, syncStop, checkMemory, currentMemorySyncPolicy, syncNow,
    set memoryNotice(notice: (line: string) => void) { memoryNotice = notice; },
    get memorySyncState() { currentBackoff(); return memorySyncState; },
    get syncRun() { return syncRun; },
  };
}
