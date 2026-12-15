import { type StartupTimings } from "./startup-timing.ts";
import { pathEvidence, transcriptPersisted } from "./claude-state.ts";
import { join } from "node:path";
import { homedir } from "node:os";
import { claudeReportedTokens, readClaudeTranscriptUsage } from "./usage.ts";
import { lstatSync } from "node:fs";
import { type Bus } from "./bus.ts";
import { type TaskAttribution } from "./attribution.ts";
import { eventTurnId, type OpenHubTurn } from "./turn-attribution.ts";
import { type PeerId } from "./envelope.ts";
import { VERSION } from "../version.ts";
import type { DaemonOptions } from "./daemon.ts";
import type { InstanceConfig } from "./instances.ts";
import type { AdapterDefinition } from "../adapters/registry-types.ts";
import type { HubEvent, StampedEvent } from "./events.ts";
import type { readStartupEventSeeds } from "./startup-event-seeds.ts";
import type { NativeTurnStart } from "./control/scope.ts";

/** A channel delivery can precede the first observed PreToolUse. This is not a turn start. */
export interface ChannelDelivery {
  at: number;
  hookAt: number;
  session: string;
  launch: string;
  task: number;
}

export function channelDeliveryAtHook(
  pushed: { at: number; generation?: string | number; task?: number } | undefined,
  hook: NativeTurnStart | undefined, previousEnd: number | undefined, attribution: TaskAttribution,
): ChannelDelivery | undefined {
  if (!hook || !pushed || pushed.generation !== hook.generation || pushed.at <= (previousEnd ?? 0) || pushed.at > hook.at) return;
  if (pushed.task === undefined || attribution.attribution !== "single_open" || pushed.task !== attribution.task) return;
  return { at: pushed.at, hookAt: hook.at, session: hook.session, launch: hook.launch, task: pushed.task };
}

interface DaemonProfileUsageScope {
  readonly addTokens: (peer: PeerId, n: number, task?: number, measured?: TaskAttribution) => number;
  readonly bus: Bus;
  readonly channelPeers: string[];
  readonly claudeSession: (peer: string) => { sessionId?: string; transcriptPath?: string; launchId?: string; };
  readonly claudeVersion: () => string | undefined;
  readonly declarations: Readonly<Record<string, InstanceConfig>>;
  readonly definitionOf: (peer: string) => AdapterDefinition | undefined;
  readonly event: (e: HubEvent) => boolean;
  readonly intervals: NodeJS.Timeout[];
  readonly openTurn: (peer: PeerId) => (OpenHubTurn & { channelDelivery?: ChannelDelivery }) | undefined;
  readonly opts: DaemonOptions;
  readonly startupEvents: StampedEvent[];
  readonly startupSeeds: ReturnType<typeof readStartupEventSeeds>;
  readonly startupTimings: StartupTimings;
  readonly taskAttribution: (peer: PeerId, delivery?: number | undefined) => TaskAttribution;
  readonly turnFree: () => boolean;
}

