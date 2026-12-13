// #1830 S4e-4: the audit and evidence methods. Tasks owns the board writes and supplies the host operations.
import type { taskShowAllowed } from "./conductor.ts";
import { parseEvidenceRecord, parseEvidenceLink, evidenceLinkId, evidenceLinkCanonical, type EvidenceReceipt, type EvidenceLinkV1 } from "./research-evidence.ts";
import { evidenceOriginKeys, type EvidenceSourceRead } from "./source-read.ts";
import { createHash } from "node:crypto";
import { SECURITY_CHECKLIST } from "./security-pass.ts";
import { AUDIT_PROFILES, applyUnitReports, auditBrief, auditFindingView, auditIsPartial, auditSummary, parseUnitReports, seedLedger, settlementRefusal, SETTLEMENTS, unitId, verificationRefusal, type AuditProfile, type AuditSummary, type CarryLookup } from "./security-audit.ts";
import { type AuditSource } from "./audit-source.ts";
import { matchConfigPath } from "./eval-gate.ts";
import { DEFAULT_MAX_NITS, parseReviewFindings, type ReviewFinding } from "./review-findings.ts";
import { taskClaimIdentity, isClosedTaskState, type Board, type Task } from "./board.ts";
import { HUB, USER, type PeerId } from "./envelope.ts";
import { conductorPeer, peerId } from "./conductor-peer.ts";
import { PreEffectToolRefusal } from "./tool-refusal.ts";
import { type ReviewBrief } from "./review-brief.ts";
import { type ReviewCheckoutEvidence } from "./review-checkout.ts";
import { sdlcConfig } from "./sdlc.ts";
import { type EvidenceReadOrigins, type EvidenceReadResult, type AuditView } from "./tasks-types.ts";
import type { Tasks } from "./tasks.ts";
import type { TasksDeps } from "./tasks-types.ts";

interface AuditHost {
  taskShowAllowed: typeof taskShowAllowed;
  cancel: Tasks["cancel"];
  configuredManualConductor: (by: PeerId) => boolean;
  consideredBrief: Tasks["consideredBrief"];
  isConfiguredPlanner: Tasks["isConfiguredPlanner"];
  readonly isPii: Tasks["isPii"];
  readonly nameable: Tasks["nameable"];
  propose: Tasks["propose"];
  requireReviewOwnerAdmission: Tasks["requireReviewOwnerAdmission"];
  readonly publicMetadataText: Tasks["publicMetadataText"];
  recordConsideredAfter: Tasks["recordConsideredAfter"];
  releaseNotice: (line: string) => void;
  readonly repositories: Tasks["repositories"];
  requestCheck: Tasks["requestCheck"];
  requireLocalTaskPeer: (peer: unknown) => void;
  saveAuditApply: Board["auditApply"];
  saveAuditCreate: Board["auditCreate"];
  saveEvidenceLink: Board["recordEvidenceLink"];
  screenCall: Tasks["screenCall"];
  readonly screenOn: Tasks["screenOn"];
  studyFields: Tasks["studyFields"];
  studyHold: Tasks["studyHold"];
  studyParent: Tasks["studyParent"];
  studySource: Tasks["studySource"];
  studyWrite: Tasks["studyWrite"];
}

export class AuditDomain {
  constructor(private readonly d: TasksDeps, private readonly host: AuditHost) {}

  /**
   * #1646 T2: what the checkout the reviewer read held, read from the brief's own reviewed paths. The reviewing session's own
   * checkout is read and named when the host resolved one; otherwise the project checkout is read and named as such, so a later
   * count separates a reviewer that read other bytes from a hub that looked at the root. A port that cannot answer, or a known
   * checkout it cannot read, leaves the verdict with no evidence: an unread checkout is unknown, never clean.
   */
  checkoutEvidence(brief: ReviewBrief, reviewer: PeerId): ReviewCheckoutEvidence | undefined {
    const paths = brief.reviewable.map(file => file.path);
    const peer = this.d.reviewerCheckout?.(reviewer);
    if (peer) {
      const reads = peer.readsAt?.(brief.head, paths);
      // The hub knows where this reviewer read: when that checkout cannot answer, the project checkout is not a substitute.
      return reads ? { source: "peer-cwd", head: peer.head() ?? null, differing: reads.differing, untracked: reads.untracked } : undefined;
    }
    const root = this.d.auditSource, reads = root?.readsAt?.(brief.head, paths);
    return reads ? { source: "project-root", head: root?.head() ?? null, differing: reads.differing, untracked: reads.untracked } : undefined;
  }

