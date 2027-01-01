// #1830 S7: the task patch write path of `Board` (`update`, `updateWithSpecAcceptance`, `specAcceptanceCandidates`), moved whole. `Board` builds one `BoardTaskUpdate` with the shared `BoardStore` and
// an explicit host (the callbacks the moved bodies reach), and keeps a one-line delegating member for each public method so call
// sites and signatures are unchanged. Writes still go through the store's `atomic`/`taskWrite`, so `Board` remains the only board writer.
import { requirePersonOwnerDecision } from "./tasks-cancel.ts";
import { reviewHistory, type ReviewControl } from "./review-stop.ts";
import { specReportHistory } from "./spec-report-history.ts";
import { instructedExecution, instructedHistory } from "./instructed-exact.ts";
import { reviewCommentIds, type ReviewCommentRecord } from "./review-comments.ts";
import { HOST_CODE_SYMBOLS, parseTaskCodeSymbols } from "./task-code-symbols.ts";
import { consumeDeparture } from "./plan-departure.ts";
import { planFingerprint } from "./plan-conformance.ts";
import { planningPatch } from "./planning.ts";
import { settlementOf } from "./risk-tier.ts";
import { HUB, type PeerId } from "./envelope.ts";
import type { ReviewCheckoutEvidence } from "./review-checkout.ts";
import { parseReviewFindings, type ReviewFindingSet } from "./review-findings.ts";
import { storedSecurityPass, type SecurityPassRecord } from "./security-pass.ts";
import { parseDeliverableRecords, type DeliverableRecord } from "./deliverables.ts";
import { countsAsAccepted, validDeclineRecord } from "./decline.ts";
import { HOST_AREV_CARRIED, HOST_MERGE_ADOPTION, HOST_SPEC_ACCEPTANCE_CARRY, MOVES, SPEC_ACCEPTANCE_FIELD_BYTES, SPEC_ACCEPTANCE_SOURCE_LIMIT, SPEC_ACCEPTANCE_TOTAL_BYTES, TASK_MOVE_REASONS, criterionIdList, parse, plannerMetadata, plannerValue, reviewerHistory, taskHasStarted, taskHasWorkEvidence } from "./board-types.ts";
import type { HistoryEntry, ReviewerHistory, SpecAcceptanceCandidate, SpecAcceptanceCommit, Task } from "./board-types.ts";
import type { BoardStore } from "./board-types.ts";
import type { Board } from "./board.ts";

/** What the moved methods call back into `Board` for: each member is the `Board` member of that name, unchanged. */
type BoardTaskUpdateHost = Pick<Board, "get" | "update" | "acceptedDepartures" | "reviewCommentResolution" | "reviewComments" | "trackPlanRevisions">;

export class BoardTaskUpdate {
  constructor(private readonly store: BoardStore, private readonly host: BoardTaskUpdateHost) {}

