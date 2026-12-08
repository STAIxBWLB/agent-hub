import { type HubEvent } from "./events.ts";
import { type BriefTask } from "../memory/brief.ts";
import { recallMemoryLines, aggregateUse, orderByUse } from "../memory/recall.ts";
import { type Bus } from "./bus.ts";
import { sanitize, type PeerId } from "./envelope.ts";
import { type MemoryClient } from "../memory/client.ts";
import { recallFor } from "../memory/recall.ts";
import { type CandidateStore, type GoalView } from "@staix/agent-mem";
import { nativeRecall } from "../memory/recall.ts";
import { type HubConfig } from "./config.ts";
import type { MemoryStore } from "@staix/agent-mem";

interface DaemonPrefaceScope {
  readonly bus: Bus;
  readonly candidates: CandidateStore | undefined;
  readonly chain: string[];
  readonly checkMemory: () => void | undefined;
  readonly config: HubConfig;
  readonly contextPii: (peer: PeerId) => boolean;
  readonly event: (e: HubEvent) => boolean;
  readonly goalLine: (g: GoalView) => string;
  readonly log: (line: string) => void;
  readonly memory: MemoryClient;
  readonly memoryProject: string;
  readonly memoryStore: MemoryStore | undefined;
  readonly projectRecordRecall: (peer: PeerId, original: string, tokens: number) => import("../memory/recall.ts").RecordRecallProjection | undefined;
  readonly recalled: Set<string>;
  readonly recordReadAllowed: (task?: BriefTask, cwd?: string) => boolean;
  readonly recordReadCwd: (task?: Pick<BriefTask, "owner">) => string;
  readonly recordReadVersion: (task?: BriefTask) => string;
  readonly reviewObserverInput: (peer: PeerId) => boolean;
  readonly reviewOnlyPeer: (peer: string) => boolean;
  readonly screenMemory: <T extends { title: string | null; text: string; }>(vs: T[]) => T[];
  readonly staleness: () => (about: readonly string[]) => boolean;
}

export function createDaemonPreface(scope: DaemonPrefaceScope) {
  async function ensurePreface(peer: PeerId): Promise<void> {
    if ((!scope.config.memory.enabled && !scope.memoryStore) || scope.recalled.has(peer) || scope.reviewOnlyPeer(peer)) return; // #223 R2: no shared memory in a fresh review
    // The hub's own long-term decisions, contracts and fails lead; amem's curated short-term notes follow, each with half the budget.
    let own: string | undefined, orderedByUse = false;
    try {
      scope.checkMemory();
      // This project's active long-term tasks lead, then its latest long-term decisions, contracts and fails.
      const goals = scope.memoryStore ? scope.screenMemory(scope.memoryStore.goals(scope.memoryProject).filter((g) => g.state !== "done" && g.state !== "dropped").map((g) => ({ ...g, text: "" }))).map(scope.goalLine) : [];
      // Entries and titles are agents' words from any synced machine: one line each, and no forged message header.
      // #1330: order by observed use. Counter rows are per delivery, so they are summed per entry first; any read failure, a missing sidecar or a setting of 0 keeps the store order.
      let usage: ReturnType<typeof aggregateUse> | undefined;
      const unusedAfter = scope.config.memory.preface_unused_after ?? 20;
      if (scope.candidates && unusedAfter > 0) { try { usage = aggregateUse(scope.candidates.counters(scope.memoryProject)); } catch { usage = undefined; } }
      orderedByUse = usage !== undefined && usage.size > 0;
      own = scope.memoryStore ? nativeRecall([...goals, ...recallMemoryLines(scope.screenMemory(scope.memoryStore.list({ project: scope.memoryProject, tier: "long", limit: Number.MAX_SAFE_INTEGER }).filter((v) => v.kind !== "finding")), 30, scope.staleness(), notes => orderByUse(notes, usage, unusedAfter))], scope.config.memory.enabled ? Math.floor(scope.config.memory.inject_tokens / 2) : scope.config.memory.inject_tokens, (line) => sanitize(line.replace(/\s+/g, " "))) : undefined;
    }
    catch (e) { scope.log(`hub memory recall failed: ${(e as Error).message}`); }
    const recordRecallTask: BriefTask = { owner: peer, title: "", refs: {} };
    const recordRecallAllowed = () => !scope.reviewOnlyPeer(peer) && !scope.contextPii(peer) && !scope.reviewObserverInput(peer) && scope.recordReadAllowed(undefined, scope.recordReadCwd(recordRecallTask));
    const recordRecallTokens = own ? Math.ceil(scope.config.memory.inject_tokens / 2) : scope.config.memory.inject_tokens;
    const theirs = scope.config.memory.enabled ? await recallFor(peer, scope.memory, scope.chain, recordRecallTokens, {
      allowed: recordRecallAllowed, policyVersion: () => scope.recordReadVersion(recordRecallTask),
      project: original => scope.projectRecordRecall(peer, original, recordRecallTokens),
      observe: counts => { if (recordRecallAllowed()) scope.log(`records recall before=${counts.beforeBytes} after=${counts.afterBytes}`); },
    }) : undefined;
    const block = [own, theirs].filter(Boolean).join("\n\n");
    if (!block || scope.recalled.has(peer)) return; // nothing yet (worker down, no memory): the peer's next session tries again
    scope.recalled.add(peer);
    scope.bus.preface(peer, block);
    // #1330: the size of what was injected and whether use reordered it, as numbers only, so the preface can be measured before and after.
    scope.event({ type: "preface", peer, bytes: Buffer.byteLength(block), lines: block.split("\n").filter(line => line.startsWith("mem:")).length, ordered: orderedByUse });
    scope.log(`recall ${peer}: ${block.length} chars`);
  }

  return {
    ensurePreface,
  };
}