  /** Resolve declared provenance afresh, without manufacturing a #901 judgment or synthesis readiness. */
  async evidenceRead(by: PeerId, input: unknown): Promise<EvidenceReadResult> {
    const refuse = () => new PreEffectToolRefusal("evidence read unavailable; use a current evidence id on a research task visible through hub_task_show");
    try { this.host.requireLocalTaskPeer(by); } catch { throw refuse(); }
    if (this.d.profile !== "research") throw refuse();
    const check = this.host.requestCheck(by, () => this.host.studyHold());
    let id: string, revision: number | undefined;
    try {
      const fields = this.host.studyFields(input, ["id", "revision"]);
      if (Object.values(Object.getOwnPropertyDescriptors(input)).some(field => !field.enumerable)
        || typeof fields.id !== "string" || !/^ev:[a-f0-9]{32}$/.test(fields.id)
        || fields.revision !== undefined && (typeof fields.revision !== "number" || !Number.isSafeInteger(fields.revision) || fields.revision < 1)) throw refuse();
      id = fields.id; revision = fields.revision as number | undefined;
    } catch { throw refuse(); }
    return this.host.studyWrite(async () => {
      check(); const link = this.d.board.evidenceLink(this.d.project, id, revision);
      if (!link) throw refuse();
      const receipt = { id: link.id, revision: link.revision, taskId: link.taskId };
      const stub = (status: "private" | "stale" | "unavailable" | "withdrawn"): EvidenceReadResult => ({ ...receipt, status });
      const context = () => {
        check(); let task: Task;
        try { task = this.host.studyParent(link.taskId); } catch { throw refuse(); }
        if (task.profile !== "research" || by !== USER && !this.host.taskShowAllowed(by, task, this.d.roles, this.host.isConfiguredPlanner(by))) throw refuse();
        let status: "private" | "stale" | "unavailable" | undefined;
        try {
          if (this.d.privateTurn?.(by) || task.signals.includes("pii") || task.signals.includes("pii_path") || this.host.isPii(task)
            || this.host.publicMetadataText(evidenceLinkCanonical(link)) !== true) status = "private";
        } catch { status = "private"; }
        if (!status) {
          try { const identity = taskClaimIdentity(task, Number(link.claimId.split(":").at(-1))); if (identity.claimId !== link.claimId || identity.claimRevision !== link.claimRevision) status = "stale"; }
          catch { status = "stale"; }
        }
        const source = this.host.studySource(link.sourceId);
        if (source?.private) status = "private";
        else if (!status && !source) status = "unavailable";
        else if (!status && source?.sha256 !== link.rawSha256) status = "stale";
        return { task, status, key: JSON.stringify([task.created, task.history.length, task.owner, task.reviewer, task.plan?.claims, source]) };
      };
      const before = context(); if (before.status) return stub(before.status);
      if (link.status === "withdrawn") return stub("withdrawn");
      if (!this.d.evidenceSourceRead) return stub("unavailable");
      const current = () => { try { const next = context(); return !next.status && next.key === before.key; } catch { return false; } };
      // A returned passage can be quoted by any later tool or final answer in this input.
      // Reuse the host review-input exclusion before crossing the async read boundary.
      try { if (by !== USER) this.d.onReviewObserverInput?.(by); } catch { return stub("unavailable"); }
      let read: EvidenceSourceRead;
      try { read = await this.d.evidenceSourceRead(by, link, current); }
      catch { check(); const after = context(); return stub(after.status ?? "unavailable"); }
      check(); const after = context();
      if (after.status) return stub(after.status);
      if (after.key !== before.key) return stub("stale");
      const resolution = read.resolution;
      if (resolution.status !== "resolved") return stub(resolution.status === "stale" ? "stale" : resolution.cause === "private" ? "private" : "unavailable");
      const result: EvidenceReadResult = { ...receipt, status: "resolved", link, excerpt: resolution.excerpt, excerptSha256: resolution.excerptSha256, locator: resolution.locator, origins: this.evidenceOrigins(link) };
      try { if (this.host.publicMetadataText(JSON.stringify(result)) !== true) return stub("private"); } catch { return stub("private"); }
      if (!current()) { const final = context(); return stub(final.status ?? "stale"); }
      return result;
    });
  }

