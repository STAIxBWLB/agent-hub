import { openHubDatabase, type Database } from "./db-schema.ts";
import { releaseCancelledLaneIfIdle } from "./guidance-probe-lane-release.ts";
import { createHash } from "node:crypto";
import { GUIDANCE_ROLE_MAX_BYTES } from "./guidance-variants.ts";
import { executionText, EXECUTION_REFERENCE_LIMITS } from "./execution-reference.ts";
import { GUIDANCE_PROBE_LIMITS, GUIDANCE_PROBE_LIVE_LIMITS, isLiveGuidanceProbeManifest, GUIDANCE_PROBE_SESSION_BYTES, GUIDANCE_PROBE_MODEL, GuidanceProbeError, guidanceProbeCanonical, guidanceProbeManifestKey,
  parseGuidanceProbeRegistration, guidanceProbeWorkerFrame, guidanceProbeNonGuidanceInputHash, probeHash, probeInteger, probeSha256, probeSessionGeneration,
  type ProbeRegistrationV1, type ProbeHostBinding, type ProbeKey, type ProbeReceipt, type ProbeStoredState,
  type ProbeCounters, type ProbeSession, type ProbeSessionAdmission, type ProbeAdmissionRecheck,
  type ProbeReservation, type ProbeReservationResult, type ProbeEffectAdmission, type ProbeEffectAdmissionResult,
  type ProbeEffectSettlement, type ProbeSessionSettlement, type ProbeUsageObservation, type ProbeCancellation,
  type ProbeIntegrity, type ProbeChildBinding, type GuidanceProbeFakePorts, type ProbeFakeEffects,
  type ProbeFakeEffectRequest, type ProbeFakeEffectValue, type ProbeFakeEffectResult, type ProbeFakeObservation, type ProbeSlot, type ProbeStartSelector,
  type ProbePreparedFrame, type ProbeSessionCoverage, type ProbeResourceCharges, type ProbeWorkerFramePreparer,
  PROBE_RETENTION_MS, PROBE_RECEIPT_ROW_BYTES, parseProbeReceipt, probeReceiptDigest, probeOutcomeCounts, classifyProbeComparability, capOutput, type ProbeReceiptV1, type ProbeReceiptLimit,
  type ProbeReceiptState, type ProbeMeasuredSession, type ProbeOutcomeCounts, type ProbeComparability, parseProbeRetained, type ProbeRetainedRecord, type ProbeRetentionFs,
  type ProbePrunePlan, type ProbePruneResult, type ProbePruneKeepReason } from "./guidance-probes.ts";

interface Effect { admission: ProbeEffectAdmission; state: "pending" | "settled" | "unknown"; usageHash: string | null; observed: number | null }
interface Session extends ProbeSession { host?: ProbeHostBinding; effect: Effect | null }
interface EffectLifetime { open(): boolean; track(): () => void }
interface Stored extends Omit<ProbeStoredState, "sessions"> { sessions: Session[]; lastWall: number | null }
interface Lane { project: string; manifestId: string; slotId: string | null }
type Row = Record<string, unknown>;
const fail = (reason: ConstructorParameters<typeof GuidanceProbeError>[0]): never => { throw new GuidanceProbeError(reason); };
const canonical = guidanceProbeCanonical;
function sessionCanonical(session: Session): string {
  if (session.host) canonical(session.host);
  if (session.child) canonical(session.child);
  if (session.effect) canonical(session.effect);
  const { host: _host, child: _child, effect: _effect, ...metadata } = session; canonical(metadata);
  return canonical(session, GUIDANCE_PROBE_SESSION_BYTES);
}
const same = (a: unknown, b: unknown): boolean => canonical(a) === canonical(b);
const sameAdmission = (a: ProbeEffectAdmission, b: ProbeEffectAdmission): boolean => {
  const { now: _a, ...left } = a, { now: _b, ...right } = b; return same(left, right);
};
const sameChild = (a: ProbeChildBinding | undefined, b: ProbeChildBinding | undefined): boolean => {
  if (!a || !b) return a === b;
  const { authoring: _a, sourceSessionId: _b, ...left } = a, { authoring: _c, sourceSessionId: _d, ...right } = b;
  return same(left, right);
};
const taskEpoch = (a: ProbeHostBinding, b: ProbeHostBinding): boolean => a.projectKey === b.projectKey && a.task.id === b.task.id && a.task.created === b.task.created;
const invariant = (a: ProbeHostBinding, b: ProbeHostBinding): boolean => taskEpoch(a, b) && same(a.task, b.task) && same(a.role, b.role) && a.baselineGuidance === b.baselineGuidance;
const checkedInteger = (value: unknown): number => probeInteger(value) ? value : fail("storage");
const checkedHash = (value: unknown): string => probeSha256(value) ? value : fail("storage");
function json<T>(value: unknown): T { if (typeof value !== "string") return fail("storage"); return JSON.parse(value) as T; }
function host(value: ProbeHostBinding): void {
  canonical(value);
  if (!value || typeof value.actor !== "string" || !value.actor || !probeSessionGeneration(value.sessionGeneration)
    || !executionText(value.requestConnectionId, EXECUTION_REFERENCE_LIMITS.id)
    || typeof value.baselineGuidance !== "string" || Buffer.byteLength(value.baselineGuidance) > GUIDANCE_ROLE_MAX_BYTES
    || !probeSha256(value.role?.baselineSha256) || !probeInteger(value.task?.id) || value.task.id === 0
    || !probeInteger(value.task.created) || !probeInteger(value.task.flowRevision)) fail("changed");
}
const counters = (): ProbeCounters => ({ workerAttempts: 0, editorAttempts: 0, modelCalls: 0, toolCalls: 0,
  tokensReserved: 0, tokensObservedKnown: 0, inputBytes: 0, scratchBytes: 0, outputBytes: 0,
  elapsedHighWaterMs: 0, usageUnknown: false });
const sessionCoverage = (frame: ProbePreparedFrame | undefined): ProbeSessionCoverage => ({
  inputFrameSha256: frame?.sha256 ?? null, inputFrameBytes: frame?.bytes ?? 0, launchExposed: false, preLaunchFailure: false,
  modelCalls: 0, modelUsageKnown: 0, toolCalls: 0, toolUsageKnown: 0, usageUnknown: false, coverageVerified: false, tokensObserved: 0,
});
const receipt = (state: Stored, already = false): ProbeReceipt => ({ ...state.receipt, already });
const advance = (state: Stored): void => { state.receipt.revision = increment(state.receipt.revision); };
function hold(state: Stored, reason: Exclude<Stored["admissionHold"], "none">): void {
  if (state.admissionHold === "none") state.admissionHold = reason;
  state.receipt.state = "unknown_held";
  if (reason !== "elapsed") state.counters.usageUnknown = true;
}
function increment(value: number, amount = 1): number { if (!probeInteger(value) || !probeInteger(amount) || amount > Number.MAX_SAFE_INTEGER - value) return fail("budget"); return value + amount; }
function charge(state: Stored, name: keyof Omit<ProbeCounters, "usageUnknown">, amount: number, maximum: number): void {
  const next = increment(state.counters[name], amount); if (next > maximum) fail("budget"); state.counters[name] = next;
}
/** Closed host-only resource reservation, copied before authority callbacks or effects. */
function resourceCharges(value: unknown, reason: "invalid" | "storage" = "invalid"): ProbeResourceCharges | undefined {
  if (value === undefined) return undefined;
  try {
    const copied: unknown = JSON.parse(canonical(value));
    if (!copied || typeof copied !== "object" || Array.isArray(copied)) return fail(reason);
    const fields = copied as Record<string, unknown>;
    if (Object.keys(fields).some(name => !["inputBytes", "scratchBytes", "outputBytes"].includes(name))
      || Object.values(fields).some(amount => !probeInteger(amount))) return fail(reason);
    return fields as ProbeResourceCharges;
  } catch { return fail(reason); }
}
function chargeResources(state: Stored, extra: ProbeResourceCharges | undefined): void {
  if (!extra) return;
  for (const name of ["inputBytes", "scratchBytes", "outputBytes"] as const) {
    const amount = extra[name];
    if (amount !== undefined) charge(state, name, amount, state.registration.manifest.limits[name]);
  }
  if (state.counters.scratchBytes > GUIDANCE_PROBE_LIMITS.storageBytes - state.counters.outputBytes) fail("budget");
}
function elapsed(state: Stored, now: number, first = false): void {
  if (!probeInteger(now) || state.lastWall !== null && now < state.lastWall) fail("held");
  if (state.firstReservedAt === null && first) state.firstReservedAt = now;
  if (state.firstReservedAt !== null) {
    const age = now - state.firstReservedAt;
    if (!probeInteger(age) || age < state.counters.elapsedHighWaterMs || age > state.registration.manifest.limits.elapsedMs) fail("budget");
    state.counters.elapsedHighWaterMs = age;
  }
  state.lastWall = now;
}
function boundChild(state: Stored, input: ProbeSessionAdmission, session: Session): void {
  const slot = state.registration.manifest.slots.find(item => item.id === session.slotId)!;
  if (slot.role !== "worker" || slot.arm === "baseline") { if (input.child) fail("changed"); return; }
  const child = input.child;
  if (!child || !probeSha256(child.variantId) || !probeSha256(child.candidateSha256) || !probeSha256(child.guidanceSha256) || !same(child.task, input.host.task)
    || !same(child.role, input.host.role) || typeof child.guidance !== "string" || Buffer.byteLength(child.guidance) > GUIDANCE_ROLE_MAX_BYTES
    || probeHash(child.guidance) !== child.guidanceSha256) return fail("changed");
  if (session.child) { if (!same(session.child, child)) fail("changed"); return; }
  const producerStage = slot.arm === "successor" ? "compose" : slot.arm === "candidate2" ? "proposal2" : "proposal1";
  const source = state.sessions.findLast(item => state.registration.manifest.slots.find(slot => slot.id === item.slotId)?.stage === producerStage
    && item.state === "closed_fixture" && item.coverage.coverageVerified);
  const controlled = source?.state === "closed_fixture" && source.candidateArtifactSha256 === child.candidateSha256;
  session.child = { ...child, authoring: controlled ? "admitted_fixture" : "uncontrolled", sourceSessionId: controlled ? source.slotId : null };
  charge(state, "inputBytes", Buffer.byteLength(child.guidance), state.registration.manifest.limits.inputBytes);
}
function snapshotBytes(registration: ProbeRegistrationV1): number {
  return Object.entries(registration.snapshots).reduce((total, [key, value]) => total + Buffer.byteLength(key === "dataPolicy" ? canonical(value) : value as string), 0);
}
function completedRetryChain(state: Stored, start: number): boolean {
  for (let index = start; index < state.sessions.length; index++) {
    const session = state.sessions[index]!;
    if (session.state === "closed_fixture" || session.state === "not_needed") return true;
    if (session.state !== "failed_known" || state.registration.manifest.slots[index + 1]?.retryOf !== session.slotId) return false;
  }
  return false;
}
function skipUnusedRetries(state: Stored, successful: number): void {
  let previous = state.sessions[successful]!.slotId;
  for (let index = successful + 1; index < state.sessions.length; index++) {
    if (state.registration.manifest.slots[index]!.retryOf !== previous) break;
    const session = state.sessions[index]!;
    if (session.state !== "planned") return fail("storage");
    session.state = "not_needed"; previous = session.slotId;
  }
}

