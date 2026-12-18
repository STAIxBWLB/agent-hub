import { loadConfig } from "../config.ts";
import { conductorPeer } from "../conductor-peer.ts";
import { instructedExecution } from "../instructed-exact.ts";
import { commitReviewedStamp } from "../specs-stamp.ts";
import type { ControlMessage, DaemonScope } from "./scope.ts";

/** The child can request one commit of the exact receipt's operands. It never selects a path for the daemon. */
export function specsStampMessage(scope: DaemonScope, m: ControlMessage): void {
  const { c, msg, reply } = m;
  const refuse = (error: string) => reply({ ok: false, error });
  const grant = instructedExecution.getStore();
  if (msg.op !== "authorize" || c.role !== "console" || !c.instructed || grant !== c.instructed || !grant.active)
    return refuse("stamping a reviewed plan needs the person's instruction to the configured conductor in its own session");
  const stamp = grant.stamp;
  if (typeof msg.digest !== "string" || !/^[a-f0-9]{64}$/.test(msg.digest) || typeof msg.head !== "string" || !/^[a-f0-9]{40}$/.test(msg.head)
    || !Number.isSafeInteger(msg.documents) || msg.documents < 0 || (msg.recheck !== undefined && msg.recheck !== true)
    || stamp === null || stamp?.spent || (stamp && (msg.digest !== stamp.digest || msg.documents > stamp.targets.length)))
    return refuse("invalid stamp authorization request");
  const current = () => {
    try { grant.current(); } catch { throw new Error("the person's instruction is no longer current. Confirm the plan again"); }
    let conductor;
    try { conductor = conductorPeer(scope.config.roles); } catch { conductor = undefined; }
    if (!grant.active || !conductor || grant.peer !== conductor) throw new Error("only the unique configured conductor may stamp on the person's instruction");
    if (scope.turns.get(grant.peer)?.private || scope.contextPii(grant.peer)) throw new Error("stamping is unavailable in a private turn");
  };
  const result = { ok: true, peer: grant.peer, receipt: grant.receipt };
  try { current(); } catch (error) { return refuse((error as Error).message); }
  if (msg.recheck) {
    if (!stamp?.pending || stamp.pending.head !== msg.head || stamp.pending.documents !== msg.documents)
      return refuse("the stamp request does not match the admitted review");
  } else {
    if (stamp?.pending) return refuse("stamp authorization was already used");
    scope.log(`specs stamp authorized: peer=${grant.peer} receipt=${grant.receipt} head=${msg.head} documents=${msg.documents} digest=${msg.digest.slice(0, 12)}`);
    if (msg.documents) {
      if (stamp) stamp.pending = { head: msg.head, documents: msg.documents };
      return reply(result);
    }
  }
  if (!stamp) return refuse("no reviewed stamp operands");
  stamp.spent = true;
  try {
    const root = scope.opts.cwd;
    commitReviewedStamp(root, loadConfig(root).specs, stamp.targets,
      { digest: stamp.digest, head: msg.head, documents: msg.documents }, current);
  } catch {
    return refuse("the review, files or authority could not be confirmed. Inspect the working tree and review a fresh plan");
  }
  reply({ ...result, committed: true });
}