  evidenceOrigins(link: EvidenceLinkV1): EvidenceReadOrigins {
    const unknown: EvidenceReadOrigins = { state: "unknown" };
    if (!this.d.evidenceSourceMeta) return unknown;
    // #931 follow-up: an inventory that changed since the caller read it (a link revision gone between the list and its read) leaves the origins unknown beside the evidence that did resolve;
    // it never fails the whole read. Any other board error (storage invalid) is not this case and still throws, so a damaged hub.db is not hidden behind an advisory field.
    let inventory: ReturnType<Board["latestEvidenceLinks"]>;
    try { inventory = this.d.board.latestEvidenceLinks(this.d.project, link.taskId, link.claimId, link.claimRevision, 128); }
    catch (error) { if (error instanceof Error && error.message.startsWith("evidence inventory changed")) return unknown; throw error; }
    if (!inventory.complete || !inventory.links.some(row => row.id === link.id && row.revision === link.revision)) return unknown;
    try {
      const groups: Set<string>[] = [], member: { id: string; keys: readonly string[] }[] = [];
      for (const row of inventory.links.filter(row => row.status !== "withdrawn")) {
        const meta = this.d.evidenceSourceMeta(row.sourceId);
        if (!meta || meta.id !== row.sourceId || meta.private || meta.sha256 !== row.rawSha256 || this.host.publicMetadataText(JSON.stringify(meta)) !== true) return unknown;
        const keys = evidenceOriginKeys(meta); if (!keys?.length) return unknown;
        member.push({ id: row.id, keys });
        const matches = groups.filter(group => keys.some(key => group.has(key)));
        const merged = new Set([...keys, ...matches.flatMap(group => [...group])]);
        for (const group of matches) groups.splice(groups.indexOf(group), 1);
        groups.push(merged);
      }
      const selected = member.find(row => row.id === link.id), group = selected && groups.find(group => selected.keys.some(key => group.has(key)));
      if (!group) return unknown;
      // Connected registered origins express provenance grouping only, never independent corroboration or source quality.
      return { state: "known", group: `origin:${createHash("sha256").update(JSON.stringify([...group].sort())).digest("hex").slice(0, 32)}`, groups: groups.length };
    } catch { return unknown; }
  }

  /** T1 records declared provenance only; no locator resolution or #901 judgment is manufactured. */
  async evidenceRecord(by: PeerId, input: unknown): Promise<EvidenceReceipt> {
    try { this.host.requireLocalTaskPeer(by); }
    catch { throw new PreEffectToolRefusal("remote peers cannot record local evidence; ask the current local research task owner to record it"); }
    const requestCheck = this.host.requestCheck(by, () => this.host.studyHold());
    let proposed: ReturnType<typeof parseEvidenceRecord>;
    try { proposed = parseEvidenceRecord(input); }
    catch (error) { throw new PreEffectToolRefusal(error instanceof Error ? error.message : "invalid evidence record; check the bounded evidence fields before retrying"); }
    return this.host.studyWrite(async () => {
      const context = () => {
        requestCheck();
        let task: Task;
        try { task = this.host.studyParent(proposed.taskId); }
        catch { throw new PreEffectToolRefusal("evidence task is unavailable or outside this project; refresh ahub task show and select an active research task in this project"); }
        const personWithdrawal = by === USER && proposed.status === "withdrawn";
        if (task.profile === "research" && (task.owner === by || personWithdrawal) && isClosedTaskState(task.state))
          throw new PreEffectToolRefusal("a closed research task's evidence records are final; open a follow-up research task to correct evidence and create a new manifest binding");
        if (task.profile !== "research" || task.state !== "in_progress" || !task.owner || task.owner !== by && !personWithdrawal) throw new PreEffectToolRefusal("evidence recording requires the current in-progress research task owner; accept an assigned research task before recording evidence");
        if (this.d.privateTurn?.(by) || this.host.isPii(task) || task.signals.includes("pii") || task.signals.includes("pii_path")) throw new PreEffectToolRefusal("private evidence recording is unavailable in T1; use a public research task outside a private turn");
        let identity;
        try { identity = taskClaimIdentity(task, Number(proposed.claimId.split(":").at(-1))); }
        catch { throw new PreEffectToolRefusal("evidence claim is unavailable; refresh hub_task_show or ahub task show --json and use a current claim binding"); }
        if (identity.claimId !== proposed.claimId || identity.claimRevision !== proposed.claimRevision) throw new PreEffectToolRefusal("evidence claim revision changed; refresh hub_task_show or ahub task show --json and record the current claim binding");
        const source = this.host.studySource(proposed.sourceId);
        if (!source || source.sha256 !== proposed.rawSha256) throw new PreEffectToolRefusal("evidence source is unknown or its raw hash changed; use ahub source list and read the registered snapshot before retrying");
        if (source.private) throw new PreEffectToolRefusal("private evidence sources are unavailable in T1; select a registered public source");
        return { task, key: JSON.stringify([task.created, task.history.length, task.owner, identity, source]) };
      };
      const before = context();
      const link = parseEvidenceLink({ ...proposed, id: proposed.id ?? evidenceLinkId(proposed, by), recordedBy: by });
      const canonical = evidenceLinkCanonical(link);
      const requirePublicMetadata = () => {
        let nameable = false;
        try { nameable = this.host.publicMetadataText(canonical) === true; } catch { /* unknown privacy is refused */ }
        if (!nameable) throw new PreEffectToolRefusal("evidence metadata is private or sensitive; remove sensitive metadata before recording a public link");
      };
      requirePublicMetadata();
      const requireRevision = () => {
        const latest = this.d.board.evidenceLink(this.d.project, link.id);
        const next = (latest?.revision ?? 0) + 1;
        if (latest && (latest.taskId !== link.taskId || latest.claimId !== link.claimId)) throw new PreEffectToolRefusal("evidence id belongs to another claim; use a new evidence id");
        const known = this.d.board.evidenceLink(this.d.project, link.id, link.revision);
        if (known && evidenceLinkCanonical(known) !== canonical) throw new PreEffectToolRefusal(`evidence revision already records different content; use next revision ${next} or a new evidence id`);
        if (!known && link.revision !== next) throw new PreEffectToolRefusal(`evidence revision is out of sequence; expected next revision ${next}; use that revision or replay an unchanged recorded revision`);
        return !!known;
      };
      const replay = requireRevision();
      if (!replay && this.host.screenOn()) {
        const screen = await this.host.screenCall(canonical);
        requestCheck();
        if (screen.label !== "clear") throw new PreEffectToolRefusal("evidence privacy screening did not clear the metadata; use public evidence metadata and retry when the screen is available");
      }
      requestCheck();
      const current = context();
      if (current.key !== before.key) throw new PreEffectToolRefusal("evidence task, claim or source changed during admission; refresh hub_task_show or ahub task show --json and registered source metadata before retrying");
      requirePublicMetadata();
      requireRevision();
      const saved = this.host.saveEvidenceLink(this.d.project, link, { taskFlowRevision: current.task.history.length, taskCreated: current.task.created, owner: current.task.owner!, ...(by === USER ? { personWithdrawal: true as const } : {}) });
      return { id: saved.id, revision: saved.revision, taskId: saved.taskId };
    });
  }

