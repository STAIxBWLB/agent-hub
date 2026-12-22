import { readStartupEventSeeds } from "./startup-event-seeds.ts";
import { type StartupTimings } from "./startup-timing.ts";
import { lastEventTime, rotateEventsIfLarge } from "./log-rotation.ts";
import { join } from "node:path";
import { reviewerAccountingRelevant } from "./review-budget.ts";
import { type Board } from "./board.ts";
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

/**
 * #1546, #2375: which event segments may be dropped, and what the in-memory reviewer-accounting journal loses with each. The oldest segment is
 * kept while something still needs its events, so the log grows past its bound until that ends: (1) a task that has started and is open (a
 * card still in backlog or proposed has only its proposal in the log), (2) a task that closed but still waits for its research record
 * (`researchPending`), (3) a segment with a line that does not parse (the reviewer-accounting integrity could not be recomputed). The floor is
 * read once, and only when a segment would actually be dropped, so an idle pass reads no board row.
 */
// used-by: test/log-rotation.test.ts
export function createEventRetention(board: Pick<Board, "eventRetentionFloor">, pending: readonly number[], reviewerJournalRows: unknown[]) {
  const accountingRowsOf = new Map<string, number>();
  let floor: number | null | undefined, read = false;
  return {
    keepOldest: (oldest: { path: string }) => {
      if (!read) { read = true; floor = board.eventRetentionFloor(pending); }
      if (floor === null) return "task history is unreadable";
      const earliest = floor ?? Infinity;
      const last = lastEventTime(oldest.path);
      if (last === undefined || last >= earliest) return "an open task's events are in it";
      const seeds = readStartupEventSeeds(oldest.path);
      if (!seeds.complete) return "a line in it did not parse, so its reviewer accounting cannot be recomputed";
      accountingRowsOf.set(oldest.path, seeds.events.filter(row => reviewerAccountingRelevant(row)).length);
      return undefined;
    },
    onDrop: (segment: { path: string }) => { const rows = accountingRowsOf.get(segment.path) ?? 0; accountingRowsOf.delete(segment.path); reviewerJournalRows.splice(0, rows); },
  };
}

export function createDaemonUsageRotation(scope: DaemonUsageRotationScope) {
  /**
   * #1546: the event log rotates by size (`createEventRetention` decides which segments may go). A dropped segment also leaves the in-memory
   * reviewer-accounting journal, so the integrity a controlled restart saves equals what its replay of the kept segments yields
   * (`reviewerAccountingIntegrity` binds the row counts). The daemon is the only appender, and `renameSync` runs between two synchronous appends.
   */
  const rotateEventLog = () => {
    try {
      const result = rotateEventsIfLarge(join(scope.opts.stateDir, "events.jsonl"), createEventRetention(scope.board, [...scope.researchPending.keys()], scope.reviewerJournalRows));
      if (result.rotated) scope.log(`events.jsonl rotated${result.dropped.length ? `; dropped ${result.dropped.map(segment => basename(segment.path)).join(", ")}` : ""}${result.kept ? `; kept ${basename(result.kept.segment.path)} (${result.kept.reason})` : ""}`);
    } catch (error) { scope.log(`events.jsonl rotation failed: ${sanitize((error as Error).message).slice(0, 160)}`); }
  };
  rotateEventLog();
  let reportedCopyError: string | undefined;
  const pollUsageRollup = () => {
    try { scope.usageRollup.poll(); } catch (error) { scope.log(`usage roll-up pass failed: ${(error as Error).message.slice(0, 120)}`); }
    // #2373: a failed dedupe-table copy is retried on every pass; say so once per distinct message so a permanent failure is not silent.
    const copyError = scope.usageRollup.copyError;
    if (copyError && copyError !== reportedCopyError) scope.log(`usage roll-up dedupe-table copy failed, will retry: ${sanitize(copyError).slice(0, 120)}`);
    reportedCopyError = copyError;
  };
  pollUsageRollup();
  scope.startupTimings.mark("usage_rollup");

  return {
    pollUsageRollup,
    rotateEventLog,
  };
}
