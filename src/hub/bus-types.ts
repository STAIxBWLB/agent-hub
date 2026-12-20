// Shared leaf of the bus split (#1830 S7b): the port types, the shared state class and the
// values more than one bus module needs. Nothing here imports a bus module, so the split
// stays a DAG; `bus.ts` re-exports every name it used to export from here.

import type { ActivityKind } from "./peer-activity.ts";
import type { DeliveryFailureCause } from "./delivery-failure.ts";
import { DIGEST, isInvocationKind, replyAudience, type Envelope, type EnvelopeOpts, type PeerId, type PeerState, type Priority } from "./envelope.ts";
import type { PeerAdapter, DeliveryReceipt } from "./peers.ts";
import type { DoingKind } from "./peer-doing.ts";
import { DeliveryJournal, type JournalDelivery } from "./delivery-journal.ts";

export interface PublishResult {
  targets: PeerId[];
  dropped?: "hop" | "fyi";
}

export interface AcceptedDeliveryExpiry { id: string; peer: PeerId; revision: number; notifyConductor: boolean }

export class ReviewInputHandoffError extends Error {
  constructor() { super("review input provenance unavailable; the message remains queued. Reconnect the peer, check ahub status for journal health, then retry hub_inbox."); this.name = "ReviewInputHandoffError"; }
}

export type BusEvent =
  | { t: "envelope"; env: Envelope; dropped?: "hop" | "fyi" }
  | { t: "overflow"; env: Envelope; peer: PeerId }
  | { t: "undeliverable"; env: Envelope; peer: PeerId; reason?: string }
  | { t: "stale"; env: Envelope; peer: PeerId; reason: string }
  | { t: "quiet"; env: Envelope; peers: PeerId[]; reason: string }
  | { t: "off_roster"; env: Envelope; peers: PeerId[] }
  | { t: "remote_delivery_settled"; peer: PeerId; deliveryId: string; outcome: "completed" | "failed_safe" }
  | { t: "state"; peer: PeerId; state: PeerState };

export interface BusOptions {
  /** Durable host-only comment provenance; no peer-supplied marker or task authority. */
  reviewObserverScope?: (peer: PeerId) => string | undefined;
  /** Host task/input screening for observer-memory hooks; receives originals, never rendered output. */
  reviewObserverInputExcluded?: (peer: PeerId, originals: Envelope[]) => boolean;
  /** Required durable provenance before a review-scoped input crosses a native handoff boundary; throws to refuse handoff. */
  beforeReviewInputHandoff?: (peer: PeerId, originals: Envelope[]) => void;
  /** Durable application outbox ids; the bus combines them with its own pending ids without recursion. */
  remotePending?: (room: string) => readonly string[];
  /** Host provenance at enqueue, never a body screen; unknown/throw marks the original private. */
  remotePrivate?: (env: Readonly<Envelope>) => boolean | undefined;
  /** Live project membership; absent preserves the existing audience and delivery behaviour. */
  rostered?: (peer: PeerId) => boolean;
  /** Transient owner lifecycle fence: retain new work without changing console/budget pauses. */
  deliveryHeld?: (peer: PeerId) => boolean;
  /** Observe original envelopes immediately before a transport starts its turn. */
  onDeliver?: (peer: PeerId, originals: Envelope[]) => void;
  retryMs: number;
  /** A queue this long is delivered without waiting for the batch window. */
  batchMax: number;
  /** How long a status envelope may wait for company before it is delivered on its own. */
  batchMs: number;
  queueCap: number;
  /** Accepted live operational settings; read only at the next matching delivery/note operation. */
  maxAttempts?: () => number;
  /** Maximum age of an accepted explicit-channel delivery before it needs review. */
  acceptedSettleMs?: () => number;
  digestMax?: () => number;
  pullBudgetBytes?: () => number;
  notesKept?: () => number;
  /** Optional: rewrite a delivery before it goes out (M6 digest condensation). Must return its input on any failure. */
  condense?: (envs: Envelope[]) => Promise<Envelope[]>;
  journal?: DeliveryJournal;
  /** Host-owned opt-in; no delivery body or timestamp is a routing-policy authority. */
  trackQueuePressure?: () => boolean;
  /**
   * Optional: may an agent send this envelope now (issue #38)? `parent` is the id of what it answers. A reason refuses
   * it, and the sender hears it on its next delivery.
   */
  admit?: (env: Envelope, parent?: string) => string | undefined;
  /**
   * Optional: does a queued envelope still matter to this recipient (issue #106)? Asked per recipient when a delivery is
   * built and again right before it is handed over, after condensation. False drops it unsent: the journal records it
   * as discarded and taps see a `stale` event. A string is false with its own reason (#223, a review-only peer).
   */
  relevant?: (peer: PeerId, env: Envelope) => boolean | string;
  /**
   * Optional: why this recipient does not get this envelope (issue #107, a turn-free cohort). Asked per recipient once
   * the audience is final (implicit replies and `digest` resolved), so the other recipients still get it, unchanged;
   * the console and the log see it as published.
   */
  silence?: (env: Envelope, peer: PeerId) => string | undefined;
  /**
   * Optional: an `important` envelope was just queued for a pull-only peer (issue #398). Advisory only: nothing was
   * dequeued, steered or journaled for it, and the queue still waits for `Bus.pull`; a throw is swallowed.
   */
  onImportantQueued?: (peer: PeerId, counts: { queued: number; important: number }) => void;
  /** Optional (#878): an attached adapter observed its session title or current plan item. Never published, journaled or tapped. */
  doing?: (peer: PeerId, kind: DoingKind, text?: unknown) => void;
  /**
   * #2274: `generation` is the peer's own busy-stretch count at the moment it emitted, so the daemon binds the turn that was open then
   * rather than whatever turn happens to be open when it receives the callback.
   */
  activity?: (peer: PeerId, kind: ActivityKind | undefined, generation?: number) => void;
}