  /** #1403 A4: a summary of the newest audit for the release report: ref, profile, partial and unit counts, never a finding or a path. */
  auditLine(): AuditSummary | undefined {
    const audit = this.d.board.audits(1)[0];
    return audit ? auditSummary({ audit: audit.id, task: audit.task, ref: audit.ref, profile: audit.profile, scoped: audit.scoped, at: audit.at }, audit.units, this.d.board.auditFindings(audit.id)) : undefined;
  }

  auditCarry(head: string, source: AuditSource): CarryLookup {
    const audits = this.d.board.audits(32, true), changed = new Map<string, string[] | undefined>();
    const since = (base: string) => { if (!changed.has(base)) changed.set(base, source.changed(base, head)); return changed.get(base); };
    return (surface, companion) => {
      const id = unitId(surface, companion);
      for (const audit of audits) {
        const unit = audit.units.find(row => row.unit === id);
        // The newest audit that lists the unit decides: a scoped audit that left it out says nothing, but a deferred, out-of-scope or still planned unit plans it again.
        if (!unit) continue;
        if (unit.state !== "covered") return undefined;
        const base = unit.prior?.head ?? audit.ref, origin = unit.prior?.audit ?? audit.id, paths = since(base);
        // Unknown never carries: an unreadable change list, or a changed path under the surface, plans the unit again.
        return paths && !paths.some(path => matchConfigPath(surface, path)) ? { audit: origin, head: base } : undefined;
      }
      return undefined;
    };
  }