  /** A bounded, read-only source projection. Unknown/capped results never authorize carry. */
  specAcceptanceCandidates(destination: number): { rows: SpecAcceptanceCandidate[]; complete: boolean } {
    const unavailable = { rows: [], complete: false };
    if (!Number.isSafeInteger(destination) || destination <= 0) return unavailable;
    const object = (column: string) => `CASE WHEN length(CAST(${column} AS BLOB)) <= ${SPEC_ACCEPTANCE_FIELD_BYTES} THEN CASE WHEN json_valid(${column}) THEN json_type(${column})='object' ELSE 0 END ELSE 0 END`;
    const cancel = object("cancelled"), receipt = object("sdlc");
    try {
      const found = this.store.db.query(`WITH candidates AS (
        SELECT id,created,
          CASE WHEN length(CAST(refs AS BLOB)) <= ${SPEC_ACCEPTANCE_FIELD_BYTES} THEN refs END AS refs,
          CASE WHEN length(CAST(signals AS BLOB)) <= ${SPEC_ACCEPTANCE_FIELD_BYTES} THEN signals END AS signals,
          CASE WHEN ${cancel} THEN json_extract(cancelled,'$.supersededBy') END AS superseded_by,
          CASE WHEN ${cancel} THEN json_extract(cancelled,'$.flowRevision') END AS cancellation_revision,
          CASE WHEN ${cancel} THEN json_extract(cancelled,'$.withheld') END AS withheld,
          CASE WHEN sdlc IS NULL THEN 1 WHEN ${receipt} THEN 1 ELSE 0 END AS receipt_valid,
          CASE WHEN ${receipt} THEN json_extract(sdlc,'$.repo') END AS repo,
          CASE WHEN ${receipt} THEN json_extract(sdlc,'$.issue') END AS issue,
          CASE WHEN ${receipt} THEN CAST(json_extract(sdlc,'$.acceptance') AS TEXT) END AS acceptance
        FROM tasks WHERE state='cancelled' AND id < ? AND
          CASE WHEN ${cancel} THEN json_extract(cancelled,'$.supersededBy') IN (?,?,?) ELSE 0 END
        ORDER BY id DESC LIMIT ?
      ), projections AS (
        SELECT id,json_object('id',id,'created',created,'refs',refs,'signals',signals,'superseded_by',superseded_by,
          'cancellation_revision',cancellation_revision,'withheld',withheld,'repo',repo,'issue',issue,'acceptance',acceptance) AS payload,
          receipt_valid AND refs IS NOT NULL AND signals IS NOT NULL AS valid FROM candidates
      ), budget AS (
        SELECT COUNT(*) <= ${SPEC_ACCEPTANCE_SOURCE_LIMIT} AND MIN(valid)
          AND SUM(length(CAST(payload AS BLOB))) <= ${SPEC_ACCEPTANCE_TOTAL_BYTES} AS complete FROM projections
      ) SELECT budget.complete, CASE WHEN budget.complete THEN projections.payload END AS payload FROM projections,budget ORDER BY projections.id DESC`)
        .all(destination, `task #${destination}`, `#${destination}`, String(destination), SPEC_ACCEPTANCE_SOURCE_LIMIT + 1) as { complete: number; payload: string | null }[];
      if (found.some(row => row.complete !== 1 || row.payload === null)) return unavailable;
      const rows: SpecAcceptanceCandidate[] = [];
      for (const projected of found) {
        const row = JSON.parse(projected.payload!) as Record<string, unknown>;
        if (typeof row.refs !== "string" || typeof row.signals !== "string") return unavailable;
        const refs = JSON.parse(row.refs), signals = JSON.parse(row.signals);
        if (!refs || typeof refs !== "object" || Array.isArray(refs) || refs.repo !== undefined && typeof refs.repo !== "string"
          || refs.paths !== undefined && (!Array.isArray(refs.paths) || refs.paths.some((value: unknown) => typeof value !== "string"))
          || !Array.isArray(signals) || signals.some((value: unknown) => typeof value !== "string")
          || !Number.isSafeInteger(row.id) || typeof row.created !== "number" || !Number.isFinite(row.created)
          || typeof row.superseded_by !== "string" || !Number.isSafeInteger(row.cancellation_revision) || Number(row.cancellation_revision) <= 0
          || ![null, 0, 1].includes(row.withheld as null | number)) return unavailable;
        const acceptance = row.acceptance == null ? undefined : JSON.parse(String(row.acceptance));
        rows.push({ id: row.id as number, created: row.created, state: "cancelled", refs, signals,
          supersededBy: row.superseded_by, cancellationRevision: row.cancellation_revision as number, withheld: row.withheld === 1,
          repo: row.repo, issue: row.issue, acceptance });
      }
      return { rows, complete: true };
    } catch { return unavailable; }
  }

