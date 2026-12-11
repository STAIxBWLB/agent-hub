import { assign } from "./routing.ts";
import type { PeerId } from "./envelope.ts";

/** Return the same refusal that normal assignment would give this explicit owner, without writing a task. */
export function reviewOwnerAdmission(
  task: Parameters<typeof assign>[0],
  owner: PeerId,
  states: Parameters<typeof assign>[1],
  routing: Parameters<typeof assign>[2],
  options: Parameters<typeof assign>[3],
): string | undefined {
  const assignment = assign({ ...task, state: "proposed" }, states, routing, {
    ...options,
    candidates: [owner],
    namedOwner: owner,
  });
  if (assignment.owner === owner) return undefined;
  return assignment.refusals?.find(row => row.role === "owner" && row.peer === owner)?.reason ?? "not eligible";
}