  /**
   * #1403 A4: `ahub sdlc audit start`. The person or the one configured conductor files one read-only `review` task for the configured conductor, or a named `--auditor`, and the hub seeds the ledger in `hub.db`
   * (surface x companion, `planned`, or `covered (prior)` for a surface whose paths are unchanged since its last covered state). Nothing is written until every check has passed.
   */
  async auditStart(by: PeerId, input: { profile?: unknown; since?: unknown; auditor?: unknown }, fence?: () => string | undefined): Promise<{ task: number; audit: number; units: number; planned: number; carried: number; partial: boolean; ref: string }> {
    const check = this.host.requestCheck(by, fence);
    if (by !== USER && (!this.host.configuredManualConductor(by) || !this.d.bus.isRostered(by))) throw new PreEffectToolRefusal("only the person or the current configured conductor may start a security audit; ask the person to run ahub sdlc audit start");
    if (this.d.privateTurn?.(by)) throw new PreEffectToolRefusal("a security audit cannot start in a private turn; finish that turn and retry ahub sdlc audit start");
    const config = this.d.sdlc?.config() ?? sdlcConfig(undefined);
    if (config.mode === "off") throw new PreEffectToolRefusal("security audits need the lifecycle on: set sdlc.mode to advise or enforce in .agenthub/sdlc.toml");
    // #2004: review-class routing supplies no owner. The configured conductor owns the audit by default; the person or conductor
    // can name another local auditor. Resolve and check that target before proposing so a predictable owner mismatch writes nothing.
    let auditor: PeerId;
    if (input.auditor === undefined) {
      const configured = conductorPeer(this.d.roles);
      if (!configured) throw new PreEffectToolRefusal("no configured conductor can own this audit; pass --auditor <peer> to ahub sdlc audit start");
      auditor = configured as PeerId;
    } else {
      try { auditor = peerId(input.auditor, true) as PeerId; }
      catch { throw new PreEffectToolRefusal("--auditor must name a valid local peer id; retry ahub sdlc audit start --auditor <peer>"); }
    }
    if (!this.d.bus.isRostered(auditor)) throw new PreEffectToolRefusal(`--auditor ${auditor} must name a peer on this project's roster; add it to .agenthub/config.json and retry ahub sdlc audit start --auditor <peer>`);
    if (!this.d.bus.peers.has(auditor) || this.d.bus.stateOf(auditor) === "offline") throw new PreEffectToolRefusal(`--auditor ${auditor} must name an attached peer; choose an attached peer and retry ahub sdlc audit start --auditor <peer>`);
    if (this.d.bus.stateOf(auditor) === "paused") throw new PreEffectToolRefusal(`--auditor ${auditor} is paused; resume it or choose another peer, then retry ahub sdlc audit start --auditor <peer>`);
    if (!config.security) throw new PreEffectToolRefusal("security audits need a [security] table in .agenthub/sdlc.toml (paths and companions)");
    const source = this.d.auditSource;
    if (!source) throw new PreEffectToolRefusal("this hub has no git source to read for an audit; start the hub from a git checkout of the project and retry ahub sdlc audit start");
    const profile = input.profile === undefined ? "standard" : input.profile;
    if (typeof profile !== "string" || !(AUDIT_PROFILES as readonly string[]).includes(profile)) throw new PreEffectToolRefusal(`profile is one of ${AUDIT_PROFILES.join(", ")}`);
    const head = source.head();
    if (!head) throw new PreEffectToolRefusal("the checkout's head commit could not be read; run the audit from a git checkout with a commit");
    let scoped: string[] | undefined;
    if (input.since !== undefined) {
      if (typeof input.since !== "string" || !input.since.trim() || input.since.length > 200) throw new PreEffectToolRefusal("--since names a commit, tag or branch of this checkout");
      const base = source.resolve(input.since.trim());
      if (!base) throw new PreEffectToolRefusal("--since does not name a commit in this checkout");
      scoped = source.changed(base, head);
      if (!scoped) throw new PreEffectToolRefusal("the paths changed since that ref could not be listed completely; narrow --since or run an unscoped audit");
    }
    if (this.d.board.list().some(t => t.class === "review" && t.title.startsWith("Security audit (") && !isClosedTaskState(t.state) && t.state !== "approved" && this.d.board.auditOfTask(t.id, t.created))) throw new PreEffectToolRefusal("a security audit is already open; finish or cancel it first");
    const units = seedLedger(config.security, profile as AuditProfile, { ...(scoped ? { scoped } : {}), carry: this.auditCarry(head, source) });
    if (!units.length) throw new PreEffectToolRefusal("no configured security surface has a changed path in that scope; nothing to audit");
    const partial = auditIsPartial(profile as AuditProfile, scoped !== undefined);
    const inline = units.filter(u => !u.prior).slice(0, 40), cut = units.filter(u => !u.prior).length - inline.length;
    const brief = auditBrief([...inline, ...units.filter(u => u.prior)], { profile: profile as AuditProfile, partial, checklist: SECURITY_CHECKLIST, ref: head }) + (cut > 0 ? `\n(${cut} more units: hub_audit_report {id: <this task>, show: true} lists the ledger)` : "")
      + "\n" + this.host.consideredBrief(this.host.repositories.scope({}).key, head, config.security.paths);
    const title = `Security audit (${profile}${scoped ? ", scoped" : ""}) at ${head.slice(0, 12)}`;
    const checkOwner = (ignoreTransientAvailability = false) => this.host.requireReviewOwnerAdmission(
      { title, detail: brief, class: "review", owner: auditor },
      ignoreTransientAvailability ? { ignoreTransientAvailability: true } : {},
    );
    check();
    checkOwner();
    const proposalFence = () => {
      const reason = fence?.();
      if (reason) return reason;
      try { checkOwner(true); return undefined; }
      catch (error) { return error instanceof Error ? error.message : "review-class owner admission failed"; }
    };
    const task = await this.host.propose(by, { title, detail: brief, class: "review", owner: auditor }, undefined, undefined, proposalFence);
    if (task.owner !== auditor) {
      // The task exists but cannot be reported without this auditor's ledger. The hub cancels this just-created card; if it has
      // already moved or been accepted, the revision fence refuses and the plain error reports the retained task.
      try {
        await this.host.cancel(task.id, HUB, { reason: "security audit owner could not take the task", expectedFlowRevision: task.history.length });
      } catch (cancelError) {
        const cause = cancelError instanceof Error ? cancelError.message : "unknown cancellation error";
        throw new Error(`security audit task ${task.id} could not be assigned to ${auditor}; task ${task.id} remains on the board without an audit ledger; cancel it with ahub task cancel ${task.id} --reason "security audit owner assignment failed" before retrying; cancellation failed: ${cause}`);
      }
      throw new Error(`security audit task ${task.id} could not be assigned to ${auditor}; the task was cancelled; retry with ahub sdlc audit start --auditor <peer>`);
    }
    let audit: number;
    try {
      if (this.host.isPii(task)) throw new PreEffectToolRefusal("the audit brief matched a private-data pattern; rename the configured surface");
      audit = this.host.saveAuditCreate({ task: task.id, taskCreated: task.created, ref: head, ...(typeof input.since === "string" ? { since: input.since.trim() } : {}), profile, scoped: scoped !== undefined, by, at: this.d.now?.() ?? Date.now(), units });
    } catch (error) {
      // The ledger is the audit: a task without one would be an empty promise, so it is cancelled rather than left to run.
      const cause = error instanceof Error ? error.message : "unknown ledger error";
      try {
        await this.host.cancel(task.id, HUB, { reason: "security audit ledger could not be created", expectedFlowRevision: task.history.length });
      } catch (cancelError) {
        const cancelCause = cancelError instanceof Error ? cancelError.message : "unknown cancellation error";
        throw new Error(`security audit ledger could not be created for task ${task.id}; task ${task.id} remains on the board without an audit ledger; cancel it with ahub task cancel ${task.id} --reason "security audit ledger creation failed" before retrying; ledger creation failed: ${cause}; cancellation failed: ${cancelCause}`);
      }
      throw new Error(`security audit ledger could not be created for task ${task.id}: ${cause}; the task was cancelled; retry ahub sdlc audit start after the ledger storage problem is resolved`);
    }
    return { task: task.id, audit, units: units.length, planned: units.filter(u => !u.prior).length, carried: units.filter(u => u.prior).length, partial, ref: head };
  }

