import type { ConfigLayer } from "./config.ts";
import { join, relative, resolve } from "node:path";
import { configRefusal } from "./config-trust.ts";
import { canonicalPath, hubHome } from "./project.ts";
import { autonomyConsentStateDir, createAutonomyConsent, type AutonomyConsentValues } from "./autonomy-consent.ts";
import { insideRoot } from "./path-policy.ts";
import { autonomyEnvironment, planAutonomy, type AutonomyPeer } from "./autonomy.ts";
import { readAutonomyDefaults } from "./autonomy-defaults.ts";
import { autonomyOwnershipDigest, type SettingDef } from "./settings.ts";
import { type Bus } from "./bus.ts";
import { type PermissionMode } from "./permission-mode.ts";
import { type HubConfig } from "./config.ts";
import type { DaemonOptions } from "./daemon.ts";
import type { InstanceConfig } from "./instances.ts";
import type { AdapterDefinition } from "../adapters/registry-types.ts";

interface DaemonAutonomyRuntimeScope {
  readonly bus: Bus;
  readonly config: HubConfig;
  readonly declarations: Readonly<Record<string, InstanceConfig>>;
  readonly definitionOf: (peer: string) => AdapterDefinition | undefined;
  readonly executionRoots: Map<string, string>;
  readonly externalDefinitions: readonly AdapterDefinition[];
  readonly loadConfig: (cwd: string, layers?: readonly ConfigLayer[] | undefined, routingRetired?: readonly string[] | undefined, externalDefinitions?: readonly AdapterDefinition[] | undefined, defaultRoles?: Record<string, string[]> | undefined) => HubConfig;
  readonly log: (line: string) => void;
  readonly opts: DaemonOptions;
  readonly permissionModeSources: Map<string, string>;
  readonly projectId: string;
  readonly settingDef: (key: unknown) => SettingDef | string;
  readonly SUPPORTED_PEERS: readonly string[];
}

