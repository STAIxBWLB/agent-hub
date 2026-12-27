import { builtinDeclarationOf } from "../adapters/declaration-catalog.ts";
import { roleEligibility } from "../adapters/role-eligibility.ts";


/** Only the role fields cross into the roles report, never the entire status row. */
export function roleDetails(info: any) {
  const word = (value: unknown) => typeof value === "string" ? value : "unknown";
  const flag = (value: unknown) => typeof value === "boolean" ? value : null;
  const worker = info?.worker;
  return {
    roleSource: word(info?.roleSource),
    eligibleRoles: Array.isArray(info?.eligibleRoles) ? info.eligibleRoles.map(String) as string[] : null,
    nextForm: word(info?.nextForm),
    observedForm: word(info?.observedForm),
    readiness: word(info?.readiness),
    ...(worker && typeof worker === "object" ? { worker: {
      supported: Array.isArray(worker.supported) ? worker.supported.filter((v: unknown) => v === "tui" || v === "headless") as string[] : null,
      started: flag(worker.started), attached: flag(worker.attached), sessionOwner: word(worker.sessionOwner),
      deliveryReady: flag(worker.deliveryReady), taskEligibility: "not evaluated", explicit: flag(worker.explicit),
      held: flag(worker.held), versionRefused: flag(worker.versionRefused), frontendRequired: flag(worker.frontendRequired),
      watchPane: flag(worker.watchPane), advice: word(worker.advice),
    } } : {}),
    ...(typeof info?.plannerLayer === "string" ? { plannerLayer: info.plannerLayer as string } : {}),
    ...(typeof info?.roleNotice === "string" ? { roleNotice: info.roleNotice as string } : {}),
  };
}

export function roleExplanation(info: ReturnType<typeof roleDetails>): string {
  const eligible = info.eligibleRoles === null ? "unknown" : info.eligibleRoles.join(", ") || "none";
  const details = [`source ${info.roleSource}`, `observed ${info.observedForm}`, `next ${info.nextForm}`, `eligible ${eligible}`, info.readiness];
  if (info.plannerLayer) details.push(`planner pin from ${info.plannerLayer}`);
  if (info.roleNotice) details.push(info.roleNotice);
  const w = info.worker;
  if (w) {
    const yes = (value: boolean | null) => value === null ? "unknown" : value ? "yes" : "no";
    details.push(`supports ${w.supported?.join("/") || "unknown"}`, `started ${yes(w.started)}`, `attached ${yes(w.attached)}`,
      `owner ${w.sessionOwner}`, `push ready ${yes(w.deliveryReady)}`, `next frontend ${yes(w.frontendRequired)}`,
      `next watch pane ${yes(w.watchPane)}`);
    if (w.explicit) details.push("explicit mode");
    if (w.held) details.push("held");
    if (w.versionRefused) details.push("version refused");
    details.push(w.advice);
  }
  return details.join(" | ");
}

export function plannerReplacement(state: { peers: Record<string, { eligibleRoles?: string[] | null; planner?: string }>; plannerPool?: string[] }, peer: string): { prompt: string } | { refusal: string } {
  const current = state.peers[peer], pool = state.plannerPool;
  const eligible = current?.eligibleRoles;
  // Legacy hubs know only builtin kinds. A missing project definition is never permission to plan.
  const allowed = !!current && (Array.isArray(eligible) ? eligible.includes("planner")
    : eligible === undefined && !!builtinDeclarationOf(peer) && roleEligibility(peer, "planner").eligible);
  if (!allowed) return { refusal: `${peer} cannot plan with the reported project eligibility` };
  if (current?.planner === "setting" && (!pool || (pool.length === 1 && pool[0] === peer)))
    return { refusal: `${peer} is already the pinned planner` };
  return { prompt: pool ? `replace planners [${pool.join(", ")}] with [${peer}]` : `make ${peer} the planner` };
}
