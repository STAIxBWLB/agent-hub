import { taskKey, type MemoryStore } from "@staix/agent-mem";
import type { Task } from "./board.ts";
import type { TasksDeps } from "./tasks-types.ts";

const BATCH_SIZE = 4;
const BATCH_MS = 8;

/** A page supplies identities only. Even the fallback must not carry a prior approval across a yield. */
export function* memoryRepairs(
  deps: Pick<TasksDeps, "store" | "board" | "memoryCheck">,
  repair: (task: Task, store: MemoryStore) => boolean,
  onBacklog?: () => void,
): Generator<boolean> {
  const st = deps.store;
  if (!st) return;
  let after: string | undefined;
  do {
    try { deps.memoryCheck?.(); } catch { return; }
    let page: ReturnType<MemoryStore["unsettledTaskKeys"]> | undefined;
    try { page = st.store.unsettledTaskKeys?.(st.project, { after }); }
    catch { /* Fall back to the point predicates if the index cannot refresh. */ }
    const keys = page?.keys ?? deps.board.list("approved").map(task => taskKey(st.project, task));
    if (after === undefined && (keys.length > 1 || page?.next !== undefined)) onBacklog?.();
    yield false; // Count a slow lookup or empty page against this batch too.
    for (const key of keys) {
      const id = /#(\d+)@\d+$/.exec(key)?.[1];
      const task = id === undefined ? undefined : deps.board.get(Number(id));
      yield task?.state === "approved" && taskKey(st.project, task) === key && repair(task, st.store);
    }
    after = page?.next;
  } while (after !== undefined);
}

export type BatchObserver = (work: () => boolean) => boolean;
export interface RecoveryOptions { signal: AbortSignal; onBacklog?: () => void; observe?: BatchObserver }

/** Yield before discovery and between batches. A synchronous store call may itself exceed the budget. */
export async function reconcileMemoryBatches(items: Iterable<boolean>, signal: AbortSignal, observe?: BatchObserver): Promise<number> {
  let settled = 0;
  const work = items[Symbol.iterator]();
  const batch = () => {
    const until = performance.now() + BATCH_MS;
    for (let i = 0; i < BATCH_SIZE && !signal.aborted; i++) {
      const step = work.next();
      if (step.done) return true;
      if (step.value) settled++;
      if (performance.now() >= until) break;
    }
    return false;
  };
  while (!signal.aborted) {
    await new Promise<void>(resolve => setImmediate(resolve));
    if (signal.aborted || (observe ? observe(batch) : batch())) break;
  }
  return settled;
}

/** Timer changes during recovery are folded into the first schedule, which reads the latest config. */
export function startupReconciliation(
  memory: { rescheduleMemorySync(first: boolean): void; syncNow(): Promise<void> },
  log: (line: string) => void,
) {
  const controller = new AbortController();
  const { signal } = controller;
  let ready = false;
  let pending: Promise<void>;
  const message = (error: unknown) => error instanceof Error ? error.message : "unknown error";
  return {
    start(tasks: { reconcileMemoryInBatches(opts: RecoveryOptions): Promise<number> }, observe?: BatchObserver) {
      // In-process callers can still observe one interrupted approval and its log on return (#352).
      // Release them at discovery if there is more work. Sync always waits for the entire pass.
      const backlog = Promise.withResolvers<void>();
      pending = tasks.reconcileMemoryInBatches({ signal, onBacklog: backlog.resolve, observe }).then(settled => {
        if (settled) log(`hub memory: settled ${settled} approved task${settled === 1 ? "" : "s"} a stop had left unsettled`);
      }).catch(error => log(`hub memory reconciliation failed: ${message(error)}`)).then(() => {
        if (signal.aborted) return;
        ready = true;
        memory.rescheduleMemorySync(true);
      }).catch(error => log(`hub memory sync scheduling failed: ${message(error)}`));
      return Promise.race([pending, backlog.promise]);
    },
    stop() { controller.abort(); },
    reschedule(first: boolean) { if (ready && !signal.aborted) memory.rescheduleMemorySync(first); },
    async syncNow() {
      if (!ready) await pending;
      if (!signal.aborted) await memory.syncNow();
    },
  };
}