  /** Consent and the admitted outer event publish together, including observer/status-generation rollback. */
  updateWithSpecAcceptance(carry: SpecAcceptanceCommit, authority: typeof HOST_SPEC_ACCEPTANCE_CARRY, ...args: Parameters<Board["update"]>): Task {
    const [id, by, event, patch, note, extra, revision, codeSymbolsAuthority, adoptionAuthority] = args;
    if (authority !== HOST_SPEC_ACCEPTANCE_CARRY || revision === undefined
      || !["accepted", "lifecycle", "done", "done (checking)", "integration requested", "integration unresolved", "integrated"].includes(event)) throw new Error("spec carry requires host admission authority; inspect the current task and invoke the action through Tasks");
    return this.store.atomic(() => {
      const task = this.host.get(id), acceptance = carry.acceptance, receipt = patch.sdlc ?? task?.sdlc;
      if (!task || task.sdlc?.acceptance || !Number.isSafeInteger(carry.source) || carry.source >= id || carry.source <= 0
        || !Number.isSafeInteger(carry.cancellationRevision) || carry.cancellationRevision <= 0
        || !receipt || receipt.repo !== acceptance.repo || receipt.issue !== acceptance.issue
        || task.sdlc?.repo !== acceptance.repo || task.sdlc.issue !== acceptance.issue) throw new Error("spec carry identity changed before publication; inspect the current task and held deliveries before repeating this action");
      const carried = this.host.update(id, HUB, "spec acceptance carried", { sdlc: { ...task.sdlc, acceptance } },
        `from task #${carry.source}; original person acceptance at ${acceptance.acceptedAt}; cancellation revision ${carry.cancellationRevision}`, {}, revision);
      return this.host.update(id, by, event, { ...patch, sdlc: { ...receipt, acceptance } }, note, extra, carried.history.length, codeSymbolsAuthority, adoptionAuthority);
    });
  }

