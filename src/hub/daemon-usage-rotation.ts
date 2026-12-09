import { readStartupEventSeeds } from "./startup-event-seeds.ts";
import { type StartupTimings } from "./startup-timing.ts";
import { lastEventTime, rotateEventsIfLarge } from "./log-rotation.ts";
import { join } from "node:path";
import { reviewerAccountingRelevant } from "./review-budget.ts";
import { type Board, isClosedTaskState, taskHasStarted } from "./board.ts";
import { type UsageRollup } from "./usage-rollup.ts";
import { basename } from "node:path";
import { sanitize } from "./envelope.ts";
import type { DaemonOptions } from "./daemon.ts";

interface DaemonUsageRotationScope {
  readonly board: Board;
  readonly log: (line: string) => void;
  readonly opts: DaemonOptions;
  readonly researchPending: Map<number, { since: number; timer: ReturnType<typeof setTimeout>; }>;
  readonly reviewerJournalRows: unknown[];
  readonly startupTimings: StartupTimings;
  readonly usageRollup: UsageRollup;
}

export function createDaemonUsageRotation(scope: DaemonUsageRotationScope) {
  /**
   * #1546: the event log rotates by size. The oldest segment is kept while something still needs its events, so the log grows past its bound until that ends: (1) a task that has started and is open
   * (a card still in backlog or proposed has only its proposal in the log), (2) a task that closed but still waits for its research record (`researchPending`), (3) a segment with a line that does not parse (the
   * reviewer-accounting integrity below could not be recomputed). A dropped segment also leaves the in-memory reviewer-accounting journal, so the integrity a controlled restart saves equals what its replay
   * of the kept segments yields (`reviewerAccountingIntegrity` binds the row counts). The daemon is the only appender, and `renameSync` runs between two synchronous appends.
   */
  const accountingRowsOf = new Map<string, number>();
  const rotateEventLog = () => {
    try {
      const needed = scope.board.list().filter(task => (!isClosedTaskState(task.state) && (task.state !== "backlog" && task.state !== "proposed" || taskHasStarted(task))) || scope.researchPending.has(task.id));
      const earliest = needed.length ? Math.min(...needed.map(task => task.created)) : Infinity;
      const result = rotateEventsIfLarge(join(scope.opts.stateDir, "events.jsonl"), {
        keepOldest: oldest => {
          const last = lastEventTime(oldest.path);
          if (last === undefined || last >= earliest) return "an open task's events are in it";
          const seeds = readStartupEventSeeds(oldest.path);
          if (!seeds.complete) return "a line in it did not parse, so its reviewer accounting cannot be recomputed";
          accountingRowsOf.set(oldest.path, seeds.events.filter(row => reviewerAccountingRelevant(row)).length);
          return undefined;
        },
        onDrop: segment => { const rows = accountingRowsOf.get(segment.path) ?? 0; accountingRowsOf.delete(segment.path); scope.reviewerJournalRows.splice(0, rows); },
      });
      if (result.rotated) scope.log(`events.jsonl rotated${result.dropped.length ? `; dropped ${result.dropped.map(segment => basename(segment.path)).join(", ")}` : ""}${result.kept ? `; kept ${basename(result.kept.segment.path)} (${result.kept.reason})` : ""}`);
    } catch (error) { scope.log(`events.jsonl rotation failed: ${sanitize((error as Error).message).slice(0, 160)}`); }
  };
  rotateEventLog();
  const pollUsageRollup = () => { try { scope.usageRollup.poll(); } catch (error) { scope.log(`usage roll-up pass failed: ${(error as Error).message.slice(0, 120)}`); } };
  pollUsageRollup();
  scope.startupTimings.mark("usage_rollup");

  return {
    pollUsageRollup,
    rotateEventLog,
  };
}