  auditView(audit: NonNullable<ReturnType<Board["audit"]>>, full: boolean): AuditView {
    const findings = this.d.board.auditFindings(audit.id);
    const summary = auditSummary({ audit: audit.id, task: audit.task, ref: audit.ref, profile: audit.profile, scoped: audit.scoped, at: audit.at }, audit.units, findings);
    return { ...summary, units: audit.units.map(u => ({ unit: u.unit, state: u.state, ...(u.prior ? { prior: u.prior } : {}), ...(u.reason ? { reason: u.reason } : {}) })), items: findings.map(row => auditFindingView(row, full)), ...(full ? {} : { withheld: findings.filter(row => !!auditFindingView(row, false).withheld).length }) };
  }

  /** `ahub sdlc audit show`: the newest audit, or the one named. The full view (open important boundary text included) is the person's alone; a conductor reads the public one. */
  auditShow(by: PeerId, id?: unknown): AuditView | undefined {
    if (by !== USER && (!this.host.configuredManualConductor(by) || !this.d.bus.isRostered(by))) throw new PreEffectToolRefusal("the audit readback is for the person or the configured conductor");
    if (by !== USER && this.d.privateTurn?.(by)) throw new PreEffectToolRefusal("the audit readback is unavailable in a private turn");
    const audit = id === undefined ? this.d.board.audits(1)[0] : Number.isSafeInteger(id) && (id as number) > 0 ? this.d.board.audit(id as number) : undefined;
    if (id !== undefined && !audit) throw new PreEffectToolRefusal("no such security audit");
    return audit ? this.auditView(audit, by === USER) : undefined;
  }