/** Serializable delivery state used by the controlled restart coordinator. Bodies stay in the private daemon file. */
export interface BusSnapshot {
  schemaVersion: 1;
  queues: Record<string, Envelope[]>;
  prefaces: Record<string, Envelope>;
  seen: Envelope[];
  attempts: Record<string, number>;
  withdrawn: string[];
  manualPaused?: string[];
  /** Host enqueue provenance only. null means an age lost to a legacy/restored writer. */
  queuedAt?: Record<string, Record<string, number | null>>;
  /** Hub notices accepted during recovery, durable but outside the carried delivery queues. */
  deferredHub?: Envelope[];
  /** Local enqueue deadlines; absent old metadata is unknown, never a fresh TTL. */
  remoteQueueExpires?: Record<string, Record<string, number>>;
  /** Host room binding for retained queues, never reconstructed from a remote label. */
  remoteQueueRooms?: Record<string, string>;
  /** Original verified target identity; a reused room label cannot inherit queued text. */
  remoteQueueMembers?: Record<string, string>;
  journal?: ReturnType<DeliveryJournal["snapshot"]>;
}

export const DEFAULT_BUS: BusOptions = { retryMs: 1000, batchMax: 3, batchMs: 15_000, queueCap: 200 };

/**
 * What a peer may claim for its own message. A hub-native peer writes `[IMPORTANT]` on routine status reports
 * (issue #29), and `important` interrupts every recipient at once, so it only keeps it when answering an
 * `important` request that was addressed to it. `fyi` and `status` are never capped.
 */
export function capPriority(peer: PeerAdapter, priority: Priority, parent: EnvelopeOpts["inReplyTo"], delivery: Envelope[] | undefined): Priority {
  if (!peer.hubNative || priority !== "important") return priority;
  if (!parent) return "status"; // nothing was asked: an unsolicited report is never urgent enough to interrupt
  // The whole delivery, not just `replyParent`: an important request addressed to the peer can share a hop with a
  // later status item, and then the parent is that status item.
  const asked = delivery ?? [parent];
  return asked.some((e) => e.priority === "important" && !!e.to?.includes(peer.id)) ? "important" : "status";
}

/** `digest` is not a peer. A reply to a condensed delivery is for the senders that condensation replaced. */
export function resolveTo(to: PeerId[], originals: Envelope[] | undefined): PeerId[] {
  if (!to.includes(DIGEST)) return to;
  const senders = originals ? replyAudience(originals) : [];
  return [...new Set(to.flatMap((id) => (id === DIGEST ? senders : [id])))];
}

