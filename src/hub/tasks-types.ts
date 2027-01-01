// The type and interface declarations of the task flow (#1830 S4e-1): moved unchanged out of tasks.ts, which re-exports every name it exported before.
import type { TriageAdec } from "./adec-triage.ts";
import type { TaskModelAsk } from "./adec-task-model.ts";
import type { RoadmapConfig } from "./roadmap.ts";
import type { GuidanceProbeStore } from "./guidance-probe-store.ts";
import type { ProbeStoredState, ProbeSlot, GuidanceProbeFakePorts, ProbeWorkerFramePreparer } from "./guidance-probes.ts";
import type { JournalDelivery } from "./delivery-journal.ts";
import type { EvidenceReceipt, EvidenceLinkV1 } from "./research-evidence.ts";
import type { ReviewMaterialBatch } from "./review-material.ts";
import type { EvidenceSourceRead } from "./source-read.ts";
import type { SourceMeta } from "./sources.ts";
import type { ContextAdmission } from "./context-window.ts";
import type { queueBackpressure, QueueBackpressurePolicy } from "./queue-backpressure.ts";
import type { GeneratedNoteProof } from "../memory/record-provenance.ts";
import type { MemorySymbolNodes } from "./memory-symbols.ts";
import type { types } from "node:util";
import type { ResearchCampaignStatus } from "./research-campaign.ts";
import type { ResearchUnitBinding, TaskRefs } from "./board.ts";
import type { ReviewBudgetSnapshot, ReviewGate, ReviewUnknownQuota } from "./review-budget.ts";
import type { AuditSummary, PublicAuditFinding } from "./security-audit.ts";
import type { AuditSource } from "./audit-source.ts";
import type { InstancesConfig } from "./instances.ts";
import type { ReviewScope } from "./review-scope.ts";
import type { ReleaseReportPolicy } from "./sdlc-release.ts";
import type { RoleCatalog } from "./roles.ts";
import type { MemoryScreen } from "./read-tools.ts";
import type { profileData, ProfileName, ProjectProfile } from "./profiles.ts";
import type { publicDeliverables, DeliverableStatus } from "./deliverables.ts";
import type { relative } from "node:path";
import type { Briefs, NativeItem } from "../memory/brief.ts";
import type { MemoryClient } from "../memory/client.ts";
import type { CandidateStore, MemoryStore } from "@staix/agent-mem";
import type { TaskStall, Board, Task, TaskClass, SpecAck, SpecTaskReport } from "./board.ts";
import type { SpecExposure } from "./specs-task.ts";
import type { Bus } from "./bus.ts";
import type { PeerId } from "./envelope.ts";
import type { PiiVerdict, ScreenRecord } from "./inference.ts";
import type { PeerCapabilities, Routing, SplitPrediction } from "./routing.ts";
import type { ExecutionBudget } from "./execution-budget.ts";
import type { TaskWorktreePort } from "./task-worktree.ts";
import type { BriefFile, ReviewBrief } from "./review-brief.ts";
import type { HubReviewRecord, LedgerOutcome } from "./review-ledger.ts";
import type { SpecsConfig } from "./specs-config.ts";
import type { SpecsCheckReport, SpecsCoverReport } from "./specs.ts";
import type { ProjectAdapterCatalog } from "../adapters/registry.ts";
import type { TaskSweepConfig } from "./task-sweep.ts";
import type { SdlcConfig, SdlcGh } from "./sdlc.ts";

export type TaskAssignmentRole = "owner" | "reviewer" | "planner";

export type EvidenceReadOrigins = { state: "known"; group: string; groups: number } | { state: "unknown" };

export type EvidenceReadResult = EvidenceReceipt & ({ status: "private" | "stale" | "unavailable" | "withdrawn" }
  | { status: "resolved"; link: EvidenceLinkV1; excerpt: string; excerptSha256: string; locator: EvidenceLinkV1["locator"]; origins: EvidenceReadOrigins });

