import type { Task } from "./board.ts";
import { conductorPeer } from "./conductor-peer.ts";
import { PreEffectToolRefusal } from "./tool-refusal.ts";

/** The role check always comes first; default-allow capabilities cannot grant a role. */
export function requireConductor(peer: string, roles: unknown, capabilities: Record<string, unknown> = {}, assign = false, preEffect = false): void {
  if (conductorPeer(roles) !== peer) throw new (preEffect ? PreEffectToolRefusal : Error)("this operation requires the explicit conductor role");
  if (assign) requireAssign(peer, capabilities, preEffect);
}

/** A peer with an explicit capabilities list needs `assign` in it to move work. */
export function requireAssign(peer: string, capabilities: Record<string, unknown>, preEffect = false): void {
  if (!Object.hasOwn(capabilities, peer)) return;
  const caps = capabilities[peer];
  if (!Array.isArray(caps) || !caps.includes("assign")) throw new (preEffect ? PreEffectToolRefusal : Error)(`${peer} requires assign capability for this operation`);
}

/**
 * Who hub_task_show shows a task to: the conductor, the configured planner, and the task's own owner and reviewer; a staged backlog row
 * to none of them (#208, #263, #812 AC5). #933: `ahub deliverables` from an agent keeps only the rows this admits.
 */
export function taskShowAllowed(actor: string, task: Pick<Task, "state" | "owner" | "reviewer">, roles: unknown, planner: boolean): boolean {
  return task.state !== "backlog" && (conductorPeer(roles) === actor || task.owner === actor || task.reviewer === actor || planner);
}
