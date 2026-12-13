import { LIST_MAX_LIMIT } from "../hub/task-list-page.ts";

/** Older same-protocol daemons may ignore newly added filter arguments. */
export function supportsBoardReleaseFilter(status: unknown): boolean {
  if (!status || typeof status !== "object") return false;
  const capability = (status as Record<string,unknown>).boardReadCapabilities;
  return !!capability && typeof capability === "object" && (capability as Record<string,unknown>).releaseFilter === true;
}

export function supportsBoardColumnMetadata(status: unknown): boolean {
  if (!status || typeof status !== "object") return false;
  const capability = (status as Record<string,unknown>).boardReadCapabilities;
  return !!capability && typeof capability === "object" && (capability as Record<string,unknown>).columnMetadata === true;
}

/** The most pages `ahub board` follows (200 rows each): a board larger than this is refused with a cause instead of read forever. */
const BOARD_MAX_PAGES = 100;

/**
 * #1083: `hub_task_list` answers an agent with `{tasks, total, next?}` and the person's console, or a hub from before the change, with the bare array.
 * Read the whole board either way: ask for full rows in the largest page, follow `next` until it is absent, and return one flat array of rows.
 * A person's console answers the bare array to a request that names no paging argument, but this reader names them, so it reads both shapes.
 */
export async function readAllTasks(call: (args: Record<string, unknown>) => Promise<string>, args: Record<string, unknown>, paged = true): Promise<any[]> {
  const rows: any[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < BOARD_MAX_PAGES; page++) {
    // A person's console is answered the bare array to a request with no paging argument, so it sends none and its request is unchanged; an agent shell is always paged.
    const parsed: unknown = JSON.parse(await call(paged ? { ...args, detail: true, limit: 200, ...(cursor ? { cursor } : {}) } : args));
    if (Array.isArray(parsed)) return parsed; // an older hub ignores the paging arguments and answers the whole board
    const body = parsed as { tasks?: unknown; next?: unknown };
    if (!body || !Array.isArray(body.tasks)) throw new Error("the hub's task list reply has neither rows nor a task array; upgrade or restart the hub (ahub status)");
    rows.push(...body.tasks);
    if (typeof body.next !== "string" || !body.next) return rows.sort((a, b) => a.id - b.id); // the bare array was in id order and the renderers print rows as given
    if (body.next === cursor) throw new Error("the hub's task list cursor did not advance; run ahub status and retry");
    cursor = body.next;
  }
  throw new Error(`the board is larger than ${BOARD_MAX_PAGES * 200} tasks, more than ahub board reads; filter it with a state or --release`);
}

interface DependencyRow { id: number; state: string; deps?: readonly number[] }

/** Both renderers consult only the state of direct dependencies of proposed tasks. Keep the displayed snapshot authoritative. */
export async function readDependencyContext(call: (args: Record<string, unknown>) => Promise<string>, tasks: DependencyRow[]): Promise<DependencyRow[]> {
  const visible = new Set(tasks.map(t => t.id)), missing = new Set<number>();
  for (const task of tasks) {
    if (task.state !== "proposed") continue;
    for (const id of task.deps ?? []) {
      if (!visible.has(id)) missing.add(id);
      if (missing.size > BOARD_MAX_PAGES * LIST_MAX_LIMIT) throw new Error("too many dependency IDs");
    }
  }
  if (!missing.size) return tasks;
  const context = [...tasks], pending = [...missing];
  for (let i = 0; i < pending.length; i += LIST_MAX_LIMIT) {
    const ids = pending.slice(i, i + LIST_MAX_LIMIT);
    // ids cannot be combined with a cursor or limit. Older daemons may ignore ids and send a bare array.
    const body = JSON.parse(await call({ ids }));
    const legacy = Array.isArray(body), rows = legacy ? body : body?.tasks;
    if (!Array.isArray(rows) || (!legacy && (body.next !== undefined || body.total !== rows.length))) {
      throw new Error("incomplete dependency response");
    }
    const wanted = new Set(ids);
    for (const row of rows) {
      if (legacy && !wanted.has(row?.id)) continue;
      if (!wanted.delete(row?.id) || typeof row.state !== "string") throw new Error("invalid dependency row");
      context.push({ id: row.id, state: row.state });
    }
  }
  return context;
}
