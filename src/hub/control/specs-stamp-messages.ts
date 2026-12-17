// #2253: the hub's one authorization for `ahub specs stamp --apply`. The stamp itself is a local file write by the instructed CLI child; the hub only says whether the person's
// instruction to the configured conductor is current, and for which project, session, operation and operands (the exact form's argv carries the digest and the targets).
import { conductorPeer } from "../conductor.ts";
import { instructedExecution } from "../instructed-exact.ts";
import type { ControlMessage, DaemonScope } from "./scope.ts";

export function specsStampMessage(scope: DaemonScope, m: ControlMessage): void {
  const { c, msg, reply } = m;
  const refuse = (error: string) => reply({ ok: false, error });
  const grant = instructedExecution.getStore();
  // Only the daemon-spawned instructed child reaches here with a live binding. A console person, a tools connection or any other peer gets nothing, and neither does a replay.
  if (msg.op !== "authorize" || c.role !== "console" || !c.instructed || grant !== c.instructed || !grant.active) return refuse("stamping a reviewed plan needs the person's instruction to the configured conductor in its own session; ask the person to confirm the plan digest there");
  if (typeof msg.digest !== "string" || !/^[a-f0-9]{64}$/.test(msg.digest) || typeof msg.head !== "string" || !/^[a-f0-9]{40}$/.test(msg.head) || !Number.isSafeInteger(msg.documents) || msg.documents < 1) return refuse("invalid stamp authorization request");
  try { grant.current(); } catch { return refuse("the person's instruction is no longer current; ask them to confirm the plan again"); }
  let conductor: string | null | undefined;
  try { conductor = conductorPeer(scope.config.roles); } catch { conductor = undefined; }   // two conductors in the roles is no conductor
  if (!conductor || grant.peer !== conductor) return refuse("only the unique configured conductor may stamp on the person's instruction");
  if (scope.turns.get(grant.peer)?.private || scope.contextPii(grant.peer)) return refuse("stamping is unavailable in a private turn");
  if (msg.recheck !== true) scope.log(`specs stamp authorized: peer=${grant.peer} receipt=${grant.receipt} head=${msg.head} documents=${msg.documents} digest=${msg.digest.slice(0, 12)}`);
  reply({ ok: true, peer: grant.peer, receipt: grant.receipt });
}