/** Private same-db ledger. It never reads G1 tables or owns Task authority. */
export class GuidanceProbeStore {
  private readonly db: Database;
  /**
   * `readonly` opens the file on a connection that physically cannot write and creates nothing: every read still works, and any write path (including `reconcile`)
   * fails as storage. It is how a reader proves "a read-only open never writes" (#1226 T3) and the open a future status reader should use.
   */
  constructor(file: string, private readonly now: () => number = Date.now, readonly readOnly = false) {
    this.db = readOnly ? openHubDatabase(file, { readonly: true }) : openHubDatabase(file, { create: true });
    if (readOnly) return;
    try {
      this.db.run(`CREATE TABLE IF NOT EXISTS guidance_probe_manifests (
        project TEXT NOT NULL,id TEXT NOT NULL,experiment TEXT NOT NULL,manifest TEXT NOT NULL,
        task_input TEXT NOT NULL,baseline_context TEXT NOT NULL,data_policy TEXT NOT NULL,system_policy TEXT NOT NULL,improver_context TEXT,
        binding TEXT NOT NULL,counters TEXT NOT NULL,revision INTEGER NOT NULL,state TEXT NOT NULL,first_reserved INTEGER,last_wall INTEGER,admission_hold TEXT NOT NULL,cancel_requested INTEGER NOT NULL,
        PRIMARY KEY(project,id),UNIQUE(project,experiment))`);
      this.db.run(`CREATE TABLE IF NOT EXISTS guidance_probe_lanes (project TEXT PRIMARY KEY,manifest_id TEXT NOT NULL,slot_id TEXT)`);
      this.db.run(`CREATE TABLE IF NOT EXISTS guidance_probe_sessions (project TEXT NOT NULL,manifest_id TEXT NOT NULL,ordinal INTEGER NOT NULL,
        slot_id TEXT NOT NULL,body TEXT NOT NULL,PRIMARY KEY(project,manifest_id,slot_id),UNIQUE(project,manifest_id,ordinal))`);
      // T3: one immutable receipt per finished slot. No UPDATE statement exists for this table; a prune never touches it.
      this.db.run(`CREATE TABLE IF NOT EXISTS guidance_probe_receipts (project TEXT NOT NULL,manifest_id TEXT NOT NULL,slot_id TEXT NOT NULL,
        body TEXT NOT NULL,pruned INTEGER NOT NULL DEFAULT 0,retained TEXT,PRIMARY KEY(project,manifest_id,slot_id))`);
    } catch (error) {
      this.db.close();
      if (error instanceof GuidanceProbeError) throw error;
      throw new GuidanceProbeError("storage");
    }
  }
  close(): void { this.db.close(); }
  hasRecords(): boolean {
    try {
      const row = this.db.query(`SELECT EXISTS(SELECT 1 FROM guidance_probe_manifests)
        OR EXISTS(SELECT 1 FROM guidance_probe_sessions) OR EXISTS(SELECT 1 FROM guidance_probe_lanes) OR EXISTS(SELECT 1 FROM guidance_probe_receipts) AS present`).get() as { present: number };
      if (row.present !== 0 && row.present !== 1) return fail("storage");
      return row.present === 1;
    } catch (error) { if (error instanceof GuidanceProbeError) throw error; return fail("storage"); }
  }
  hasLiveRecords(): boolean {
    try {
      // A malformed or oversized row cannot prove that an older daemon may safely take over.
      const row = this.db.query(`SELECT EXISTS(SELECT 1 FROM guidance_probe_sessions WHERE
        CASE WHEN typeof(body)='text' AND length(CAST(body AS BLOB))<=? AND json_valid(body)
          THEN json_type(body,'$.live') IS NOT NULL ELSE 1 END)
        OR EXISTS(SELECT 1 FROM guidance_probe_receipts WHERE
        CASE WHEN typeof(body)='text' AND length(CAST(body AS BLOB))<=? AND json_valid(body)
          THEN json_type(body,'$.mode') IS NOT NULL ELSE 1 END) AS present`)
        .get(GUIDANCE_PROBE_SESSION_BYTES, PROBE_RECEIPT_ROW_BYTES) as { present: number };
      return row.present === 1;
    } catch { return fail("storage"); }
  }
  /** True while a stored manifest expects a served name that only a `guidance_probe_served_model` daemon can parse. */
  hasServedModelRecords(): boolean {
    try {
      // An unreadable row cannot prove that an older daemon may safely take over.
      const row = this.db.query(`SELECT EXISTS(SELECT 1 FROM guidance_probe_manifests WHERE
        CASE WHEN typeof(manifest)='text' AND length(CAST(manifest AS BLOB))<=? AND json_valid(manifest)
          THEN json_extract(manifest,'$.model.expectedServed') IS NOT ? ELSE 1 END) AS present`)
        .get(GUIDANCE_PROBE_LIMITS.recordBytes, GUIDANCE_PROBE_MODEL) as { present: number };
      return row.present === 1;
    } catch { return fail("storage"); }
  }
  private transaction<T>(action: () => T): T {
    try { return this.db.transaction(action).immediate(); }
    catch (error) { if (error instanceof GuidanceProbeError) throw error; throw new GuidanceProbeError("storage"); }
  }
  private readStored(key: ProbeKey): Stored | undefined {
    checkedHash(key.id);
    const columns = ["manifest", "task_input", "baseline_context", "data_policy", "system_policy", "improver_context", "binding", "counters"];
    const projected = columns.map(name => `CASE WHEN typeof(${name})='text' AND length(CAST(${name} AS BLOB))<=${GUIDANCE_PROBE_LIMITS.recordBytes} THEN ${name} END AS ${name}`).join(",");
    const row = this.db.query(`SELECT ${projected},CASE WHEN typeof(experiment)='text' AND length(CAST(experiment AS BLOB))<=256 THEN experiment END AS experiment,
      CASE WHEN typeof(revision)='integer' THEN revision END AS revision,
      CASE WHEN state IN ('declared','active','closing','closed_fixture','failed_fixture','unknown_held') THEN state END AS state,
      CASE WHEN first_reserved IS NULL OR typeof(first_reserved)='integer' THEN first_reserved END AS first_reserved,
      (first_reserved IS NULL OR typeof(first_reserved)='integer') AS first_reserved_valid,
      CASE WHEN last_wall IS NULL OR typeof(last_wall)='integer' THEN last_wall END AS last_wall,
      (last_wall IS NULL OR typeof(last_wall)='integer') AS last_wall_valid,
      CASE WHEN admission_hold IN ('none','elapsed','observation','usage') THEN admission_hold END AS admission_hold,
      CASE WHEN typeof(cancel_requested)='integer' AND cancel_requested IN (0,1) THEN cancel_requested END AS cancel_requested
      FROM guidance_probe_manifests WHERE project=? AND id=?`).get(key.projectKey, key.id) as Row | null;
    if (!row) return undefined;
    const registration = parseGuidanceProbeRegistration({ manifest: json(row.manifest), snapshots: {
      task: row.task_input, baselineContext: row.baseline_context, dataPolicy: json(row.data_policy), systemPolicy: row.system_policy,
      ...(row.improver_context === null ? {} : { improverContext: row.improver_context }) } });
    if (!registration || guidanceProbeManifestKey(registration.manifest) !== key.id || registration.manifest.projectKey !== key.projectKey
      || registration.manifest.experimentId !== row.experiment || canonical(registration.manifest) !== row.manifest) return fail("storage");
    const binding = json<ProbeHostBinding>(row.binding); host(binding);
    if (binding.projectKey !== key.projectKey || !same(binding.task, registration.manifest.task) || !same(binding.role, registration.manifest.role)
      || probeHash(binding.baselineGuidance) !== registration.manifest.guidance.baselineSha256) return fail("storage");
    const totals = json<ProbeCounters>(row.counters), expected = counters();
    if (!same(Object.keys(totals).sort(), Object.keys(expected).sort()) || typeof totals.usageUnknown !== "boolean"
      || Object.entries(totals).some(([name, value]) => name !== "usageUnknown" && !probeInteger(value))) return fail("storage");
    const rows = this.db.query(`SELECT CASE WHEN typeof(slot_id)='text' AND length(CAST(slot_id AS BLOB))<=256 THEN slot_id END AS slot_id,
      CASE WHEN typeof(ordinal)='integer' THEN ordinal END AS ordinal,CASE WHEN typeof(body)='text' AND length(CAST(body AS BLOB))<=? THEN body END AS body
      FROM guidance_probe_sessions WHERE project=? AND manifest_id=? ORDER BY ordinal LIMIT ?`)
      .all(GUIDANCE_PROBE_SESSION_BYTES, key.projectKey, key.id, GUIDANCE_PROBE_LIMITS.slots + 1) as Row[];
    if (rows.length !== registration.manifest.slots.length || rows.length > GUIDANCE_PROBE_LIMITS.slots) return fail("storage");
    const starts = new Set<number>();
    const sessions = rows.map((item, index) => {
      const session = json<Session>(item.body), slot = registration.manifest.slots[index]!;
      if (item.ordinal !== index || item.slot_id !== slot.id || session.slotId !== slot.id || !probeInteger(session.generation) || !probeInteger(session.revision)
        || !["planned", "reserved", "running", "failed_known", "closed_fixture", "not_needed", "unknown_held"].includes(session.state)
        || session.candidateArtifactSha256 !== null && !probeSha256(session.candidateArtifactSha256)) return fail("storage");
      const fields = Object.keys(session);
      if (fields.some(name => !["slotId", "generation", "revision", "state", "candidateArtifactSha256", "child", "host", "effect", "start", "coverage", "closeCause", "live"].includes(name))
        || session.live !== undefined && (!session.live || !same(Object.keys(session.live).sort(), ["reservedAt", "tokensReserved"])
          || !isLiveGuidanceProbeManifest(registration.manifest) || ["planned", "not_needed"].includes(session.state)
          || !probeInteger(session.live.reservedAt) || !probeInteger(session.live.tokensReserved)
          || session.live.tokensReserved > GUIDANCE_PROBE_LIVE_LIMITS.tokens)
        || session.closeCause !== undefined && !["none", "cancel", "elapsed", "hold", "crash"].includes(session.closeCause)
        || !Object.hasOwn(session, "effect") || ["planned", "not_needed"].includes(session.state)
          && (session.effect !== null || session.host !== undefined || session.child !== undefined || session.start !== undefined || session.generation !== 0 || session.revision !== 0 || session.candidateArtifactSha256 !== null)
        || !session.coverage || Object.keys(session.coverage).filter(name => name !== "tokensObserved").sort().join(",") !== Object.keys(sessionCoverage(undefined)).filter(name => name !== "tokensObserved").sort().join(",")
        || session.coverage.tokensObserved !== undefined && !probeInteger(session.coverage.tokensObserved)
        || !probeInteger(session.coverage.inputFrameBytes) || session.coverage.inputFrameSha256 !== null && !probeSha256(session.coverage.inputFrameSha256)
        || ["launchExposed", "preLaunchFailure", "usageUnknown", "coverageVerified"].some(name => typeof session.coverage[name as keyof ProbeSessionCoverage] !== "boolean")
        || ["modelCalls", "modelUsageKnown", "toolCalls", "toolUsageKnown"].some(name => !probeInteger(session.coverage[name as keyof ProbeSessionCoverage]))
        || session.coverage.modelUsageKnown > session.coverage.modelCalls || session.coverage.toolUsageKnown > session.coverage.toolCalls
        || session.coverage.launchExposed && (!session.coverage.inputFrameSha256 || session.coverage.inputFrameBytes === 0)
        || session.coverage.preLaunchFailure && (session.state !== "failed_known" || session.coverage.launchExposed || session.coverage.modelCalls !== 0 || session.coverage.toolCalls !== 0)
        || session.coverage.coverageVerified && !["closed_fixture", "failed_known"].includes(session.state)
        || session.coverage.coverageVerified && (!session.coverage.launchExposed || session.coverage.preLaunchFailure || !session.coverage.inputFrameSha256
          || session.coverage.modelCalls < 1 || session.coverage.modelUsageKnown !== session.coverage.modelCalls || session.coverage.toolUsageKnown !== session.coverage.toolCalls || session.coverage.usageUnknown)) return fail("storage");
      if (session.state === "not_needed") {
        const prior = rows[index - 1];
        const priorState = prior ? json<Session>(prior.body).state : undefined;
        if (registration.manifest.slots[index]!.retryOf !== registration.manifest.slots[index - 1]?.id
          || !["closed_fixture", "not_needed"].includes(priorState ?? "")) return fail("storage");
      }
      if (session.host) { host(session.host); if (!invariant(binding, session.host)) return fail("storage"); }
      else if (!["planned", "not_needed"].includes(session.state)) return fail("storage");
      if (session.host) {
        const start = session.start;
        if (!start || Object.keys(start).sort().join(",") !== "actor,inputFrameBytes,inputFrameSha256,nativeSession,requestConnectionId,requestedRevision,sessionGeneration,slotId,variantId"
          || !probeInteger(start.requestedRevision) || start.requestedRevision >= checkedInteger(row.revision) || starts.has(start.requestedRevision)
          || start.slotId !== session.slotId || start.actor !== session.host.actor || !executionText(start.actor, EXECUTION_REFERENCE_LIMITS.id)
          || !probeSessionGeneration(start.sessionGeneration) || start.sessionGeneration !== session.host.sessionGeneration
          || start.nativeSession !== session.host.nativeSession || start.nativeSession !== null && !executionText(start.nativeSession, EXECUTION_REFERENCE_LIMITS.id)
          || start.requestConnectionId !== session.host.requestConnectionId || !executionText(start.requestConnectionId, EXECUTION_REFERENCE_LIMITS.id)
          || start.variantId !== (session.child?.variantId ?? null) || start.variantId !== null && !probeSha256(start.variantId)
          || start.inputFrameSha256 !== session.coverage.inputFrameSha256 || start.inputFrameBytes !== session.coverage.inputFrameBytes) return fail("storage");
        starts.add(start.requestedRevision);
      }
      if (session.child && (!probeSha256(session.child.variantId) || !probeSha256(session.child.candidateSha256) || !probeSha256(session.child.guidanceSha256) || !same(session.child.task, binding.task)
        || !same(session.child.role, binding.role) || typeof session.child.guidance !== "string" || Buffer.byteLength(session.child.guidance) > GUIDANCE_ROLE_MAX_BYTES
        || probeHash(session.child.guidance) !== session.child.guidanceSha256 || !["admitted_fixture", "uncontrolled"].includes(session.child.authoring))) return fail("storage");
      if (session.effect) {
        const effect = session.effect, admission = effect.admission;
        if (admission) resourceCharges(admission.charges, "storage");
        if (!admission || !["pending", "settled", "unknown"].includes(effect.state) || !probeInteger(admission.sequence) || !probeInteger(admission.amount)
          || !probeSha256(admission.descriptorSha256) || !same(admission.reservation.key, key) || admission.reservation.slotId !== slot.id
          || admission.reservation.generation !== session.generation || admission.reservation.revision !== session.revision
          || !["model_calls", "tool_calls", "tokens", "input_bytes", "scratch_bytes", "output_bytes"].includes(admission.unit)
          || effect.usageHash !== null && !probeSha256(effect.usageHash) || effect.observed !== null && !probeInteger(effect.observed)) return fail("storage");
      }
      sessionCanonical(session); return session;
    });
    const liveSessions = sessions.filter(item => item.live);
    if (liveSessions.length && (sessions.some(item => item.host && !item.live)
      || liveSessions.some(item => item.coverage.modelCalls > GUIDANCE_PROBE_LIVE_LIMITS.modelCalls
        || item.live!.reservedAt < checkedInteger(row.first_reserved) || item.live!.reservedAt > checkedInteger(row.last_wall))
      || liveSessions.reduce((sum, item) => sum + item.live!.tokensReserved, 0) !== totals.tokensReserved)) return fail("storage");
    if (sessions.reduce((sum, item) => increment(sum, item.coverage.modelCalls), 0) !== totals.modelCalls
      || sessions.reduce((sum, item) => increment(sum, item.coverage.toolCalls), 0) !== totals.toolCalls) return fail("storage");
    if (row.first_reserved_valid !== 1 || row.last_wall_valid !== 1 || !["declared", "active", "closing", "closed_fixture", "failed_fixture", "unknown_held"].includes(row.state as string)) return fail("storage");
    if (!["none", "elapsed", "observation", "usage"].includes(row.admission_hold as string)
      || row.admission_hold !== "none" && !["unknown_held", "closing"].includes(row.state as string)) return fail("storage");
    if (row.cancel_requested !== 0 && row.cancel_requested !== 1 || row.cancel_requested === 1 && !["closing", "unknown_held"].includes(row.state as string)) return fail("storage");
    return { registration, binding, receipt: { id: key.id, revision: checkedInteger(row.revision), state: row.state as ProbeReceipt["state"], already: false },
      counters: totals, firstReservedAt: row.first_reserved === null ? null : checkedInteger(row.first_reserved),
      lastWall: row.last_wall === null ? null : checkedInteger(row.last_wall), admissionHold: row.admission_hold as Stored["admissionHold"],
      cancelRequested: row.cancel_requested === 1, notNeeded: sessions.filter(item => item.state === "not_needed").length, sessions };
  }
  read(key: ProbeKey): ProbeStoredState | undefined {
    try { const state = this.readStored(key); if (!state) return undefined; const { lastWall: _, ...result } = state; return result; }
    catch (error) { if (error instanceof GuidanceProbeError) throw error; throw new GuidanceProbeError("storage"); }
  }
  /** Host-private selector only, after Tasks' current outer admission; never a current-authority attestation. */
  startSelector(key: ProbeKey, requestedRevision: number): ProbeStartSelector | undefined {
    if (!probeInteger(requestedRevision)) return fail("invalid");
    const start = this.read(key)?.sessions.find(item => item.start?.requestedRevision === requestedRevision)?.start;
    return start ? { ...start } : undefined;
  }
  private get(key: ProbeKey): Stored { return this.readStored(key) ?? fail("changed"); }
  private save(key: ProbeKey, state: Stored): void {
    this.db.query("UPDATE guidance_probe_manifests SET counters=?,revision=?,state=?,first_reserved=?,last_wall=?,admission_hold=?,cancel_requested=? WHERE project=? AND id=?")
      .run(canonical(state.counters), state.receipt.revision, state.receipt.state, state.firstReservedAt, state.lastWall, state.admissionHold, state.cancelRequested ? 1 : 0, key.projectKey, key.id);
    for (const session of state.sessions) this.db.query("UPDATE guidance_probe_sessions SET body=? WHERE project=? AND manifest_id=? AND slot_id=?")
      .run(sessionCanonical(session), key.projectKey, key.id, session.slotId);
  }
  private clockLost(key: ProbeKey, state: Stored, now: number): boolean {
    if (probeInteger(now) && (state.lastWall === null || now >= state.lastWall)
      && (state.firstReservedAt === null || now >= state.firstReservedAt && now - state.firstReservedAt >= state.counters.elapsedHighWaterMs
        && now - state.firstReservedAt < state.registration.manifest.limits.elapsedMs)) return false;
    if (probeInteger(now) && (state.lastWall === null || now >= state.lastWall) && state.firstReservedAt !== null && now >= state.firstReservedAt) {
      state.lastWall = now; state.counters.elapsedHighWaterMs = Math.max(state.counters.elapsedHighWaterMs, now - state.firstReservedAt);
    }
    hold(state, "elapsed"); advance(state); this.save(key, state); return true;
  }
  private *lanes(project?: string): Generator<Lane> {
    const identifier = (name: string, bytes: number) => `typeof(${name})='text' AND length(CAST(${name} AS BLOB))<=${bytes}`;
    const projectValid = identifier("project", EXECUTION_REFERENCE_LIMITS.id), manifestValid = identifier("manifest_id", GUIDANCE_PROBE_LIMITS.hashLength), slotValid = identifier("slot_id", EXECUTION_REFERENCE_LIMITS.id);
    const rows = this.db.query(`SELECT (${projectValid}) AS project_valid,(${manifestValid}) AS manifest_valid,
      (slot_id IS NULL OR (${slotValid})) AS slot_valid,(slot_id IS NULL) AS slot_is_null,
      CASE WHEN ${projectValid} THEN project END AS project,CASE WHEN ${manifestValid} THEN manifest_id END AS manifest_id,
      CASE WHEN ${slotValid} THEN slot_id END AS slot_id FROM guidance_probe_lanes ${project === undefined ? "ORDER BY project" : "WHERE project=? LIMIT 2"}`)
      .iterate(...(project === undefined ? [] : [project])) as Iterable<Row>;
    for (const row of rows) {
      if (row.project_valid !== 1 || row.manifest_valid !== 1 || row.slot_valid !== 1
        || !executionText(row.project, EXECUTION_REFERENCE_LIMITS.id) || /\p{Cf}/u.test(row.project) || !probeSha256(row.manifest_id)
        || row.slot_is_null !== 0 && row.slot_is_null !== 1
        || row.slot_is_null === 0 && (!executionText(row.slot_id, EXECUTION_REFERENCE_LIMITS.id) || /\p{Cf}/u.test(row.slot_id))) return fail("storage");
      const lane: Lane = { project: row.project, manifestId: row.manifest_id, slotId: row.slot_is_null === 1 ? null : row.slot_id as string };
      const linked = this.get({ projectKey: lane.project, id: lane.manifestId });
      if (!["active", "closing", "unknown_held"].includes(linked.receipt.state)) return fail("storage");
      if (lane.slotId !== null && !linked.sessions.some(item => item.slotId === lane.slotId && ["reserved", "running", "unknown_held"].includes(item.state))) return fail("storage");
      yield lane;
    }
  }
  register(value: ProbeRegistrationV1, binding: ProbeHostBinding, revalidate: () => ProbeHostBinding): ProbeReceipt {
    const registration = parseGuidanceProbeRegistration(value); if (!registration) return fail("invalid"); host(binding);
    const manifest = registration.manifest, id = guidanceProbeManifestKey(manifest), key = { projectKey: manifest.projectKey, id };
    if (manifest.projectKey !== binding.projectKey || !same(manifest.task, binding.task) || !same(manifest.role, binding.role)
      || probeHash(binding.baselineGuidance) !== manifest.guidance.baselineSha256) return fail("changed");
    const bytes = increment(snapshotBytes(registration), Buffer.byteLength(binding.baselineGuidance));
    if (bytes > manifest.limits.inputBytes) {
      const error = new GuidanceProbeError("budget");
      error.message = "probe budget limits.inputBytes is too small for retained snapshots plus baseline guidance; raise it before registering this declaration";
      throw error;
    }
    return this.transaction(() => {
      if (!same(binding, revalidate())) return fail("changed");
      const existing = this.db.query("SELECT CASE WHEN typeof(id)='text' AND length(CAST(id AS BLOB))<=64 THEN id END AS id FROM guidance_probe_manifests WHERE project=? AND experiment=?").get(key.projectKey, manifest.experimentId) as { id: unknown } | null;
      if (existing) { if (!probeSha256(existing.id)) return fail("storage"); if (existing.id !== id) return fail("changed"); const state = this.get(key); if (!invariant(state.binding, binding)) return fail("changed"); return receipt(state, true); }
      const totals = counters(); totals.inputBytes = bytes;
      const snap = registration.snapshots;
      this.db.query(`INSERT INTO guidance_probe_manifests(project,id,experiment,manifest,task_input,baseline_context,data_policy,system_policy,improver_context,binding,counters,revision,state,admission_hold,cancel_requested)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(key.projectKey, id, manifest.experimentId, canonical(manifest), snap.task, snap.baselineContext,
          canonical(snap.dataPolicy), snap.systemPolicy, snap.improverContext ?? null, canonical(binding), canonical(totals), 0, "declared", "none", 0);
      manifest.slots.forEach((slot, index) => this.db.query("INSERT INTO guidance_probe_sessions(project,manifest_id,ordinal,slot_id,body) VALUES(?,?,?,?,?)")
        .run(key.projectKey, id, index, slot.id, canonical({ slotId: slot.id, generation: 0, revision: 0, state: "planned", candidateArtifactSha256: null, effect: null, coverage: sessionCoverage(undefined) })));
      return { id, revision: 0, state: "declared", already: false };
    });
  }
  reserveSession(input: ProbeSessionAdmission, revalidate: () => ProbeAdmissionRecheck): ProbeReservationResult {
    return this.transaction(() => {
      const fresh = revalidate(); if (!same(fresh.host, input.host) || !sameChild(fresh.child, input.child)) return fail("changed");
      const state = this.get(input.key);
      if (!invariant(state.binding, input.host) || !probeInteger(input.expectedRevision)) return fail("changed");
      const replay = state.sessions.find(item => item.start?.requestedRevision === input.expectedRevision);
      if (replay) {
        const expected: ProbeStartSelector = { requestedRevision: input.expectedRevision, slotId: replay.slotId, variantId: input.child?.variantId ?? null,
          inputFrameSha256: replay.start!.inputFrameSha256, inputFrameBytes: replay.start!.inputFrameBytes,
          actor: input.host.actor, sessionGeneration: input.host.sessionGeneration, nativeSession: input.host.nativeSession, requestConnectionId: input.host.requestConnectionId };
        if ((input.mode === "live") !== !!replay.live || !same(replay.start, expected) || !sameChild(replay.child, input.child)) return fail("changed");
        if (input.preparedFrame && (input.preparedFrame.slotId !== replay.slotId || input.preparedFrame.sha256 !== expected.inputFrameSha256
          || input.preparedFrame.bytes !== expected.inputFrameBytes)) return fail("changed");
        return { kind: "existing", receipt: receipt(state, true) };
      }
      if (state.receipt.revision !== input.expectedRevision) return fail("changed");
      if (state.cancelRequested || ["closing", "closed_fixture", "failed_fixture", "unknown_held"].includes(state.receipt.state) || state.counters.usageUnknown) return fail("held");
      const lanes = [...this.lanes(input.key.projectKey)]; if (lanes.length > 1) return fail("storage");
      const lane = lanes[0]; if (lane && (lane.manifestId !== input.key.id || lane.slotId !== null)) return fail("held");
      const index = state.sessions.findIndex(item => item.state === "planned"), session = state.sessions[index]; if (!session) return fail("held");
      const slot = state.registration.manifest.slots[index]!, previous = state.sessions[index - 1];
      if (input.mode !== undefined && input.mode !== "live" || previous && (input.mode === "live") !== !!previous.live) return fail("changed");
      if (input.mode === "live" && !isLiveGuidanceProbeManifest(state.registration.manifest)) return fail("invalid");
      const frame = input.preparedFrame;
      if (frame && (frame.slotId !== slot.id || !probeSha256(frame.sha256) || !probeInteger(frame.bytes) || frame.bytes === 0)) return fail("invalid");
      if (frame) charge(state, "inputBytes", frame.bytes, state.registration.manifest.limits.inputBytes);
      if (previous && !["closed_fixture", "not_needed"].includes(previous.state) && !(previous.state === "failed_known" && slot.retryOf === previous.slotId)) return fail("held");
      if (slot.retryOf && previous?.state !== "failed_known") return fail("held");
      // No fake launch can begin when a first model/tool call already cannot be admitted.
      const limits = state.registration.manifest.limits;
      if (state.counters.modelCalls >= limits.modelCalls || limits.elapsedMs === 0
        || limits.tokens !== undefined && state.counters.tokensReserved >= limits.tokens) return fail("budget");
      const now = this.now();
      if (this.clockLost(input.key, state, now)) return { kind: "existing", receipt: receipt(state) };
      elapsed(state, now, true); boundChild(state, input, session);
      charge(state, slot.role === "worker" ? "workerAttempts" : "editorAttempts", 1, slot.role === "worker" ? GUIDANCE_PROBE_LIMITS.workerAttempts : GUIDANCE_PROBE_LIMITS.editorAttempts);
      session.host = input.host; session.generation = increment(session.generation); session.revision = increment(session.revision); session.state = "reserved";
      session.coverage = sessionCoverage(frame);
      if (input.mode === "live") session.live = { reservedAt: now, tokensReserved: 0 };
      session.start = { requestedRevision: input.expectedRevision, slotId: slot.id, variantId: input.child?.variantId ?? null,
        inputFrameSha256: frame?.sha256 ?? null, inputFrameBytes: frame?.bytes ?? 0,
        actor: input.host.actor, sessionGeneration: input.host.sessionGeneration, nativeSession: input.host.nativeSession, requestConnectionId: input.host.requestConnectionId };
      state.receipt.state = "active"; advance(state);
      this.db.query("INSERT INTO guidance_probe_lanes(project,manifest_id,slot_id) VALUES(?,?,?) ON CONFLICT(project) DO UPDATE SET slot_id=excluded.slot_id")
        .run(input.key.projectKey, input.key.id, slot.id);
      this.save(input.key, state);
      return { kind: "granted", reservation: { key: input.key, slotId: slot.id, generation: session.generation, revision: session.revision } };
    });
  }
  private owned(state: Stored, reservation: ProbeReservation): Session {
    const session = state.sessions.find(item => item.slotId === reservation.slotId);
    if (!session || session.generation !== reservation.generation || session.revision !== reservation.revision || !["reserved", "running"].includes(session.state)) return fail("changed");
    return session;
  }
  checkInvocation(reservation: ProbeReservation, revalidate: () => ProbeAdmissionRecheck): ProbeReceipt {
    return this.transaction(() => {
      const state = this.get(reservation.key), session = this.owned(state, reservation), fresh = revalidate();
      if (!same(fresh.host, session.host) || !sameChild(fresh.child, session.child) || !invariant(state.binding, fresh.host)) return fail("changed");
      if (state.cancelRequested || state.receipt.state !== "active" || state.admissionHold !== "none") return fail("held");
      const now = this.now();
      if (this.clockLost(reservation.key, state, now)) return receipt(state);
      if (session.live && now - session.live.reservedAt >= GUIDANCE_PROBE_LIVE_LIMITS.elapsedMs) return fail("budget");
      elapsed(state, now); this.save(reservation.key, state); return receipt(state);
    });
  }
  /** Persisted trusted-host marker immediately before crossing the fake-port launch boundary. */
  exposeLaunch(reservation: ProbeReservation, revalidate: () => ProbeAdmissionRecheck): ProbeReceipt {
    return this.transaction(() => {
      const state = this.get(reservation.key), session = this.owned(state, reservation), fresh = revalidate();
      if (!same(fresh.host, session.host) || !sameChild(fresh.child, session.child) || !invariant(state.binding, fresh.host)
        || state.cancelRequested || state.receipt.state !== "active" || state.admissionHold !== "none"
        || !session.coverage.inputFrameSha256 || session.coverage.inputFrameBytes === 0) return fail("held");
      if (session.coverage.launchExposed) return receipt(state, true);
      const now = this.now();
      if (this.clockLost(reservation.key, state, now)) return receipt(state);
      if (session.live && now - session.live.reservedAt >= GUIDANCE_PROBE_LIVE_LIMITS.elapsedMs) return fail("budget");
      elapsed(state, now);
      session.coverage.launchExposed = true; advance(state); this.save(reservation.key, state); return receipt(state);
    });
  }
  admitEffect(input: ProbeEffectAdmission, revalidate: () => ProbeAdmissionRecheck): ProbeEffectAdmissionResult {
    return this.transaction(() => {
      const state = this.get(input.reservation.key), session = this.owned(state, input.reservation), fresh = revalidate();
      if (!same(fresh.host, session.host) || !sameChild(fresh.child, session.child) || !invariant(state.binding, fresh.host)) return fail("changed");
      if (state.cancelRequested || state.receipt.state !== "active" || state.counters.usageUnknown || !probeInteger(input.sequence) || !probeSha256(input.descriptorSha256) || !probeInteger(input.amount)) return fail("held");
      if (["model_calls", "tool_calls"].includes(input.unit) && input.amount !== 1) return fail("invalid");
      const previous = session.effect;
      if (previous && input.sequence === previous.admission.sequence) {
        if (!sameAdmission(input, previous.admission)) return fail("changed");
        return { kind: "existing", state: previous.state };
      }
      if (input.sequence !== (previous ? increment(previous.admission.sequence) : 0) || previous?.state === "pending" || previous?.state === "unknown") return fail("held");
      if (previous?.admission.unit === "model_calls" && previous.usageHash === null) {
        hold(state, "usage"); advance(state); this.save(input.reservation.key, state);
        return { kind: "existing", state: "unknown" };
      }
      const now = this.now();
      if (this.clockLost(input.reservation.key, state, now)) return { kind: "existing", state: "unknown" };
      elapsed(state, now);
      const limits = state.registration.manifest.limits;
      const names = { model_calls: ["modelCalls", limits.modelCalls], tool_calls: ["toolCalls", limits.toolCalls], tokens: ["tokensReserved", limits.tokens], input_bytes: ["inputBytes", limits.inputBytes], scratch_bytes: ["scratchBytes", limits.scratchBytes], output_bytes: ["outputBytes", limits.outputBytes] } as const;
      const target = names[input.unit]; if (!target || target[1] === undefined) return fail("budget");
      if (session.live && now - session.live.reservedAt >= GUIDANCE_PROBE_LIVE_LIMITS.elapsedMs) return fail("budget");
      if (session.live && input.unit === "tokens") return fail("invalid");
      if (session.live && input.unit === "model_calls") {
        const reserved = input.reservedTokens;
        if (reserved === undefined || !probeInteger(reserved) || reserved === 0
          || session.coverage.modelCalls + input.amount > GUIDANCE_PROBE_LIVE_LIMITS.modelCalls
          || session.live.tokensReserved + reserved > GUIDANCE_PROBE_LIVE_LIMITS.tokens) return fail("budget");
        session.live.tokensReserved += reserved;
      }
      const extra = resourceCharges(input.charges);
      charge(state, target[0], input.amount, target[1]);
      chargeResources(state, extra);
      if (input.unit === "model_calls") {
        if (limits.tokens !== undefined && !probeInteger(input.reservedTokens)) return fail("budget");
        if (input.reservedTokens !== undefined) charge(state, "tokensReserved", input.reservedTokens, limits.tokens ?? Number.MAX_SAFE_INTEGER);
      } else if (input.reservedTokens !== undefined) return fail("invalid");
      const admitted = { ...input, ...(extra === undefined ? {} : { charges: extra }), now };
      session.effect = { admission: admitted, state: "pending", usageHash: null, observed: null }; session.state = "running";
      if (input.unit === "model_calls") session.coverage.modelCalls = increment(session.coverage.modelCalls, input.amount);
      else if (input.unit === "tool_calls") session.coverage.toolCalls = increment(session.coverage.toolCalls, input.amount);
      advance(state); this.save(input.reservation.key, state); return { kind: "granted", admission: admitted };
    });
  }
  private effect(state: Stored, admission: ProbeEffectAdmission): { session: Session; effect: Effect } {
    const session = state.sessions.find(item => item.slotId === admission.reservation.slotId);
    if (!session || !session.effect || !same(session.effect.admission, admission)) return fail("changed");
    return { session, effect: session.effect };
  }
  recordUsage(input: ProbeUsageObservation): ProbeReceipt {
    return this.transaction(() => {
      const state = this.get(input.admission.reservation.key);
      const session = state.sessions.find(item => item.slotId === input.admission.reservation.slotId), effect = session?.effect;
      const expectedHash = probeHash(canonical({ admission: input.admission, observed: input.observed }));
      if (!effect || !same(effect.admission, input.admission) || !probeSha256(input.observationSha256) || input.observationSha256 !== expectedHash
        || input.observed !== null && !probeInteger(input.observed) || effect.usageHash !== null && effect.usageHash !== input.observationSha256) {
        hold(state, "usage");
      } else if (effect.usageHash === input.observationSha256) return receipt(state, true);
      else {
        effect.usageHash = input.observationSha256; effect.observed = input.observed;
        if (input.observed === null) { state.counters.usageUnknown = true; if (session) session.coverage.usageUnknown = true; }
        else if (input.admission.unit === "model_calls") {
          state.counters.tokensObservedKnown = increment(state.counters.tokensObservedKnown, input.observed);
          if (session) { session.coverage.modelUsageKnown = increment(session.coverage.modelUsageKnown); session.coverage.tokensObserved = increment(session.coverage.tokensObserved ?? 0, input.observed); }
          if (input.admission.reservedTokens !== undefined && input.observed > input.admission.reservedTokens) state.counters.usageUnknown = true;
        } else if (input.admission.unit === "tool_calls") {
          if (session) session.coverage.toolUsageKnown = increment(session.coverage.toolUsageKnown);
          if (input.observed > input.admission.amount) state.counters.usageUnknown = true;
        }
        if (state.counters.usageUnknown && session) session.coverage.usageUnknown = true;
        if (state.counters.usageUnknown) hold(state, "usage");
      }
      advance(state); this.save(input.admission.reservation.key, state); return receipt(state);
    });
  }
  settleEffect(input: ProbeEffectSettlement): ProbeReceipt {
    return this.transaction(() => {
      const state = this.get(input.admission.reservation.key), { effect } = this.effect(state, input.admission);
      if (effect.state !== "pending") {
        if (effect.state === input.outcome) return receipt(state, true); return fail("changed");
      }
      effect.state = input.outcome;
      if (input.outcome === "unknown" || input.admission.unit === "model_calls" && effect.usageHash === null) hold(state, "usage");
      advance(state); this.save(input.admission.reservation.key, state); return receipt(state);
    });
  }
  settleSession(input: ProbeSessionSettlement): ProbeReceipt {
    return this.transaction(() => {
      const state = this.get(input.reservation.key), session = this.owned(state, input.reservation);
      const now = this.now();
      if (this.clockLost(input.reservation.key, state, now)) return receipt(state);
      elapsed(state, now);
      if (input.candidateArtifactSha256 !== null && !probeSha256(input.candidateArtifactSha256)) return fail("invalid");
      if (session.live && now - session.live.reservedAt >= GUIDANCE_PROBE_LIVE_LIMITS.elapsedMs) hold(state, "elapsed");
      const covered = session.coverage.launchExposed && !!session.coverage.inputFrameSha256 && session.coverage.modelCalls > 0
        && session.coverage.modelUsageKnown === session.coverage.modelCalls && session.coverage.toolUsageKnown === session.coverage.toolCalls
        && !session.coverage.usageUnknown;
      if (session.coverage.launchExposed && !covered) hold(state, "usage");
      const unknown = state.cancelRequested || state.admissionHold !== "none" || state.receipt.state === "closing" || input.outcome === "unknown" || state.counters.usageUnknown || session.effect?.state === "pending" || session.effect?.state === "unknown"
        || session.coverage.launchExposed && !covered;
      session.coverage.coverageVerified = covered && !unknown;
      session.state = unknown ? "unknown_held" : input.outcome === "failed_known" ? "failed_known" : "closed_fixture"; session.candidateArtifactSha256 = input.candidateArtifactSha256;
      // The settled session's own cause, fixed here: a later cancel, hold or other session can no longer change what its receipt says.
      session.closeCause = state.cancelRequested || state.receipt.state === "closing" ? "cancel" : state.admissionHold === "elapsed" ? "elapsed" : unknown ? "hold" : "none";
      if (unknown) state.receipt.state = "unknown_held";
      else {
        this.db.query("UPDATE guidance_probe_lanes SET slot_id=NULL WHERE project=? AND manifest_id=? AND slot_id=?").run(input.reservation.key.projectKey, input.reservation.key.id, session.slotId);
        const index = state.sessions.indexOf(session);
        if (session.state === "closed_fixture") skipUnusedRetries(state, index);
        const failed = session.state === "failed_known" && state.registration.manifest.slots[index + 1]?.retryOf !== session.slotId;
        if (failed || state.sessions.every((_, index) => completedRetryChain(state, index))) {
          state.receipt.state = failed ? "failed_fixture" : "closed_fixture";
          this.db.query("DELETE FROM guidance_probe_lanes WHERE project=? AND manifest_id=? AND slot_id IS NULL").run(input.reservation.key.projectKey, input.reservation.key.id);
        }
      }
      releaseCancelledLaneIfIdle(this.db, input.reservation.key, state, this.lanes(input.reservation.key.projectKey));
      advance(state); this.save(input.reservation.key, state); return receipt(state);
    });
  }
  /** Trusted host can attest no launch only before invoking the port. */
  settlePreLaunchFailure(reservation: ProbeReservation, now: number): ProbeReceipt {
    return this.transaction(() => {
      const state = this.get(reservation.key), session = this.owned(state, reservation);
      if (session.coverage.launchExposed || session.coverage.modelCalls !== 0 || session.coverage.toolCalls !== 0
        || session.effect !== null || state.counters.usageUnknown || state.admissionHold !== "none" || state.cancelRequested || state.receipt.state === "closing") return fail("held");
      if (this.clockLost(reservation.key, state, now)) return receipt(state);
      elapsed(state, now);
      session.coverage.preLaunchFailure = true; session.state = "failed_known"; session.candidateArtifactSha256 = null; session.closeCause = "none";
      this.db.query("UPDATE guidance_probe_lanes SET slot_id=NULL WHERE project=? AND manifest_id=? AND slot_id=?").run(reservation.key.projectKey, reservation.key.id, session.slotId);
      const index = state.sessions.indexOf(session), failed = state.registration.manifest.slots[index + 1]?.retryOf !== session.slotId;
      if (failed) {
        state.receipt.state = "failed_fixture";
        this.db.query("DELETE FROM guidance_probe_lanes WHERE project=? AND manifest_id=? AND slot_id IS NULL").run(reservation.key.projectKey, reservation.key.id);
      }
      advance(state); this.save(reservation.key, state); return receipt(state);
    });
  }
  settleObservedSession(input: ProbeSessionSettlement, usage: "known_fixture" | "unknown"): ProbeReceipt {
    if (usage !== "known_fixture") this.latchHold(input.reservation, "usage");
    return this.settleSession(input);
  }
  cancelIntent(input: ProbeCancellation, revalidate: () => ProbeHostBinding): ProbeReceipt {
    return this.transaction(() => {
      const state = this.get(input.key), fresh = revalidate();
      if (!same(input.host, fresh) || !taskEpoch(state.binding, fresh) || state.receipt.revision !== input.expectedRevision) return fail("changed");
      if (state.cancelRequested) { releaseCancelledLaneIfIdle(this.db, input.key, state, this.lanes(input.key.projectKey)); return receipt(state, true); }
      if (["closing", "closed_fixture", "failed_fixture"].includes(state.receipt.state)) return receipt(state, true);
      state.cancelRequested = true; state.receipt.state = "closing"; advance(state);
      releaseCancelledLaneIfIdle(this.db, input.key, state, this.lanes(input.key.projectKey)); this.save(input.key, state); return receipt(state);
    });
  }
  /** Narrow already-owned bookkeeping only. No effect admission, lane release or hold-reset. */
  latchHold(reservation: ProbeReservation, reason: Exclude<Stored["admissionHold"], "none">): ProbeReceipt {
    return this.transaction(() => {
      const state = this.get(reservation.key), session = state.sessions.find(item => item.slotId === reservation.slotId);
      if (!session || session.generation !== reservation.generation || session.revision !== reservation.revision
        || !["elapsed", "observation", "usage"].includes(reason)) return fail("changed");
      hold(state, reason); advance(state); this.save(reservation.key, state); return receipt(state);
    });
  }
  // ---- T3 (#1226): host-observed receipts. Contract: docs/design/guidance-probes.md "T3 receipts, reconcile and cleanup contract". ----

  /** Bounded, validated hydration of every sealed receipt of one experiment. A malformed, edited or misplaced row is storage corruption, never skipped. */
  private readReceipts(key: ProbeKey): ProbeReceiptV1[] {
    const rows = this.db.query(`SELECT CASE WHEN typeof(slot_id)='text' AND length(CAST(slot_id AS BLOB))<=256 THEN slot_id END AS slot_id,
      CASE WHEN typeof(body)='text' AND length(CAST(body AS BLOB))<=${PROBE_RECEIPT_ROW_BYTES} THEN body END AS body FROM guidance_probe_receipts
      WHERE project=? AND manifest_id=? ORDER BY slot_id LIMIT ?`).all(key.projectKey, key.id, GUIDANCE_PROBE_LIMITS.slots + 1) as Row[];
    if (rows.length > GUIDANCE_PROBE_LIMITS.slots) return fail("storage");
    const experiment = this.db.query("SELECT experiment FROM guidance_probe_manifests WHERE project=? AND id=?").get(key.projectKey, key.id) as Row | null;
    const sealed = rows.map(row => {
      if (typeof row.slot_id !== "string" || typeof row.body !== "string") return fail("storage");
      const value = parseProbeReceipt(JSON.parse(row.body));
      if (!value || value.slotId !== row.slot_id || !experiment || value.experimentId !== experiment.experiment) return fail("storage");
      return value;
    });
    return sealed;
  }
  /** Every sealed receipt of an experiment, cross-checked against the session rows it describes. Read-only: it never repairs. */
  receipts(key: ProbeKey): ProbeReceiptV1[] {
    try {
      return this.db.transaction(() => {
        const state = this.readStored(key); if (!state) return [];
        const sealed = this.readReceipts(key);
        for (const value of sealed) {
          const session = state.sessions.find(item => item.slotId === value.slotId);
          // A receipt describes a session that reached a settled state, at the generation and revision it was reserved at.
          const settled = session && !["planned", "not_needed", "reserved", "running"].includes(session.state);
          // A receipt describes a settled session at the generation AND revision it was reserved at, and its state must be one that session could produce.
          if (!session || !settled || value.generation !== session.generation || value.revision !== session.revision || (value.mode === "live") !== !!session.live
            || value.state === "succeeded" && (session.state !== "closed_fixture" || !session.coverage.coverageVerified)
            || value.state === "failed" && session.state !== "failed_known"
            || value.state === "unavailable" && !["failed_known", "unknown_held"].includes(session.state)) return fail("storage");
        }
        return sealed;
      })();
    } catch (error) { if (error instanceof GuidanceProbeError) throw error; throw new GuidanceProbeError("storage"); }
  }
  /**
   * Seal one finished session's receipt, once. It carries only what the host measured; the Store adds the fields only it can know (the trusted-clock
   * span, the experiment's runtime fingerprints) and decides the final state, so a caller can ask for a success but never force one. Identical content
   * replays as the stored receipt; different content for a sealed slot latches the observation hold. There is no update path.
   */
  sealReceipt(reservation: ProbeReservation, measured: ProbeMeasuredSession): ProbeReceiptV1 {
    // A conflicting replay must persist its hold, and a throw inside the transaction would roll that back. So the transaction returns the conflict
    // as a value and the refusal is raised only after the hold has committed.
    const result = this.transaction(() => this.sealWithin(reservation, measured));
    if (result === "conflict") return fail("held");
    return result;
  }
  /**
   * Settle a session and seal its receipt in ONE `BEGIN IMMEDIATE` transaction, so a settled session never exists without its receipt and no state
   * between the two is visible. Anything that fails inside (including the seal) rolls the settlement back too: the session stays reserved or running,
   * which the explicit reconcile at daemon start records as unknown. The caller may then settle it as unknown with a fallback measurement.
   */
  settleAndSeal(input: ProbeSessionSettlement, usage: "known_fixture" | "unknown", measured: ProbeMeasuredSession): { receipt: ProbeReceipt; sealed: ProbeReceiptV1 | undefined } {
    const result = this.transaction(() => {
      const settled = this.settleObservedSession(input, usage);
      const session = this.get(input.reservation.key).sessions.find(item => item.slotId === input.reservation.slotId);
      // A settlement that only latched a hold (a lost clock) leaves the session running: there is nothing to seal yet, the hold stays committed, and the
      // explicit reconcile at daemon start records the session as unknown.
      if (!session || ["planned", "not_needed", "reserved", "running"].includes(session.state)) return { receipt: settled, sealed: undefined };
      return { receipt: settled, sealed: this.sealWithin(input.reservation, measured) };
    });
    if (result.sealed === "conflict") return fail("held");
    return { receipt: result.receipt, sealed: result.sealed };
  }
  /** The pre-launch variant: the host attests no launch happened, and the session settles as failed with an `unavailable` receipt in the same transaction. */
  settlePreLaunchAndSeal(reservation: ProbeReservation, now: number, measured: ProbeMeasuredSession): { receipt: ProbeReceipt; sealed: ProbeReceiptV1 } {
    const result = this.transaction(() => {
      const settled = this.settlePreLaunchFailure(reservation, now);
      return { receipt: settled, sealed: this.sealWithin(reservation, measured) };
    });
    if (result.sealed === "conflict") return fail("held");
    return { receipt: result.receipt, sealed: result.sealed };
  }
  private sealWithin(reservation: ProbeReservation, measured: ProbeMeasuredSession): ProbeReceiptV1 | "conflict" {
    {
      const key = reservation.key, state = this.get(key);
      const session = state.sessions.find(item => item.slotId === reservation.slotId);
      if (!session || session.generation !== reservation.generation || session.revision !== reservation.revision || ["planned", "not_needed", "reserved", "running"].includes(session.state)) return fail("changed");
      const manifest = state.registration.manifest;
      const wallEnd = this.now();
      const existing = this.readReceipts(key).find(item => item.slotId === reservation.slotId);
      const built = this.buildReceipt(state, session, measured, existing?.endedAt ?? wallEnd);
      if (existing) {
        const { digest: _a, ...left } = existing, { digest: _b, ...right } = built;
        // Replays are allowed to differ only by the instant they were built at; every measured fact must match.
        const { startedAt: _s1, endedAt: _e1, elapsedMs: _m1, expiresAt: _x1, ...stableLeft } = left;
        const { startedAt: _s2, endedAt: _e2, elapsedMs: _m2, expiresAt: _x2, ...stableRight } = right;
        if (canonical(stableLeft) === canonical(stableRight)) return existing;
        hold(state, "observation"); advance(state); this.save(key, state);
        return "conflict";
      }
      if (manifest.slots.every(slot => slot.id !== reservation.slotId)) return fail("changed");
      // Only a receipt that reads back is written: one the hydration would refuse (a name past the bound, a record over the row bound) would turn a finished
      // session into permanent storage corruption for its experiment. Refusing here keeps the settle atomic, and the host seals its conservative receipt instead.
      if (!parseProbeReceipt(JSON.parse(canonical(built)))) return fail("invalid");
      const retained = measured.retained ? parseProbeRetained(measured.retained) : undefined;
      if (measured.retained && !retained) return fail("invalid");
      this.db.query("INSERT INTO guidance_probe_receipts(project,manifest_id,slot_id,body,pruned,retained) VALUES(?,?,?,?,0,?)")
        .run(key.projectKey, key.id, reservation.slotId, canonical(built), retained ? canonical(retained) : null);
      return built;
    }
  }
  private buildReceipt(state: Stored, session: Session, measured: ProbeMeasuredSession, wallEnd: number): ProbeReceiptV1 {
    const manifest = state.registration.manifest, slot = manifest.slots.find(item => item.id === session.slotId)!;
    // The session's own start, host-measured. It can never precede the experiment's first reservation or follow the end.
    const first = state.firstReservedAt ?? wallEnd, endedAt = Math.max(wallEnd, first);
    const startedAt = probeInteger(measured.startedAt) ? Math.min(Math.max(measured.startedAt, first), endedAt) : first;
    const limits = new Set<ProbeReceiptLimit>(measured.limits);
    const coverage = session.coverage;
    // Derived from this session's settled facts, the manifest (immutable) and the host's measurement only. Mutable experiment state (running token totals,
    // the current hold, a later cancel) is never read here, so an identical replay after another session ran is byte-identical.
    const cause = session.closeCause ?? (session.state === "unknown_held" ? "hold" : "none");
    if (coverage.usageUnknown || coverage.modelUsageKnown !== coverage.modelCalls || coverage.toolUsageKnown !== coverage.toolCalls) limits.add("usage_unknown");
    if (measured.servedModel === null) limits.add("served_model_unobserved");
    else if (measured.servedModel !== manifest.model.expectedServed) limits.add("served_model_mismatch");
    if (!measured.teardownVerified) limits.add("teardown_unverified");
    if (measured.runtime === null) limits.add("coverage_unverified");
    if (!coverage.coverageVerified) limits.add("coverage_unverified");
    if (measured.output.excluded.length > 0) limits.add("output_truncated");
    // The declared storage bound is the ceiling at runtime too: what the session left behind beyond it is a non-success and is never retained.
    if (measured.scratchBytes > manifest.limits.scratchBytes || measured.output.totalBytes > manifest.limits.outputBytes) limits.add("storage_over_cap");
    // Order matters: what the host cannot vouch for comes first. A session whose teardown was not verified, or that a crash left behind, is `unknown`
    // whatever else is true of it (a cancel or an elapsed hold that was latched before the crash does not make it `cancelled` or `timed_out`).
    let outcome: ProbeReceiptState;
    if (!measured.teardownVerified || cause === "crash") outcome = "unknown";
    else if (cause === "cancel" || measured.cancelled) outcome = "cancelled";
    else if (cause === "elapsed" || measured.timedOut || session.live && endedAt - session.live.reservedAt >= GUIDANCE_PROBE_LIVE_LIMITS.elapsedMs) outcome = "timed_out";
    // `unavailable` means the session could not start. Once any model or tool call ran, a confinement error is a failure or an unknown, never unavailable.
    else if (measured.unavailable && coverage.modelCalls === 0 && coverage.toolCalls === 0) outcome = "unavailable";
    else if (session.state === "failed_known") outcome = "failed";
    else if (session.state === "unknown_held") outcome = "unknown";
    else outcome = "succeeded";
    // A success needs every condition of the contract's Sealing section; any gap downgrades it, it never stays a success.
    if (outcome === "succeeded" && (limits.size > 0 || measured.servedModel !== manifest.model.expectedServed || session.state !== "closed_fixture")) outcome = "unknown";
    const output = capOutput(measured.output, manifest.limits.outputBytes);
    const body: Omit<ProbeReceiptV1, "digest"> = { v: 1, ...(session.live ? { mode: "live" as const } : {}), experimentId: manifest.experimentId, slotId: session.slotId, generation: session.generation, revision: session.revision,
      requestedModel: manifest.model.requested, servedModel: measured.servedModel, inputFrameSha256: coverage.inputFrameSha256,
      workerEffectiveInputSha256: slot.role === "worker" ? measured.workerEffectiveInputSha256 : null, nonGuidanceInputSha256: slot.role === "worker" ? measured.nonGuidanceInputSha256 : null,
      guidanceSha256: slot.arm === "baseline" ? manifest.guidance.baselineSha256 : session.child?.guidanceSha256 ?? null,
      // The host's own fingerprints at seal time, never the declaration's: copying the manifest would make a drifted runtime unrecordable. Null when unread.
      runtimeSha256: measured.runtime?.runtimeSha256 ?? null, toolsetSha256: measured.runtime?.toolsetSha256 ?? null, modelConfigSha256: measured.runtime?.modelConfigSha256 ?? null,
      startedAt, endedAt, elapsedMs: endedAt - startedAt, state: outcome,
      usage: { modelCalls: coverage.modelCalls, modelUsageKnown: coverage.modelUsageKnown, toolCalls: coverage.toolCalls, toolUsageKnown: coverage.toolUsageKnown,
        // This session's own observed tokens, not the experiment's running total. Unknown (null) when any call went unobserved or none was recorded.
        tokensObserved: coverage.usageUnknown || coverage.modelUsageKnown !== coverage.modelCalls || coverage.tokensObserved === undefined ? null : coverage.tokensObserved },
      limits: [...limits].sort(), output, expiresAt: endedAt + PROBE_RETENTION_MS };
    return { ...body, digest: probeReceiptDigest(body) };
  }
  /**
   * Read-only: where each sealed slot's retained output stands, as a state and never a path (a physical location is private to the host, and the producer
   * export must not carry one). A slot with no row is absent from the map, which the reader reads as `none`.
   */
  retentionStates(key: ProbeKey): Map<string, "none" | "retained" | "pruned"> {
    try {
      return this.db.transaction(() => {
        const result = new Map<string, "none" | "retained" | "pruned">();
        for (const [slotId, entry] of this.retainedRows(key)) result.set(slotId, entry.pruned ? "pruned" : entry.record ? "retained" : "none");
        return result;
      })();
    } catch (error) { if (error instanceof GuidanceProbeError) throw error; throw new GuidanceProbeError("storage"); }
  }
  /** Private status: the outcome denominator and the comparability verdict with its reasons. Read-only; T4 decides what becomes public. */
  outcome(key: ProbeKey): { counts: ProbeOutcomeCounts; comparability: ProbeComparability } | undefined {
    try {
      return this.db.transaction(() => {
        const state = this.readStored(key); if (!state) return undefined;
        const sealed = this.receipts(key), manifest = state.registration.manifest;
        const slots = state.sessions.map((session, index) => ({ slotId: session.slotId, role: manifest.slots[index]!.role, arm: manifest.slots[index]!.arm,
          reserved: !["planned", "not_needed"].includes(session.state), coverageVerified: session.coverage.coverageVerified, ...(session.child ? { authoring: session.child.authoring } : {}) }));
        return { counts: probeOutcomeCounts(state.sessions, sealed),
          comparability: classifyProbeComparability({ slots, receipts: sealed, runtime: manifest.runtime, expectedServed: manifest.model.expectedServed, holds: state.admissionHold !== "none" || state.counters.usageUnknown }) };
      })();
    } catch (error) { if (error instanceof GuidanceProbeError) throw error; throw new GuidanceProbeError("storage"); }
  }
  /** Retained records of one experiment, validated. A row whose record does not parse is storage corruption. */
  private retainedRows(key: ProbeKey): Map<string, { record: ProbeRetainedRecord | undefined; pruned: boolean }> {
    const rows = this.db.query(`SELECT slot_id, pruned, CASE WHEN retained IS NULL OR (typeof(retained)='text' AND length(CAST(retained AS BLOB))<=${PROBE_RECEIPT_ROW_BYTES}) THEN retained END AS retained,
      (retained IS NULL OR (typeof(retained)='text' AND length(CAST(retained AS BLOB))<=${PROBE_RECEIPT_ROW_BYTES})) AS retained_valid
      FROM guidance_probe_receipts WHERE project=? AND manifest_id=? LIMIT ?`).all(key.projectKey, key.id, GUIDANCE_PROBE_LIMITS.slots + 1) as Row[];
    const result = new Map<string, { record: ProbeRetainedRecord | undefined; pruned: boolean }>();
    for (const row of rows) {
      if (typeof row.slot_id !== "string" || (row.pruned !== 0 && row.pruned !== 1) || row.retained_valid !== 1) return fail("storage");
      const record = row.retained === null ? undefined : parseProbeRetained(JSON.parse(row.retained as string));
      if (row.retained !== null && !record) return fail("storage");
      result.set(row.slot_id, { record, pruned: row.pruned === 1 });
    }
    return result;
  }
  /**
   * Read-only: exactly what a prune would remove now and why anything is kept. An active, held, closing or unfinished experiment is never prunable,
   * and an output is prunable only after its own `expiresAt`. The digest binds this plan; `prune` refuses any other.
   */
  previewPrune(key: ProbeKey, fs: ProbeRetentionFs): ProbePrunePlan {
    try {
      return this.db.transaction(() => {
        // Expiry is decided on the Store's own trusted clock, never a caller's: a caller cannot pull a retention date forward.
        const now = this.now();
        const state = this.readStored(key); if (!state) return fail("changed");
        const sealed = this.receipts(key), retained = this.retainedRows(key);
        // Prunable once no session is in flight and the experiment is finished: terminal, or stopped by the person's or conductor's cancel (a crash-reconciled
        // or hold-latched experiment is `unknown_held` until then). `usageUnknown` alone never blocks: it describes the measurements, not whether work is running.
        const inFlight = state.sessions.some(item => ["reserved", "running"].includes(item.state));
        const finished = ["closed_fixture", "failed_fixture"].includes(state.receipt.state) || state.cancelRequested;
        const blocked: ProbePruneKeepReason | undefined = inFlight ? "experiment_active" : finished ? undefined : state.receipt.state === "unknown_held" ? "experiment_held" : "experiment_active";
        const slots = sealed.map(receipt => {
          const entry = retained.get(receipt.slotId);
          const none = (reason: ProbePruneKeepReason) => ({ slotId: receipt.slotId, expiresAt: receipt.expiresAt, remove: [] as { relative: string; bytes: number }[], keep: [{ relative: ".", reason }] });
          if (!entry?.record) return none("no_retained_output");
          if (entry.pruned) return none("already_pruned");
          if (blocked) return none(blocked);
          if (now < receipt.expiresAt) return none("not_expired");
          const seen = fs.preview(entry.record);
          return { slotId: receipt.slotId, expiresAt: receipt.expiresAt, remove: seen.remove, keep: seen.keep.map(item => ({ relative: item.relative, reason: item.reason as ProbePruneKeepReason })) };
        });
        const body = { key, slots };
        return { digest: probeHash(canonical(body)), retainedBytes: slots.reduce((sum, item) => sum + item.remove.reduce((n, file) => n + file.bytes, 0), 0), slots };
      })();
    } catch (error) { if (error instanceof GuidanceProbeError) throw error; throw new GuidanceProbeError("storage"); }
  }
  /**
   * Remove retained output and workspace bytes only, never a receipt or a manifest. Takes the digest of the plan the person saw and refuses if the owned
   * set has changed since. Each slot is marked pruned only after its files were removed; a file kept for a changed identity keeps the slot retained.
   */
  prune(key: ProbeKey, planDigest: string, fs: ProbeRetentionFs): ProbePruneResult {
    if (!probeSha256(planDigest)) return fail("invalid");
    const outcome = this.transaction(() => {
      const plan = this.previewPrune(key, fs);
      if (plan.digest !== planDigest) return fail("changed");
      const retained = this.retainedRows(key), pruned: string[] = [], kept: { slotId: string; relative: string; reason: ProbePruneKeepReason }[] = [];
      for (const slot of plan.slots) {
        const entry = retained.get(slot.slotId);
        if (slot.remove.length === 0 || !entry?.record) { for (const item of slot.keep) kept.push({ slotId: slot.slotId, ...item }); continue; }
        const removed = fs.remove(entry.record);
        for (const item of removed.kept) kept.push({ slotId: slot.slotId, relative: item.relative, reason: item.reason as ProbePruneKeepReason });
        if (removed.kept.length === 0) {
          this.db.query("UPDATE guidance_probe_receipts SET pruned=1 WHERE project=? AND manifest_id=? AND slot_id=?").run(key.projectKey, key.id, slot.slotId);
          pruned.push(slot.slotId);
        }
      }
      return { pruned, kept, planDigest };
    });
    return outcome;
  }

  /**
   * Explicit, idempotent crash reconcile, called once by the host at daemon start. A session left reserved or running by a crash is recorded as
   * unknown_held with an unknown receipt: the host cannot vouch for it. It never launches, retries or restarts anything, and a second call writes nothing.
   * Opening the Store and every read never write; this is the only path that does. One bad experiment never hides the others: every key is visited, a
   * failure is handed to `onFailure` (the host logs its cause) and the loop moves on, and with no callback the first failure is thrown only AFTER every key was
   * tried, so a caller can never mistake a partial pass for a full one.
   */
  reconcile(now: number = this.now(), onFailure?: (key: ProbeKey | undefined, error: unknown) => void): { reconciled: number; failed: number } {
    let reconciled = 0, failed = 0, first: unknown;
    const note = (key: ProbeKey | undefined, error: unknown): void => { failed++; first ??= error; onFailure?.(key, error); };
    const keys = this.db.query(`SELECT CASE WHEN typeof(project)='text' AND length(CAST(project AS BLOB))<=256 THEN project END AS projectKey,
      CASE WHEN typeof(id)='text' AND length(CAST(id AS BLOB))<=64 THEN id END AS id FROM guidance_probe_manifests ORDER BY project,id`).all() as ProbeKey[];
    for (const key of keys) {
      if (typeof key.projectKey !== "string" || !probeSha256(key.id)) { try { fail("storage"); } catch (error) { note(undefined, error); } continue; }
      try { reconciled += this.transaction(() => {
        const state = this.get(key); let count = 0;
        const sealed = new Set(this.readReceipts(key).map(item => item.slotId));
        for (const session of state.sessions) {
          if (!["reserved", "running"].includes(session.state) || sealed.has(session.slotId)) continue;
          session.state = "unknown_held"; session.closeCause = "crash"; session.coverage.coverageVerified = false; session.coverage.usageUnknown = true;
          state.counters.usageUnknown = true; state.receipt.state = "unknown_held";
          if (state.admissionHold === "none") state.admissionHold = "usage";
          this.save(key, state);
          const built = this.buildReceipt(state, session, { startedAt: now, servedModel: null, workerEffectiveInputSha256: null, nonGuidanceInputSha256: null, teardownVerified: false, runtime: null,
            cancelled: false, timedOut: false, unavailable: false, limits: ["teardown_unverified"], scratchBytes: 0, output: { v: 1, entries: [], excluded: [], totalBytes: 0 } }, Math.max(now, state.lastWall ?? 0));
          this.db.query("INSERT INTO guidance_probe_receipts(project,manifest_id,slot_id,body,pruned) VALUES(?,?,?,?,0)").run(key.projectKey, key.id, session.slotId, canonical(built));
          count++;
        }
        if (count > 0) { releaseCancelledLaneIfIdle(this.db, key, state, this.lanes(key.projectKey)); advance(state); this.save(key, state); }
        return count;
      }); } catch (error) { note(key, error); }
    }
    if (failed > 0 && !onFailure) throw first;
    return { reconciled, failed };
  }

  /** Recovery only. O(historical experiments + <=9 sessions each); future keyset/budget upgrade if measured slow. */
  integrity(): ProbeIntegrity {
    try { return this.db.transaction(() => this.integritySnapshot())(); }
    catch (error) { if (error instanceof GuidanceProbeError) throw error; throw new GuidanceProbeError("storage"); }
  }
  private integritySnapshot(): ProbeIntegrity {
    const digest = createHash("sha256");
    let experiments = 0, sessions = 0;
    // ponytail: keys stream, each payload remains bounded; no experiment-count cap or incomplete digest.
    for (const key of this.db.query(`SELECT CASE WHEN typeof(project)='text' AND length(CAST(project AS BLOB))<=256 THEN project END AS projectKey,
      CASE WHEN typeof(id)='text' AND length(CAST(id AS BLOB))<=64 THEN id END AS id FROM guidance_probe_manifests ORDER BY project,id`).iterate() as Iterable<ProbeKey>) {
      if (typeof key.projectKey !== "string") return fail("storage");
      const state = this.get(key); experiments++; sessions += state.sessions.length;
      for (const component of [key, state.registration.manifest, state.binding, state.counters, state.receipt,
        { firstReservedAt: state.firstReservedAt, lastWall: state.lastWall, admissionHold: state.admissionHold, cancelRequested: state.cancelRequested }]) digest.update(canonical(component)).update("\n");
      for (const session of state.sessions) digest.update(sessionCanonical(session)).update("\n");
      // `receipts` also cross-checks each row against its session (generation, revision, state), so a receipt moved or edited to fit another session fails here.
      for (const sealed of this.receipts(key)) digest.update(sealed.digest).update("\n");
    }
    const orphan = this.db.query(`SELECT EXISTS(SELECT 1 FROM guidance_probe_receipts r LEFT JOIN guidance_probe_manifests m ON m.project=r.project AND m.id=r.manifest_id WHERE m.id IS NULL)
      OR EXISTS(SELECT 1 FROM guidance_probe_sessions s LEFT JOIN guidance_probe_manifests m ON m.project=s.project AND m.id=s.manifest_id WHERE m.id IS NULL)
      OR EXISTS(SELECT 1 FROM guidance_probe_lanes l LEFT JOIN guidance_probe_manifests m ON m.project=l.project AND m.id=l.manifest_id WHERE m.id IS NULL) AS invalid`).get() as { invalid: number };
    if (orphan.invalid) return fail("storage");
    for (const lane of this.lanes()) digest.update(canonical(lane)).update("\n");
    return { experiments, sessions, digest: digest.digest("hex") };
  }
}

/** What the host can honestly say about a session whose adapter measured nothing: it never saw teardown or the runtime, so it cannot vouch for it. */
function unmeasuredSession(startedAt: number, servedModel: string | null): ProbeMeasuredSession {
  return { startedAt, servedModel, workerEffectiveInputSha256: null, nonGuidanceInputSha256: null, teardownVerified: false, runtime: null, cancelled: false, timedOut: false,
    unavailable: false, limits: ["teardown_unverified"], scratchBytes: 0, output: { v: 1, entries: [], excluded: [], totalBytes: 0 } };
}

/** Host test composition only. No wire/config runner selection or independent caller authority. */
export class GuidanceProbeFixtureHost {
  constructor(private readonly store: GuidanceProbeStore, private readonly options: {
    ports?: GuidanceProbeFakePorts;
    mode?: "live";
    revalidate: () => ProbeAdmissionRecheck;
    now: () => number;
    prepareEditorFrame?: (state: ProbeStoredState, slot: ProbeSlot) => string | Promise<string>;
    prepareWorkerFrame?: ProbeWorkerFramePreparer;
    onReserved?: (reservation: ProbeReservation) => void;
  }) {}
  async start(input: ProbeSessionAdmission, signal: AbortSignal): Promise<ProbeReceipt> {
    const ports = this.options.ports;
    // Production T1 stops here, before even selecting/binding a child or reserving a slot.
    if (!ports || input.mode !== this.options.mode) return fail("runner");
    if (signal.aborted) return fail("held");
    const current = this.store.read(input.key); if (!current) return fail("changed");
    const original = this.store.startSelector(input.key, input.expectedRevision);
    const slot = current.registration.manifest.slots.find(item => item.id === (original?.slotId ?? current.sessions.find(item => item.state === "planned")?.slotId));
    if (!slot) return fail("held");
    const selectedGuidance = slot.arm === "baseline" ? current.binding.baselineGuidance : input.child?.guidance;
    let preparedInput: string | undefined, preparedNonGuidance: string | undefined;
    if (slot.role === "worker" && typeof selectedGuidance === "string" && this.options.prepareWorkerFrame) {
      const prepared = await this.options.prepareWorkerFrame(current, slot, selectedGuidance);
      if (!prepared || !probeSha256(prepared.nonGuidanceInputSha256) || typeof prepared.inputFrame !== "string") return fail("invalid");
      preparedInput = prepared.inputFrame; preparedNonGuidance = prepared.nonGuidanceInputSha256;
    }
    let preparedEditor: string | undefined;
    if (slot.role !== "worker" && this.options.prepareEditorFrame) {
      const prepared = this.options.prepareEditorFrame(current, slot);
      preparedEditor = typeof prepared === "string" ? prepared : await prepared;
    }
    const inputFrame = preparedInput !== undefined ? preparedInput : slot.role === "worker" && typeof selectedGuidance === "string"
      ? guidanceProbeWorkerFrame(current.registration.snapshots.task, current.registration.snapshots.baselineContext, current.registration.snapshots.systemPolicy, selectedGuidance)
      : preparedEditor;
    if (typeof inputFrame !== "string" || Buffer.byteLength(inputFrame) === 0) return fail("invalid");
    const preparedFrame: ProbePreparedFrame = { slotId: slot.id, sha256: probeHash(inputFrame), bytes: Buffer.byteLength(inputFrame) };
    const result = this.store.reserveSession({ ...input, preparedFrame }, this.options.revalidate);
    if (result.kind === "existing") return result.receipt;
    const reservation = result.reservation;
    // Output the port retained for a measurement that is not sealed with its record has no row, so no prune could ever reach it: it is discarded by the port,
    // by the identity the port captured. It never throws into the host and never touches a record the port did not create.
    let observed: ProbeFakeObservation | undefined, sealedRetained = false;
    const discard = (): void => {
      const retained = observed?.measured?.retained;
      if (!retained || sealedRetained) return;
      try { ports.discardRetained?.(retained); } catch { /* the port's own identity check is the only authority; a failure leaves the directory, never a wrong delete */ }
    };
    try {
      this.options.onReserved?.(reservation);
      const state = this.store.read(input.key)!;
      const snapshots = state.registration.snapshots, frame = { inputFrame, nonGuidanceInputSha256: preparedNonGuidance ?? guidanceProbeNonGuidanceInputHash(snapshots.task, snapshots.baselineContext, snapshots.systemPolicy) };
      let effectsOpen = true;
      const pendingEffects = new Set<Promise<void>>();
      const effects = this.effects(reservation, signal, {
        open: () => effectsOpen,
        track: () => {
          let resolve!: () => void;
          const joined = new Promise<void>(complete => { resolve = complete; });
          pendingEffects.add(joined);
          return () => { if (pendingEffects.delete(joined)) resolve(); };
        },
      });
      if (signal.aborted || this.store.exposeLaunch(reservation, this.options.revalidate).state !== "active" || signal.aborted) return fail("held");
      // The session's own start on the trusted clock, taken where the launch was exposed. It is the host's sample, never the adapter's.
      const startedAt = this.options.now();
      let launch: { kind: "observed"; observation: ProbeFakeObservation } | { kind: "failed"; error: unknown };
      try {
        const launched = ports.launch({ reservation, slot, manifest: state.registration.manifest,
          inputFrame: frame.inputFrame, inputSha256: probeHash(frame.inputFrame), nonGuidanceInputSha256: frame.nonGuidanceInputSha256, purpose: "guidance_probe" }, effects, signal);
        launch = await launched.then(observation => {
          effectsOpen = false;
          return { kind: "observed" as const, observation };
        }, error => {
          effectsOpen = false;
          return { kind: "failed" as const, error };
        });
      } catch (error) {
        effectsOpen = false;
        launch = { kind: "failed", error };
      }
      // No effect may be admitted after the port settles. Still join every callback it registered before settling this session.
      effectsOpen = false;
      await Promise.allSettled([...pendingEffects]);
      if (launch.kind === "failed") throw launch.error;
      const observation = launch.observation;
      observed = observation;
      const expectedServed = state.registration.manifest.model.expectedServed;
      const matched = this.matchObservation(observation, reservation, frame, slot.role === "worker", expectedServed);
      if (!matched || input.mode === "live" && observation.servedModel !== expectedServed) this.store.latchHold(reservation, "observation");
      // Settlement and receipt are one transaction (the contract's Sealing step 3): a session is never visible as settled without its receipt. An
      // observation that carries no measurement, or that did not match, is sealed with the conservative one: teardown not verified, nothing observed.
      const measured: ProbeMeasuredSession = matched && observation.measured ? { ...observation.measured, startedAt } : unmeasuredSession(startedAt, matched ? observation.servedModel : null);
      const settled = this.store.settleAndSeal({ reservation, outcome: matched ? observation.outcome : "unknown",
        candidateArtifactSha256: matched ? observation.candidateArtifactSha256 : null, now: this.options.now() }, matched ? observation.usage : "unknown", measured);
      // Sealed with its own record: the receipt row now owns the directory. Anything else (an unmatched observation sealed conservatively, or a settlement that
      // latched a lost clock and sealed nothing) leaves the directory with no owner, so it is discarded.
      sealedRetained = matched && settled.sealed !== undefined && measured.retained !== undefined;
      discard();
      return settled.receipt;
    } catch {
      discard();
      const saved = this.store.read(input.key)?.sessions.find(item => item.slotId === reservation.slotId);
      // A failed atomic settle rolled the settlement and the receipt back together, so the session is still open here. Settle it as unknown WITH its
      // conservative receipt; if even that cannot be written, latch the observation hold so the experiment cannot present a clean result. A session left
      // open is recorded as unknown by the explicit reconcile at daemon start.
      try {
        if (saved && !saved.coverage.launchExposed) this.store.settlePreLaunchAndSeal(reservation, this.options.now(), { ...unmeasuredSession(this.options.now(), null), unavailable: true });
        else this.store.settleAndSeal({ reservation, outcome: "unknown", candidateArtifactSha256: null, now: this.options.now() }, "unknown", unmeasuredSession(this.options.now(), null));
      } catch { try { this.store.latchHold(reservation, "observation"); } catch { /* the reconcile at daemon start is the last net */ } }
      throw new GuidanceProbeError("held");
    }
  }
  private matchObservation(value: ProbeFakeObservation, reservation: ProbeReservation,
    frame: { inputFrame: string; nonGuidanceInputSha256: string }, worker: boolean, expectedServed: string): boolean {
    return !!value && same(value.reservation, reservation) && ["closed_fixture", "failed_known", "unknown"].includes(value.outcome)
      && (value.servedModel === expectedServed || this.options.mode === "live"
        && (value.servedModel === null || typeof value.servedModel === "string" && Buffer.byteLength(value.servedModel) <= 256))
      && (this.options.mode !== "live" || !value.measured || value.servedModel === value.measured.servedModel)
      && value.inputFrameHash === probeHash(frame.inputFrame)
      && (worker ? value.workerEffectiveInputHash === probeHash(frame.inputFrame) && value.nonGuidanceInputSha256 === frame.nonGuidanceInputSha256
        : value.workerEffectiveInputHash === null && value.nonGuidanceInputSha256 === null)
      && (value.candidateArtifactSha256 === null || probeSha256(value.candidateArtifactSha256));
  }
  private effects(reservation: ProbeReservation, signal: AbortSignal, lifetime: EffectLifetime): ProbeFakeEffects {
    const current = (): void => {
      if (!lifetime.open() || signal.aborted || this.store.checkInvocation(reservation, this.options.revalidate).state !== "active" || signal.aborted) return fail("held");
    };
    return { current, runEffect: <T>(request: ProbeFakeEffectRequest, effect: (signal: AbortSignal) => Promise<ProbeFakeEffectValue<T>>): Promise<ProbeFakeEffectResult<T>> => {
      const operation = (async (): Promise<ProbeFakeEffectResult<T>> => {
        if (!lifetime.open() || signal.aborted) return fail("held");
        if (!request || !["model_calls", "tool_calls", "resources"].includes(request.unit)) return fail("invalid");
        const extra = resourceCharges(request.charges);
        if (request.unit === "resources" && (request.reservedTokens !== undefined || !extra || !Object.values(extra).some(value => value > 0))) return fail("invalid");
        const requested: ProbeEffectAdmission = { reservation, sequence: request.sequence,
          unit: request.unit === "resources" ? "input_bytes" : request.unit, amount: request.unit === "resources" ? 0 : 1,
          descriptorSha256: request.descriptorSha256, ...(request.reservedTokens === undefined ? {} : { reservedTokens: request.reservedTokens }),
          ...(extra === undefined ? {} : { charges: extra }), now: this.options.now() };
        const granted = this.store.admitEffect(requested, this.options.revalidate);
        if (granted.kind === "existing") return granted;
        const admission = granted.admission, release = lifetime.track();
        try {
          current();
          const result = await effect(signal);
          const observed = result.usage, visibleHash = probeHash(canonical({ request, usage: observed }));
          if (request.unit === "resources" && observed !== 0) this.store.latchHold(reservation, "usage");
          if (result.observationSha256 !== visibleHash) this.store.latchHold(reservation, "observation");
          this.store.recordUsage({ admission, observed, observationSha256: probeHash(canonical({ admission, observed })) });
          this.store.settleEffect({ admission, outcome: "settled" });
          return { kind: "executed", value: result.value };
        } catch {
          const observed = null;
          this.store.recordUsage({ admission, observed, observationSha256: probeHash(canonical({ admission, observed })) });
          this.store.settleEffect({ admission, outcome: "unknown" });
          throw new GuidanceProbeError("held");
        } finally { release(); }
      })();
      void operation.catch(() => {});
      return operation;
    } };
  }
}
