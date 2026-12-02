// #1830 S4c: the guidance variant and guidance probe methods of `Tasks`, moved whole. `Tasks` builds one `GuidanceDomain` with its deps and an explicit host (the callbacks the moved bodies reach), keeps a one-line delegating method
// for each member it or a caller still uses, and stays the only board writer. The probe timers and the active map are instance state of this domain, not module state.
import { pathCandidates } from "@staix/agent-mem";
import { renderGuidanceVariantV1 } from "./guidance-variants.ts";
import { GuidanceProbeFixtureHost, type GuidanceProbeStore } from "./guidance-probe-store.ts";
import { GuidanceProbeError, GUIDANCE_PROBE_STOP_TIMEOUT_MS, GUIDANCE_PROBE_FENCE_INTERVAL_MS, GUIDANCE_PROBE_LIVE_LIMITS, isLiveGuidanceProbeManifest, guidanceProbeCanonical, parseGuidanceProbeRegistration, parseGuidanceProbeReceiptExport, probeHash, probeSha256, probeInteger, probeSessionGeneration, type ProbeChildBinding, type ProbeStoredState, type ProbePublicReceipt, type ProbePublicStatus, type ProbeHostBinding, type ProbeReceiptExport, type ProbeExportSlot, type ProbeReceiptV1, type ProbeRetentionState, type ProbeAdmissionRecheck, type ProbeReservation, type GuidanceProbeFakePorts, type GuidanceProbeManifestV1 } from "./guidance-probes.ts";
import { GuidanceVariantError, GUIDANCE_PAGE_MAX_RECORDS, GUIDANCE_REPLY_MAX_BYTES, guidanceVariantSectionDiff, guidanceProtectedSectionNames, parseGuidancePageResult, parseGuidanceDiffResult, parseGuidanceListQuery, parseGuidanceIdQuery, guidancePageCursor, guidancePageAfter, guidanceVariantMetadata, parseGuidanceVariantV1, validateGuidanceVariantV1, parseGuidanceSelector, type GuidanceVariantV1, type GuidanceStoredRecord, type GuidanceSelector, type GuidanceIdSelector, type GuidanceWriteFence, type GuidanceWriteReceipt, type GuidanceCurrent, type GuidancePublicRecord, type GuidancePageResult, type GuidanceDiffResult, type GuidanceReadResult } from "./guidance-variants.ts";
import { executionOwnerSnapshot, type ExecutionLineageOwnerPorts } from "./execution-lineage-owner.ts";
import { executionLinkActor, executionReferenceDigest } from "./execution-links.ts";
import { executionReferenceKey, executionText, EXECUTION_REFERENCE_LIMITS } from "./execution-reference.ts";
import { loadRoleCatalog, roleIdentity, taskRole, taskRoleText } from "./roles.ts";
import { matchesPolicyLexically } from "./path-policy.ts";
import { relative } from "node:path";
import { looksSecret } from "@staix/agent-mem";
import { isClosedTaskState, type Task } from "./board.ts";
import { HUB, USER, type PeerId } from "./envelope.ts";
import type { PiiVerdict } from "./inference.ts";
import { ownerRoleOfClass } from "./routing.ts";
import { PreEffectToolRefusal } from "./tool-refusal.ts";
import type { TasksDeps } from "./tasks.ts";

interface GuidanceProbeRuntime {
  id: string; by: PeerId; controller: AbortController; current: () => ProbeAdmissionRecheck;
  requestedRevision: number; variantId?: string;
  ports: GuidanceProbeFakePorts;
  reservation?: ProbeReservation; promise?: Promise<ProbePublicReceipt>; stopPromise?: Promise<void>;
  launched: boolean; launchSettled: boolean; stopSettled: boolean; stopKnown: boolean; stopRequested: boolean;
  watch?: { handle: unknown }; failure?: Error;
}

export interface GuidanceHost {
  requireConductor(peer: string, roles: unknown): void;
  lineageMetadata: (text: string) => boolean;
  lineagePorts: (by: PeerId) => ExecutionLineageOwnerPorts | undefined;
  lineageVisible: (by: PeerId, task: Task) => boolean;
  readonly nameable: (t: string) => boolean;
  personOrConductor: (by: PeerId) => boolean;
  readonly publicMetadataText: (text: string) => boolean;
  requestCheck: (by: PeerId, fence?: () => string | undefined) => () => void;
  reviewObserverTurn: (by: PeerId, task?: number) => boolean;
  screenCall: (text: string) => Promise<PiiVerdict>;
  readonly screenOn: () => boolean;
  studyHold: () => string | undefined;
  studyWrite: <T>(write: () => Promise<T>) => Promise<T>;
}

export class GuidanceDomain {
  private guidanceProbeStopping = false;
  private guidanceProbeAdmissions = 0;
  private readonly guidanceProbeActive = new Map<string, GuidanceProbeRuntime>();
  constructor(private readonly d: TasksDeps, private readonly host: GuidanceHost) {}

