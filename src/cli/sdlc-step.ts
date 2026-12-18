// #2279: the wire an `ahub sdlc` person step travels on, and the hint a refusal carries. Both depend only on the form, the daemon's
// advertised features and the caller, so they live here instead of inside the command shim.

/**
 * The daemon feature that names the `step` op of the `sdlc` message (#2269). Support is read from this announcement and not from the handler's
 * presence: 0.66.0 implements `step` and announces nothing, so it is reached the way a daemon without the op is (#2279).
 */
const SDLC_PERSON_STEP_FEATURE = "sdlc_person_steps";

/**
 * #2279: `ahub sdlc` sends one person-step message when the daemon announces the feature. Without it the only wire left is the bare task op the
 * CLI sent before #2269, which the hub authorizes as the task owner and never as a person step: the console person keeps that fallback (0.66.0
 * included), and a tools caller gets `undefined` so the caller refuses before sending rather than writing a receipt under its own authority.
 */
export function personStepRequest(op: string, args: Record<string, unknown>, features: readonly string[], consolePerson: boolean): Record<string, unknown> | undefined {
  if (features.includes(SDLC_PERSON_STEP_FEATURE)) return { t: "sdlc", op: "step", tool: op, args };
  return consolePerson ? { t: "task", op, args } : undefined;
}

/** #2279: the `ahub sdlc` form that shows where this step stands. `train cut` and `train configure` name a release, so the task's lifecycle receipt is not where they stand, and `train report` is a console-only form. */
export function personStepQuery(op: string, id: unknown): string {
  return op === "hub_release_cut" || op === "hub_release_configure" ? `train report ${String(id)}` : `status ${String(id)}`;
}
