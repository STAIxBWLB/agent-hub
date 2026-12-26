import { adapterCeiling, roleEligibility } from "../adapters/role-eligibility.ts";
import type { AdapterDefinition, ProjectAdapterCatalog, StartForm } from "../adapters/registry-types.ts";
import type { PeerState } from "./envelope.ts";
import type { InstanceConfig } from "./instances.ts";

interface RoleReadbackInput {
  definition?: AdapterDefinition;
  instance?: InstanceConfig;
  fixed: boolean;
  catalog: ProjectAdapterCatalog;
  plannerEligible: boolean;
  mode: StartForm;
  roles: readonly string[];
  rostered: boolean;
  state: PeerState;
  observed?: StartForm;
  pullOnly?: boolean;
}

const flow = ["planner", "implementer", "verifier", "reviewer", "conductor"];

/** Display only. The static ceiling is kept for older clients. Never use it to grant roles. */
export function roleReadback(input: RoleReadbackInput) {
  const { definition, fixed, instance, mode, catalog, state, rostered } = input;
  const readiness = !rostered ? "off roster" : state === "offline" ? "disconnected" : input.pullOnly && state === "idle" ? "pull only" : state;
  const observedForm = state === "offline" ? null : input.observed ?? null;
  if (!definition) return { capableRoles: [], eligibleRoles: null, nextForm: null, observedForm, rostered, readiness, roleNotice: "definition unavailable" };
  const candidates = fixed ? definition.routing?.reviewOnly ? definition.roles : definition.instances?.roles ?? flow
    : instance ? definition.headlessInstances?.roles ?? definition.roles : definition.roles;
  const capableRoles = candidates.filter(role => (!definition.routing?.allowedRoles || definition.routing.allowedRoles.includes(role))
    && (role !== "planner" || (fixed ? definition.projection?.plannerEligible === true : !instance && definition.roles.includes(role)))
    && (fixed || role !== "conductor"));
  const nextForm = !instance ? mode : definition.instances?.mode === "external"
    ? input.roles.some(role => role === "implementer" || role === "verifier") ? "terminal-implementer" : "channel" : "headless";
  // Canonical peers are not instances. Apply the project definition and its form
  // to the same ceilings the loader uses, including the project planner setting.
  const offered = instance || definition.routing?.reviewOnly || !fixed ? capableRoles : flow;
  const eligibleRoles = adapterCeiling(definition.kind, offered, catalog).filter(role => {
    if (role === "planner" && !input.plannerEligible) return false;
    return role !== "planner" && role !== "reviewer" && role !== "conductor"
      || roleEligibility(definition.kind, role, nextForm === "headless" ? "headless" : "tui", catalog).eligible;
  });
  const roleNotice = nextForm === "headless" && definition.projection?.conductorEligible
    ? "conductor requires an interactive launch"
    : observedForm && !instance && observedForm !== nextForm ? "configured form applies on next launch" : undefined;
  return { capableRoles, eligibleRoles, nextForm, observedForm, rostered, readiness, roleNotice };
}