  guidanceProbeTimer(): NonNullable<NonNullable<TasksDeps["guidanceProbes"]>["timer"]> {
    return this.d.guidanceProbes?.timer ?? {
      set: (callback, ms) => { const timer = setTimeout(callback, ms); timer.unref?.(); return timer; },
      clear: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
    };
  }
  /** Owned in-process work only, not persisted held lanes or a quiescence assertion. */
  guidanceProbesPending = (): number => this.guidanceProbeAdmissions + this.guidanceProbeActive.size;
  async stopGuidanceProbes(): Promise<void> {
    this.guidanceProbeStopping = true;
    const active = [...this.guidanceProbeActive.values()];
    for (const entry of active) this.guidanceProbeAbort(entry, "observation", true);
    if (this.guidanceProbesPending() === 0) return;
    await this.guidanceProbeDrain(active);
    if (this.guidanceProbesPending() !== 0) throw new Error("guidance probe admission drain is unconfirmed; retain project storage and explicitly retry after owned callbacks settle");
  }
  async guidanceProbeDrain(active: GuidanceProbeRuntime[]): Promise<void> {
    const settled = Promise.allSettled(active.flatMap(entry => [entry.promise, entry.stopPromise].filter((value): value is Promise<ProbePublicReceipt> | Promise<void> => value !== undefined)));
    let timeout: { handle: unknown } | undefined;
    try {
      await Promise.race([settled, new Promise<never>((_resolve, reject) => {
        timeout = { handle: this.guidanceProbeTimer().set(() => reject(new Error("guidance probe stop is unconfirmed after the owned drain bound; retain the held lane and explicitly drain after its fixture callbacks settle")), GUIDANCE_PROBE_STOP_TIMEOUT_MS) };
      })]);
      if (active.some(entry => this.guidanceProbeActive.get(entry.id) === entry)) throw new Error("guidance probe stop evidence is unknown; retain owned handles and explicitly retry the drain after matching fixture stop evidence");
    } finally { if (timeout !== undefined) this.guidanceProbeTimer().clear(timeout.handle); }
  }
  guidanceProbeClearWatch(entry: GuidanceProbeRuntime): void {
    if (entry.watch !== undefined) { this.guidanceProbeTimer().clear(entry.watch.handle); entry.watch = undefined; }
  }
  guidanceProbeRetire(entry: GuidanceProbeRuntime): void {
    if (this.guidanceProbeActive.get(entry.id) !== entry || !entry.launchSettled || entry.stopRequested && (!entry.stopSettled || !entry.stopKnown)) return;
    this.guidanceProbeClearWatch(entry); this.guidanceProbeActive.delete(entry.id);
  }
  guidanceProbeAbort(entry: GuidanceProbeRuntime, reason: "elapsed" | "observation", explicitStop = false): void {
    if (this.guidanceProbeActive.get(entry.id) !== entry) return;
    this.guidanceProbeClearWatch(entry);
    if (entry.reservation) {
      try { this.d.guidanceProbes!.store.latchHold(entry.reservation, reason); }
      catch { entry.failure = new Error("guidance probe hold bookkeeping is unconfirmed; inspect retained state before any further work"); }
    }
    entry.controller.abort();
    if (!entry.launched || !entry.reservation) { this.guidanceProbeRetire(entry); return; }
    if (entry.stopRequested && (!entry.stopSettled || entry.stopKnown || !explicitStop)) return;
    const reservation = entry.reservation, ports = entry.ports;
    entry.stopRequested = true; entry.stopSettled = false; entry.stopKnown = false;
    entry.stopPromise = (async () => {
      try {
        const result = await ports.stop({ reservation }, new AbortController().signal);
        entry.stopKnown = result?.stopped === "known_fixture" && guidanceProbeCanonical(result.reservation) === guidanceProbeCanonical(reservation);
        if (!entry.stopKnown) entry.failure = new Error("guidance probe stop evidence is unknown; inspect the owned reservation and explicitly drain without replaying it");
      } catch { entry.failure = new Error("guidance probe stop failed; retain owned handles and explicitly drain before closing project storage"); }
      finally { entry.stopSettled = true; this.guidanceProbeRetire(entry); }
    })();
  }
  guidanceProbeWatch(entry: GuidanceProbeRuntime): void {
    if (this.guidanceProbeActive.get(entry.id) !== entry || entry.controller.signal.aborted) return;
    try {
      entry.current();
      const state = this.d.guidanceProbes!.store.read({ projectKey: this.guidanceProject(), id: entry.id });
      if (!state || !entry.reservation || state.firstReservedAt === null) throw new Error("owned probe clock is unavailable");
      const now = this.d.now?.() ?? Date.now(), elapsed = now - state.firstReservedAt;
      if (!probeInteger(elapsed) || elapsed < state.counters.elapsedHighWaterMs || state.admissionHold !== "none") { this.guidanceProbeAbort(entry, "elapsed"); return; }
      const live = state.sessions.find(session => session.slotId === entry.reservation!.slotId)?.live;
      const remaining = Math.min(state.registration.manifest.limits.elapsedMs - elapsed,
        live === undefined ? Infinity : GUIDANCE_PROBE_LIVE_LIMITS.elapsedMs - (now - live.reservedAt));
      if (remaining <= 0) { this.guidanceProbeAbort(entry, "elapsed"); return; }
      entry.watch = { handle: this.guidanceProbeTimer().set(() => {
        if (this.guidanceProbeActive.get(entry.id) !== entry || entry.controller.signal.aborted) return;
        entry.watch = undefined; this.guidanceProbeWatch(entry);
      }, Math.min(GUIDANCE_PROBE_FENCE_INTERVAL_MS, remaining)) };
    } catch { this.guidanceProbeAbort(entry, "observation"); }
  }
  guidanceProbeProjection(state: ProbeStoredState, already = false): ProbePublicStatus {
    const holds = state.admissionHold !== "none" || state.counters.usageUnknown;
    const authoring: ProbePublicStatus["authoring"] = state.sessions.some(item => item.child?.authoring === "uncontrolled") ? "uncontrolled"
      : state.sessions.some(item => item.child?.authoring === "admitted_fixture") ? "admitted_fixture" : "unknown";
    const launchedSessions = state.sessions.filter(item => item.coverage.launchExposed);
    const verifiedCoverage = launchedSessions.length > 0 && launchedSessions.every(item => item.coverage.coverageVerified)
      && state.sessions.filter(item => item.state === "closed_fixture").every(item => item.coverage.coverageVerified)
      && state.sessions.every(item => item.state !== "failed_known" || item.coverage.preLaunchFailure || item.coverage.coverageVerified);
    const evidence: ProbePublicReceipt["evidence"] = state.counters.workerAttempts + state.counters.editorAttempts === 0 ? "declaration"
      : holds || !verifiedCoverage || state.sessions.some(item => ["reserved", "running", "unknown_held"].includes(item.state)) ? "unknown" : launchedSessions.every(item => item.live !== undefined) ? "live" : "fixture";
    return { ...state.receipt, already, taskId: state.registration.manifest.task.id,
      experimentId: this.guidancePublicField(state.registration.manifest.experimentId), evidence,
      counters: { ...state.counters }, cancelRequested: state.cancelRequested, notNeeded: state.notNeeded, authoring,
      comparable: state.receipt.state === "closed_fixture" && !holds && verifiedCoverage && authoring === "admitted_fixture" };
  }
  guidanceProbeReceipt(state: ProbeStoredState, already = false): ProbePublicReceipt {
    const { counters: _counters, cancelRequested: _cancelRequested, notNeeded: _notNeeded, comparable: _comparable, authoring: _authoring, ...result } = this.guidanceProbeProjection(state, already);
    return result;
  }
  guidanceProbeState(by: PeerId, id: string, check: () => void): ProbeStoredState {
    check();
    if (!probeSha256(id)) throw new PreEffectToolRefusal("guidance probe id is invalid; use the exact registered content id");
    if (!this.d.guidanceProbes) throw new PreEffectToolRefusal("guidance probe storage is unavailable; restart a supporting hub before retrying");
    const state = this.d.guidanceProbes.store.read({ projectKey: this.guidanceProject(), id });
    if (!state) throw new PreEffectToolRefusal("guidance probe is unavailable; inspect a registered declaration in this project");
    this.guidanceProbeTask(by, state.registration.manifest.task, false); check(); return state;
  }
  guidanceProbeHost(by: PeerId, manifest: GuidanceProbeManifestV1, request: ReturnType<GuidanceDomain["guidanceProbeRequest"]>, history?: ProbeHostBinding): ProbeHostBinding {
    request.check();
    const projectKey = this.guidanceProject();
    if (projectKey !== manifest.projectKey) throw new PreEffectToolRefusal("guidance probe project changed; register within the current project namespace");
    const task = this.guidanceProbeTask(by, manifest.task, history === undefined);
    const binding = { projectKey, actor: by, task: { id: task.id, created: task.created, flowRevision: task.history.length },
      sessionGeneration: request.generation, nativeSession: request.nativeSession, requestConnectionId: request.requestConnectionId };
    // A narrowing cancellation carries its original baseline as history, never a new applicability grant.
    if (history) return { ...binding, role: history.role, baselineGuidance: history.baselineGuidance };
    const role = this.guidanceRole(task);
    return { ...binding, role: { id: role.id, layer: role.layer, baselineSha256: role.hash }, baselineGuidance: taskRoleText(role) };
  }
  guidanceProbeSnapshotClear(state: ProbeStoredState["registration"]): boolean {
    return Object.entries(state.snapshots).every(([field, value]) => {
      const text = field === "dataPolicy" ? guidanceProbeCanonical(value) : value as string;
      return this.host.nameable(text) && !looksSecret(text);
    });
  }
  guidanceProbeRenderedClear(text: string): boolean {
    if (!this.host.nameable(text) || looksSecret(text)) return false;
    const policy = [...this.d.deny ?? [], ...this.d.piiPaths ?? []];
    if ([...pathCandidates(text)].some(candidate => matchesPolicyLexically(this.d.cwd, candidate, policy))) return false;
    return !policy.some(entry => {
      const literal = entry.replace(/^\.\//, "").split(/[*?[\]{}]/)[0]!.replace(/\/+$/, "");
      return /[/\s]/.test(literal) && text.includes(literal);
    });
  }
  async guidanceProbeRegister(by: PeerId, value: unknown): Promise<ProbePublicReceipt> {
    const request = this.guidanceProbeRequest(by), registration = parseGuidanceProbeRegistration(value);
    if (!registration) throw new PreEffectToolRefusal("guidance probe declaration is invalid or oversized; use the closed V1 envelope without trimming its snapshots");
    const binding = this.guidanceProbeHost(by, registration.manifest, request);
    if (!this.guidanceProbeSnapshotClear(registration)) throw new PreEffectToolRefusal("guidance probe inputs are private; register public task-local inputs in a current public session");
    this.guidanceProbeAdmissions++;
    let wrote = false;
    try {
      const saved = this.d.guidanceProbes!.store.register(registration, binding, () => {
        if (!this.guidanceProbeSnapshotClear(registration)) throw new PreEffectToolRefusal("guidance probe input policy changed; inspect its current public scope before retrying");
        return this.guidanceProbeHost(by, registration.manifest, request);
      });
      wrote = !saved.already;
      const state = this.guidanceProbeState(by, saved.id, request.check);
      return this.guidanceProbeReceipt(state, saved.already);
    } catch (error) {
      if (!wrote && (error instanceof PreEffectToolRefusal || error instanceof GuidanceProbeError && error.reason !== "storage")) throw error;
      throw new Error("guidance probe registration is unconfirmed; inspect retained state before explicitly retrying");
    }
    finally { this.guidanceProbeAdmissions--; }
  }
  async guidanceProbeShow(by: PeerId, id: string): Promise<ProbePublicStatus> {
    const request = this.guidanceProbeRequest(by), state = this.guidanceProbeState(by, id, request.check);
    request.check();
    const status = this.guidanceProbeProjection(state);
    // T3 (#1226): the sealed receipts can only make the verdict stricter, never grant one the older expression refused. The reasons and the denominator stay in
    // the store's private status; public show keeps just this flag. A store that cannot be read is not comparable.
    if (!status.comparable) return status;
    let sealedComparable = false;
    try { sealedComparable = this.d.guidanceProbes!.store.outcome({ projectKey: this.guidanceProject(), id: state.receipt.id })?.comparability.comparable === true; } catch { /* fail closed */ }
    return sealedComparable ? status : { ...status, comparable: false };
  }
  /**
   * T4 (#1226): the producer receipt reader and export. The same person/conductor, session and task fences as `guidanceProbeShow`, and read-only: it launches,
   * reserves, writes and prunes nothing. It carries the status, the outcome denominator and the sealed receipts, each re-verified against its own digest by the
   * Store, so a tampered row refuses the whole read instead of being skipped. Output names are model-written, so each receipt passes the same screen as any
   * other public field; one that fails is replaced by its digest alone and the slot says `withheld`. A retained directory is a state, never a path.
   */
  async guidanceProbeReceipts(by: PeerId, id: string): Promise<ProbeReceiptExport> {
    const request = this.guidanceProbeRequest(by), state = this.guidanceProbeState(by, id, request.check);
    request.check();
    const store = this.d.guidanceProbes!.store, key = { projectKey: this.guidanceProject(), id: state.receipt.id };
    const status = await this.guidanceProbeShow(by, id);
    let receipts: ProbeReceiptV1[], outcome: ReturnType<GuidanceProbeStore["outcome"]>, retention: Map<string, ProbeRetentionState>;
    try { receipts = store.receipts(key); outcome = store.outcome(key); retention = store.retentionStates(key); }
    catch (error) { if (error instanceof GuidanceProbeError) throw error; throw new GuidanceProbeError("storage"); }
    if (!outcome) throw new GuidanceProbeError("storage");
    request.check();
    const bySlot = new Map(receipts.map(item => [item.slotId, item]));
    const slots: ProbeExportSlot[] = state.registration.manifest.slots.map((slot, index) => {
      const session = state.sessions[index]!, receipt = bySlot.get(slot.id);
      const shown = receipt !== undefined && this.guidanceProbeReceiptClear(receipt);
      return { slotId: slot.id, stage: slot.stage, role: slot.role, arm: slot.arm, state: session.state, receipt: shown ? receipt : null,
        receiptDigest: receipt?.digest ?? null, withheld: receipt !== undefined && !shown, retention: retention.get(slot.id) ?? "none" };
    });
    // The sealed verdict can only make the public one stricter, exactly as in `show`: a status that already refused stays refused.
    const comparable = status.comparable && outcome.comparability.comparable;
    const result: ProbeReceiptExport = { v: 1, status: { ...status, comparable }, comparable, reasons: outcome.comparability.reasons, counts: outcome.counts, slots };
    // What leaves this process is what the consumer's parser will accept: a result that does not round-trip is a storage fault, never a partial answer.
    const checked = parseGuidanceProbeReceiptExport(JSON.parse(JSON.stringify(result)));
    if (!checked) throw new GuidanceProbeError("storage");
    return checked;
  }
  /** Every free-text name a receipt carries (output paths, exclusions, the served model) must pass the public-field screen; the digest alone is kept otherwise. */
  guidanceProbeReceiptClear(receipt: ProbeReceiptV1): boolean {
    const names = [receipt.experimentId, receipt.slotId, receipt.servedModel ?? "", ...receipt.output.entries.map(item => item.relative), ...receipt.output.excluded.map(item => item.relative)];
    return names.every(text => text === "" || this.guidanceFieldAllowed(text));
  }
  async guidanceProbeStart(by: PeerId, id: string, revision: number, variantId?: string): Promise<ProbePublicReceipt> {
    const request = this.guidanceProbeRequest(by), state = this.guidanceProbeState(by, id, request.check);
    const host = this.guidanceProbeHost(by, state.registration.manifest, request);
    if (!probeInteger(revision) || variantId !== undefined && !probeSha256(variantId))
      throw new PreEffectToolRefusal("guidance probe start selector is invalid; use its current CAS revision and exact G1 id");
    const dependency = this.d.guidanceProbes!;
    // Match a host-configured content ID, never a mode requested by the caller or carried by imported evidence.
    const live = dependency.live?.id === id ? dependency.live.adapter : undefined;
    if (live && (by === USER || request.nativeSession === null))
      // refusal:by-design human-authority: live starts require an authenticated conductor session
      throw new PreEffectToolRefusal("live guidance probes require the current authenticated conductor native session");
    if (live && !isLiveGuidanceProbeManifest(state.registration.manifest))
      // refusal:by-design operator-knowledge: the operator must supply the preregistered bounded declaration
      throw new PreEffectToolRefusal("live guidance probe requires a bounded baseline and candidate declaration");
    const selectedPorts = live?.ports ?? dependency.fakePorts;
    // refusal:by-design human-authority: only the host operator can select a live registration
    if (!selectedPorts) throw new PreEffectToolRefusal("guidance probe runner is unavailable in production T1 for this registration");
    const key = { projectKey: host.projectKey, id }, original = dependency.store.startSelector(key, revision);
    if (original && (original.actor !== by || original.sessionGeneration !== host.sessionGeneration || original.nativeSession !== host.nativeSession
      || original.requestConnectionId !== host.requestConnectionId)) throw new PreEffectToolRefusal("guidance probe original start belongs to another request session; inspect its retained id without replaying it");
    const slot = original ? state.registration.manifest.slots.find(item => item.id === original.slotId)
      : state.registration.manifest.slots.find(item => state.sessions.find(session => session.slotId === item.id)?.state === "planned");
    if (!slot) throw new PreEffectToolRefusal("guidance probe has no eligible slot; inspect its retained terminal or held state");
    if (original && original.variantId !== (variantId ?? null)) throw new PreEffectToolRefusal("guidance probe original selector differs; inspect its original G1 id without rebinding the start");
    const needsVariant = slot.role === "worker" && slot.arm !== "baseline";
    if (needsVariant !== (variantId !== undefined)) throw new PreEffectToolRefusal("guidance probe next worker needs its existing G1 id only; use --variant for the next non-baseline worker");
    const current = (): ProbeAdmissionRecheck => {
      const fresh = this.guidanceProbeHost(by, state.registration.manifest, request);
      if (!this.guidanceProbeSnapshotClear(state.registration)) throw new PreEffectToolRefusal("guidance probe input privacy changed; retain its declaration and use current public inputs");
      return { host: fresh, ...(variantId === undefined ? {} : { child: this.guidanceProbeVariantBinding(by, this.guidanceProbeTask(by, state.registration.manifest.task, true), variantId) }) };
    };
    const prepared = current();
    const active = this.guidanceProbeActive.get(id);
    if (active) {
      if (active.requestedRevision !== revision || active.variantId !== variantId)
        throw new PreEffectToolRefusal("another owned probe attempt is still settling; inspect its state before explicitly starting the next stage");
      const captured = active.current().host;
      if (captured.actor !== host.actor || captured.sessionGeneration !== host.sessionGeneration || captured.nativeSession !== host.nativeSession
        || captured.requestConnectionId !== host.requestConnectionId)
        throw new PreEffectToolRefusal("guidance probe active start belongs to another request session; inspect its retained id without replaying it");
      // Frame preparation has not granted a reservation. A duplicate is only a read of truthful current metadata.
      if (!active.reservation) return this.guidanceProbeReceipt(this.guidanceProbeState(by, id, request.check), true);
      const replay = dependency.store.reserveSession({ key, expectedRevision: revision, ...prepared, ...(live ? { mode: "live" as const } : {}), now: this.d.now?.() ?? Date.now() }, current);
      if (replay.kind !== "existing") throw new Error("guidance probe start is unconfirmed; inspect retained state before any further work");
      return this.guidanceProbeReceipt(this.guidanceProbeState(by, id, request.check), true);
    }
    const entry: GuidanceProbeRuntime = { id, by, requestedRevision: revision, ...(variantId === undefined ? {} : { variantId }), controller: new AbortController(), current, ports: selectedPorts, launched: false, launchSettled: false,
      stopRequested: false, stopSettled: false, stopKnown: false };
    this.guidanceProbeActive.set(id, entry);
    const ports: GuidanceProbeFakePorts = {
      launch: async (input, effects, signal) => {
        entry.reservation = input.reservation;
        this.guidanceProbeWatch(entry);
        if (signal.aborted) throw new Error("owned probe was aborted before launch");
        entry.launched = true;
        return selectedPorts.launch(input, effects, signal);
      },
      stop: (input, signal) => selectedPorts.stop(input, signal),
      ...(selectedPorts.discardRetained ? { discardRetained: record => selectedPorts.discardRetained!(record) } : {}),
    };
    let reserved = false, returned = false;
    const runner = new GuidanceProbeFixtureHost(dependency.store, { ports, ...(live ? { mode: "live" as const } : {}), revalidate: current, now: () => this.d.now?.() ?? Date.now(),
      prepareWorkerFrame: live?.prepareWorkerFrame ?? dependency.prepareWorkerFrame, prepareEditorFrame: dependency.prepareEditorFrame, onReserved: () => { reserved = true; } });
    entry.promise = (async () => {
      try {
        const saved = await runner.start({ key, expectedRevision: revision, ...prepared, ...(live ? { mode: "live" as const } : {}), now: this.d.now?.() ?? Date.now() }, entry.controller.signal);
        returned = true;
        if (saved.state === "unknown_held" && entry.launched) {
          this.guidanceProbeAbort(entry, "observation", true);
          if (!entry.stopPromise) throw new Error("owned probe stop was not recorded; retain the held lane and explicitly inspect its outcome");
          await entry.stopPromise;
        }
        request.check();
        if (entry.failure) throw entry.failure;
        return this.guidanceProbeReceipt(this.guidanceProbeState(by, id, request.check), saved.already);
      } catch (error) {
        this.guidanceProbeAbort(entry, "observation");
        if (!reserved && !returned && (error instanceof PreEffectToolRefusal || error instanceof GuidanceProbeError && error.reason !== "storage")) throw error;
        throw new Error("guidance probe attempt outcome is unconfirmed; inspect its retained id without replaying work");
      } finally { entry.launchSettled = true; this.guidanceProbeClearWatch(entry); this.guidanceProbeRetire(entry); }
    })();
    return entry.promise;
  }
  async guidanceProbeCancel(by: PeerId, id: string, revision: number): Promise<ProbePublicReceipt> {
    const request = this.guidanceProbeRequest(by), state = this.guidanceProbeState(by, id, request.check);
    if (!probeInteger(revision)) throw new PreEffectToolRefusal("guidance probe cancellation revision is invalid; inspect its current CAS revision");
    const current = () => this.guidanceProbeHost(by, state.registration.manifest, request, state.binding), host = current();
    try {
      const saved = this.d.guidanceProbes!.store.cancelIntent({ key: { projectKey: host.projectKey, id }, expectedRevision: revision, host }, current);
      const entry = this.guidanceProbeActive.get(id);
      if (entry) { this.guidanceProbeAbort(entry, "observation", true); await this.guidanceProbeDrain([entry]); }
      request.check();
      return this.guidanceProbeReceipt(this.guidanceProbeState(by, id, request.check), saved.already);
    } catch { throw new Error("guidance probe cancellation is unconfirmed; inspect its retained intent and owned drain before retrying"); }
  }
  guidanceProbeRequest(by: PeerId): { check: () => void; generation: number | string; nativeSession: string | null; requestConnectionId: string } {
    const request = this.guidanceRequest(by, "probe");
    if (!this.host.personOrConductor(by)) throw new PreEffectToolRefusal("guidance probes require the person or current configured conductor; use an admitted operational session");
    const session = this.d.guidanceProbes?.session?.(by);
    if (!session || !probeSessionGeneration(session.generation) || !executionText(session.requestConnectionId, EXECUTION_REFERENCE_LIMITS.id)
      || session.nativeSession !== null && !executionText(session.nativeSession, EXECUTION_REFERENCE_LIMITS.id))
      throw new PreEffectToolRefusal("guidance probe request session is unavailable; reconnect through a current authenticated project connection");
    const sessionCurrent = session.current;
    const current = () => {
      sessionCurrent(); request();
      if (this.guidanceProbeStopping) throw new PreEffectToolRefusal("guidance probe admission is stopping; inspect retained work after the owned drain");
      if (this.d.reviewOnly?.(by)) throw new PreEffectToolRefusal("guidance probes are unavailable in a review-only context; use a current public operational session");
      if (by !== USER) {
        try { this.host.requireConductor(by, this.d.roles); }
        catch { throw new PreEffectToolRefusal("guidance probe conductor authority changed; refresh the configured role before retrying"); }
        if (!this.d.bus.isRostered(by)) throw new PreEffectToolRefusal("guidance probe conductor is not currently rostered; restore current membership before retrying");
      }
    };
    current(); return { check: current, generation: session.generation, nativeSession: session.nativeSession, requestConnectionId: session.requestConnectionId };
  }
  guidanceProbeTask(by: PeerId, selected: { id: number; created: number; flowRevision: number }, admission: boolean): Task {
    const task = this.guidanceTask(by, { taskId: selected.id, taskCreated: selected.created }, false);
    if (admission && (task.history.length !== selected.flowRevision || !["in_progress", "changes_requested"].includes(task.state)))
      throw new PreEffectToolRefusal(`guidance probe admission is stale or task state is ${task.state}; accept current work in in_progress or changes_requested and reload its revision`);
    return task;
  }
  /** Actual probe actor only; the source owner validates/hydrates G1, never an impersonated read or separate SQL parser. */
  guidanceProbeVariantBinding(by: PeerId, task: Task, variantId: string): ProbeChildBinding {
    if (by !== USER) {
      try { this.host.requireConductor(by, this.d.roles); }
      catch { throw new PreEffectToolRefusal("guidance probe conductor authority changed; reconnect in a current operational session"); }
      if (!this.d.bus.isRostered(by)) throw new PreEffectToolRefusal("guidance probe conductor membership changed; restore current roster membership before retrying");
    }
    const current = this.guidanceProbeTask(by, { id: task.id, created: task.created, flowRevision: task.history.length }, true);
    if (!probeSha256(variantId)) throw new PreEffectToolRefusal("guidance probe variant selector is invalid; choose an existing current G1 content id");
    const project = this.guidanceProject(), role = this.guidanceRole(current);
    const experiment = this.guidanceStorage("read", () => this.d.board.guidanceVariantLocation(project, current.id, current.created, variantId));
    const record = experiment === undefined ? undefined : this.guidanceStorage("read", () => this.d.board.guidanceVariants(project, current.id, current.created, experiment)).find(item => item.variant.id === variantId);
    if (!record || record.withdrawn || record.variant.flowRevision !== current.history.length || record.variant.baseline.roleId !== role.id
      || record.variant.baseline.layer !== role.layer || record.variant.baseline.sha256 !== role.hash)
      throw new PreEffectToolRefusal("guidance probe G1 is unavailable, withdrawn or stale; separately admit a current owner/person variant before retrying");
    const guidance = renderGuidanceVariantV1(record.variant);
    if (!this.guidanceProbeRenderedClear(guidance))
      throw new PreEffectToolRefusal("guidance probe handoff text is private; use a current public G1 before retrying");
    return { variantId, candidateSha256: record.variant.candidate.sha256, guidanceSha256: probeHash(guidance), guidance,
      task: { id: current.id, created: current.created, flowRevision: current.history.length },
      role: { id: role.id, layer: role.layer, baselineSha256: role.hash }, authoring: "uncontrolled", sourceSessionId: null };
  }
  guidanceRequest(by: PeerId, mode: "guidance" | "probe" = "guidance"): () => void {
    if (!executionText(by, EXECUTION_REFERENCE_LIMITS.id) || !executionLinkActor(by) || by === HUB || by === "admin")
      throw new PreEffectToolRefusal("guidance requires a current local task actor; ask the task owner or the person");
    const request = this.host.requestCheck(by, () => this.host.studyHold());
    const peer = by === USER ? undefined : this.d.bus.peers.get(by), generation = peer?.sessionGeneration, session = peer?.nativeSession;
    const delivery = () => this.d.bus.lastDeliveredTo(by).map(item => item.id).join("\n"), delivered = mode === "guidance" ? delivery() : undefined;
    const check = () => {
      request();
      if (this.d.privateTurn?.(by) || this.host.reviewObserverTurn(by))
        throw new PreEffectToolRefusal("guidance is unavailable during private or review input; retry in a public owner context");
      if (by !== USER && (!peer || this.d.bus.peers.get(by) !== peer || "sessionGeneration" in peer && generation === undefined
        || peer.sessionGeneration !== generation || peer.nativeSession !== session || mode === "guidance" && delivery() !== delivered))
        throw new PreEffectToolRefusal("guidance request session changed or is unavailable; reload the task in the current session before retrying");
    };
    check(); return check;
  }
  guidanceTask(by: PeerId, selector: Pick<GuidanceSelector, "taskId" | "taskCreated">, write: boolean): Task {
    const task = this.guidanceStorage("read", () => this.d.board.get(selector.taskId));
    if (!task) throw new PreEffectToolRefusal("guidance task is unavailable; read a current task in this project before retrying");
    if (task.created !== selector.taskCreated || !this.host.lineageVisible(by, task) || this.host.reviewObserverTurn(by, task.id))
      throw new PreEffectToolRefusal("guidance task is unavailable; refresh the current public task and privacy context before retrying");
    if (write && (isClosedTaskState(task.state) || by !== USER && (task.owner !== by || task.state === "in_review"
      || !this.d.roles?.[by]?.includes(ownerRoleOfClass(task.class)) || !this.d.bus.isRostered(by))))
      throw new PreEffectToolRefusal("guidance changes require the current task owner outside review, or the person, on an open task; refresh the task before retrying");
    return task;
  }
  guidanceProject(): string {
    const key = this.d.executionLineage?.projectKey;
    if (!key) throw new PreEffectToolRefusal("guidance project storage is unavailable; inspect hub status before retrying");
    return key;
  }
  guidanceRole(task: Task) {
    let role;
    try { role = taskRole(task.role, task.class, this.d.catalog ?? loadRoleCatalog(this.d.cwd)); }
    catch { throw new Error("guidance catalog validation is unavailable; inspect the current task role and catalog before retrying"); }
    if (!role) throw new PreEffectToolRefusal("guidance requires a current catalog task role; select a task role before proposing a variant");
    return role;
  }
  guidancePublic(record: GuidanceStoredRecord | { variant: GuidanceVariantV1 }): boolean {
    const { evidenceRefs, ...text } = record.variant;
    // Opaque evidence addresses never become filesystem/producer lookup instructions.
    return this.host.publicMetadataText(JSON.stringify(text)) && evidenceRefs.every(reference => this.host.lineageMetadata(JSON.stringify(reference)));
  }
  /** Unknown storage/readback failures never certify a pre-effect refusal, even when SQLite rolled back. */
  guidanceStorage<T>(operation: "read" | "write", action: () => T): T {
    try { return action(); }
    catch { throw new Error(`guidance storage ${operation} failed; inspect the retained task experiment and its outcome before retrying`); }
  }
  guidanceFence(by: PeerId, task: Task): GuidanceWriteFence {
    return { by, at: this.d.now?.() ?? Date.now(), taskId: task.id, taskCreated: task.created, flowRevision: task.history.length,
      owner: task.owner, state: task.state, roleId: task.role };
  }
  guidanceFieldAllowed(text: string): boolean {
    try { return this.host.nameable(text) && !looksSecret(text) && this.host.lineageMetadata(JSON.stringify(text)); }
    catch { return false; }
  }
  guidancePublicField(text: string): string { return this.guidanceFieldAllowed(text) ? text : "withheld"; }
  guidanceExperimentFor(projectKey: string, task: Task, selector: Pick<GuidanceSelector, "taskId" | "taskCreated" | "id"> & { experimentId?: string }): string | undefined {
    return selector.experimentId ?? (selector.id ? this.guidanceStorage("read", () => this.d.board.guidanceVariantLocation(projectKey, task.id, task.created, selector.id!)) : undefined);
  }
  guidanceCurrent(task: Task): GuidanceCurrent { return { taskId: task.id, taskCreated: task.created, flowRevision: task.history.length }; }
  guidanceReadFence(by: PeerId, selector: Pick<GuidanceSelector, "taskId" | "taskCreated">, task: Task, check: () => void): Task {
    check(); const current = this.guidanceTask(by, selector, false);
    if (JSON.stringify([current.created, current.history.length, current.owner, current.reviewer, current.state, current.role])
      !== JSON.stringify([task.created, task.history.length, task.owner, task.reviewer, task.state, task.role])) throw new Error("guidance read binding changed");
    return current;
  }
  guidanceEvidence(by: PeerId, task: Task, records: readonly GuidanceStoredRecord[]): GuidancePublicRecord["evidence"][] {
    const ports = this.host.lineagePorts(by), projectKey = this.guidanceProject();
    return records.map(record => record.variant.evidenceRefs.map(reference => {
      let known = false;
      if (ports && reference.tool === "ahub" && reference.projectKey === projectKey) {
        const snapshot = executionOwnerSnapshot(ports, { root: reference, task: { id: task.id, created: task.created } });
        known = snapshot.source.health === "ready" && snapshot.source.nodes.some(node => executionReferenceKey(node.ref) === executionReferenceKey(reference));
      }
      return { key: executionReferenceDigest(reference), status: known ? "declared" as const : "unavailable" as const };
    }));
  }
  guidanceProjection(by: PeerId, task: Task, record: GuidanceStoredRecord, evidence: GuidancePublicRecord["evidence"]): GuidancePublicRecord {
    return { ...guidanceVariantMetadata(record.variant), experimentId: this.guidancePublicField(record.variant.experimentId),
      status: record.withdrawn ? "withdrawn" : "declared", applicable: this.guidanceApplicable(by, task, record),
      rationale: { problemHypothesis: this.guidancePublicField(record.variant.rationale.problemHypothesis), expectedObservableDifference: this.guidancePublicField(record.variant.rationale.expectedObservableDifference) }, evidence };
  }
  guidanceReceipt(saved: { record: GuidanceStoredRecord; already: boolean }): GuidanceWriteReceipt {
    const value = saved.record.variant;
    return { id: value.id, taskId: value.taskId, experimentId: this.guidancePublicField(value.experimentId), status: saved.record.withdrawn ? "withdrawn" : "declared", already: saved.already };
  }
  /** Immutable declarations only. Neither creation nor readback changes effective role guidance. */
  async guidanceVariantCreate(by: PeerId, input: unknown): Promise<GuidanceWriteReceipt> {
    const check = this.guidanceRequest(by);
    let variant: Readonly<GuidanceVariantV1>;
    try { variant = parseGuidanceVariantV1(input); } catch { throw new PreEffectToolRefusal("invalid guidance variant; use the closed V1 record and current task identity before retrying"); }
    return this.host.studyWrite(async () => {
      const context = () => {
        check();
        const task = this.guidanceTask(by, variant, true), projectKey = this.guidanceProject(), role = this.guidanceRole(task);
        if (!this.guidancePublic({ variant })) throw new PreEffectToolRefusal("guidance text or evidence metadata is private; use public task-local metadata before retrying");
        const experiment = this.guidanceStorage("read", () => this.d.board.guidanceExperiment(projectKey, task.id, task.created, variant.experimentId));
        const records = this.guidanceStorage("read", () => this.d.board.guidanceVariants(projectKey, task.id, task.created, variant.experimentId));
        try {
          validateGuidanceVariantV1(variant, { projectKey, taskId: task.id, taskCreated: task.created, flowRevision: task.history.length,
            experimentId: variant.experimentId, actor: by, baseline: experiment?.baseline ?? variant.baseline,
            currentBaseline: roleIdentity(role), variantIds: records.map(item => item.variant.id) });
        } catch (error) {
          if (error instanceof GuidanceVariantError) throw new PreEffectToolRefusal("guidance variant or frozen baseline is invalid or changed; reload the task and use a new experiment for a changed baseline");
          throw new Error("guidance validation is unavailable; inspect the task experiment before retrying");
        }
        return { task, key: JSON.stringify([task.created, task.history.length, task.owner, task.state, task.role, roleIdentity(role), experiment?.baseline ?? variant.baseline]) };
      };
      const before = context();
      if (this.host.screenOn() && (await this.host.screenCall(JSON.stringify(variant))).label !== "clear")
        throw new PreEffectToolRefusal("guidance privacy screening did not clear the proposal; retry with public metadata when local screening is available");
      const current = context();
      if (before.key !== current.key) throw new PreEffectToolRefusal("guidance context changed during admission; reload the task and experiment before retrying");
      check();
      const saved = this.guidanceStorage("write", () => this.d.board.recordGuidanceVariant(variant, this.guidanceFence(by, current.task)));
      return this.guidanceReceipt(saved);
    });
  }
  async guidanceVariantWithdraw(by: PeerId, input: unknown): Promise<GuidanceWriteReceipt> {
    const check = this.guidanceRequest(by);
    let selector: GuidanceSelector | GuidanceIdSelector;
    try { try { selector = parseGuidanceSelector(input, true); } catch { selector = parseGuidanceIdQuery(input, true); } }
    catch { throw new PreEffectToolRefusal("invalid guidance withdrawal; name a current task epoch, flow revision and existing variant selector"); }
    return this.host.studyWrite(async () => {
      check(); const task = this.guidanceTask(by, selector, true), projectKey = this.guidanceProject();
      if (task.history.length !== selector.flowRevision) throw new PreEffectToolRefusal("guidance task revision changed; reload the task before withdrawing");
      const experimentId = this.guidanceExperimentFor(projectKey, task, selector);
      const record = experimentId === undefined ? undefined : this.guidanceStorage("read", () => this.d.board.guidanceVariants(projectKey, task.id, task.created, experimentId)).find(item => item.variant.id === selector.id);
      if (!record) throw new PreEffectToolRefusal("guidance variant is unavailable; refresh the task experiment before withdrawing");
      check();
      const saved = this.guidanceStorage("write", () => this.d.board.withdrawGuidanceVariant(projectKey, experimentId!, selector.id!, this.guidanceFence(by, task)));
      return this.guidanceReceipt(saved);
    });
  }
  guidanceApplicable(by: PeerId, task: Task, record: GuidanceStoredRecord): boolean {
    try {
      if (record.withdrawn || isClosedTaskState(task.state) || by !== USER && task.owner !== by || by !== USER && task.state === "in_review") return false;
      const value = record.variant, role = this.guidanceRole(task);
      return value.flowRevision === task.history.length && value.baseline.roleId === role.id && value.baseline.layer === role.layer
        && value.baseline.sha256 === role.hash && (by === USER || this.d.roles?.[by]?.includes(ownerRoleOfClass(task.class)) === true);
    } catch { return false; }
  }
  /** Historical data can be visible without being applicable. No model, external resolver or delivery runs here. */
  guidanceVariantRead(by: PeerId, input: unknown): GuidanceReadResult {
    try {
      const check = this.guidanceRequest(by), selector = parseGuidanceSelector(input);
      check(); const task = this.guidanceTask(by, selector, false), projectKey = this.guidanceProject();
      const experimentId = this.guidanceExperimentFor(projectKey, task, selector);
      if (experimentId === undefined) return { state: "unavailable" };
      const records = this.d.board.guidanceVariants(projectKey, task.id, task.created, experimentId);
      const selected = selector.id ? records.filter(item => item.variant.id === selector.id) : records;
      if (!selected.length) return { state: "unavailable" };
      const evidence = this.guidanceEvidence(by, task, selected), current = this.guidanceReadFence(by, selector, task, check);
      if (this.guidanceExperimentFor(projectKey, current, selector) !== experimentId) return { state: "unavailable" };
      const fresh = this.d.board.guidanceVariants(projectKey, current.id, current.created, experimentId);
      const currentSelected = selector.id ? fresh.filter(item => item.variant.id === selector.id) : fresh;
      if (JSON.stringify(selected) !== JSON.stringify(currentSelected)) return { state: "unavailable" };
      const result: GuidanceReadResult = { state: "available", records: currentSelected.map((record, index) => this.guidanceProjection(by, current, record, evidence[index]!)) };
      check();
      return result;
    } catch { return { state: "unavailable" }; }
  }
  /** Public T3 detail: private selection, screened editable fields, no raw snapshot readback. */
  guidanceVariantDiff(by: PeerId, input: unknown): GuidanceDiffResult {
    try {
      const check = this.guidanceRequest(by), selector = parseGuidanceIdQuery(input);
      const task = this.guidanceTask(by, selector, false), projectKey = this.guidanceProject(), experimentId = this.guidanceExperimentFor(projectKey, task, selector);
      if (experimentId === undefined) return { state: "unavailable" };
      const record = this.d.board.guidanceVariants(projectKey, task.id, task.created, experimentId).find(item => item.variant.id === selector.id);
      if (!record) return { state: "unavailable" };
      const evidence = this.guidanceEvidence(by, task, [record]), current = this.guidanceReadFence(by, selector, task, check);
      if (this.guidanceExperimentFor(projectKey, current, selector) !== experimentId) return { state: "unavailable" };
      const fresh = this.d.board.guidanceVariants(projectKey, current.id, current.created, experimentId).find(item => item.variant.id === selector.id);
      if (!fresh || JSON.stringify(fresh) !== JSON.stringify(record)) return { state: "unavailable" };
      const result = parseGuidanceDiffResult({ state: "available", current: this.guidanceCurrent(current), record: this.guidanceProjection(by, current, fresh, evidence[0]!),
        sections: guidanceVariantSectionDiff(fresh.variant, text => this.guidanceFieldAllowed(text)), protectedSections: guidanceProtectedSectionNames() });
      check(); return result;
    } catch { return { state: "unavailable" }; }
  }
  /** Fixed indexed keyset pages; cursor contains only an existing public variant id and authenticated context. */
  guidanceVariantList(by: PeerId, input: unknown): GuidancePageResult {
    try {
      const check = this.guidanceRequest(by), query = parseGuidanceListQuery(input), task = this.guidanceTask(by, query, false), projectKey = this.guidanceProject();
      const key = this.d.executionLineage?.cursorKey; if (!key) return { state: "unavailable" };
      const context = { ...this.guidanceCurrent(task), projectKey, actor: by };
      const after = query.cursor ? guidancePageAfter(key, context, query.cursor) : "";
      if (after && !this.d.board.guidanceVariantLocation(projectKey, task.id, task.created, after)) return { state: "unavailable" };
      const page = this.d.board.guidanceVariantPage(projectKey, task.id, task.created, after), selected = page.slice(0, GUIDANCE_PAGE_MAX_RECORDS);
      const evidence = this.guidanceEvidence(by, task, selected), current = this.guidanceReadFence(by, query, task, check);
      const fresh = this.d.board.guidanceVariantPage(projectKey, current.id, current.created, after);
      if (JSON.stringify(page) !== JSON.stringify(fresh)) return { state: "unavailable" };
      const records: GuidancePublicRecord[] = [];
      for (const [index, record] of selected.entries()) {
        const candidate = this.guidanceProjection(by, current, record, evidence[index]!);
        const sized = { state: "available", current: this.guidanceCurrent(current), records: [...records, candidate], truncated: true, cursor: guidancePageCursor(key, context, candidate.id) };
        if (Buffer.byteLength(JSON.stringify(sized)) > GUIDANCE_REPLY_MAX_BYTES) break;
        records.push(candidate);
      }
      const truncated = records.length < page.length;
      if (truncated && !records.length) return { state: "unavailable" };
      const result = parseGuidancePageResult({ state: "available", current: this.guidanceCurrent(current), records, truncated,
        ...(truncated ? { cursor: guidancePageCursor(key, context, records.at(-1)!.id) } : {}) });
      check(); return result;
    } catch { return { state: "unavailable" }; }
  }
  /** Future probe admission must capture its own current runtime/turn fence; this boolean is no handoff receipt. */
  guidanceVariantApplicable(by: PeerId, input: unknown): boolean {
    try {
      const selected = parseGuidanceIdQuery(input), read = this.guidanceVariantDiff(by, selected);
      return read.state === "available" && read.record.applicable;
    } catch { /* Existing explicit experiment selectors keep the T2 metadata-only path. */ }
    try { if (parseGuidanceSelector(input).id === undefined) return false; } catch { return false; }
    const read = this.guidanceVariantRead(by, input);
    return read.state === "available" && read.records.length === 1 && read.records[0]!.applicable;
  }
}