export function createDaemonProfileUsage(scope: DaemonProfileUsageScope) {
  /**
   * A peer's split profile (issue #109): the hub's version, its agent's, and the hook profile, which is the hub's own (a
   * turn-free project runs the facts hooks in Claude and steers facts into Codex). Undefined while a version is unknown.
   * ponytail: the user's and plugins' hooks are not seen here, and only Claude and Codex report a version; read hooks
   * from the native records, as the benchmark ledger does, and add other agents' versions when a pair needs them.
   */
  function splitProfile(peer: PeerId): string | undefined {
    try {
      const adapter = scope.definitionOf(peer);
      const version = adapter?.start.version?.({ instance: peer, peer: scope.bus.peers.get(peer), observedVersion: adapter.transport === "claude-channel" ? scope.claudeVersion() : undefined, env: Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)) });
      return version ? `hub ${VERSION}; ${peer} ${version}; ${scope.turnFree() ? "turn-free" : "advisory"}` : undefined; // the regime in force: a PII task suspends turn-free
    } catch { return undefined; } // asked before the daemon finished starting
  }
  /** Claude persists projects/<slug>/<sessionId>.jsonl only with the first turn. Prefer the
   * path Claude itself reported through the status line; fall back to the slug computation. */
  // ponytail: the version probe reads the builtin claude peer only; extend per peer if an instance's version matters (#450 I3).
  const claudeTranscriptPersisted = (peer: string, sessionId: string): boolean => transcriptPersisted(scope.claudeSession(peer), sessionId, Object.hasOwn(scope.declarations, peer),
    join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "projects", scope.opts.cwd.replace(/[^a-zA-Z0-9]/g, "-"), `${sessionId}.jsonl`), path => pathEvidence(path, lstatSync));
  // Optional native usage: only the instance-fenced explicit Claude session is read.
  // IDs persist in telemetry, so a restart/resume never counts the same native message twice.
  scope.startupTimings.mark("services");
  const claudeNativeUsageSeen = scope.startupSeeds.claudeNativeUsageSeen;
  scope.startupTimings.mark("transcript_usage_seed");
  const agyNativeUsageSeen = new Set(scope.startupEvents.filter(e => e.type === "usage" && e.source === "agy_transcript").map(e => (e as { id: string }).id));
  const agyTurnContext = new WeakMap<object, { hubTurnId?: string; baseline: number; attribution: TaskAttribution }>();
  const collectClaudeUsage = () => { for (const peer of scope.channelPeers) {
    const session = scope.claudeSession(peer);
    if (!session.sessionId || !session.transcriptPath) continue;
    const origin = scope.openTurn(peer);
    for (const record of readClaudeTranscriptUsage(session.sessionId, session.transcriptPath)) {
      if (claudeNativeUsageSeen.has(record.id)) continue;
      claudeNativeUsageSeen.add(record.id);
      // Advisory channels can run without native turn hooks. Preserve their write-time board fallback,
      // but never give a delayed row the task or turn of a newer, observed turn.
      const at = record.at ? Date.parse(record.at) : NaN;
      const current = scope.openTurn(peer);
      const turn = at <= Date.now() ? eventTurnId(origin, current, at) : undefined;
      const live = scope.taskAttribution(peer);
      // A tool-using response can already be on disk when PreToolUse opens the turn. Keep the
      // same board credit as a poll just before that hook, without inventing an earlier turn ID.
      const delivery = origin?.channelDelivery;
      const beforeHook = delivery && current?.id === origin.id && delivery.session === session.sessionId
        && delivery.launch === (session.launchId ?? "") && delivery.task === live.task
        && at >= delivery.at && at <= delivery.hookAt && at < origin.startedAt && at <= Date.now();
      const boardOnly = live.attribution === "single_open" && ((!origin && !current && live.turn === undefined) || beforeHook);
      const measured: TaskAttribution = turn ? { ...live, turn }
        : boardOnly ? { attribution: "single_open", task: live.task, ...(live.pii ? { pii: true } : {}) }
        : { attribution: "unattributed", ...(live.pii ? { pii: true } : {}) };
      const reported = claudeReportedTokens(record.usage);
      if (reported !== undefined) scope.addTokens(peer, reported, undefined, measured);
      scope.event({ type: "usage", peer, source: "claude_transcript", id: record.id, ...record.usage, ...measured, ...(record.servedModel ? { servedModel: record.servedModel } : {}), ...(record.at ? { measuredAt: record.at } : {}) });
    }
  } };
  const claudeUsageTimer = setInterval(collectClaudeUsage, 2000);
  claudeUsageTimer.unref(); scope.intervals.push(claudeUsageTimer);

  return {
    splitProfile,
    agyNativeUsageSeen,
    agyTurnContext,
    claudeTranscriptPersisted,
    collectClaudeUsage,
  };
}
