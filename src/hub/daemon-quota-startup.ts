import type { ProjectAdapterCatalog } from "../adapters/registry-types.ts";
import type { FrontendProxyPort } from "./peers.ts";
import type { readStartupEventSeeds } from "./startup-event-seeds.ts";
import type { SupervisionFeed } from "./supervision.ts";
import { QuotaEventFilter } from "./quota-events.ts";
import { type StartupTimings } from "./startup-timing.ts";
import { isWsPeer } from "../adapters/channel-peer.ts";
import { baseAccount, handoffEvents, handoffSiblings } from "./accounts.ts";
import { type JcodePeer } from "../adapters/jcode.ts";
import { QUOTA_HANDOFF_PLATFORMS } from "../adapters/registry.ts";
import { instanceBudgetHooks } from "./instance-budget.ts";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { homedir } from "node:os";
import { readEvents, type HubEvent, type RoleIdentity } from "./events.ts";
import { KimiUsage, kimiSeedRows, type KimiRowAttribution } from "./kimi-usage.ts";
import { KimiEventWriter } from "./kimi-events.ts";
import { type TokenWindow } from "./token-window.ts";
import { budgetNotes, type BudgetPeerNote } from "./budget-notes.ts";
import { CHECKPOINT_FIELDS_SENTENCE } from "./checkpoint-fields.ts";
import { DEFAULT_REVIEW_UNKNOWN_QUOTA, reviewBudgetPolicyDescription } from "./review-budget.ts";
import { type Board, type Task } from "./board.ts";
import { Budget } from "./budget.ts";
import { HUB } from "./envelope.ts";
import { trimToTokens } from "../memory/recall.ts";
import { conductorPeer } from "./conductor.ts";
import { type Tasks } from "./tasks.ts";
import { type Bus } from "./bus.ts";
import { type TaskAttribution } from "./attribution.ts";
import { newEnvelope, USER, type PeerId } from "./envelope.ts";
import { type PeerAdapter } from "./peers.ts";
import { type MemoryClient } from "../memory/client.ts";
import { type HeadMoveCursor } from "./snapshots.ts";
import { ContextWindows } from "./context-window.ts";
import { shadowRotationObserver } from "./rotation.ts";
import { type HubConfig } from "./config.ts";
import type { DaemonOptions } from "./daemon.ts";
import type { AdapterDefinition } from "../adapters/registry-types.ts";
import type { ConductorHolds } from "./conductor.ts";

interface DaemonQuotaStartupScope {
  readonly accountMembers: (account: string, keyOf?: (peer: string) => string) => string[];
  readonly accountOf: (peer: string) => string;
  readonly activeAt: Map<string, number>;
  readonly adapterCatalog: ProjectAdapterCatalog;
  readonly applyKimiTokens: (peer: PeerId, n: number, attributed: KimiRowAttribution) => void;
  readonly board: Board;
  readonly bus: Bus;
  readonly chain: string[];
  readonly checkpointOwnershipRefusals: Map<string, { requestId: string; reason: "quota" | "context"; current: () => boolean; cause: string; timer: ReturnType<typeof setTimeout>; }>;
  readonly checkpointWaits: Map<string, { reason: "quota" | "context"; requestId: string; session: string | undefined; valid: () => boolean; ownershipFailure?: () => string | undefined; done: (summary: string | undefined) => void; }>;
  readonly conductorHolds: ConductorHolds;
  readonly config: HubConfig;
  readonly contextPii: (peer: PeerId) => boolean;
  readonly contextSession: (peer: PeerId) => string | undefined;
  readonly definitionOf: (peer: string) => AdapterDefinition | undefined;
  readonly event: (e: HubEvent) => boolean;
  readonly frontendProxyState: (peer: string, owner: PeerAdapter | undefined) => { present: boolean; port: FrontendProxyPort | undefined; };
  readonly handoffAccountOf: (peer: string) => string;
  readonly hubStartedAt: number;
  readonly hubTokenWindows: Map<string, TokenWindow>;
  readonly jcodeDetached: Map<string, { cause: string; command: string; }>;
  readonly jcodeLaunches: Map<string, JcodePeer>;
  readonly log: (line: string) => void;
  readonly manualPaused: Set<string>;
  readonly memory: MemoryClient;
  readonly notify: (line: string) => void;
  readonly opts: DaemonOptions;
  readonly ownedLaunchServing: (id: string) => boolean;
  readonly peerAccountLabel: (peer: string) => string | undefined;
  readonly recoveryActive: () => boolean;
  readonly reviewerJournalComplete: boolean;
  readonly startupCleanup: (() => void | Promise<void>)[];
  readonly startupSeeds: ReturnType<typeof readStartupEventSeeds>;
  readonly startupTimings: StartupTimings;
  readonly stopping: boolean;
  readonly supervision: SupervisionFeed;
  readonly SUPPORTED_PEERS: readonly string[];
  readonly tasks: Tasks;
  readonly turnEnded: Map<string, number>;
  readonly turns: Map<string, { capture?: boolean; id: string; start: number; tokens: number; tree?: string; head?: string | null; commit?: string | null; branches?: string; writeScope?: boolean; reflog?: HeadMoveCursor; snapshotMs?: number; private?: boolean; deliveryTask?: number; attribution: TaskAttribution; preparedRoles: RoleIdentity[] | null; writeTasks: { id: number; acceptance: number; }[]; taskEffect?: boolean; effectsPending?: number; }>;
}

