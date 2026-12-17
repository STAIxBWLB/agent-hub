// #2279: the wire an `ahub sdlc` person step travels on, and the hint a refusal carries. Both depend only on the form and the daemon's
// advertised features, so they live here instead of inside the command shim.

/** The daemon feature that names the `step` op of the `sdlc` message (#2269). A daemon without it predates the conductor's person steps. */
const SDLC_PERSON_STEP_FEATURE = "sdlc_person_steps";

/** #2279: `ahub sdlc` sends one person-step message when the daemon announces the feature, and the bare task op it sent before #2269 otherwise. */
export function personStepRequest(op: string, args: Record<string, unknown>, features: readonly string[]): Record<string, unknown> {
  return features.includes(SDLC_PERSON_STEP_FEATURE) ? { t: "sdlc", op: "step", tool: op, args } : { t: "task", op, args };
}

/** #2279: the `ahub sdlc` form that shows where this step stands. `train cut` and `train configure` name a release, so the task's lifecycle receipt is not where they stand. */
export function personStepQuery(op: string, id: unknown): string {
  return op === "hub_release_cut" || op === "hub_release_configure" ? `train report ${String(id)}` : `status ${String(id)}`;
}