  /**
   * #1403 A4, A5: `hub_audit_report`. The assigned auditor (the audit task's owner) reports a state per unit and its findings; the hub alone writes the ledger. A reviewer-role peer that did
   * not file a `confirmed` important finding verifies or rejects it; until then it stays a `candidate`. Boundary text of an open important finding is read only through this tool by the
   * auditor, a reviewer-role peer or the person, and never rides a message to anyone else.
   */
  async auditReport(by: PeerId, input: { id?: unknown; units?: unknown; findings?: unknown; verify?: unknown; settle?: unknown; show?: unknown }, fence?: () => string | undefined): Promise<AuditView> {
    const check = this.host.requestCheck(by, fence);
    const config = this.d.sdlc?.config() ?? sdlcConfig(undefined);
    if (config.mode === "off" || !config.security) throw new PreEffectToolRefusal("audit reports need the lifecycle on and a [security] table in .agenthub/sdlc.toml");
    if (by !== USER && this.d.privateTurn?.(by)) throw new PreEffectToolRefusal("audit reports are unavailable in a private turn: their text must not leave this machine");
    if (!Number.isSafeInteger(input.id) || (input.id as number) <= 0) throw new PreEffectToolRefusal("hub_audit_report needs the audit task id");
    const task = this.d.board.get(input.id as number), audit = task ? this.d.board.auditOfTask(task.id, task.created) : undefined;
    if (!task || !audit) throw new PreEffectToolRefusal("no security audit on that task");
    if (this.host.isPii(task)) throw new PreEffectToolRefusal("that task is private");
    const isOwner = by !== USER && task.owner === by && task.state === "in_progress";
    const reviewerRole = by !== USER && (this.d.roles?.[by] ?? []).includes("reviewer") && this.d.bus.isRostered(by);
    const writes = input.units !== undefined || input.findings !== undefined, verifies = input.verify !== undefined, settles = input.settle !== undefined;
    if (!writes && !verifies && !settles && input.show !== true) throw new PreEffectToolRefusal("give units and findings (the auditor), verify or settle (a reviewer other than the finder, or the person) or show: true");
    if (writes && !isOwner) throw new PreEffectToolRefusal("only the assigned auditor reports units and findings, while the audit task is in progress");
    if (verifies && !(reviewerRole || by === USER)) throw new PreEffectToolRefusal("only a reviewer-role peer or the person verifies a finding");
    if (settles && !(reviewerRole || by === USER)) throw new PreEffectToolRefusal("only a reviewer-role peer other than the finder, or the person, settles a verified finding; ask a reviewer or the person to settle it");
    if ((verifies || settles) && (task.state === "cancelled" || task.state === "backlog")) throw new PreEffectToolRefusal("the audit task is closed");
    if (!isOwner && !reviewerRole && by !== USER) throw new PreEffectToolRefusal("only the auditor, a reviewer-role peer or the person reads an audit report");
    const when = this.d.now?.() ?? Date.now();
    let units = audit.units, filed: { finding: ReviewFinding; foundBy: string; at: number }[] = [];
    const decisions: { finding: string; verdict: "verified" | "rejected" }[] = [];
    const settlements: { finding: string; disposition: "fixed" | "false_positive" }[] = [];
    if (input.units !== undefined) {
      try { units = applyUnitReports(audit.units, parseUnitReports(input.units, audit.units), by, when); }
      catch (error) { throw new PreEffectToolRefusal(error instanceof Error ? error.message : "invalid units"); }
    }
    if (input.findings !== undefined) {
      let parsed: ReviewFinding[];
      try { parsed = parseReviewFindings(input.findings, { person: false, maxNits: this.d.sdlc?.config().maxNits ?? DEFAULT_MAX_NITS, contract: "required" }); }
      catch (error) { throw new PreEffectToolRefusal(error instanceof Error ? error.message : "invalid findings"); }
      if (parsed.some(item => item.pass !== "security")) throw new PreEffectToolRefusal("an audit takes security findings only (pass: security)");
      if (parsed.some(item => item.anchor !== undefined)) throw new PreEffectToolRefusal("anchors belong to review verdicts; name the file in path");
      const text = JSON.stringify(parsed);
      if (!this.host.nameable(text) || this.host.screenOn() && (await this.host.screenCall(text)).label !== "clear") throw new PreEffectToolRefusal("finding text was not cleared for the audit ledger: it matches a private-data pattern or the PII screen did not clear it");
      filed = parsed.map(finding => ({ finding, foundBy: by, at: when }));
    }
    if (input.verify !== undefined) {
      if (!Array.isArray(input.verify) || !input.verify.length || input.verify.length > 32) throw new PreEffectToolRefusal("verify is a list of 1 to 32 {finding, verdict: verified|rejected}");
      const stored = this.d.board.auditFindings(audit.id);
      for (const item of input.verify as unknown[]) {
        const record = item && typeof item === "object" && !Array.isArray(item) ? item as Record<string, unknown> : undefined;
        if (!record || Object.keys(record).some(key => key !== "finding" && key !== "verdict") || typeof record.finding !== "string" || (record.verdict !== "verified" && record.verdict !== "rejected")) throw new PreEffectToolRefusal("each verify entry is {finding: <id>, verdict: verified|rejected}");
        const refusal = verificationRefusal(stored.find(row => row.finding.id === record.finding), by);
        if (refusal) throw new PreEffectToolRefusal(`${record.finding.slice(0, 80)}: ${refusal}`);
        decisions.push({ finding: record.finding, verdict: record.verdict });
      }
      if (new Set(decisions.map(d => d.finding)).size !== decisions.length) throw new PreEffectToolRefusal("a finding is decided once per call");
    }
    if (input.settle !== undefined) {
      if (!Array.isArray(input.settle) || !input.settle.length || input.settle.length > 32) throw new PreEffectToolRefusal("settle is a list of 1 to 32 {finding, disposition: fixed|false_positive}");
      const stored = this.d.board.auditFindings(audit.id);
      for (const item of input.settle as unknown[]) {
        const record = item && typeof item === "object" && !Array.isArray(item) ? item as Record<string, unknown> : undefined;
        if (!record || Object.keys(record).some(key => key !== "finding" && key !== "disposition") || typeof record.finding !== "string" || !(SETTLEMENTS as readonly unknown[]).includes(record.disposition)) throw new PreEffectToolRefusal("each settle entry is {finding: <id>, disposition: fixed|false_positive}");
        const refusal = settlementRefusal(stored.find(row => row.finding.id === record.finding), by);
        if (refusal) throw new PreEffectToolRefusal(`${record.finding.slice(0, 80)}: ${refusal}`);
        settlements.push({ finding: record.finding, disposition: record.disposition as "fixed" | "false_positive" });
      }
      if (new Set(settlements.map(item => item.finding)).size !== settlements.length) throw new PreEffectToolRefusal("a finding is settled once per call");
      // A finding verified in this same call is not settled in it: the verification is a separate reader's decision and its result is read before the settlement.
      if (settlements.some(item => decisions.some(decision => decision.finding === item.finding))) throw new PreEffectToolRefusal("verify a finding and settle it in separate calls");
    }
    check();
    const now = this.d.board.audit(audit.id), nowTask = this.d.board.get(task.id);
    if (!now || !nowTask || nowTask.owner !== task.owner || nowTask.state !== task.state || JSON.stringify(now.units) !== JSON.stringify(audit.units)) throw new PreEffectToolRefusal("the audit changed while the report was checked; read it again and retry");
    // One transaction: a unit report, its findings, the verifications and the settlements land together or not at all.
    const skipped = this.host.saveAuditApply(audit.id, { units: writes ? units : undefined, findings: filed, decisions, ...(settlements.length ? { settlements } : {}), by });
    if (skipped === undefined) throw new PreEffectToolRefusal("a finding was decided meanwhile; read the audit again and retry");
    try {
      const rejected = new Set(decisions.filter(row => row.verdict === "rejected").map(row => row.finding));
      const falsePositives = new Set(settlements.filter(row => row.disposition === "false_positive").map(row => row.finding));
      const savedAudit = this.d.board.audit(audit.id);
      if (savedAudit?.task === nowTask.id && savedAudit.taskCreated === nowTask.created) {
        const saved = this.d.board.auditFindings(audit.id).filter(row => rejected.has(row.finding.id) && row.rejectedBy === by
          || falsePositives.has(row.finding.id) && row.settledAs === "false_positive" && row.settledBy === by);
        this.host.recordConsideredAfter(nowTask, saved.map(row => row.finding), "audit", savedAudit.ref);
      }
    } catch { this.host.releaseNotice(`task #${task.id}: considered rejection ledger unavailable`); }
    const full = this.d.board.audit(audit.id)!;
    return { ...this.auditView(full, true), ...(skipped.length ? { notUpdated: skipped } : {}) };
  }
}