export function createDaemonAutonomyRuntime(scope: DaemonAutonomyRuntimeScope) {
  // Runtime choices stay in this daemon only; recovery reads project defaults anew.
  const defaultSources = scope.config.permission_default_sources ?? Object.fromEntries(Object.entries(scope.config.permission_modes).map(([peer, mode]) => [peer, { mode, source: "embedded configuration" }]));
  const autonomyConsentDir = autonomyConsentStateDir(hubHome(), scope.projectId);
  const autonomyConsent = createAutonomyConsent(autonomyConsentDir, scope.projectId);
  const autonomyOwnershipWitness = createAutonomyConsent(join(autonomyConsentDir, "ownership"), scope.projectId, "ownership");
  const autonomyUndoWitness = createAutonomyConsent(join(autonomyConsentDir, "undo"), scope.projectId, "undo");
  const autonomyWitnessValues = (peer: "ownership" | "undo", digest: string): AutonomyConsentValues => ({ [peer]: { digest } });
  const ownAutonomyMetadata = (metadata: unknown) => {
    const digest = autonomyOwnershipDigest(metadata);
    if (digest) autonomyOwnershipWitness.confirm(autonomyWitnessValues("ownership", digest));
    else autonomyOwnershipWitness.clear();
  };
  const autonomyConsentLocationSafe = () => {
    try { const held = canonicalPath(autonomyConsentDir); const roots = [scope.opts.cwd, ...scope.executionRoots.values(), ...Object.values(scope.config.instances ?? {}).flatMap(instance => instance.worktree ? [resolve(scope.opts.cwd, instance.worktree)] : [])]; return !roots.some(root => insideRoot(relative(canonicalPath(root), held))); }
    catch { return false; }
  };
  const autonomyConsentTrusted = () => autonomyConsentLocationSafe() && configRefusal(scope.opts.cwd, "config.local.json") === undefined;
  function autonomyConsentValues(candidate: HubConfig = scope.config): AutonomyConsentValues {
    return Object.fromEntries(Object.entries(candidate.permission_modes).filter(([peer, mode]) => mode === "never-ask" && candidate.permission_default_sources?.[peer]?.source === ".agenthub/config.local.json")
      .map(([peer, mode]) => [peer, { [`permission_modes.${peer}`]: mode }]));
  }
  // Machine opt-in is a second host-owned approval trigger. Offline CLI writes never issue consent.
  const machineAutonomy = readAutonomyDefaults(hubHome(), [scope.opts.cwd, ...scope.executionRoots.values(), ...Object.values(scope.config.instances ?? {}).flatMap(instance => instance.worktree ? [resolve(scope.opts.cwd, instance.worktree)] : [])]);
  if (machineAutonomy.notice) scope.log(machineAutonomy.notice);
  if (machineAutonomy.enabled && autonomyConsentTrusted()) {
    try {
      const peers: AutonomyPeer[] = scope.SUPPORTED_PEERS.map(id => ({ id, kind: scope.definitionOf(id)?.kind ?? id, unmanaged: !!scope.definitionOf(id)?.permission.unmanaged,
        ...(scope.declarations[id]?.start_mode ? { form: scope.declarations[id]!.start_mode } : {}) }));
      // The daemon is detached even for a terminal project; explicit Orca/CI evidence selects those rows.
      const operations = planAutonomy(autonomyEnvironment(process.env, true), key => {
        const def = scope.settingDef(key);
        return typeof def === "string" || def.store !== "config" ? undefined : { store: def.store, values: def.values, locked: def.locked };
      }, peers);
      const current = autonomyConsentValues(), observed = autonomyConsentValues(scope.loadConfig(scope.opts.cwd, undefined, undefined, scope.externalDefinitions));
      const retained = autonomyConsent.confirmed(current, true);
      const approved: AutonomyConsentValues = Object.fromEntries([...retained].map(peer => [peer, current[peer]!]));
      for (const operation of operations) if (operation.key.startsWith("permission_modes.") && operation.value === "never-ask") {
        const peer = operation.key.slice("permission_modes.".length);
        if (current[peer]?.[operation.key] === operation.value && observed[peer]?.[operation.key] === operation.value) approved[peer] = current[peer]!;
      }
      if (Object.keys(approved).some(peer => !retained.has(peer))) {
        if (!autonomyConsentTrusted() || readAutonomyDefaults(hubHome(), [scope.opts.cwd, ...scope.executionRoots.values()]).fingerprint !== machineAutonomy.fingerprint) throw new Error("machine autonomy evidence changed during startup");
        autonomyConsent.confirm(approved);
      }
    } catch { scope.log("Machine autonomy consent was not issued: preset, project configuration or private state could not be verified."); }
  }
  let autonomyConfirmed = autonomyConsentLocationSafe() ? autonomyConsent.confirmed(autonomyConsentValues(), autonomyConsentTrusted()) : new Set<string>();
  const pendingPermissionDefaults = new Map(Object.entries(defaultSources).filter(([peer, value]) => value.mode === "never-ask" && !autonomyConfirmed.has(peer)).map(([peer, value]) => [peer, value.source]));
  const permissionChanges = new Map<string, Promise<void>>();
  const permissionModes = new Map<string, PermissionMode>(Object.entries(scope.config.permission_modes).map(([peer, mode]) => [peer, mode === "never-ask" && !autonomyConfirmed.has(peer) ? "ask" : mode]));
  for (const peer of pendingPermissionDefaults.keys()) permissionModes.set(peer, "ask");
  const changedPermissionDefaults = new Set<string>();
  function refreshAutonomyConsent(candidate: HubConfig = scope.config): void {
    const next = autonomyConsentLocationSafe() ? autonomyConsent.confirmed(autonomyConsentValues(candidate), autonomyConsentTrusted()) : new Set<string>();
    for (const peer of new Set([...next, ...autonomyConfirmed])) if (next.has(peer) !== autonomyConfirmed.has(peer)) changedPermissionDefaults.add(peer);
    autonomyConfirmed = next;
  }
  const applyPendingPermissionDefault = (peer: string): void => {
    refreshAutonomyConsent();
    if (changedPermissionDefaults.has(peer) && (!scope.bus.peers.has(peer) || scope.bus.peers.get(peer)!.state === "offline")) {
      changedPermissionDefaults.delete(peer);
      const mode = scope.config.permission_modes[peer] ?? "ask";
      const source = scope.config.permission_default_sources?.[peer]?.source ?? "configuration default";
      permissionModes.set(peer, mode === "never-ask" && !autonomyConfirmed.has(peer) ? "ask" : mode);
      scope.permissionModeSources.set(peer, source);
      pendingPermissionDefaults.delete(peer);
      if (mode === "never-ask" && !autonomyConfirmed.has(peer)) pendingPermissionDefaults.set(peer, source);
      if (scope.config.permission_default_sources?.[peer]) defaultSources[peer] = scope.config.permission_default_sources[peer]!;
      else delete defaultSources[peer];
    }
  };

  return {
    get autonomyConfirmed() { return autonomyConfirmed; },
    set autonomyConfirmed(value: typeof autonomyConfirmed) { autonomyConfirmed = value; },
    pendingPermissionDefaults,
    permissionModes,
    defaultSources,
    applyPendingPermissionDefault,
    permissionChanges,
    changedPermissionDefaults,
    refreshAutonomyConsent,
    autonomyUndoWitness,
    autonomyConsentLocationSafe,
    autonomyWitnessValues,
    autonomyConsent,
    ownAutonomyMetadata,
    autonomyOwnershipWitness,
    autonomyConsentTrusted,
    autonomyConsentValues,
  };
}