export function createDaemonQuotaStartup(scope: DaemonQuotaStartupScope) {
  const requestCheckpoint = (peer: PeerId, reason: "quota" | "context", probe?: () => void): Promise<string | undefined> => {
    // One outstanding request per peer. A quota transition may proceed without a summary rather than steal a context waiter.
    if (scope.checkpointWaits.has(peer) || scope.recoveryActive() || scope.stopping) return Promise.resolve(undefined);
    const owner = scope.bus.peers.get(peer);
    const state = scope.bus.stateOf(peer);
    const session = scope.contextSession(peer);
    const generationFenced = !!owner && owner.checkpointUsesSessionGeneration !== false && "sessionGeneration" in owner;
    const generation = generationFenced ? owner.sessionGeneration : undefined;
    if (!owner || (generationFenced && generation === undefined) || (isWsPeer(owner) && owner.claiming) || (state !== "idle" && state !== "busy") || (reason === "context" && (!session || scope.turns.get(peer)?.private || scope.contextPii(peer)))) return Promise.resolve(undefined);
    const work = scope.board.list();
    // Repeated metadata patches naming the same owner do not create a new ownership epoch.
    const ownerEpoch = (task: Task): number | undefined => {
      let previous: Task["owner"] | undefined = task.owner, epoch: number | undefined;
      for (const [index, entry] of task.history.entries()) if (Object.hasOwn(entry, "owner") && entry.owner !== previous) { previous = entry.owner; epoch = index; }
      return epoch;
    };
    const ownedWork = work.filter(t => ["proposed", "in_progress", "changes_requested", "in_review"].includes(t.state) && t.owner === peer)
      .map(task => ({ id: task.id, created: task.created, epoch: ownerEpoch(task) }));
    const openWork = Boolean(ownedWork.length) || work.some(t => t.state === "in_review" && t.reviewer === peer);
    if (!openWork && !scope.bus.queued(peer) && !scope.bus.hasInFlight(peer) && state !== "busy") {
      if (reason === "quota") scope.log(`budget ${peer}: no open work, no checkpoint`);
      return Promise.resolve(undefined);
    }
    // The shadow probe reads the same admission path synchronously without starting a waiter.
    if (probe) {
      probe();
      return Promise.resolve(undefined);
    }
    const previousRefusal = scope.checkpointOwnershipRefusals.get(peer);
    if (previousRefusal) { clearTimeout(previousRefusal.timer); scope.checkpointOwnershipRefusals.delete(peer); }
    const requestId = randomUUID();
    const body = reason === "quota"
      ? `Checkpoint request: your quota window is almost used up and the hub is about to pause you. Finish the step you are on, write what you were doing, what is half done and what whoever continues must know to .agenthub/checkpoint.md, then call hub_checkpoint {summary} with the same text. Your open tasks will be handed to another peer; you will be resumed when the window resets. ${CHECKPOINT_FIELDS_SENTENCE}`
      : `Checkpoint request: your native context window is near the configured threshold. Finish the step you are on and call hub_checkpoint {summary, request_id: "${requestId}"} with what you were doing, what is half done and what a fresh session would need. This only saves a checkpoint; keep your tasks and session. The operator decides whether to continue or restart. ${CHECKPOINT_FIELDS_SENTENCE} Do not include private task text.`;
    const ask = newEnvelope(HUB, body, { to: [peer], kind: "budget", priority: "important" });
    return new Promise((resolve) => {
      const identityCurrent = () => !scope.stopping && !scope.recoveryActive() && scope.bus.peers.get(peer) === owner && (!generationFenced || owner.sessionGeneration === generation) && scope.contextSession(peer) === session;
      const peerCurrent = () => identityCurrent() && ["idle", "busy"].includes(scope.bus.stateOf(peer));
      const ownershipFailure = (): string | undefined => {
        if (!identityCurrent()) return undefined; // A changed session learns no prior request's task ids.
        for (const binding of ownedWork) {
          try {
            const task = scope.board.get(binding.id);
            if (!task || task.created !== binding.created) return `task #${binding.id} ownership is unavailable`;
            if (task.state === "cancelled") return `task #${binding.id} was cancelled`;
            if (task.owner !== peer || ownerEpoch(task) !== binding.epoch) return `task #${binding.id} ownership moved`;
          } catch { return `task #${binding.id} ownership is unavailable`; }
        }
        return undefined;
      };
      const valid = () => peerCurrent() && ownershipFailure() === undefined;
      const done = (summary: string | undefined, expired = false) => {
        const cause = !expired && summary === undefined ? ownershipFailure() : undefined;
        const current = scope.checkpointWaits.get(peer);
        if (cause && (!current || current.requestId === requestId)) {
          scope.checkpointOwnershipRefusals.set(peer, { requestId, reason, current: identityCurrent, cause, timer });
        } else {
          clearTimeout(timer);
          if (scope.checkpointOwnershipRefusals.get(peer)?.requestId === requestId) scope.checkpointOwnershipRefusals.delete(peer);
        }
        if (current?.requestId === requestId) scope.checkpointWaits.delete(peer);
        if (summary === undefined) scope.bus.withdraw(ask.id);
        resolve(summary);
      };
      const timer = setTimeout(() => done(undefined, true), scope.config.budget.checkpoint_timeout_s * 1000);
      scope.checkpointWaits.set(peer, { reason, requestId, session, valid, ownershipFailure, done });
      scope.bus.publish(ask);
    });
  };
  const rotationActivityAt = new Map<PeerId, number>();
  const markRotationActivity = (peer: PeerId) => { rotationActivityAt.set(peer, Date.now()); };
  const observeShadowRotation = shadowRotationObserver({
    config: () => scope.config.budget.rotate,
    owner: peer => scope.bus.peers.get(peer),
    enabled: peer => !scope.stopping && !scope.recoveryActive() && ["idle", "busy", "paused"].includes(scope.bus.stateOf(peer)),
    claudeChannel: peer => scope.definitionOf(peer)?.transport === "claude-channel",
    jcodeUnowned: peer => scope.jcodeDetached.has(peer) || scope.jcodeLaunches.has(peer) && !scope.ownedLaunchServing(peer),
    frontendProxy: scope.frontendProxyState,
    pendingDelivery: peer => scope.bus.hasUnsettledDelivery(peer),
    idleElapsed: (peer, measuredAt) => {
      const activityAt = Math.max(rotationActivityAt.get(peer) ?? scope.hubStartedAt, scope.activeAt.get(peer) ?? scope.hubStartedAt);
      if (scope.bus.peers.get(peer)?.state !== "idle" || activityAt >= measuredAt) return undefined;
      const idleSince = Math.max(activityAt, scope.turnEnded.get(peer) ?? scope.hubStartedAt);
      return Date.now() - idleSince;
    },
    checkpointEligible: peer => {
      let eligible = false;
      void requestCheckpoint(peer, "context", () => { eligible = true; });
      return eligible;
    },
    log: scope.log,
  });
  const contexts = new ContextWindows(scope.config.context, (peer, reading) => {
    if (!["idle", "busy"].includes(scope.bus.stateOf(peer)) || scope.recoveryActive() || scope.stopping) return false;
    scope.event({ type: "context_pressure", peer, source: reading.source, measuredAt: reading.measuredAt, used: reading.used!, window: reading.window });
    scope.notify(`context: ${peer} crossed ${Math.round(scope.config.context.gate * 100)}% (${reading.source}, measured ${new Date(reading.measuredAt).toISOString()}); the operator controls session continuation`);
    if (scope.definitionOf(peer)?.budget?.checkpoint === true) void requestCheckpoint(peer, "context").catch(() => {});
    return true;
  }, Date.now, observeShadowRotation);
  const PLATFORM = QUOTA_HANDOFF_PLATFORMS;
  const budgetFeedSeen = new Map<string, string>();
  const feedBudgetPauses = () => {
    for (const hold of budget.persistedPauseDigestRows()) {
      const key = `${conductorPeer(scope.config.roles)}:${hold.since}:${hold.resetsAt}`;
      if (budgetFeedSeen.get(hold.peer) !== key && scope.supervision.budgetPaused(hold.peer, hold.resetsAt)) budgetFeedSeen.set(hold.peer, key);
    }
  };
  const unsettledReviewerQuota = new Map<string, { account: string; peer: string }>();
  const quotaEvents = new QuotaEventFilter(scope.event);
  const budget = new Budget(join(scope.opts.stateDir, "hub.db"), scope.config.budget, instanceBudgetHooks({
    definitionOf: scope.definitionOf,
    allowSwitchedReading: (peer, _at, origin) => scope.definitionOf(peer)?.start.daemonPort === "codex-appserver" && !!origin?.processStamp,
    pause: (peer) => scope.bus.pause(peer),
    resume: (peer) => {
      if (!scope.manualPaused.has(peer) && !scope.conductorHolds.has(peer)) scope.bus.resume(peer);
      queueMicrotask(() => scope.tasks.refreshReviewerQuotaWaits());
    },
    requestCheckpoint: (peer) => requestCheckpoint(peer, "quota"),
    platformContext: async (peer) => {
      const platform = PLATFORM[scope.definitionOf(peer)?.kind ?? peer];
      if (!scope.config.memory.enabled || !platform) return undefined;
      const text = await scope.memory.contextInject(scope.chain, platform);
      return text?.startsWith("# [") ? `Recent ${platform} sessions in this project, from shared memory (the peer left no checkpoint):\n${trimToTokens(text.slice(Math.max(text.indexOf("\n### "), 0)).trim(), 800)}` : undefined;
    },
    attached: (peer) => scope.bus.peers.has(peer),
    // Somebody other than the paused peer has to be there, or the handoff would only leave its tasks without an owner.
    canHandOff: (peer) => ![...unsettledReviewerQuota.values()].some(row => row.account === scope.accountOf(peer)) && [...scope.bus.peers.keys()].some((id) => scope.handoffAccountOf(id) !== scope.handoffAccountOf(peer) && ["idle", "busy"].includes(scope.bus.stateOf(id))),
    // A reading that arrived through a file carries the file's time; a stale one must not look fresh in the export.
    // #683 U1: pauses, resumes and derived resets go to the event log, ids and numbers only.
    ledger: entry => scope.event(entry),
    reading: (peer, windows, hard, at) => { queueMicrotask(() => scope.tasks.refreshReviewerQuotaWaits()); quotaEvents.record(peer, windows.map((w) => ({ id: w.id, used: w.used, ...(w.resetsAt ? { resetsAt: w.resetsAt } : {}) })), hard, at); },
    handoff: async (peer, context, urgentOnly) => {
      // #1810: with `budget.cross_account_handoff` off, a peer of the same kind on another declared account is a sibling and never a target (owner or reviewer work).
      const siblings = handoffSiblings(peer, [...scope.bus.peers.keys()], scope.accountOf, scope.config.budget.cross_account_handoff !== false);
      const moves = (await scope.tasks.reassignForPause(peer, context, urgentOnly, siblings)).map(move => ({ ...move, from: peer }));
      for (const entry of handoffEvents(peer, moves, scope.peerAccountLabel, scope.accountOf)) scope.event(entry);
      return moves;
    },
    resumed: (record, renewal) => {
      // Coalesce unread notices without forgetting the public moves they carried.
      const moves = new Map<string, typeof record.moved[number]>();
      const earlier: string[] = [];
      const superseded: string[] = [];
      for (const env of scope.bus.snapshot(false).queues[record.peer] ?? []) {
        if (env.from !== HUB || env.kind !== "budget" || env.refs?.budgetResume !== record.peer) continue;
        for (const move of env.refs.budgetResumeMoves ?? []) moves.set(JSON.stringify([move.id, move.role, move.to, move.title]), move);
        earlier.push(...(env.refs.budgetResumeEarlier ?? []));
        // A notice written by an older hub has no structured moves: retain its whole public text.
        if (!env.refs.budgetResumeMoves) earlier.push(env.body);
        superseded.push(env.id);
      }
      for (const move of record.moved) moves.set(JSON.stringify([move.id, move.role, move.to, move.title]), move);
      const unreadMoves = [...moves.values()];
      if (!renewal && scope.definitionOf(record.peer)?.budget?.resetSoftTokensOnResume) kimiUsage.reset(); // a new window: the old counts would pause it again at once
      const moved = unreadMoves.length ? `While you were paused these moved: ${unreadMoves.map((m) => `${m.title} (${m.role} -> ${m.to ?? "nobody"})`).join("; ")}. They stay where they are; ask the user if you should take one back.` : earlier.length ? "Moves from earlier pauses are preserved in the unread notices below." : "Nothing was moved while you were paused.";
      scope.bus.publish(newEnvelope(HUB, `${renewal ? "Your quota readings were renewed and the hub has resumed you" : "Your quota window has reset and the hub has resumed you"} (paused since ${new Date(record.since).toLocaleTimeString()}, ${record.reason}). ${moved}${earlier.length ? ` Earlier unread resume notices: ${earlier.join("\n")}` : ""} Messages queued for you follow.`, { to: [record.peer], kind: "budget", priority: "important", refs: { budgetResume: record.peer, budgetResumeMoves: unreadMoves, ...(earlier.length ? { budgetResumeEarlier: earlier } : {}) } }));
      // Publish the complete replacement before removing its evidence. A failed write keeps the old notices.
      for (const id of superseded) scope.bus.withdraw(id);
    },
    notify: (line) => { scope.notify(line); feedBudgetPauses(); },
  }, scope.accountMembers, scope.accountOf));
  budget.setRecoveryHold(scope.recoveryActive());
  // Share the single streaming startup pass; quota, Kimi and token-window replay keep their existing predicates.
  scope.startupTimings.mark("budget");
  const startupEvents = scope.startupSeeds.events;
  budget.seedResets(startupEvents.flatMap(e => e.type === "quota_reset" ? [{ peer: e.peer, window: e.window, ...(e.resetsAt !== undefined ? { resetsAt: e.resetsAt } : {}) }] : []));
  // #285 phase 2: Kimi's consumption is the hub's own count of its session wire log (`src/adapters/kimi-wire-usage.ts`), not an ACP total.
  const softTokenAccount = (peer: string): boolean => scope.definitionOf(baseAccount(scope.accountOf(peer)))?.budget?.resetSoftTokensOnResume === true;
  const softTokenBudget = scope.adapterCatalog.definitions.find(def => def.budget?.resetSoftTokensOnResume)?.budget;
  const softTokenRenewalAt = () => softTokenBudget && budget.renewalAt(softTokenBudget.account);
  const kimiEvents = new KimiEventWriter({ append: scope.event, read: () => readEvents(join(scope.opts.stateDir, "events.jsonl")) }, startupEvents);
  const kimiUsage = new KimiUsage({
    home: scope.opts.kimiHome ?? process.env.KIMI_CODE_HOME ?? join(homedir(), ".kimi-code"),
    now: () => Date.now(),
    ceiling: () => scope.config.budget.kimi_tokens_5h,
    renewalAt: softTokenRenewalAt,
    session: peer => scope.contextSession(peer),
    schedule: scope.opts.kimiUsageScheduler ?? ((delay, run) => {
      const timer = setTimeout(run, delay); timer.unref?.();
      return () => clearTimeout(timer);
    }),
    record: (peer, row, counted, attributed) => {
      kimiEvents.write(peer, row, counted, attributed);
      scope.applyKimiTokens(peer, counted, attributed);
    },
    report: (peer, window) => budget.reportKimiCount(peer, window),
    forget: peer => budget.forget(peer, "tokens", "count"),
    notice: line => scope.notify(line),
  });
  scope.startupCleanup.push(() => kimiUsage.stop());
  const kimiResumedAt = Math.max(0, ...startupEvents.flatMap(e => e.type === "budget_resume" && scope.definitionOf(e.peer)?.budget?.resetSoftTokensOnResume ? [Date.parse(e.at)] : []).filter(Number.isFinite));
  kimiUsage.seed(kimiSeedRows(startupEvents, kimiResumedAt, softTokenRenewalAt()));
  if (!scope.reviewerJournalComplete) {
    // ponytail: a damaged journal cannot prove which owned attempts settled. Keep soft counts unknown;
    // recovery needs a verified settlement, not a guessed expiry from a host start/cap timestamp.
    for (const peer of scope.SUPPORTED_PEERS.filter(softTokenAccount)) kimiUsage.reviewerReplayIncomplete(peer);
  }
  for (const row of startupEvents) if (row.type === "reviewer_accounting" && softTokenAccount(row.peer)) {
    if (/^[a-f0-9]{32}$/.test(row.attempt) && ["started", "complete", "unknown"].includes(row.outcome))
      kimiUsage.reviewerAccounting(row.peer, row.attempt, row.outcome);
    else kimiUsage.reviewerReplayIncomplete(row.peer);
  }
  scope.startupTimings.mark("usage_seed");
  /** Why a peer shows no number (no quota, nothing read yet): one line each, from the definition and the counters, never from a log's text. */
  const reviewerBudgetView = () => {
    if (scope.config.review.gate === undefined) return undefined; // Legacy embedded hosts do not inject reviewer quota admission.
    const policy = { gate: scope.config.review.gate, unknownQuota: scope.config.review.unknown_quota ?? DEFAULT_REVIEW_UNKNOWN_QUOTA };
    return { gate: policy.gate, unknown_quota: policy.unknownQuota, rule: reviewBudgetPolicyDescription(policy) };
  };
  const budgetPeerNotes = (): BudgetPeerNote[] => {
    const quota = budget.status();
    const peers = [...new Set([...scope.bus.knownPeers().filter(peer => scope.bus.peers.has(peer) && scope.bus.stateOf(peer) !== "offline"), ...Object.keys(quota)])].filter(peer => peer !== USER && peer !== HUB);
    return budgetNotes({ peers, windows: peer => quota[scope.accountOf(peer)]?.windows.length ?? 0, definition: peer => scope.definitionOf(peer), softTokens: () => kimiUsage.status(),
      hubTokens5h: peer => scope.hubTokenWindows.get(peer)?.sum(Date.now()) });
  };
  /** A peer whose definition keeps host-owned soft token accounting (Kimi): its rows are read at a turn start (the floor), a turn end, a usage_update and a bounded delayed drain. */
  const softTokenPeer = (peer: PeerId): boolean => !!scope.definitionOf(peer)?.budget?.resetSoftTokensOnResume;
  const collectKimiUsage = (peer: PeerId, terminal = false): void => { if (!softTokenPeer(peer)) return; try { kimiUsage.collect(peer, false, terminal); } catch (error) { scope.log(`kimi usage: ${(error as Error).name}`); } };
  scope.startupCleanup.push(() => budget.close());

  return {
    budget,
    budgetFeedSeen,
    contexts,
    markRotationActivity,
    startupEvents,
    feedBudgetPauses,
    budgetPeerNotes,
    kimiUsage,
    reviewerBudgetView,
    softTokenPeer,
    collectKimiUsage,
    unsettledReviewerQuota,
    softTokenAccount,
    quotaEvents,
  };
}
