import { type Board } from "./board.ts";
import { type Tasks } from "./tasks.ts";
import { type Bus } from "./bus.ts";
import { USER, type PeerId } from "./envelope.ts";
import { type HubConfig } from "./config.ts";

interface DaemonOwnerReleaseScope {
  readonly board: Board;
  readonly bus: Bus;
  readonly config: HubConfig;
  readonly hubStartedAt: number;
  readonly intervals: NodeJS.Timeout[];
  readonly log: (line: string) => void;
  readonly notify: (line: string) => void;
  readonly recoveryActive: () => boolean;
  releasing: boolean;
  readonly stopping: boolean;
  readonly tasks: Tasks;
}

export function createDaemonOwnerRelease(scope: DaemonOwnerReleaseScope) {
  // When each peer went offline; a peer never seen attached counts from hub start (issue #6).
  const offlineSince = new Map<PeerId, number>();
  const releaseGoneOwners = async () => {
    const limit = scope.config.tasks.release_after_min;
    if (scope.releasing || scope.stopping || scope.recoveryActive()) return;
    scope.releasing = true;
    try {
      await scope.tasks.releaseReady(); // #34: dependents a stop cut off between an approval and their assignment
      await scope.tasks.rescreen().catch((e: Error) => scope.log(`PII re-screen failed: ${e.message}`)); // #198: no verdict yet, nobody has it
      if (limit > 0) await releaseOwners(limit);
    } finally {
      scope.releasing = false;
    }
  };
  const releaseOwners = async (limit: number) => {
    const owners = new Set(scope.board.statusTasks().filter((t) => t.owner && ["proposed", "in_progress", "changes_requested"].includes(t.state)).map((t) => t.owner!));
    for (const owner of owners) {
      if (scope.stopping || scope.recoveryActive()) return;
      if (owner === USER || owner === "hub" || scope.bus.isPaused(owner) || scope.bus.stateOf(owner) !== "offline") continue;
      const since = offlineSince.get(owner) ?? scope.hubStartedAt;
      if (Date.now() - since < limit * 60_000) continue;
      const moved = await scope.tasks.releaseFromGone(owner, Math.round((Date.now() - since) / 60_000)).catch((e) => (scope.log(`releasing tasks of ${owner} failed: ${(e as Error).message}`), []));
      for (const m of moved) scope.notify(`task ${m.title} moved from ${owner} (offline) to ${m.to ?? "nobody"}`);
    }
  };
  const releaseTimer = setInterval(() => void releaseGoneOwners(), 60_000);
  releaseTimer.unref?.();
  scope.intervals.push(releaseTimer);

  return {
    offlineSince,
    releaseGoneOwners,
  };
}
