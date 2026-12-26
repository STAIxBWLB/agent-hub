import type { ConfigLayer, HubConfig } from "../hub/config.ts";
import { readStartupInstanceConfig } from "../hub/instance-config.ts";
import { rosterAllows } from "../hub/roster.ts";
import { projectSettings } from "../hub/settings.ts";
import { resolveSettledRoles } from "../hub/settled-roles.ts";
import { roleEligibility } from "../adapters/role-eligibility.ts";
import { conductorPeer } from "../hub/conductor.ts";
import type { StartMode } from "../hub/start-mode.ts";

/** Read the file candidate with the project catalog. This never consults a live peer for readiness. */
export function fileRoleFacts(cwd: string, layers: readonly ConfigLayer[], config: HubConfig) {
  const scope = readStartupInstanceConfig(cwd, layers);
  const rostered = (peer: string) => rosterAllows(config.roster, peer, config.pi.enabled, scope.instances, scope.catalog, !!scope.adapter_modules?.length);
  const eligible = projectSettings(scope.instances, scope.catalog).find(def => def.key === "planner")?.values ?? [];
  return { ...resolveSettledRoles(config.roles, config.planner, rostered, peer => eligible.includes(peer)), rostered };
}

/**
 * #1408 R2: `ahub doctor`'s `roles` row. Pure: the caller passes what the loader settled (`roles`, after every ceiling), what the config declared before the ceilings, each peer's effective
 * start mode and the roster. A warning, never a failure, like the other advisory rows: doctor's exit code stays what it was for a project that has not looked at this yet.
 */
interface RolesRowInput {
  /** `roles` after the loader's ceilings (what the hub holds). */
  roles: Readonly<Record<string, readonly string[]>>;
  /** The raw `roles` block of the config layers merged, before any ceiling, or undefined when none is declared. */
  declared?: Readonly<Record<string, readonly string[]>>;
  startMode: (peer: string) => StartMode | undefined;
  rostered: (peer: string) => boolean;
}
interface RolesRow { ok: boolean | undefined; detail: string }

const holders = (roles: RolesRowInput["roles"], role: string, rostered: (peer: string) => boolean) => Object.keys(roles).filter(peer => roles[peer]!.includes(role) && rostered(peer)).sort();

export function rolesRow(input: RolesRowInput): RolesRow {
  const conductor = conductorPeer(input.roles), planners = holders(input.roles, "planner", input.rostered), reviewers = holders(input.roles, "reviewer", input.rostered);
  const warnings: string[] = [];
  // A declared conductor that the loader dropped is the case the person most needs to hear about: nobody else holds the role.
  let ignored: string | null = null;
  try { ignored = input.declared ? conductorPeer(input.declared) : null; } catch { ignored = null; }
  if (ignored && ignored !== conductor) {
    const verdict = roleEligibility(ignored, "conductor", input.startMode(ignored));
    warnings.push(`conductor ${ignored} is ignored${verdict.reason ? `: ${verdict.reason}` : ""}${verdict.fix ? `; ${verdict.fix}` : ""}`);
  }
  const off = holders(input.roles, "planner", peer => !input.rostered(peer));
  if (off.length) warnings.push(`planner off roster: ${off.join(", ")}`);
  if (conductor && !input.rostered(conductor)) warnings.push(`conductor off roster: ${conductor}`);
  if (!planners.length) warnings.push("no rostered planner is eligible (check the planner setting and the project roster)");
  // #2004: the reviewer role is audit-only, so no reviewer is required and a holder never needs hub_review: neither case warns.
  const text = `conductor ${conductor ?? "none (the person conducts from ahub console)"}; planner ${planners.join(", ") || "none"}; reviewer ${reviewers.join(", ") || "the person"}`;
  return warnings.length ? { ok: undefined, detail: `${text}. ${warnings.join(". ")}` } : { ok: true, detail: text };
}

/** #2004: the informational row for a configured reviewer holder; the role is audit-only, so it never warns and is absent when nobody holds it. */
export function reviewerRoleRow(roles: RolesRowInput["roles"]): string | undefined {
  return Object.values(roles).some(list => list.includes("reviewer"))
    ? "audit-only: a reviewer verifies and settles hub_audit_report findings for a peer other than the finder and is not offered review work; the person can record a verdict with hub_review, while a configured conductor first assigns a reviewer with hub_task_assign"
    : undefined;
}
