import { adapterCeiling, roleEligibility } from "../adapters/role-eligibility.ts";
import type { AdapterDefinition, ProjectAdapterCatalog, StartForm } from "../adapters/registry-types.ts";
import type { PeerState } from "./envelope.ts";
import type { InstanceConfig } from "./instances.ts";
import type { FrontendProxyPort, PeerAdapter } from "./peers.ts";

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

interface WorkerPreviewInput {
  facts: ReturnType<typeof roleReadback>;
  definition?: AdapterDefinition;
  roles: readonly string[];
  instance: boolean;
  owner?: PeerAdapter;
  proxy: { present: boolean; port: FrontendProxyPort | undefined };
  state: PeerState;
  explicit: boolean;
  refused: ReadonlySet<string>;
  held: boolean;
  deliverable: boolean;
  starting: boolean;
}

/** #2589. Advice for a future comparison. Never a launch plan or a grant of task authority. */
export function workerPreview(input: WorkerPreviewInput) {
  const { facts, definition, owner, roles, state, explicit, held, starting, instance } = input;
  const { nextForm, observedForm, eligibleRoles } = facts;
  const attached = !!owner && state !== "offline";
  const frontend = owner?.nativeFrontendAttached || input.proxy.port?.attached || observedForm === "tui";
  const sessionOwner = frontend ? "person" : !attached ? "unknown"
    : owner.hubOwned === true && observedForm === "headless" && !owner.ownerAttachment
      && !owner.standbySessions?.length && !owner.ownsSocket && !input.proxy.present ? "hub" : "unknown";
  const supported = definition?.start.forms;
  const codex = definition?.transport === "codex-appserver";
  const watch = definition?.capabilities?.watch === true && !instance;
  const pullTui = definition?.attach?.pullOnlyForms?.includes("tui");
  const gate = definition?.session.restoreVersionGate ?? (codex ? "codex-appserver"
    : definition?.transport === "claude-channel" ? "claude-channel"
    : definition?.start.daemonPort === "claude-implementer" ? "claude-implementer"
    : pullTui && definition?.transport === "acp" ? nextForm === "headless" ? "kimi-acp" : "kimi-tui" : undefined);
  const versionRefused = !!gate && input.refused.has(gate);
  const ready = attached && facts.rostered && input.deliverable && !held && !starting && !owner.pullOnly && state === "idle";
  function advice(): string {
    if (roles.includes("conductor")) return "Keep the conductor interactive, even when unavailable.";
    if (!definition || !nextForm || !eligibleRoles) return "Keep current choice. Launch evidence is incomplete.";
    if (!facts.rostered) return "Keep off-roster or disabled worker unchanged.";
    if (held || state === "paused") return "Keep current choice while delivery is held.";
    if (starting || state === "busy") return "Wait for the current start or turn to settle.";
    if (versionRefused) return "Keep current choice. Version check refused.";
    if (codex) return "Keep the client attached. A proxy needs a frontend and a thread.";
    if (definition.start.daemonPort === "owned-acp") return "Evaluate separately. ACP can outlive the TUI and permissions are unmanaged.";
    if (definition.transport === "claude-channel" && nextForm !== "headless")
      return nextForm === "terminal-implementer" ? "Keep the isolated terminal implementer." : "Keep the interactive Claude channel.";
    if (owner?.pullOnly || definition.transport === "ws-pull") return "Keep pull-only delivery explicit.";
    if (explicit) return "Keep the explicit next-start choice.";
    if (owner && !attached) return "Keep the disconnected session until its state is known.";
    if (attached && (sessionOwner !== "hub" || observedForm !== nextForm)) return "Preserve the current session and its frontend.";
    if (roles.includes("planner")) return "Keep the planner pool and existing task bindings.";
    if (nextForm === "headless") return "Retain headless mode and existing isolation and approval checks.";
    if (!roles.some(role => (role === "implementer" || role === "verifier") && eligibleRoles.includes(role))
      || !definition.start.forms.includes("headless") || instance) return "Keep current choice. No eligible worker alternative.";
    if (definition.start.daemonPort === "pi-rpc")
      return "Compare Pi RPC in isolation first. Check version and permissions before any trial.";
    if (pullTui && definition.transport === "acp") return "TUI is pull-only. Compare ACP only after version and session checks, counting its watch pane.";
    return "Keep current choice. No verified alternative.";
  }
  return {
    supported: supported ?? null, started: attached ? true : owner || starting ? null : false, attached, sessionOwner,
    deliveryReady: ready, taskEligibility: "not evaluated", explicit, held, versionRefused,
    frontendRequired: nextForm ? codex || nextForm !== "headless" : null,
    watchPane: nextForm ? nextForm === "headless" && watch : null,
    advice: advice(),
  };
}