/** What `hub_remember` carries (#802: one shape for `remember` and `rememberOutcome`). */
export interface RememberInput { text?: string; title?: string; kind?: string; task?: unknown; horizon?: unknown; scope?: unknown; approach?: unknown; symptom?: unknown; cause?: unknown; evidence?: unknown; retry_when?: unknown }

export interface ReleaseWindow { at: number; host: boolean; quota: boolean; idle: boolean; reasons: string[]; current?: () => boolean; close?: () => Promise<void>; }

/** #1403 A4: the audit as a caller reads it. `withheld` counts open important findings whose text the view leaves out. */
export interface AuditView extends AuditSummary {
  units: { unit: string; state: string; prior?: { audit: number; head: string }; reason?: string }[];
  items: PublicAuditFinding[];
  withheld?: number;
  /** Findings in this report that were already verified or rejected, so the hub left them as decided. */
  notUpdated?: string[];
}

export interface TasksDeps {
  /** #1973: false when this peer's model route has no fresh success for the task (the check starts a probe); true or absent otherwise. Writes nothing. */
  ownerRouteReady?: (task: Pick<Task, "class">, peer: PeerId) => boolean;
  /** #1647 AC4: the hub's own token increments per task (a task id to its count, null when unknown), for the metrics grouped by reason. Read-only; absent means no reading. */
  taskTokens?: () => Readonly<Record<number, number | null>>;
  /** Timing-only owner question evidence for the idle-owner ladder. */
  ownerQuestionWait?: (task: number, peer: PeerId) => { open: boolean; settled?: number } | undefined;
  /** Private probe ledger and host-selected runner. Wire input selects only an already registered content ID. */
  guidanceProbes?: {
    store: GuidanceProbeStore;
    fakePorts?: GuidanceProbeFakePorts;
    live?: { id: string; adapter: Pick<import("../local/probe-types.ts").ProbeLocalAdapter, "ports" | "prepareWorkerFrame"> };
    prepareWorkerFrame?: ProbeWorkerFramePreparer;
    prepareEditorFrame?: (state: ProbeStoredState, slot: ProbeSlot) => string | Promise<string>;
    session?: (by: PeerId) => { generation: string | number; nativeSession: string | null; requestConnectionId: string; current: () => void } | undefined;
    timer?: { set(callback: () => void, ms: number): unknown; clear(handle: unknown): void };
  };
  adapterCatalog?: ProjectAdapterCatalog;
  /** Host-bound evidence only; absent/expired observations never admit a release cut. */
  releaseWindow?: () => Promise<ReleaseWindow>;
  /** Effective per-peer planner capacity, taken from the existing settings loader. */
  wipLimit?: (peer: PeerId) => number;
  recordPlanning?: (change: { by: string; task?: number; release?: number; fields: string[]; revision: number }) => void;
  /** The clock of the planner board-changed notice window (#758); tests inject one. Absent: `Date.now`. */
  now?: () => number;
  board: Board;
  bus: Bus;
  routing: () => Routing;
  /** #800: normalized machine-local admission policy; absent or both zero preserve the old queue behaviour. */
  queueBackpressure?: () => QueueBackpressurePolicy;
  /** Host-only native context snapshots, separate from checkpoint notification and quota. */
  contextAdmission?: () => ContextAdmission;
  /** Startup-bound project declarations; routing never discovers instances from peer names. */
  instances?: () => InstancesConfig;
  /** Host proof of each live extra runtime's actual isolated execution root; config paths alone are not proof. */
  ownerIsolation?: () => Readonly<Record<string, boolean>>;
  cwd: string;
  project: string;
  /** Startup-bound namespace/key and an already-open exact-id journal read; never query-controlled. */
  executionLineage?: { projectKey: string; cursorKey: string; readDelivery?(id: string): JournalDelivery | undefined };
  profile?: ProfileName;
  profileData?: ProjectProfile;
  piiPaths?: string[];
  /** The project's secrets denylist (`local.deny`), for the deliverable file reader (#509a). */
  deny?: string[];
  /**
   * #509a: the root a peer's files live under: its verified execution root (the daemon's `ownerWriteRoot`), which for a declared worktree
   * instance is not the project checkout. `undefined` means the root is not proven right now. Absent (library use): the project root.
   */
  executionRoot?: (peer: PeerId) => string | undefined;
  catalog?: RoleCatalog;
  /** Role ids whose contract was prepared for the current native session. */
  sessionRoles?: (peer: PeerId) => string[];
  /** Optional bounded snapshot presentation; never stored in task history or memory. */
  projectedReview?: (task: Task) => string | undefined;
  /** Closed host evidence since the current acceptance: false means proven no writes; undefined is unknown. */
  ownerWrites?: (task: Task, since: number) => boolean | undefined;
  /** Explicit acceptance/self-claim only; implicit done has no pre-work baseline. */
  ownerAccepted?: (task: Task) => void;
  /** #520: the review brief for a task's commit (git only, bounded); undefined when the task names no commit. */
  // Only the initial submission counts a missing query. Completion and reviewer changes can prepare the same brief again.
  prepareReviewBrief?: (task: Task & { submission?: "done" }) => Promise<void>;
  reviewBrief?: (task: Task, staged?: boolean) => ReviewBrief | { unavailable: string } | undefined;
  /** #1874 V4: records a head-bound verdict in the AREV ledger (the daemon wires `recordHubReview`); throws a message naming the cause and next step. */
  reviewLedger?: (task: Task, input: HubReviewRecord) => LedgerOutcome;
  /** #2143: ids of the open findings that have neither a rationale nor an earlier description in the ledger (the daemon wires `undescribedFindings`). */
  undescribedFindings?: (task: Task, input: Pick<HubReviewRecord, "head" | "pr" | "findings">) => string[];
  /** Current public coverage for a task's declared paths; absent when notices are disabled or no specs exist. */
  specNotice?: (task: Task) => SpecsCoverReport & { exposure?: () => SpecExposure | undefined } | undefined;
  /** Inspect spec metadata at a verified task head; undefined is authoritative quiet (no specs/stamps or review off). */
  inspectSpecs?: (task: Task, head: string, changedFiles: readonly BriefFile[] | undefined, acks: readonly SpecAck[]) => Promise<SpecTaskReport | undefined>;
  /** Effective shared and machine-local specs policy. */
  specsConfig?: () => SpecsConfig;
  /** Explicit, read-only inspection remains available when task notices are disabled. */
  specsRead?: (action: "check" | "covers", paths: readonly string[]) => SpecsCheckReport | SpecsCoverReport;
  /** #2113: a key for the live spec check's repository inputs (HEAD, index, config); undefined when unreadable. */
  specsState?: () => string | undefined;
  /** R3 (#1481): spec ids with their status, for the unplaced list. Absent or throwing is "unavailable", never "no specs". */
  specsList?: () => { specs: { id: string; title: string; status: string | null; type?: string; paths?: string[] }[]; errors: number; truncated: boolean };
  /** R3 (#1481): the model for triage. Absent, off or failing is no suggestion; it carries no authority and links nothing. */
  roadmapModel?: (system: string, user: string, allowed: () => boolean) => Promise<string | undefined>;
  /** R3 (#1481): host-only `gh` runner for the roadmap's read-only issue and milestone reads (tests); production uses `sdlc.gh`. */
  roadmapGh?: SdlcGh;
  /** Host-only origin proof for tests; production reads the project-local Git origin. */
  roadmapOrigin?: () => string | undefined;
  roadmapConfig?: () => RoadmapConfig;
  /** Host-verified existing symbols at this task's admitted completion head; never plan guesses. */
  memorySymbolNodes?: (task: Task) => MemorySymbolNodes | undefined;
  /** Host-only release report selector; derives its answer from committed policy and the in-memory authorization ledger. */
  sdlc?: { config: () => SdlcConfig; gh?: SdlcGh; reportPolicy?: (head: string, repo: string) => ReleaseReportPolicy | undefined };
  /** #1403 A4: read-only git for the security audit (the checkout's head and changed paths); absent means the audit commands are unavailable. */
  auditSource?: AuditSource;
  /**
   * #1646 T2: a read-only reader for the checkout a reviewing session reported for itself, resolved and proven by the host to be a
   * worktree of this repository. Absent means the hub knows no such checkout, so the verdict's evidence names the project
   * checkout instead. The path comes from the host's own socket record, never from a tool argument.
   */
  reviewerCheckout?: (peer: PeerId) => AuditSource | undefined;
  /** #785 P1b: the per-head CI watcher's bounds; tests shorten them, the defaults are `CI_WATCH_*` in `ci-watch.ts`. */
  ciWatch?: { deadlineMs?: number; missingRunMs?: number; pollMs?: number };
  /** #785 P1c: `tasks.auto_pull`, read for every automatic pull trigger; absent or false pulls nothing. */
  autoPull?: () => boolean;
  autoPullUnreserved?: () => boolean;
  briefs?: Briefs;
  /** Screened live fail notes directly intersecting the task plan or refs; read-only advice. */
  planFails?: (task: Task) => NativeItem[];
  candidates?: CandidateStore;
  candidateScreen?: MemoryScreen;
  /** Authenticated live turn context, not a model-supplied flag. */
  privateTurn?: (peer: PeerId) => boolean;
  /** Live launcher proof for stop guidance. The decision call still binds its own socket. */
  reviewSessionAttested?: (peer: PeerId) => boolean;
  /** Host-only observer provenance, separate from task/turn authority. Sample before any operation await. */
  observerExcludedTurn?: (peer: PeerId) => boolean;
  /** #223 R4: the hub's reading of a verdict's context (`fresh` only for a reviewer session started for this review). */
  reviewContext?: (by: PeerId, task: number) => "fresh" | "continuing" | undefined;
  /** Current-turn input carries review material or anchored findings; it expires on the next ordinary input. */
  reviewObserverInput?: (peer: PeerId) => boolean;
  /** Latch an anchor-bearing hub_review input before its first await or effect, even if the verdict is refused. */
  onReviewObserverInput?: (peer: PeerId) => void;
  /** #852: what a reviewer reads. `code` (the fixed sandboxed reviewers by default, or a local `review_scope`) reads the code only; unset or `full` also runs tests and reads CI. */
  reviewScope?: (peer: PeerId) => ReviewScope;
  /** #223 R2: a reviewer-only instance gets review facts, not the builder's done summary. */
  reviewOnly?: (peer: PeerId) => boolean;
  arevReview?: boolean;
  /** #2124: admit one more AREV run for a stopped head. Throws the reason it cannot start, before any write; the result starts it. Absent when this hub does not run AREV. */
  arevRetry?: (task: Task, root?: string) => () => void;
  /** #223: captured when a verdict call starts; a non-undefined result refuses the verdict at every later check. */
  reviewAuthority?: (by: PeerId, task: number) => (() => string | undefined) | undefined;
  /** Host-captured current-child authority, rechecked before an admitted async tool first commits effects. */
  requestAuthority?: (by: PeerId) => (() => string | undefined) | undefined;
  /**
   * #933: whether `by` runs this call inside an admitted, audited conductor operation. The host rechecks the role on every call and throws
   * its authority refusal when it ended; a peer outside such a call gets `false`. Host-only: never read from configuration or a tool.
   */
  operational?: (by: PeerId) => boolean;
  memory?: MemoryClient;
  /** Captured native profile fence at our memory operation boundaries; no board mutation. */
  memoryCheck?: () => void;
  /** #258: the hub's own store, the project name it files entries under (the git chain) and the repo `#N` issues belong to. */
  store?: { store: MemoryStore; project: string; repo: string; deny?: string[]; onNote?: (id: string) => void; onGeneratedNote?: (entry: GeneratedNoteProof) => void };
  /** a line for the human: console tail and hub.log */
  notify: (line: string) => void;
  /** The completion check configured for a class, if any (local config only; issue #7). */
  check?: (cls: TaskClass, task?: Task) => string | undefined;
  /** #901: the key of the `checks` entry `check` chose for this task (the profile class alias, else the class): the same lookup, so the two cannot disagree. Absent: the key is unknown. */
  checkKey?: (cls: TaskClass, task?: Task) => string | undefined;
  /** Runs one check; the hub runs them one at a time. */
  runCheck?: (command: string) => Promise<{ code: number | null; timedOut: boolean; interrupted?: boolean; tail: string }>;
  /** Hands a saved note to every other peer; it rides on their next delivery. */
  share?: (by: PeerId, line: string) => void;
  /** Hands one peer a line that rides on its next delivery, without a turn of its own (issue #6). */
  tell?: (peer: PeerId, line: string) => void;
  /** Structured overlap records for telemetry (issue #40); the notice line stays for the human. */
  /** #1054: a completion check this peer owned just ended (its ownership is already cleared), so a run that waited on it may settle. Advisory: a throw is ignored. */
  checkEnded?: (owner: PeerId) => void;
  recordOverlap?: (task: number, owner: PeerId, others: { task: number; owner: PeerId; paths: string[]; symbols?: string[] }[]) => void;
  /** Quota per peer from fresh readings (issue #36): routing drains the windows that reset soonest first. */
  quota?: () => Record<PeerId, { headroom: number; resetsAt?: number; pace?: number }>;
  /** Optional persisted task/run execution limits (issue #102). */
  executionBudget?: ExecutionBudget;
  /** Project-scoped immutable-source metadata, read only before a study transaction. */
  /**
   * Host-scoped immutable-head/material batch; supports host-staged completion refs/sdlc, never client-staged Task objects. The shared
   * reader owns file authorization and budgets. `scope: "brief"` widens the reader's scope to the task's own review brief (#1646 T3),
   * which the host builds itself, never to paths a caller names.
   */
  reviewMaterials?: (task: Task, requests: readonly { path: string; side?: "base" | "head" }[], scope?: "brief") => Promise<ReviewMaterialBatch>;
  studySource?: (id: string) => { id: string; sha256: string; private: boolean } | undefined;
  /** Host-owned screened snapshot read, never a public source-read excerpt reconstructed as a projection. */
  /** Opaque host-only current raw/projection/converter token, never client evidence. */
  evidenceSourceSnapshotKey?: (link: EvidenceLinkV1) => string | undefined;
  evidenceSourceRead?: (by: PeerId, link: EvidenceLinkV1, current: () => boolean, mode?: { privacyReadOnly: true }) => Promise<EvidenceSourceRead>;
  /** Fresh registered metadata for bounded, ephemeral origin grouping; no converter or model call. */
  evidenceSourceMeta?: (id: string) => SourceMeta | undefined;
  /** Host-only fixture clock; never read from model input or project configuration. */
  studyNow?: () => number;
  /** Host-only reader for this project's check-runner receipts; record inputs never supply a receipt. */
  experimentCheck?: (run: string) => Promise<unknown>;
  /** Fresh trusted machine-local runner registrations. A source-trust failure refuses new receipts. */
  researchRunners?: () => unknown;
  /** Reviewer choice from recorded review outcomes (issue #35); off unless the project config turns it on. */
  review?: { adaptive: boolean; min_reviews: number; pool?: readonly string[]; rerotate?: boolean; same_family?: "fallback" | "never"; gate?: ReviewGate; unknown_quota?: ReviewUnknownQuota; max_minutes?: number };
  reviewBudget?: () => Pick<ReviewBudgetSnapshot, "paused" | "manualPaused">;
  /** Peers whose recent deliveries all failed, with the reason (issue #89); routing skips them. */
  capabilities?: () => Record<PeerId, PeerCapabilities>;
  /** #1115: the hub makes, commits and clears the task worktree of a hub-sandboxed peer. Absent: such a peer keeps the #1081 refusal. */
  taskWorktree?: TaskWorktreePort;
  repository?: string;
  offerRead?: (peer: PeerId, envelopeId: string) => boolean;
  offerPullOnly?: (peer: PeerId) => boolean;
  cancellationHeld?: () => boolean;
  stallNotice?: (stall: TaskStall) => void;
  failing?: () => Record<PeerId, string>;
  /** Peers whose queue a needs_review delivery holds, with the hold detail (issue #90); routing explains the hold, never rejects. */
  held?: () => Record<PeerId, string>;
  /** Closed host facts only; approval text and quota reasons never enter the grooming projection. */
  plannerBlocks?: () => Record<PeerId, ("approvals" | "quota")[]>;
  /** Roles from `.agenthub/config.json` (issue #92): peers with the reviewer role join the reviewer candidates. */
  roles?: Record<string, string[]>;
  /** Optional: name a class for a task proposed without one. `onCampus` says whether the model call stays on campus. */
  triage?: { classify: (title: string, detail: string) => Promise<TaskClass | undefined>; onCampus: () => Promise<boolean>;
    /** #1936: adec's triage question and the outcome label; absent or `off` changes nothing. */
    adec?: Pick<TriageAdec, "mode" | "ask" | "bind" | "drop" | "settled"> };
  /**
   * #554 H4a: a shadow-only model/effort observation for a native owner's task turn. Absent or `off` changes nothing;
   * the observer records a route event and never applies a model.
   */
  taskModel?: (input: TaskModelAsk) => void;
  /** #554 H4a: the task's first review verdict, posted as adec's closed outcome label (`accepted` or `rejected`). */
  taskModelSettled?: (task: number, outcome: { accepted: boolean; rejections: number }) => void;
  /** The peer's current model for the observation; undefined when unknown. */
  peerModel?: (peer: PeerId) => string | undefined;
  /** The adapter's session generation, so only the first task turn of a session counts as fresh. */
  sessionGeneration?: (peer: PeerId) => string | number | undefined;
  /** #334: natural-language intake. `split` is the hub model's one call, `partsSchema` the profile's `hub_backlog_split` parts schema, `sourceKnown` the source registry. */
  intake?: { split: (system: string, user: string, opts: { campusOnly: boolean }) => Promise<string | undefined>; partsSchema: () => unknown; sourceKnown: (id: string) => boolean };
  /** The PII screen (issue #198): a closed verdict from a model on this machine or on campus, `unknown` on any failure. */
  piiScreen?: (text: string) => Promise<PiiVerdict>;
  /** Each screen verdict, for the record: item, label, source and category, never the text. */
  recordScreen?: (record: ScreenRecord) => void;
  /** Turn-free coordination (issue #107): configured and no PII task open. Asked at each use. */
  turnFree?: () => boolean;
  /** Coordination preference captured for each newly created task; existing rows keep their initial mode. */
  coordination?: () => boolean;
  /** Whether a peer's context path for facts is verified in its current session (issue #108). */
  capable?: (peer: PeerId) => boolean;
  /** Whether `peer` is between native turns now (issue #107): Codex not busy, Claude stopped since its last tool call. */
  idle?: (peer: PeerId) => boolean;
  /** One hash over these project files as they are now: an integration target (issue #107). */
  treeHash?: (paths: string[], windows: { peer: PeerId; since: number; until?: number }[]) => string;
  /** The facts due for a peer, offered with an integration request; acknowledged by its next done. */
  integrationFacts?: (peer: PeerId) => { id: string; text: string } | undefined;
  ackFacts?: (peer: PeerId, id: string) => void;
  /** Whether a peer has been shown every change to its files. */
  factsCurrent?: (peer: PeerId) => boolean;
  /**
   * A peer's split profile now (issue #109): the hub's version, its agent's and the hook profile. Each hand-over is
   * tagged with it, and only records with a peer's current profile are its observations. Undefined while unknown.
   */
  splitProfile?: (peer: PeerId) => string | undefined;
  /**
   * A shadow split prediction, for the record (issue #109): `routing` when routing chose the owner of a task that
   * overlaps another owner's task not started yet (what calibration reads), `cohort` when an overlap formed a cohort.
   */
  recordSplit?: (task: number, prediction: SplitPrediction, where: "routing" | "cohort") => void;
  /** A cohort formed, changed or was lifted (issue #107), for the record: the benchmark's treatment check reads it. */
  recordCohort?: (cohort: { id: number; event: "formed" | "joined" | "lifted"; silent: boolean; tasks: number[]; owners: PeerId[] }) => void;
  sweep?: TaskSweepConfig;
  /** #798 D1: the project's declared submodule paths, project-relative. Absent: none are known, so no notice. */
  submodules?: () => string[];
  /** Shutdown or coordinator work (recovery) holds task sweeps, and a guarded merge at its dispatch (#491). */
  sweepHeld?: () => boolean;
  /** #2646: true while untouched agent CLI drift cards stay out of planner backlog notices, until the project's first early withdrawal ended. */
  holdUntouchedDriftNotices?: () => boolean;
  /** Consecutive changes_requested verdicts that move a task to another peer (`tasks.escalate_after`, #488). */
  escalateAfter?: () => number;
  /** #489 H1: current host configuration, read at each planner-notice flush; no task/request override. */
  groomFyiWindowMin?: () => number;
  /** #489 H2: current host configuration, read at each use (no cache, no task/request override); absent is the constant each replaces. */
  demoteAt?: () => number;
  demotionHalfLifeH?: () => number;
  contradictionWindowDays?: () => number;
  rescreenMax?: () => number;
  splitMinObservations?: () => number;
  splitMaxFailureShare?: () => number;
}