  /** The only way a task changes. Validates the move, records who did what, returns the new row. */
  /** A `plan` in the patch replaces the old one whole: a new plan is the owner's current intent, not an addition. */
  update(id: number, by: PeerId, event: string, patch: Partial<Pick<Task, "state" | "owner" | "planner" | "reviewer" | "reserved" | "refs" | "plan" | "rejections" | "signals" | "sdlc" | "role" | "cancelled" | "codeSymbols">>, note?: string, extra: Pick<HistoryEntry, "hold" | "personStep" | "personStepSubject" | "invocation" | "plannerReason" | "planAuthor" | "selfReview" | "profile" | "sweep" | "wait" | "reason" | "from" | "capacity" | "decline" | "conductorManual" | "withheld" | "noWrites" | "reviewCost" | "requestHead" | "reviewContext" | "reviewScope" | "evidenceOnly" | "reviewedHead" | "reviewFindings" | "checkout" | "unmetCriteria" | "deliverables" | "checkKey" | "missingKeys" | "claim" | "planObservation" | "planDeparture" | "planDepartureInvalidated" | "specReport" | "specRefBinding" | "resolvedReviewComments" | "securityPass" | "arevCarried" | keyof ReviewerHistory> = {}, expectedFlowRevision?: number, codeSymbolsAuthority?: typeof HOST_CODE_SYMBOLS, adoptionAuthority?: typeof HOST_MERGE_ADOPTION, control?: ReviewControl, arevCarriedAuthority?: typeof HOST_AREV_CARRIED): Task {
    const instruction = instructedExecution.getStore();
    if (instruction?.active && instruction.taskId === id) instruction.current();
    if (extra.resolvedReviewComments?.length && !this.store.db.inTransaction) return this.store.atomic(() => this.host.update(id, by, event, patch, note, extra, expectedFlowRevision, codeSymbolsAuthority, adoptionAuthority, control));
    const task = this.host.get(id);
    if (!task) throw new Error(`no task #${id}`);
    if (expectedFlowRevision !== undefined && (!Number.isSafeInteger(expectedFlowRevision) || expectedFlowRevision < 0 || task.history.length !== expectedFlowRevision)) throw new Error("task flow revision changed");
    // Tasks validates the exact assignment operands before entering the instructed write.
    const op = instruction?.taskOperation;
    const directed = instruction?.active && instruction.peer === by && op?.taskId === id
      && (op.op === "escalate" || ((op.op === "assign" || op.op === "unassign") && op.role === "owner"));
    if (!directed) requirePersonOwnerDecision(task, by, patch);
    const controlHistory = reviewHistory(task, by, event, patch, expectedFlowRevision, control, extra);
    const adoption = event === "merged outside the hub" && adoptionAuthority === HOST_MERGE_ADOPTION && expectedFlowRevision !== undefined
      && ["in_progress", "in_review", "changes_requested"].includes(task.state) && !task.draft
      && !task.signals.includes("pii") && !task.signals.includes("pii_path") && patch.state === "approved"
      && Object.keys(patch).every(key => ["state", "rejections", "sdlc"].includes(key));
    if (event === "merged outside the hub" && !adoption) throw new Error(`task #${id} in state ${task.state}: merge adoption requires a host-only eligible transition and current flow revision; retry through Tasks.adoptMerge`);
    const untouchedReturn = event === "backlog returned untouched" && patch.state === "backlog" && patch.owner === null && patch.reviewer === null
      && ["proposed", "in_progress"].includes(task.state) && expectedFlowRevision !== undefined && !!note?.trim() && !taskHasWorkEvidence(task);
    const returnPlanning: HistoryEntry["planning"] = untouchedReturn && Object.hasOwn(patch, "reserved")
      ? { revision: (task.planningRevision ?? 0) + 1, fields: ["reserved"], previous: { reserved: task.reserved ?? null } } : undefined;
    if (returnPlanning) patch = { ...patch, reserved: planningPatch({ reserved: patch.reserved }).reserved };
    // A new delivered head with a configured check is owner work again until that check finishes.
    const reviewCheck = task.sdlc?.merge?.state !== "merged" && event === "done (checking)" && ["in_review", "approved"].includes(task.state) && patch.state === "in_progress"
      && expectedFlowRevision !== undefined && (by === task.owner || by === "user") && patch.owner === undefined && (patch.reviewer === undefined || task.state === "approved" && !task.reviewer && patch.reviewer === "user")
      && typeof patch.refs?.commit === "string" && /^[a-f0-9]{40}$/.test(patch.refs.commit)
      && patch.refs.commit !== (task.refs.commit ?? task.sdlc?.head ?? task.sdlc?.localHead);
    const approvalReopen = task.state === "approved" && task.sdlc?.merge?.state !== "merged" && expectedFlowRevision !== undefined
      && patch.owner === undefined && (
        event === "done" && patch.state === "in_review" && (by === task.owner || by === "user")
          && typeof patch.refs?.commit === "string" && /^[a-f0-9]{40}$/.test(patch.refs.commit)
          && patch.refs.commit !== (task.refs.commit ?? task.sdlc?.head ?? task.sdlc?.localHead)
        || event === "changes_requested" && patch.state === "changes_requested" && (by === task.reviewer || by === "user"));
    if (extra.reviewedHead !== undefined && (!/^[a-f0-9]{40}$/.test(extra.reviewedHead) || !["approved", "changes_requested"].includes(event))) throw new Error("invalid verdict head");
    if (extra.decline !== undefined && (event !== "declined" || !validDeclineRecord(extra.decline))) throw new Error("invalid decline record");
    if (task.draft && patch.state && patch.state !== "backlog" && patch.state !== "cancelled") throw new Error(`task #${id} is an intake draft; the person approves it first`);
    if (patch.state && patch.state !== task.state && !MOVES[task.state].includes(patch.state) && !untouchedReturn && !reviewCheck && !approvalReopen && !adoption) {
      throw new Error(`task #${id} is ${task.state}: cannot move to ${patch.state}`);
    }
    const planner = Object.hasOwn(patch, "planner") ? plannerValue(patch.planner) : task.planner ?? null;
    const plannerHistory = Object.hasOwn(patch, "planner") || extra.plannerReason !== undefined ? plannerMetadata(planner, extra.plannerReason) : {};
    const authorHistory = Object.hasOwn(extra, "planAuthor") ? { planAuthor: plannerValue(extra.planAuthor) } : {};
    if (extra.selfReview !== undefined && extra.selfReview !== true) throw new Error("invalid self-review metadata");
    if (extra.personStep !== undefined && (extra.personStep.instructed !== true || by === "user" || by === HUB || !(event === "spec accepted" || event === "plan reviewed" || event === "plan departure accepted" || event === "lifecycle" || event === "planned"))) throw new Error("invalid instructed person-step metadata");
    if (extra.personStepSubject !== undefined) {
      const { id, kind } = extra.personStepSubject;
      if (!["spec-accept", "departure-accept", "plan-review", "record", "release", "merge"].includes(kind)
        || typeof id !== "string" || !id || Buffer.byteLength(id) > 512 || /[\p{Cc}]/u.test(id)) throw new Error("invalid person-step subject");
    }
    const specMetadata = extra.specReport !== undefined || extra.specRefBinding !== undefined
      ? specReportHistory(extra.specReport, extra.specRefBinding, event, task) : {};
    if (extra.conductorManual !== undefined && (extra.conductorManual !== true || by === "user" || by === "hub" || extra.reason !== "manual"
      || !["assigned", "reassigned", "reserved", "unassigned", "reviewer changed"].includes(event))) throw new Error("invalid conductor manual metadata");
    if (extra.invocation && (by !== HUB || event !== "invocation")) throw new Error("invocation audit is host-only");
    const carried = extra.arevCarried;
    if (event === "review carried" || carried !== undefined) {
      if (arevCarriedAuthority !== HOST_AREV_CARRIED || by !== "arev" || event !== "review carried" || carried === undefined
        || task.state !== "in_review" || patch.state !== undefined || expectedFlowRevision !== task.history.length
        || !/^[a-f0-9]{64}$/.test(carried.record) || !/^[a-f0-9]{40}$/.test(carried.head)
        || !Array.isArray(carried.ids) || carried.ids.length === 0 || carried.ids.length > 32
        || carried.ids.some(id => typeof id !== "string" || !/^[A-Za-z0-9:._-]{1,120}$/.test(id))
        || new Set(carried.ids).size !== carried.ids.length || [...carried.ids].sort().some((id, i) => id !== carried.ids[i])) {
        throw new Error("invalid host AREV carried review");
      }
    }
    const next = { ...task, ...patch, planner, refs: { ...task.refs, ...patch.refs } };
    const headOf = (row: Task) => row.refs.commit ?? row.sdlc?.head ?? row.sdlc?.localHead;
    const privateSymbols = next.signals.includes("pii") || next.signals.includes("pii_path");
    if (Object.hasOwn(patch, "codeSymbols")) {
      if (codeSymbolsAuthority !== HOST_CODE_SYMBOLS) throw new Error("code symbols require host authority");
      const observation = patch.codeSymbols === undefined ? undefined : parseTaskCodeSymbols(patch.codeSymbols);
      if (patch.codeSymbols !== undefined && !observation) throw new Error("invalid task code symbols");
      if (observation && (privateSymbols || observation.head !== headOf(next))) throw new Error("code symbol head or privacy differs from task");
      next.codeSymbols = observation;
    } else if (privateSymbols || headOf(task) !== headOf(next) || task.refs.repo !== next.refs.repo || JSON.stringify(task.refs.paths) !== JSON.stringify(next.refs.paths) || task.sdlc?.repo !== next.sdlc?.repo) {
      next.codeSymbols = undefined;
    }
    if (next.state === "backlog" && (next.owner || next.reviewer)) throw new Error(`task #${id}: backlog cannot have an owner or reviewer`);
    if (!untouchedReturn) {
      if (patch.state === "backlog" && task.owner) throw new Error(`task #${id}: owned work cannot return to backlog`);
    }
    if (patch.state === "backlog" && taskHasStarted(task) && !untouchedReturn) throw new Error(`task #${id}: started work cannot return to backlog`);
    const requestedReviewComments = extra.resolvedReviewComments === undefined ? undefined : reviewCommentIds(extra.resolvedReviewComments);
    if (requestedReviewComments?.length && (!["done", "done (checking)"].includes(event) || by !== task.owner || expectedFlowRevision === undefined)) throw new Error("comment resolution requires an admitted owner completion; use hub_task_done with sent comment ids");
    const resolvedReviewComments = requestedReviewComments?.length ? this.host.reviewCommentResolution(task, requestedReviewComments) : undefined;
    const reviewMetadata = reviewerHistory(extra);
    let reviewFindings: ReviewFindingSet | undefined;
    if (extra.reviewFindings !== undefined && (!["approved", "changes_requested"].includes(event) || patch.state !== event))
      throw new Error("finding metadata requires a saved review verdict");
    let submitted = extra.reviewFindings;
    // reviewHistory verified the host capability and current filing. Derive the item from
    // this head's board history, never from peer-supplied verdict metadata.
    if (controlHistory.reportedAcceptance && control && "acceptance" in control) {
      const { id, head, reason } = control.acceptance;
      const prior = task.history.findLast(entry => entry.reviewFindings?.items.some(item => item.id === id));
      const item = prior?.reviewFindings?.items.find(item => item.id === id);
      if (!item || prior?.reviewFindings?.head !== head || item.disposition !== "open")
        throw new Error("The board finding changed. Read the latest review before retrying.");
      if (prior.withheld) extra = { ...extra, withheld: true };
      submitted = { head, items: [{ ...item, disposition: "accepted", rationale: reason }] };
    }
    if (submitted !== undefined) {
      const head = submitted.head;
      if (head !== undefined && !/^[a-f0-9]{40}$/.test(head)) throw new Error("finding metadata requires a full reviewed head");
      reviewFindings = { ...(head ? { head } : {}), items: parseReviewFindings(submitted.items, { person: by === "user" || !!controlHistory.reportedAcceptance, maxNits: 64, contract: "stored" }) };
    }
    let deliverables: DeliverableRecord[] | undefined;
    if (extra.deliverables !== undefined) {
      if (!["done", "done (checking)", "lifecycle", "approved"].includes(event)) throw new Error("deliverable records require a done, a lifecycle record or an approval");
      deliverables = parseDeliverableRecords(extra.deliverables);
    }
    let securityPass: SecurityPassRecord | undefined;
    if (extra.securityPass !== undefined) {
      if (!["approved", "changes_requested"].includes(event) || patch.state !== event) throw new Error("a security pass requires a saved review verdict");
      securityPass = storedSecurityPass(extra.securityPass);
    }
    let unmetCriteria: string[] | undefined;
    if (extra.unmetCriteria !== undefined) {
      if (!["approved", "changes_requested"].includes(event) || patch.state !== event) throw new Error("unmet criteria require a saved review verdict");
      unmetCriteria = criterionIdList(extra.unmetCriteria);
    }
    // #1646: what the checkout the reviewer read held, bounded like the brief it was read for. A malformed record is refused, never
    // quietly dropped: evidence that reads as absent would be indistinguishable from a checkout nobody read.
    let checkout: ReviewCheckoutEvidence | undefined;
    if (extra.checkout !== undefined) {
      if (!["approved", "changes_requested"].includes(event) || patch.state !== event) throw new Error("checkout evidence requires a saved review verdict");
      const { source, head, differing, untracked } = extra.checkout as Partial<Record<keyof ReviewCheckoutEvidence, unknown>>;
      const paths = (value: unknown): string[] | undefined => Array.isArray(value) && value.length <= 500
        && value.every(path => typeof path === "string" && path.length > 0 && path.length <= 1024 && !/[\p{Cc}]/u.test(path)) ? value : undefined;
      const differingPaths = paths(differing), untrackedPaths = paths(untracked);
      if (source !== "peer-cwd" && source !== "project-root") throw new Error("invalid checkout evidence source");
      if (differingPaths === undefined || untrackedPaths === undefined) throw new Error("invalid checkout evidence paths");
      if (head !== null && !(typeof head === "string" && /^[a-f0-9]{40}$/.test(head))) throw new Error("invalid checkout head");
      checkout = { source, head, differing: differingPaths, untracked: untrackedPaths };
    }
    if (extra.planDeparture && (event !== "plan departure accepted" || (by !== "user" && !consumeDeparture(task, by, extra.planDeparture)))) throw new Error("plan departure acceptance is person-only");
    const trackPlan = this.host.trackPlanRevisions?.() === true, hasDeparture = task.history.some(h => h.planDeparture);
    const fingerprint = patch.plan && (trackPlan || hasDeparture) ? planFingerprint(next.plan ?? {}) : undefined;
    const planChanged = fingerprint !== undefined && fingerprint !== planFingerprint(task.plan ?? {});
    const planRevision = trackPlan && planChanged ? { revision: (task.history.findLast(h => h.planRevision)?.planRevision?.revision ?? 0) + 1, fingerprint: fingerprint! } : undefined;
    // Disabling reporting must not let plan or repository refs edits/reverts resurrect prior consent.
    const repositoryRefsChanged = patch.refs !== undefined && JSON.stringify([task.refs.repo, task.refs.paths]) !== JSON.stringify([next.refs.repo, next.refs.paths]);
    const departureInvalidated = extra.planDepartureInvalidated === true || hasDeparture && (planChanged || repositoryRefsChanged);
    // Older verdict rows kept their bound head only on the receipt. Preserve it atomically before reopening drops that receipt.
    const priorApproval = task.history.findLastIndex(entry => entry.event === "approved");
    const priorHead = task.sdlc?.reviewedHead;
    const backfill = (approvalReopen || reviewCheck && task.state === "approved") && priorApproval >= 0
      && priorHead !== undefined && /^[a-f0-9]{40}$/.test(priorHead);
    const previousHistory = backfill ? task.history.map((entry, index) => index === priorApproval && !entry.reviewedHead
      ? { ...entry, reviewedHead: entry.reviewFindings?.head ?? priorHead } : entry) : task.history;
    const hold = by === HUB && event === "ready held" && extra.hold
      && ["spec-unrecorded", "spec-unaccepted", "plan-unreviewed"].includes(extra.hold.code) ? { code: extra.hold.code } : undefined;
    const history: HistoryEntry[] = [...previousHistory, { at: Date.now(), by, event, ...(hold ? { hold } : {}), ...controlHistory, ...instructedHistory(by, "task", id), ...(event === "done" && next.state === "approved" ? { approvedOnDone: true as const } : {}), ...(extra.personStep ? { personStep: { instructed: true as const } } : {}), ...(extra.personStepSubject ? { personStepSubject: { kind: extra.personStepSubject.kind, id: extra.personStepSubject.id } } : {}), ...(resolvedReviewComments?.length ? { resolvedReviewComments } : {}), ...(returnPlanning ? { planning: returnPlanning } : {}), ...(extra.invocation ? { invocation: extra.invocation } : {}), ...plannerHistory, ...authorHistory, ...(extra.selfReview === true ? { selfReview: true as const } : {}), ...(planRevision ? { planRevision } : {}), ...(extra.planObservation ? { planObservation: extra.planObservation } : {}), ...(extra.planDeparture ? { planDeparture: extra.planDeparture } : {}), ...(departureInvalidated ? { planDepartureInvalidated: true as const } : {}), ...reviewMetadata, ...specMetadata, ...(note ? { note } : {}), ...(patch.cancelled ? { cancellationRevision: task.history.length } : {}), ...(patch.cancelled?.supersededBy ? { supersededBy: patch.cancelled.supersededBy } : {}), ...("owner" in patch ? { owner: next.owner } : {}), ...(extra.profile ? { profile: extra.profile } : {}), ...(extra.sweep ? { sweep: extra.sweep } : {}), ...(event === "wait recorded" && extra.wait && Number.isSafeInteger(extra.wait.until) && extra.wait.until > 0 ? { wait: { until: extra.wait.until, owner: extra.wait.owner } } : {}), ...(extra.reason && TASK_MOVE_REASONS.includes(extra.reason) ? { reason: extra.reason } : {}), ...(extra.from ? { from: extra.from } : {}), ...(extra.capacity === true ? { capacity: true as const } : {}), ...(event === "declined" && extra.decline ? { decline: { ...extra.decline } } : {}), ...(extra.conductorManual === true ? { conductorManual: true as const } : {}), ...(extra.withheld && (note || reviewFindings) ? { withheld: true as const } : {}), ...(reviewFindings ? { reviewFindings } : {}), ...(extra.reviewedHead ? { reviewedHead: extra.reviewedHead } : {}), ...(checkout ? { checkout } : {}), ...(unmetCriteria?.length ? { unmetCriteria } : {}), ...(securityPass ? { securityPass } : {}), ...(deliverables ? { deliverables } : {}), ...(extra.reviewContext === "fresh" || extra.reviewContext === "continuing" ? { reviewContext: extra.reviewContext } : {}), ...(extra.reviewScope === "code" ? { reviewScope: "code" as const } : {}), ...(extra.evidenceOnly === true && event === "changes_requested" ? { evidenceOnly: true as const } : {}), ...(extra.reviewCost ? { reviewCost: extra.reviewCost } : {}), ...(["done", "check run passed", "check run failed"].includes(event) && extra.requestHead && /^[a-f0-9]{40}$/.test(extra.requestHead) ? { requestHead: extra.requestHead } : {}), ...(event === "done" && extra.noWrites === true ? { noWrites: true as const } : {}), ...(["check passed", "check failed", "check run passed", "check run failed"].includes(event) && typeof extra.checkKey === "string" && /^[a-z][a-z0-9_]{0,47}$/.test(extra.checkKey) ? { checkKey: extra.checkKey } : {}), ...(["check passed", "check failed"].includes(event) && Number.isSafeInteger(extra.missingKeys) && extra.missingKeys! >= 0 && extra.missingKeys! <= 100_000 ? { missingKeys: extra.missingKeys } : {}), ...(event === "claim verdict" && extra.claim ? { claim: extra.claim } : {}) }];
    if (carried) Object.assign(history[history.length - 1]!, { arevCarried: carried });
    const settledFor = settlementOf(event, next, extra.reviewedHead);
    if (settledFor) history[history.length - 1]!.settledFor = settledFor;
    this.store.taskWrite(() => {
      if (resolvedReviewComments?.length) for (const record of this.host.reviewComments(task.id, task.created)) {
        if (!resolvedReviewComments.includes(record.thread.id) || record.lifecycle !== "sent") continue;
        const resolved: ReviewCommentRecord = { ...record, lifecycle: "resolved", revision: record.revision + 1 };
        this.store.db.query("UPDATE review_comments SET body=?,lifecycle=?,revision=? WHERE task_id=? AND task_created=? AND id=?").run(JSON.stringify(resolved), resolved.lifecycle, resolved.revision, task.id, task.created, record.thread.id);
      }
      // Advance only on the departure of accepted work. Idle signals, offers and moves within the accepted set do not count.
      if (task.owner && countsAsAccepted(task, task.owner) && !countsAsAccepted(next, task.owner)) {
        this.store.db.query("INSERT INTO accepted_departures (peer, generation) VALUES (?,1) ON CONFLICT(peer) DO UPDATE SET generation=generation+1").run(task.owner);
      }
      const declined = history.at(-1)?.decline;
      if (declined?.class === "capacity" && !declined.accepted.length) {
        declined.departures = this.host.acceptedDepartures(extra.from ?? by);
      }
      const result = this.store.db.query("UPDATE tasks SET state = ?, owner = ?, reviewer = ?, reserved = ?, refs = ?, plan = ?, rejections = ?, signals = ?, history = ?, sdlc = ?, task_role = ?, cancelled = ?, updated = ?, planner = ?, planning_revision = ? WHERE id = ?")
        .run(next.state, next.owner, next.reviewer, next.reserved ?? null, JSON.stringify(next.refs), JSON.stringify(next.plan ?? {}), next.rejections, JSON.stringify(next.signals), JSON.stringify(history), next.sdlc ? JSON.stringify(next.sdlc) : null, next.role ?? null, next.cancelled ? JSON.stringify(next.cancelled) : null, Date.now(), planner, returnPlanning?.revision ?? task.planningRevision ?? 0, id);
      if (result.changes) {
        if (next.codeSymbols) this.store.db.query("INSERT INTO task_code_symbols(task,payload) VALUES(?,?) ON CONFLICT(task) DO UPDATE SET payload=excluded.payload").run(id, JSON.stringify(next.codeSymbols));
        else this.store.db.query("DELETE FROM task_code_symbols WHERE task=?").run(id);
      }
      return result;
    });
    const updated = this.host.get(id)!;
    this.store.changed(updated, history.at(-1)!, task);
    return updated;
  }
}