export const SEEN_CAP = 2048;
export const MAX_ATTEMPTS = 3;
// ponytail: provenance is capped at 2048 ids/peer, 4096 peers, 100000 ids total and 256 KiB per snapshot.
// Omitted metadata means unknown age only; use a measured per-envelope store if larger queues need provenance.
export const QUEUE_TIME_CAP = 2048, QUEUE_TIME_PEERS_CAP = 4096, QUEUE_TIME_TOTAL_CAP = 100_000, QUEUE_TIME_SNAPSHOT_BYTES = 256 * 1024;
export const REMOTE_ROOM_CAP = 200, REMOTE_QUEUE_TTL_MS = 24 * 60 * 60 * 1000;
export const remoteId = (id: string): boolean => id.includes("@");
export const remoteFingerprint = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
// ponytail: one digest carries at most ten originals; larger supervision windows split into bounded deliveries.
// Revisit this ceiling after measuring native supervision cost, rather than bypassing the delivery limit.
export const DIGEST_MAX = 10;
// #713: a pull-only peer reads between steps, often minutes apart, so one pull drains its queue up to this many bytes of rendered text instead of ten items.
// Bounded, not unbounded: a queue larger than the budget takes more than one pull, and the reply says how many are still waiting. Push peers keep DIGEST_MAX.
export const PULL_BUDGET_BYTES = 64 * 1024;
export const NOTES_KEPT = 10;

/**
 * N-peer fan-out. Never delivers back to `from`, caps hops, dedupes by id. Each peer has one queue,
 * delivered as a whole (one envelope, or a digest) when the peer is idle and the queue is ready:
 * it holds an `important` envelope, or `batchMax` envelopes, or its oldest one has waited `batchMs`.
 */
export const ROOM_PROOF_UNAVAILABLE_REASON = "room delivery proof unavailable; inspect ahub queue show";
export const ROOM_EPOCH_ROTATED_REASON = "room epoch rotated; inspect ahub queue show";

export const HELD_HINT_HEADER = /^(?:Held|Unconfirmed) hub deliveries: \d+/;
/**
 * #1946: a needs_review row holds the peer wide, as before, except a local row the ACP adapter's own unrequested stop marked `holdsSelf`, which holds only itself.
 * The signal is a host-owned, persisted mark, never the reason text: a channel receipt, an ACP prompt error or a failed turn can all write any reason, but only `AcpPeer.stop()` sets the mark and the
 * control receipt path builds its receipt without one. Invocation rows, an accepted-settle timeout, an aborted turn, an adapter failure, a requested stop and an unconfirmed reviewer fallback (#804)
 * keep the peer-wide hold. A remote row never held the peer.
 */
export const holdsPeerWide = (peer: PeerId, originals: readonly Envelope[], holdsSelf: boolean | undefined): boolean => originals.some(isInvocationKind) || !remoteId(peer) && holdsSelf !== true;

/**
 * Every mutable field the bus modules share. A class rather than an interface, so the field
 * initialisers move here verbatim and the compiler still type-checks each module's use.
 */
export class BusState {
  readonly queues = new Map<PeerId, Envelope[]>();
  readonly queueTimes = new Map<PeerId, Map<string, number | null>>();
  queueTimeEntries = 0;
  queuePressureWasTracked = false;
  readonly prefaces = new Map<PeerId, Envelope>();
  /** #1946: peers restored from the journal with a plain needs_review row; their held hint is prefaced once when the peer is first attached. */
  readonly restoredPlainHolds = new Set<PeerId>();
  readonly remoteQueueMembers = new Map<PeerId, string>();
  readonly remoteQueueRooms = new Map<PeerId, string>();
  readonly remoteQueueExpires = new Map<PeerId, Map<string, number>>();
  readonly remoteReservations = new Map<string, Set<string>>();
  readonly remoteTransport = new Map<string, { peer: string; originals: Envelope[] }>();
  readonly paused = new Set<PeerId>();
  readonly manualPaused = new Set<PeerId>();
  readonly timers = new Map<PeerId, ReturnType<typeof setTimeout>>();
  readonly draining = new Set<PeerId>();
  /** Still pending while an asynchronous condensation runs; never includes native dispatches. */
  readonly preparing = new Map<PeerId, Envelope[]>();
  readonly seen = new Map<string, Envelope>();
  readonly taps = new Set<(e: BusEvent) => void>();
  readonly withdrawn = new Set<string>();
  /** What each peer was last handed, next to what it stands for: an adapter that reports a failure later hands back the former. */
  readonly reviewParents = new Map<PeerId, Map<string, string>>();
  readonly reviewResponses = new Map<string, { peer: PeerId; source: string }>();
  reviewScopeRevision = -1;
  readonly reviewScopeCache = new Map<string, boolean>();
  readonly lastDelivery = new Map<PeerId, { out: Envelope[]; originals: Envelope[] }>();
  /** Latest inbox handout; kept separately so it cannot replace a pushed invocation's answer parent. */
  readonly lastPulled = new Map<PeerId, { out: Envelope[]; originals: Envelope[] }>();
  readonly failureStreak = new Map<PeerId, number>();
  readonly lastFailure = new Map<PeerId, string>();
  readonly attempts = new Map<string, number>(); // `${peer}:${envelope id}` -> failed deliveries
  /** Correlates each native receipt independently; a peer can have a steer and a delivery in flight. */
  readonly activeDeliveries = new Map<string, PeerId>();
  readonly pendingOutcomes: Omit<JournalDelivery, "revision" | "updatedAt">[] = [];
  suppressDrain = false;
  readonly recoveryHeldPeers = new Set<PeerId>();
  readonly invocationDeliveries = new Map<string, string>();
  recoveryHeld = false;
  deferHub = false;
  readonly deferredHub = new Map<string, Envelope>();
  flushingHub = false;
  replayingHub = false;
  deferredEvents: BusEvent[] = [];
  deferredNudges: (() => void)[] = [];
  steering = 0;
  condensing = 0;
  closed = false;
}