export interface QueuePressurePass { ownerAfter: number; ownerDone: boolean; retained: boolean; generation: number }

/** #694: a PR staged at done with the commit or branch it was read for. */
export interface ResearchCampaignReceipt { id: string; parentTaskId: number; revision: number; status: ResearchCampaignStatus; unitCount: number; units: ResearchUnitBinding[] }

export interface CompletionRefresh { revision: number; commit: string; state: "in_review" | "approved" }

export interface RefileHeadGuard { recorded?: string }

export interface IdentityLink { repo: string; pr: number; basis: { commit?: string; branch?: string }; managedRevision?: number }

/** What one live check of a task's files says as a whole (#317): `unchanged` only when EVERY file measured unchanged. A change outranks a missing file, which outranks one the hub could not read. */
export type DeliverableResult = "changed" | "missing" | "unknown" | "unchanged";

/** One row of `ahub deliverables` and one card's badge (#317): ids, hashes and sizes always; a path only where `publicDeliverables` allows it. */
export interface DeliverableRow {
  task: number; title: string; taskState: string; state: "delivered" | "approved";
  /** True only when the files were measured for this row. Without it `changedSinceReview` is absent: the board alone cannot know. */
  checked: boolean; changedSinceReview?: boolean;
  /** Present only when `checked`: the whole-row reading of the measurement (never `unchanged` while any file is missing or unreadable). */
  result?: DeliverableResult;
  files: { id: string; path?: string; format: string; version?: string; sha256: string; bytes: number; private?: true; state?: DeliverableStatus["state"] }[];
}

export type ManagedHandoffRefs<Key extends symbol> = TaskRefs & { [K in Key]?: { task: number; owner: PeerId; revision: number; commit: string; branch: string; repo?: string; pr?: number } };
