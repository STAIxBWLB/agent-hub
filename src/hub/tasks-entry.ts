// #2305. Observe committed transitions outside the write that triggered them.
// Selection stays read-only, including the availability preview used in planner notices.
import type { Task } from "./board.ts";
import { heldEntry, type EntryHold } from "./build-entry.ts";
import { plannedStartPending } from "./task-sweep.ts";
import type { TasksDeps } from "./tasks-types.ts";

interface EntryHost {
  enqueue(run: () => Promise<void>): void;
  blocked(task: Task): EntryHold | undefined;
  park(task: Task, hold: EntryHold): void;
  eligible(task: Task): boolean;
  wake(task: Task): Promise<void>;
}

export class EntryHolds {
  private readonly queued = new Set<number>();

  constructor(private readonly d: TasksDeps, private readonly host: EntryHost) {}

  private scanned = false;

  /** Includes upgraded, already waiting cards on the first attachment. */
  scan(): void {
    if (this.scanned || this.d.sdlc?.config().mode !== "enforce") return;
    this.scanned = true;
    for (const task of [...this.d.board.list("backlog"), ...this.d.board.list("proposed")]) this.observe(task);
  }

  observe(task: Task, previous?: Task): void {
    if (task.owner || task.state !== "backlog" && task.state !== "proposed" || task.needsPerson || task.draft
      || this.queued.has(task.id) || this.d.sdlc?.config().mode !== "enforce") return;
    const episode = heldEntry(task);
    const hold = this.host.blocked(task);
    if (hold) {
      if (hold.code === episode) return;
    } else if (previous ? !this.host.blocked(previous) : !episode) return;
    // A proposal has its own assignment admission. Only track the subsequent hold or a real selection attempt here.
    if (!episode && (this.d.autoPull?.() !== true || !hold && task.state === "proposed")) return;
    this.queued.add(task.id);
    this.host.enqueue(async () => {
      this.queued.delete(task.id);
      const row = this.d.board.get(task.id);
      if (!row || row.created !== task.created || row.owner || row.state !== task.state || row.draft || row.pinned || row.needsPerson
        || this.d.sdlc?.config().mode !== "enforce" || this.d.sweepHeld?.() || this.d.bus.isRecoveryHeld || this.d.bus.storageError
        || plannedStartPending(row, this.d.now?.() ?? Date.now()) || !this.host.eligible(row)) return;
      const current = this.host.blocked(row);
      if (current) this.host.park(row, current);
      else if (heldEntry(row) || previous && this.host.blocked(previous)) await this.host.wake(row);
    });
  }
}
