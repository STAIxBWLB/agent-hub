import type { Database } from "./db-schema.ts";
import type { BusSnapshot } from "./bus.ts";
import type { Envelope } from "./envelope.ts";
import type { DeliveryFailureCause } from "./delivery-failure.ts";

export type JournalDeliveryState =
  | "queued"
  | "dispatching"
  | "accepted"
  | "completed"
  | "needs_review"
  | "failed"
  | "discarded";
export type JournalResolution = "completed" | "retry" | "discard";

export interface JournalDelivery {
  id: string;
  peer: string;
  state: JournalDeliveryState;
  revision: number;
  createdAt: number;
  updatedAt: number;
  originals: Envelope[];
  out: Envelope[];
  reason?: string;
  failureCause?: DeliveryFailureCause;
  /** #1946: a host-owned mark (only the ACP adapter's own unrequested stop sets it): this needs_review row holds only itself. Never derived from reason text. */
  holdsSelf?: true;
  attempt?: number;
  previousId?: string;
}
export interface ReviewInputHold { peer: string; sessionHash: string; inputHash: string | null }
export interface ReviewInputProvenance { version: 2; instanceId: string; complete: boolean; coverageComplete: boolean; count: number; digest: string; holds: ReviewInputHold[]; incompletePeers: string[]; incompleteSessions: Array<{ peer: string; sessionHash: string }> }
export type ReviewInputState = { state: "clean" } | { state: "held"; inputHash: string } | { state: "unknown" };
export interface ReviewInputEvidence {
  provenance: "available" | "corrupt";
  coverageComplete: boolean;
  incompletePeer: boolean;
  incompleteSession: boolean;
  sessionState: "clean" | "held" | "unknown";
  retainedSessionHold: boolean;
  retainedPeerSessionHold: boolean;
}
export type ReviewInputHealthCause = "legacy_coverage" | "incomplete_markers" | "provenance_incomplete" | "provenance_corrupt";
export interface ReviewInputHealth {
  state: "healthy" | "incomplete" | "corrupt";
  cause: ReviewInputHealthCause | null;
  nextStep: string;
}
export interface AcceptedDeliveryCandidate { id: string; peer: string; revision: number; updatedAt: number; notifyConductor: boolean }
export interface DeliveryJournalOptions {
  file: string;
  projectRoot: string;
  projectId: string;
  instanceId: string;
  operationId?: string;
  /** Accepted live history target; only terminal mutations apply it, other pruning keeps the legacy cap. */
  terminalHistoryLimit?: () => number;
}
export interface JournalSnapshot {
  schemaVersion: number;
  revision: number;
  instanceId: string;
  bus: BusSnapshot;
  deliveries: JournalDelivery[];
  manualPaused: string[];
  reviewInputProvenance?: ReviewInputProvenance;
}
export type JournalTransportSnapshot = Omit<JournalSnapshot, "reviewInputProvenance">;

/** Each module uses the journal's current connection and transaction, including on recovery. */
export interface JournalHost {
  readonly db: Database;
  readonly file: string;
  readonly projectRoot: string;
  readonly projectId: string;
  readonly instanceId: string;
  ensureOpen(): void;
  harden(): void;
  readMeta(): Record<string, unknown> | null;
  bump(): number;
  transaction<T>(fn: () => T): T;
  queueMetadataTransaction<T>(tracking: boolean, fn: () => T): T;
  markReviewInputIncomplete(peer: string, sessionHash?: string): void;
  reviewInputState(peer: string, sessionHash?: string): ReviewInputState;
  reviewEnvelopeState(id: string, expected?: Envelope): JournalDeliveryState | undefined;
  writeReviewInputProvenance(complete: boolean, coverageComplete: boolean): void;
  revision(): number;
}
