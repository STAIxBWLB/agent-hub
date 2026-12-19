import type { Board } from "../../src/hub/board.ts";
import { HUB } from "../../src/hub/envelope.ts";
import type { Tasks } from "../../src/hub/tasks.ts";

/** Shared #2288/#2305/#2308 history. Use the host writers even for a pull made
 * before enforcement. Leave spec acceptance and the peer's workload to the caller. */
export async function pulledCapacityReturn(board: Board, tasks: Tasks, id: number, owner = "codex") {
  const initial = board.get(id)!;
  board.pullAssigned(id, HUB, owner, initial.planningRevision ?? 0, "planner pull", false, null, "offer", {}, initial.history.length);
  return tasks.decline(owner, id, "at capacity", true);
}
