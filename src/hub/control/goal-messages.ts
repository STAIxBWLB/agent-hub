// #2257: the hub's one authorization for an instructed `ahub goal new|state|done|take`. The write itself is a local memory write by the instructed CLI child under the
// conductor's own peer attribution; the hub only says whether the person's instruction to the configured conductor is current, and records which peer and which goal.
import { conductorPeer } from "../conductor.ts";
import { instructedExecution } from "../instructed-exact.ts";
import type { ControlMessage, DaemonScope } from "./scope.ts";

export function goalMessage(scope: DaemonScope, m: ControlMessage): void {
  const { c, msg, reply } = m;
  const refuse = (error: string) => reply({ ok: false, error });
  const grant = instructedExecution.getStore();
  if (msg.op !== "authorize" || c.role !== "console" || !c.instructed || grant !== c.instructed || !grant.active) return refuse("a goal change needs the person's instruction to the configured conductor in its own session; ask the person to confirm the exact goal command there");
  if (!["new", "state", "done", "take"].includes(msg.sub) || msg.goal !== undefined && (typeof msg.goal !== "string" || !/^[a-f0-9]{8,32}$/.test(msg.goal))) return refuse("invalid goal authorization request");
  try { grant.current(); } catch { return refuse("the person's instruction is no longer current; ask them to confirm the goal command again"); }
  let conductor: string | null | undefined;
  try { conductor = conductorPeer(scope.config.roles); } catch { conductor = undefined; }
  if (!conductor || grant.peer !== conductor) return refuse("only the unique configured conductor may change a goal on the person's instruction");
  if (scope.turns.get(grant.peer)?.private || scope.contextPii(grant.peer)) return refuse("a goal change is unavailable in a private turn");
  if (msg.recheck !== true) scope.log(`goal ${msg.sub} authorized: peer=${grant.peer} receipt=${grant.receipt}${msg.goal ? ` goal=${msg.goal.slice(0, 8)}` : ""}`);
  reply({ ok: true, peer: grant.peer, receipt: grant.receipt });
}
