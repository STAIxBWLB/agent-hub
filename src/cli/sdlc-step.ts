// #2279: the wire an `ahub sdlc` person step travels on, and the form that decides which view a refusal points at. Both depend only on the form,
// the daemon's advertised features and the caller, so they live here instead of inside the command shim.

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

/**
 * #2279: which view shows where a refused step stands. `train cut` and `train configure` name a release rather than a task, so the release's own
 * report answers them. `plan-review` and `release-assign` are retried at a planning revision that the `sdlc status` block does not print, so they
 * need the task view, which renders the revision and the release assignment. `record` writes lifecycle evidence, which `sdlc status` reads back as
 * the receipt. The commands themselves are spelled at each refusal, because a refusal's continuation is read from its own sentence.
 */
export function personStepForm(op: string): "task" | "release" | "lifecycle" {
  if (op === "hub_plan_review" || op === "hub_release_assign") return "task";
  if (op === "release_new" || op === "release_change" || op === "hub_release_cut" || op === "hub_release_configure") return "release";
  return "lifecycle";
}

/**
 * #2279: whether a failed reply is a transport loss rather than the daemon's refusal. `ControlClient` spells it four ways: a connection that closed
 * with the request pending, a request it could not write, one it never wrote because the socket was no longer open, and its own wait bound. The step
 * carries no replay key, so each of them leaves the outcome unknown.
 */
export function stepReplyLost(error: string): boolean {
  return error === "hub connection closed" || error === "hub request could not be sent" || error === "hub connection is not open" || /^no answer from the hub within \d+ s$/.test(error);
}
