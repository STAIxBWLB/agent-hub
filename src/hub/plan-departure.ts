// A departure records the actual actor. Neither an actor name nor a history marker
// authorizes a write. Only the receipt object issued for this board transition does.
import { createHmac } from "node:crypto";
import type { HistoryEntry, Task } from "./board-types.ts";
import { USER, type PeerId } from "./envelope.ts";
import { personOrConductor, type PersonStepPorts } from "./sdlc-person-step.ts";

export class DepartureGrantEnded extends Error {
  static readonly explanation = "Plan departure not accepted. The conductor session or authority ended. Ask the person to run the command in a terminal.";
  constructor() { super(DepartureGrantEnded.explanation); }
}

/** PR readers turn a failed callback into missing evidence. Remember the first
 * grant failure across that boundary so it cannot be mistaken for a bad PR. */
export function departureAuthority(by: PeerId, ports: PersonStepPorts, currentSession?: () => void) {
  let ended = false;
  return () => {
    if (ended) throw new DepartureGrantEnded();
    try {
      currentSession?.();
      return personOrConductor(by, ports, "accept a plan departure", "ahub sdlc accept-departure <task> <head> <reason...>");
    } catch (error) {
      if (by === USER || !currentSession) throw error;
      ended = true;
      throw new DepartureGrantEnded();
    }
  };
}

type Departure = NonNullable<HistoryEntry["planDeparture"]>;
type Evidence = Omit<Departure, "generation">;
const pending = new WeakMap<Departure, { id: number; created: number; index: number; by: PeerId }>();

export function consumeDeparture(task: Task, by: PeerId, receipt: Departure): boolean {
  const grant = pending.get(receipt);
  pending.delete(receipt);
  return grant?.id === task.id && grant.created === task.created && grant.index === task.history.length && grant.by === by;
}

export class PlanDepartures {
  // A refused observation may invalidate consent in memory only. Restart must
  // invalidate all previous receipts, including a copy of an otherwise valid row.
  private readonly key = crypto.randomUUID();

  private generation(task: Task, by: PeerId, index: number, evidence: Evidence): string {
    const { scope, repo, pr, head, revision, fingerprint, paths } = evidence;
    return createHmac("sha256", this.key).update(JSON.stringify([
      task.id, task.created, index, by, scope, repo, pr, head, revision, fingerprint, paths,
    ])).digest("hex");
  }

  issue(task: Task, by: PeerId, evidence: Evidence): Departure {
    const index = task.history.length;
    const receipt = { ...evidence, generation: this.generation(task, by, index, evidence) };
    pending.set(receipt, { id: task.id, created: task.created, index, by });
    return receipt;
  }

  valid(task: Task, index: number): boolean {
    const entry = task.history[index], receipt = entry?.planDeparture;
    return entry?.event === "plan departure accepted" && !!receipt
      && receipt.generation === this.generation(task, entry.by, index, receipt);
  }
}
