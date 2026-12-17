// #2248: a person-only `ahub sdlc` step may also be run by the one configured conductor on the person's instruction. This is the one authority
// check those steps share; the instruction itself is the person's rule (AGENTS.md, workflow.md), never something the hub can read from a message.
import { USER, type PeerId } from "./envelope.ts";
import { PreEffectToolRefusal } from "./tool-refusal.ts";

export interface PersonStepPorts {
  conductor: (by: PeerId) => boolean;
  rostered: (by: PeerId) => boolean;
  privateTurn?: (by: PeerId) => boolean | undefined;
}

/** `person` for the console user, `conductor` for the current configured, rostered conductor in a public turn; every other caller is refused before any effect. */
export function personOrConductor(by: PeerId, ports: PersonStepPorts, step: string, command: string): "person" | "conductor" {
  if (by === USER) return "person";
  // refusal:by-design human-authority: the person's step; the refusal names the caller's runnable ahub command in `command`.
  if (!ports.conductor(by) || !ports.rostered(by)) throw new PreEffectToolRefusal(`only the person or the current configured conductor may ${step}; ask the person to run ${command} in a terminal`);
  // refusal:by-design human-authority: a private turn cannot run the step; the refusal names the caller's runnable ahub command in `command`.
  if (ports.privateTurn?.(by)) throw new PreEffectToolRefusal(`${step} is unavailable in a private turn; finish that turn and retry ${command}`);
  return "conductor";
}

/** The suffix a conductor-run step adds to its history note: the actor is the conductor, never the person. */
export const CONDUCTOR_RUN = " (run by the conductor on the person's instruction)";
