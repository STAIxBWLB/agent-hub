import type { StampedEvent } from "./events.ts";
import { type StartupTimings } from "./startup-timing.ts";
import { homeTag } from "./home-tag.ts";
import { accountKey, isClaudeAccountKind } from "./accounts.ts";
import { ADAPTERS } from "../adapters/registry.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type HubEvent, type RoleIdentity } from "./events.ts";
import { type KimiRowAttribution } from "./kimi-usage.ts";
import { TokenWindow } from "./token-window.ts";
import { type Budget, readNativeQuota } from "./budget.ts";
import { statSync } from "node:fs";
import { type TaskAttribution } from "./attribution.ts";
import { type PeerId } from "./envelope.ts";
import { type HeadMoveCursor } from "./snapshots.ts";
import { type HubConfig } from "./config.ts";
import type { DaemonOptions } from "./daemon.ts";
import type { AdapterDefinition } from "../adapters/registry-types.ts";

interface DaemonUsageRuntimeScope {
  readonly budget: Budget;
  readonly config: HubConfig;
  readonly definitionOf: (peer: string) => AdapterDefinition | undefined;
  readonly event: (e: HubEvent) => boolean;
  readonly opts: DaemonOptions;
  readonly startupEvents: StampedEvent[];
  readonly startupTimings: StartupTimings;
  readonly supervisionTurns: Map<string, { id: string; at: number; tokens?: number; session?: string; nativeTurn?: string; }>;
  readonly taskAttribution: (peer: PeerId, delivery?: number | undefined) => TaskAttribution;
  readonly turns: Map<string, { capture?: boolean; id: string; start: number; tokens: number; tree?: string; head?: string | null; commit?: string | null; branches?: string; writeScope?: boolean; reflog?: HeadMoveCursor; snapshotMs?: number; private?: boolean; deliveryTask?: number; attribution: TaskAttribution; preparedRoles: RoleIdentity[] | null; writeTasks: { id: number; acceptance: number; }[]; taskEffect?: boolean; effectsPending?: number; }>;
}

export function createDaemonUsageRuntime(scope: DaemonUsageRuntimeScope) {
  /** Tokens a peer used, as increments. */
  let codexUsageSeq = 0; // per hub run: with the run id and peer it names one usage record
  // #285 AC6: a peer with no provider quota (Pi, local) still shows what the hub counted for it in the last 5 h, as information, never as a meter or a gate.
  const hubTokenWindows = new Map<PeerId, TokenWindow>();
  const noQuotaPeer = (peer: PeerId): boolean => !!scope.definitionOf(peer)?.budget?.noQuotaReason;
  const hubTokenWindow = (peer: PeerId): TokenWindow => hubTokenWindows.get(peer) ?? hubTokenWindows.set(peer, new TokenWindow(5 * 3_600_000)).get(peer)!;
  // Replayed through `seed`, which skips rows older than 5 h before inserting any: a long-lived project's whole log costs one pass, not one search per row.
  scope.startupTimings.mark("token_runtime");
  const seedNow = Date.now(), seedRows = new Map<PeerId, { at: number; n: number }[]>();
  for (const e of scope.startupEvents) if (e.type === "tokens" && noQuotaPeer(e.peer)) (seedRows.get(e.peer) ?? seedRows.set(e.peer, []).get(e.peer)!).push({ at: Date.parse(e.at), n: e.n });
  for (const [peer, rows] of seedRows) hubTokenWindow(peer).seed(rows, seedNow);
  const applyKimiTokens = (peer: PeerId, n: number, attributed: KimiRowAttribution): void => {
    if (n > 0 && noQuotaPeer(peer)) hubTokenWindow(peer).add(Date.now(), Math.round(n));
    const supervisionTurn = scope.supervisionTurns.get(peer);
    if (supervisionTurn && Number.isFinite(n) && n >= 0 && (supervisionTurn.nativeTurn ?? supervisionTurn.id) === attributed.turn) supervisionTurn.tokens = (supervisionTurn.tokens ?? 0) + n;
    if (n > 0) {
      const turn = scope.turns.get(peer);
      if (turn && turn.id === attributed.turn) turn.tokens += n;
    }
  };
  scope.startupTimings.mark("token_seed");
  const addTokens = (peer: PeerId, n: number, task?: number, measured?: TaskAttribution): number => {
    if (n > 0 && noQuotaPeer(peer)) hubTokenWindow(peer).add(Date.now(), Math.round(n));
    const supervisionTurn = scope.supervisionTurns.get(peer);
    if (supervisionTurn && Number.isFinite(n) && n >= 0 && (!measured || (supervisionTurn.nativeTurn ?? supervisionTurn.id) === measured.turn)) {
      supervisionTurn.tokens = (supervisionTurn.tokens ?? 0) + n;
    }
    if (n > 0) {
      scope.event({ type: "tokens", peer, n, ...(measured ?? scope.taskAttribution(peer, task)) });
      const turn = scope.turns.get(peer);
      if (turn && (!measured || turn.id === measured.turn)) turn.tokens += n;
    }
    return n;
  };
  // Claude's numbers arrive through the status line tee `ahub claude` installs (src/cli/statusline-tee.ts).
  let claudeUsageSeen = 0;
  const accountUsageSeen = new Map<string, number>();
  const pollAccountUsage = () => {
  // #1810: one reading per declared claude account, from the file its home's sessions tee. Keyed `claude:<label>`; a reading for an undeclared home stays with the bare key above.
    for (const [label, declared] of Object.entries(scope.config.accounts ?? {})) {
      if (!isClaudeAccountKind(declared.kind)) continue;
      try {
        const file = join(scope.opts.stateDir, `claude-usage.${homeTag(declared.home)}.json`);
        const mtime = statSync(file).mtimeMs;
        if (accountUsageSeen.get(label) === mtime) continue;
        accountUsageSeen.set(label, mtime);
        const usage = JSON.parse(readFileSync(file, "utf8"));
        for (const adapter of ADAPTERS.filter(adapter => adapter.transport === "claude-channel")) {
          const windows = readNativeQuota(adapter, usage.rate_limits);
          if (windows) scope.budget.report(accountKey(adapter.kind, label), windows, false, Number(usage.at) || mtime, undefined);
        }
      } catch {
        // this account has no session yet, or a half-written file: next round
      }
    }
  };

  return {
    applyKimiTokens,
    hubTokenWindows,
    pollAccountUsage,
    get claudeUsageSeen() { return claudeUsageSeen; },
    set claudeUsageSeen(value: typeof claudeUsageSeen) { claudeUsageSeen = value; },
    hubTokenWindow,
    noQuotaPeer,
    addTokens,
    get codexUsageSeq() { return codexUsageSeq; },
    set codexUsageSeq(value: typeof codexUsageSeq) { codexUsageSeq = value; },
  };
}