/**
 * The port a bus module uses on its owner: the state it shares, the host callbacks and the
 * members that stay on `Bus` because another module or the daemon calls them.
 */
export interface BusHost {
  canRetryInvocation?: (id: string) => boolean;
  readonly journal?: DeliveryJournal;
  onDeliver?: (peer: PeerId, originals: Envelope[]) => void;
  onDelivered?: (peer: PeerId, originals: Envelope[], deliveryId?: string) => void;
  onDeliveryFailed?: (peer: PeerId) => void;
  onInvocationReceipt?: (id: string, state: "completed" | "failed_safe" | "needs_review") => void;
  onInvocationUncertain?: (id: string) => void;
  onMemoryDelivery?: (peer: PeerId, deliveryId: string, out: Envelope[], field: "rendered" | "delivered") => void;
  onPulled?: (peer: PeerId, originals: Envelope[]) => void;
  onQueues?: () => void;
  onSteering?: (peer: PeerId, originals: Envelope[]) => void;
  onStorageRecovered?: () => void;
  readonly opts: BusOptions;
  readonly peers: Map<PeerId, PeerAdapter>;
  storageError?: string;
  audience(env: Envelope): PeerId[];
  beforeReviewInputHandoff(peer: PeerId, originals: Envelope[]): void;
  checkRemotePublication(env: Envelope): string[];
  deliverable(id: PeerId): boolean;
  delivered(peer: PeerId, originals: Envelope[], deliveryId?: string): void;
  deliveryFailed(peer: PeerId): void;
  deliveryReceipt(peer: PeerId, receipt: DeliveryReceipt): void;
  drain(id: PeerId): Promise<void>;
  durableHandoff(peer: PeerId, deliveryId: string, originals: Envelope[], out: Envelope[], observe?: boolean): void;
  emit(e: BusEvent): void;
  enqueue(id: PeerId, env: Envelope, front?: boolean): void;
  expireRemoteQueues(now?: number): number;
  failed(id: PeerId, envs: Envelope[], reason?: string, quota?: boolean): void;
  hasInFlight(peer: PeerId): boolean;
  held(id: PeerId): boolean;
  heldDeliveryHints(peer: string, includeAccepted?: boolean): ReturnType<DeliveryJournal["heldDeliveryHints"]> | undefined;
  invocationTurnOpen(peer: PeerId): boolean;
  isRostered(peer: PeerId): boolean;
  memoryDelivery(peer: PeerId, id: string, out: Envelope[], field: "rendered" | "delivered", originals?: Envelope[]): void;
  noteSteering(peer: PeerId, originals: Envelope[]): void;
  pendingEnvelopes(peer: PeerId): Envelope[];
  persist(options?: { deferOutcomeAck?: boolean }): void;
  publishNow(env: Envelope): PublishResult;
  rebuildHeldPreface(peer: PeerId): boolean;
  recordQueueTime(peer: PeerId, id: string, at: number | null): void;
  refreshRecoveryHold(peer: PeerId): void;
  remember(envs: Envelope[]): void;
  rememberReviewParents(peer: PeerId, originals: Envelope[], requireAttached?: boolean): void;
  remoteExpirySnapshot(): Record<string, Record<string, number>>;
  remoteMemberSnapshot(): Record<string, string>;
  remoteRoomSnapshot(): Record<string, string>;
  restorePreface(id: PeerId, env: Envelope): void;
  retryOut(peer: string, originals: Envelope[], out: Envelope[]): Envelope[];
  stateOf(id: PeerId): PeerState;
  steerQueued(id: PeerId, env: Envelope): Promise<void>;
  trackingQueuePressure(): boolean;
  uncertain(peer: PeerId, deliveryId: string, reason: string, failureCause?: DeliveryFailureCause): void;
  wait(queue: Envelope[]): number;
}
