import { COMPAT_COMMAND_KEYS } from "../adapters/compat.ts";
import type { ProjectAdapterCatalog } from "../adapters/registry-types.ts";
import type { LimitsConfig } from "./limits.ts";
import type { ConfigLayer } from "./config.ts";
import type { SupervisionFeed } from "./supervision.ts";
import { OperationalAuthorityError } from "./operational-authority.ts";
import { ActionBudgets } from "./action-policy.ts";
import { catalogAssignments, selectedRoles } from "./roles.ts";
import { type PeerRoster } from "./roster.ts";
import { retainNativeRouting } from "../adapters/registry.ts";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { ALL_MACHINE_LOCAL, configRepositoryPresent, configTracked } from "./config-trust.ts";
import { authorizeConfigLeaf, configApply, configIdentityScope, configChanges, validateEffectiveConfig } from "./config-apply.ts";
import { resolveSettledRoles } from "./settled-roles.ts";
import { CONFIG_SOURCE_FILES, configFingerprint, configSourceTexts, parseConfigSources, type ConfigSources } from "./config-reload.ts";
import { conductorPeer } from "./conductor.ts";
import { Tasks } from "./tasks.ts";
import { overlayToml, type Routing } from "./routing.ts";
import { valueAt, type SettingAuthority, type SettingDef } from "./settings.ts";
import { Bus } from "./bus.ts";
import { sanitize } from "./envelope.ts";
import { BasePeer } from "./peers.ts";
import { Turns, type Repo } from "./snapshots.ts";
import { type HubConfig } from "./config.ts";
import type { DaemonOptions } from "./daemon.ts";
import type { RoleCatalog } from "./roles.ts";
import type { InstanceConfig } from "./instances.ts";
import type { AdapterDefinition } from "../adapters/registry-types.ts";
import type { ProjectProfile } from "./profiles.ts";

interface DaemonConfigurationScope {
  acceptedSources: ConfigSources;
  readonly actionBudgets: ActionBudgets;
  readonly adapterCatalog: ProjectAdapterCatalog;
  readonly applyPendingPermissionDefault: (peer: string) => void;
  readonly budgetFeedSeen: Map<string, string>;
  readonly bus: Bus;
  readonly catalog: RoleCatalog;
  readonly changedPermissionDefaults: Set<string>;
  readonly checkOperational: (authority: SettingAuthority) => void;
  readonly config: HubConfig;
  configRevision: number;
  configWatchPending: boolean;
  readonly declarations: Readonly<Record<string, InstanceConfig>>;
  readonly defaultConfig: HubConfig;
  desiredConfig: HubConfig;
  desiredRouting: Routing;
  readonly embeddedConfig: HubConfig;
  readonly externalAdapters: { kind: string; displayName: string; }[];
  readonly externalDefinitions: readonly AdapterDefinition[];
  lastReloadFailure: string | undefined;
  readonly limits: LimitsConfig;
  readonly loadConfig: (cwd: string, layers?: readonly ConfigLayer[] | undefined, routingRetired?: readonly string[] | undefined, externalDefinitions?: readonly AdapterDefinition[] | undefined, defaultRoles?: Record<string, string[]> | undefined) => HubConfig;
  readonly log: (line: string) => void;
  readonly mlxPinProblem: (routing: Routing, project: boolean) => string | undefined;
  readonly notify: (line: string) => void;
  readonly opts: DaemonOptions;
  pendingRestart: { key: string; reason: string; }[];
  readonly plannerEligible: Set<string>;
  policyRoles: Record<string, string[]>;
  readonly projectRosterAllows: (roster: PeerRoster, peer: string, piEnabled: boolean) => boolean;
  readonly ready: boolean;
  readonly recoveryActive: () => boolean;
  readonly refreshAutonomyConsent: (candidate?: HubConfig) => void;
  readonly refreshFloorFacts: () => Promise<void>;
  reloadConfirmation: { token: string; fingerprint: string; revision: number; keys: string[]; } | undefined;
  readonly repo: Repo | undefined;
  readonly rescheduleMemorySync: (firstPass: boolean) => void;
  readonly rescheduleSchedules: () => void;
  readonly rescheduleSweep: () => void;
  readonly resolvedProfile: ProjectProfile;
  readonly resweepAgentDrift?: (changedKeys: readonly string[]) => void;
  retainedConfig: { key: string; reason: string; }[];
  readonly retainedConfigAfterReload: (sources: ConfigSources, fileConfig: HubConfig, rejected: readonly { key: string; reason: string; }[], scope?: string) => { key: string; reason: string; }[];
  readonly rosterChanging: string | undefined;
  runningRouting: Routing;
  readonly SETTINGS: readonly SettingDef[];
  readonly settlePlanner: () => void;
  readonly startupRouting: Routing;
  readonly startupSources: { name: "routing.local.toml" | "config.json" | "config.local.json" | "routing.toml"; raw: Record<string, unknown>; }[];
  readonly stopping: boolean;
  storedConfigCache: { stamp: string; config: HubConfig | undefined; } | undefined;
  readonly structuralScopes: Set<string>;
  readonly supervision: SupervisionFeed;
  readonly SUPPORTED_PEERS: readonly string[];
  readonly tasks: Tasks;
  turnFreeNow: boolean | undefined;
  turnLog: Turns | undefined;
  readonly writeStatus: () => void;
  readonly onJcodeHomeReload: () => void;
}

/** Project only the winning layer and fixed explanations from accepted state.
 * The candidate file and raw reload diagnostics may contain private values. */
export function declarationSource(peer: string, kind: string | undefined, instanceRoles: boolean, embedded: boolean,
  layers: readonly ConfigLayer[], retained: readonly { key: string }[], pinned: boolean) {
  const last = (key: string) => layers.findLast(layer => Array.isArray(layer.raw.roles?.[key]));
  const declaration = last(peer) ?? (kind && kind !== peer ? last(kind) : undefined);
  const roleSource = instanceRoles ? "instance" : embedded ? "embedded" : declaration?.name ?? (kind ? "default" : "unknown");
  const plannerLayer = pinned ? layers.findLast(layer => layer.raw.planner !== undefined)?.name ?? (embedded ? "embedded" : "unknown") : undefined;
  const held = retained.some(({ key }) =>
    (key === "planner" && pinned) ||
    (!instanceRoles && (key === "roles" || key === `roles.${peer}` || (kind && key === `roles.${kind}`))) ||
    (peer === kind && key === `peers.${peer}.start_mode`));
  return { roleSource, plannerLayer, ...(held ? { roleNotice: "previous configuration retained, check ahub settings reload" } : {}) };
}

export function createDaemonConfiguration(ports: DaemonConfigurationScope) {
  /** Set a validated leaf in place: objects captured by policy consumers retain their identity. */
  function putConfig(target: object, key: string, value: unknown): void {
    const parts = key.split(".");
    if (parts.some(part => ["__proto__", "constructor", "prototype"].includes(part))) throw new Error("unsafe configuration path");
    let node = target as Record<string, unknown>;
    const trail: [Record<string, unknown>, string][] = [];
    for (const part of parts.slice(0, -1)) {
      if (!Object.hasOwn(node, part) || !node[part] || typeof node[part] !== "object" || Array.isArray(node[part])) node[part] = {};
      trail.push([node, part]);
      node = node[part] as Record<string, unknown>;
    }
    if (value === undefined) {
      delete node[parts.at(-1)!];
      for (const [parent, part] of trail.reverse()) {
        if (!Object.hasOwn(ports.defaultConfig, part) && !Object.keys(parent[part] as object).length) delete parent[part];
      }
    } else node[parts.at(-1)!] = structuredClone(value);
  }
  function changedRawPaths(before: unknown, after: unknown, prefix = ""): string[] {
    const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
    if (object(before) || object(after)) {
      const old = object(before) ? before : {}, next = object(after) ? after : {};
      return [...new Set([...Object.keys(old), ...Object.keys(next)])].flatMap(key => changedRawPaths(old[key], next[key], prefix ? `${prefix}.${key}` : key));
    }
    return JSON.stringify(before) === JSON.stringify(after) ? [] : [prefix];
  }
  function declaredPaths(value: unknown, prefix = ""): string[] {
    if (prefix === "_autonomy" || prefix.startsWith("_autonomy.")) return [];
    if (prefix === "release" || prefix.startsWith("release.")) return [];
    if (prefix === "pet.window") return [];
    // Retired dictionaries never enter active publication; hub ids remain opaque keys.
    if (prefix === "routing.targets" || prefix === "routing.routes") return [];
    if (prefix === "routing.hub_routes") return [prefix];
    if (prefix === "research.runners") return [prefix];
    if (value && typeof value === "object" && !Array.isArray(value)) return Object.entries(value).flatMap(([key, child]) => declaredPaths(child, prefix ? `${prefix}.${key}` : key));
    return prefix ? [prefix] : [];
  }
  const isMachineKey = (key: string) => ALL_MACHINE_LOCAL.some(path => key === path || key.startsWith(`${path}.`));
  function roleHolders(candidate: HubConfig): { planners: string[]; conductors: string[] } {
    // A valid transfer may briefly have two conductors while its leaves are planned. Validate the final map later.
    const policy = Object.fromEntries(Object.entries(candidate.roles).map(([peer, roles]) => [peer, roles.filter(role => role !== "conductor")]));
    const settled = resolveSettledRoles(policy, candidate.planner, peer => ports.projectRosterAllows(candidate.roster, peer, candidate.pi.enabled), peer => ports.plannerEligible.has(peer));
    return { planners: settled.planners, conductors: Object.keys(candidate.roles).filter(peer => candidate.roles[peer]!.includes("conductor")).sort() };
  }
  function prepareConfiguration(sources: ConfigSources, authority: SettingAuthority, scope?: string, confirmed: readonly string[] = []) {
    const fileConfig = ports.loadConfig(ports.opts.cwd, sources.layers, sources.routing.retired ?? [], ports.externalDefinitions);
    validateEffectiveConfig(fileConfig, ports.adapterCatalog);
    const candidate = structuredClone(ports.desiredConfig), routing = structuredClone(ports.desiredRouting);
    const accepted: string[] = [], rejected: { key: string; reason: string }[] = [], guarded: string[] = [];
    const previews: { key: string; before: string; after: string; effect?: string }[] = [];
    const paths = new Set<string>();
    for (const layer of [...sources.trustLayers, ...ports.acceptedSources.trustLayers]) {
      const prefix = layer.name.endsWith(".toml") ? "routing" : "";
      for (const path of declaredPaths(layer.raw, prefix)) paths.add(path);
    }
    if (!ports.opts.config) for (const change of configChanges(ports.desiredConfig, fileConfig, [{ catalog: ports.adapterCatalog, instances: ports.declarations }, configIdentityScope(ports.acceptedSources.identity), configIdentityScope(sources.identity)])) paths.add(change.key);
    for (const key of paths) {
      if (scope && key !== scope) continue;
      const route = key.startsWith("routing."), path = (route ? key.slice(8) : key).split(".");
      const layers = sources.trustLayers.filter(layer => layer.name.endsWith(route ? ".toml" : ".json"));
      const priorLayers = ports.acceptedSources.trustLayers.filter(layer => layer.name.endsWith(route ? ".toml" : ".json"));
      const current = [...layers].reverse().find(layer => valueAt(layer.raw, path) !== undefined);
      const prior = [...priorLayers].reverse().find(layer => valueAt(layer.raw, path) !== undefined);
      const changedLayers = [...new Set([...layers.map(layer => layer.name), ...priorLayers.map(layer => layer.name)])].filter(name => JSON.stringify(valueAt(layers.find(layer => layer.name === name)?.raw, path)) !== JSON.stringify(valueAt(priorLayers.find(layer => layer.name === name)?.raw, path)));
      const rawChanged = changedLayers.length > 0;
      if (ports.opts.config && !rawChanged) continue; // embedding overrides are not file defaults
      const before = valueAt(route ? ports.desiredRouting : ports.desiredConfig, path);
      const after = valueAt(route ? sources.routing : ports.opts.config && !current ? ports.embeddedConfig : fileConfig, path);
      const rawAfter = current ? valueAt(current.raw, path) : undefined;
      if (!rawChanged && JSON.stringify(before) === JSON.stringify(after)) continue;
      // Compare the running declaration, never a pending desired value accepted by an earlier reload.
      // Instance declarations are restart-bound. Their derived role/permission/start defaults cannot leak into
      // the live catalog while the old identities, paths and account callbacks still own the daemon.
      const boundId = ["roles", "permission_modes", "peers", "permission_default_sources"].includes(path[0] ?? "") ? path[1] : undefined;
      const boundKind = boundId ? ports.declarations[boundId]?.kind ?? boundId : undefined;
      if (!route && boundId && (JSON.stringify(ports.config.instances?.[boundId]) !== JSON.stringify(fileConfig.instances?.[boundId]) || JSON.stringify(boundKind ? ports.config.adapters?.[boundKind] : undefined) !== JSON.stringify(boundKind ? fileConfig.adapters?.[boundKind] : undefined))) {
        rejected.push({ key, reason: "instance declaration changed; its derived defaults apply together after daemon restart" });
        continue;
      }
      const machine = !route && isMachineKey(key);
      const origin = current ?? prior;
      let tracked = origin ? configTracked(ports.opts.cwd, origin.name) : false;
      if (!machine && tracked === undefined && !configRepositoryPresent(ports.opts.cwd)) tracked = false;
      const guard = ports.SETTINGS.find(def => def.store === (route ? "routing" : "config") && def.path.join(".") === path.join("."));
      const acceptedFallback = !machine && tracked !== undefined && !!current && JSON.stringify(after) === JSON.stringify(valueAt(route ? ports.startupRouting : ports.embeddedConfig, path)) && JSON.stringify(after) === JSON.stringify(rawAfter) && JSON.stringify(rawAfter) === JSON.stringify(valueAt(ports.startupSources.find(layer => layer.name === current.name)?.raw, path));
      if (key.startsWith("roster.") && scope !== key && JSON.stringify(before) !== JSON.stringify(after)) {
        rejected.push({ key, reason: "use the confirmed ahub roster add/remove setting; a full reload cannot bypass peer lifecycle" });
        continue;
      }
      let settledHolderChange = false, effect: string | undefined;
      if (key === "planner" || key === "roles" || key.startsWith("roles.")) {
        const prospective = structuredClone(candidate);
        putConfig(prospective, path.join("."), after);
        const oldHolders = roleHolders(candidate), newHolders = roleHolders(prospective);
        settledHolderChange = JSON.stringify(oldHolders) !== JSON.stringify(newHolders);
        if (settledHolderChange) effect = `planner ${JSON.stringify(oldHolders.planners)} -> ${JSON.stringify(newHolders.planners)}; conductor ${JSON.stringify(oldHolders.conductors)} -> ${JSON.stringify(newHolders.conductors)}`;
      }
      const input = { key, before, acceptedFallback, settledHolderChange, after: machine && rawChanged ? rawAfter : after, source: route ? "routing" as const : "config" as const, sourceFile: origin?.name, tracked, authority, guard, confirmed: !!scope || confirmed.includes(key), structural: !!scope && ports.structuralScopes.has(scope) };
      const decision = authorizeConfigLeaf(input);
      if (!decision.allowed) {
        const next = `${decision.reason}; review and run ahub settings reload, or revert this key${machine && tracked !== false ? "; move machine-local declarations to an untracked local file first" : ""}`;
        rejected.push({ key, reason: next });
        if (!scope && authority === "terminal" && authorizeConfigLeaf({ ...input, confirmed: true }).allowed) {
          const shown = { key, before: before === undefined ? "(unset)" : JSON.stringify(before)!, after: after === undefined ? "(unset)" : JSON.stringify(after)!, ...(effect ? { effect } : {}) };
          if (key.length > 160 || Buffer.byteLength(shown.before) > 16_384 || Buffer.byteLength(shown.after) > 16_384 || effect && Buffer.byteLength(effect) > 2048) rejected.at(-1)!.reason += "; complete preview exceeds the 16 KiB value/2 KiB effect bound; reduce this edit before confirmation";
          else { guarded.push(key); previews.push(shown); }
        }
        continue;
      }
      putConfig(route ? routing : candidate, path.join("."), after);
      if (route) {
        routing.sources ??= {};
        const origin = sources.routing.sources?.[path.join(".")];
        if (origin) routing.sources[path.join(".")] = origin; else delete routing.sources[path.join(".")];
      }
      if (!route && path[0] === "permission_modes" && path[1]) {
        candidate.permission_default_sources ??= {};
        const source = fileConfig.permission_default_sources?.[path[1]];
        if (source) candidate.permission_default_sources[path[1]] = source;
        else delete candidate.permission_default_sources[path[1]];
      }
      accepted.push(key);
    }
    // Describe the guarded transaction against all safe changes already admitted by this plan.
    const rolePreviews = previews.filter(item => item.key === "planner" || item.key === "roles" || item.key.startsWith("roles."));
    if (rolePreviews.length) {
      const prospective = structuredClone(candidate);
      for (const item of rolePreviews) putConfig(prospective, item.key, item.after === "(unset)" ? undefined : JSON.parse(item.after));
      const before = roleHolders(candidate), after = roleHolders(prospective);
      const effect = `planner ${JSON.stringify(before.planners)} -> ${JSON.stringify(after.planners)}; conductor ${JSON.stringify(before.conductors)} -> ${JSON.stringify(after.conductors)}`;
      for (const item of rolePreviews) item.effect = effect;
    }
    guarded.sort(); previews.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
    if (previews.some(item => item.effect && Buffer.byteLength(item.effect) > 2048) || guarded.length > 200 || Buffer.byteLength(JSON.stringify({ token: "x".repeat(36), keys: guarded, changes: previews })) > 131_072) {
      for (const item of rejected) if (guarded.includes(item.key)) item.reason += "; combined confirmation preview exceeds its 128 KiB bound; split this edit";
      guarded.length = 0; previews.length = 0;
    }
    candidate.retired = fileConfig.retired;
    candidate.releasePolicyNotices = fileConfig.releasePolicyNotices;
    routing.retired = sources.routing.retired;
    const changes = configChanges({ ...ports.config, roles: ports.policyRoles }, candidate, [{ catalog: ports.adapterCatalog, instances: ports.declarations }, configIdentityScope(ports.acceptedSources.identity), configIdentityScope(sources.identity)]);
    const running = structuredClone({ ...ports.config, roles: ports.policyRoles });
    for (const change of changes) if (change.applies !== "restart") putConfig(running, change.key, change.after);
    running.retired = fileConfig.retired;
    running.releasePolicyNotices = fileConfig.releasePolicyNotices;
    validateEffectiveConfig(running, ports.adapterCatalog);
    conductorPeer(running.roles);
    for (const peer of Object.keys(running.catalog_roles ?? {})) selectedRoles(peer, running.roles, { ...ports.resolvedProfile.catalog_roles, ...catalogAssignments(running.catalog_roles) }, ports.catalog);
    const problem = running.mlx.enabled === false ? ports.mlxPinProblem(routing, sources.texts["routing.toml"] !== null) : undefined;
    if (problem) throw new Error(problem);
    return { sources, fileConfig, candidate, running, routing, changes, accepted, rejected, guarded, previews };
  }
  /** Acknowledging one field never hides another pending edit in the same file. */
  function acknowledgeConfiguration(sources: ConfigSources, paths: readonly string[]): void {
    const layers = ports.acceptedSources.trustLayers.map(layer => ({ ...layer, raw: structuredClone(layer.raw) }));
    for (const name of CONFIG_SOURCE_FILES) {
      let layer = layers.find(layer => layer.name === name);
      const relevant = paths.filter(key => key.startsWith("routing.") === name.endsWith(".toml"));
      if (!relevant.length) continue;
      if (!layer) { layer = { name, raw: {} }; layers.push(layer); }
      const next = sources.trustLayers.find(layer => layer.name === name)?.raw;
      for (const key of relevant) {
        const path = key.startsWith("routing.") ? key.slice(8) : key;
        const raw = valueAt(next, path.split("."));
        const winning = [...sources.trustLayers].reverse().find(source => source.name.endsWith(name.endsWith(".toml") ? ".toml" : ".json") && valueAt(source.raw, path.split(".")) !== undefined);
        if (raw !== undefined && winning?.name !== name) continue; // a shadowed edit was never authorized by its no-op effective value
        if (raw === undefined && valueAt(layer.raw, path.split(".")) === undefined) continue;
        putConfig(layer.raw, path, raw);
      }
    }
    ports.acceptedSources = { ...sources, trustLayers: layers, layers: layers.filter((layer): layer is typeof layer & { name: "config.json" | "config.local.json" } => layer.name.endsWith(".json")), routing: ports.desiredRouting };
  }
  function configWriteCheck(scratch: string, authority: SettingAuthority, scope?: string): HubConfig {
    const texts = configSourceTexts(ports.opts.cwd), next = configSourceTexts(scratch);
    texts["config.json"] = next["config.json"];
    texts["config.local.json"] = next["config.local.json"];
    const prepared = prepareConfiguration(parseConfigSources(texts, undefined, ports.opts.cwd, ports.externalAdapters, ports.externalDefinitions), authority, scope);
    const refusal = prepared.rejected.find(item => item.key === scope);
    if (refusal) throw new Error(`${refusal.key}: ${refusal.reason}`);
    return prepared.fileConfig;
  }
  function routingWriteCheck(authority: SettingAuthority, overlay: import("./routing.ts").RoutingOverlay | undefined, scope?: string): void {
    const texts = configSourceTexts(ports.opts.cwd);
    texts["routing.local.toml"] = overlay === undefined ? null : overlayToml(overlay);
    const prepared = prepareConfiguration(parseConfigSources(texts, undefined, ports.opts.cwd, ports.externalAdapters, ports.externalDefinitions), authority, scope);
    const refusal = prepared.rejected.find(item => item.key === scope);
    if (refusal) throw new Error(`${refusal.key}: ${refusal.reason}`);
  }
  function runConfigWatch(): void {
    if (ports.stopping) return;
    if (ports.rosterChanging) { ports.configWatchPending = true; return; }
    void reloadConfig("ordinary");
  }
  /** The only publication path; named writes are scoped, full guarded reloads need person confirmation. */
  async function reloadConfig(authority: SettingAuthority, scope?: string, confirm?: unknown): Promise<Record<string, unknown>> {
    ports.checkOperational(authority);
    if (ports.stopping || ports.recoveryActive()) return { ok: false, error: "recovery or shutdown is holding configuration reload" };
    let fingerprint = "unavailable", published = false;
    try {
      const texts = configSourceTexts(ports.opts.cwd);
      fingerprint = configFingerprint(texts);
      if (confirm !== undefined && (typeof confirm !== "string" || authority !== "terminal" || scope || !ports.reloadConfirmation || ports.reloadConfirmation.token !== confirm || ports.reloadConfirmation.fingerprint !== fingerprint || ports.reloadConfirmation.revision !== ports.configRevision)) return { ok: false, error: "configuration confirmation is stale or changed; run ahub settings reload again" };
      const sources = parseConfigSources(texts, undefined, ports.opts.cwd, ports.externalAdapters, ports.externalDefinitions);
      const prepared = prepareConfiguration(sources, authority, scope, confirm === undefined ? [] : ports.reloadConfirmation!.keys);
      if (confirm !== undefined && prepared.rejected.some(item => ports.reloadConfirmation!.keys.includes(item.key))) return { ok: false, error: "configuration trust changed; run ahub settings reload again" };
      if (scope && prepared.rejected.some(item => item.key === scope)) return { ok: false, error: prepared.rejected.find(item => item.key === scope)!.reason };
      const { changes, candidate } = prepared;
      const routingChanges = changedRawPaths({ ...ports.runningRouting, sources: undefined, retired: undefined }, { ...prepared.routing, sources: undefined, retired: undefined }, "routing");
      if (prepared.running.snapshots.enabled && ports.repo && !ports.turnLog) ports.turnLog = new Turns(join(ports.opts.stateDir, "hub.db"));
      const priorDesired = JSON.stringify([ports.desiredConfig, ports.desiredRouting, ports.acceptedSources.trustLayers]);
      const rolesChanged = changes.some(change => change.key === "roles" || change.key.startsWith("roles.") || change.key === "planner");
      const beforeConductor = conductorPeer(ports.config.roles);
      published = true;
      for (const change of changes) {
        if (change.applies === "restart" || change.key === "roles" || change.key.startsWith("roles.")) continue;
        putConfig(ports.config, change.key, change.after);
      }
      // Invalidate the old command before any reload side effects can publish status or notify a newly settled planner.
      const commandKeys = changes.filter(change => change.applies !== "restart" && COMPAT_COMMAND_KEYS.includes(change.key)).map(change => change.key);
      if (commandKeys.length) ports.resweepAgentDrift?.(commandKeys);
      if (changes.some(change => change.key === "action_policy" || change.key.startsWith("action_policy."))) { ports.actionBudgets.policyChanged(); void ports.refreshFloorFacts(); }
      if (rolesChanged) { ports.policyRoles = structuredClone(prepared.running.roles); ports.settlePlanner(); }
      for (const change of changes.filter(change => change.key === "permission_modes" || change.key.startsWith("permission_modes."))) {
        for (const peer of change.key === "permission_modes" ? ports.SUPPORTED_PEERS : [change.key.split(".")[1]!]) ports.changedPermissionDefaults.add(peer);
      }
      const priorRetired = new Set(ports.config.retired ?? []);
      ports.config.retired = prepared.running.retired;
      for (const line of ports.config.retired ?? []) if (!priorRetired.has(line)) ports.log(`config: ${line}`);
      const priorReleaseNotices = new Set(ports.config.releasePolicyNotices ?? []);
      ports.config.releasePolicyNotices = prepared.running.releasePolicyNotices;
      for (const line of ports.config.releasePolicyNotices ?? []) if (!priorReleaseNotices.has(line)) ports.log(`config: ${line}`);
      ports.config.permission_default_sources = candidate.permission_default_sources;
      ports.refreshAutonomyConsent(prepared.fileConfig);
      for (const peer of ports.changedPermissionDefaults) ports.applyPendingPermissionDefault(peer);
      if (changes.some(change => change.key === "task_sweep" || change.key.startsWith("task_sweep."))) ports.rescheduleSweep();
      const syncChange = changes.find(change => change.key === "memory.sync_interval_min");
      if (syncChange) ports.rescheduleMemorySync((Number(syncChange.before ?? 10) <= 0) && Number(syncChange.after ?? 10) > 0);
      // #1329 part 1: no pause fence is synced here, and none is needed: a schedule's row is pruned as soon as its entry
      // disappears (`Tasks.proposeFromSchedules`), so `off` leaves no pause behind and `on` starts from a fresh period. The
      // one pause that outlives a config edit is a person's own `ahub schedule pause memory-review`, which `on` clears.
      if (changes.some(change => change.key === "schedules" || change.key.startsWith("schedules.") || change.key === "folder_triggers" || change.key.startsWith("folder_triggers.") || change.key === "memory.review" || change.key.startsWith("memory.review."))) ports.rescheduleSchedules();
      if (changes.some(change => ["batch_max", "batch_ms", "queue_cap"].includes(change.key))) ports.bus.configureScheduling({ batchMax: ports.config.batch_max, batchMs: ports.config.batch_ms, queueCap: ports.config.queue_cap });
      if (changes.some(change => change.key === "watchdog_ms")) for (const peer of ports.bus.peers.values()) if (peer instanceof BasePeer) peer.configureWatchdog(ports.config.watchdog_ms);
      Object.assign(ports.limits, ports.config.limits);
      ports.turnFreeNow = undefined;
      ports.runningRouting = { ...prepared.routing, ...retainNativeRouting(ports.runningRouting) };
      ports.desiredConfig = structuredClone(candidate);
      ports.desiredRouting = structuredClone(prepared.routing);
      acknowledgeConfiguration(sources, prepared.accepted);
      if (priorDesired !== JSON.stringify([ports.desiredConfig, ports.desiredRouting, ports.acceptedSources.trustLayers])) ports.configRevision++;
      if (ports.ready) { if (changes.some(change => change.key === "tasks.queue_backpressure" || change.key.startsWith("tasks.queue_backpressure."))) ports.tasks.scheduleQueuePressureRecheck(); ports.tasks.refreshReviewerQuotaWaits(); }
      ports.pendingRestart = configChanges({ ...ports.config, roles: ports.policyRoles }, candidate, [{ catalog: ports.adapterCatalog, instances: ports.declarations }, configIdentityScope(ports.acceptedSources.identity), configIdentityScope(sources.identity)]).filter(change => change.applies === "restart").map(change => ({ key: change.key, reason: change.reason! }));
      ports.pendingRestart.push(...routingChanges.filter(key => configApply(key).applies === "restart").map(key => ({ key, reason: configApply(key).reason! })));
      ports.retainedConfig = ports.retainedConfigAfterReload(sources, prepared.fileConfig, prepared.rejected, scope);
      ports.storedConfigCache = undefined;
      if (beforeConductor && (beforeConductor !== conductorPeer(ports.config.roles) || ports.config.conductor.feed === "off")) {
        ports.bus.revokeSupervision(beforeConductor); ports.supervision.resetPending(beforeConductor); ports.budgetFeedSeen.clear();
      }
      if (ports.ready && beforeConductor && !conductorPeer(ports.config.roles)) {
        try { ports.tasks.releaseHandoffTriage(); }
        catch { ports.log("handoff triage release deferred to the next ready pass"); }
      }
      if (confirm !== undefined) ports.reloadConfirmation = undefined;
      if (prepared.guarded.length) ports.reloadConfirmation = { token: randomUUID(), fingerprint, revision: ports.configRevision, keys: prepared.guarded };
      const refusal = prepared.rejected.map(item => `${item.key}: ${item.reason}`).join("; ");
      const failure = refusal ? `${fingerprint}:${refusal}` : undefined;
      if (failure && ports.lastReloadFailure !== failure) { try { ports.notify(`config retained: ${ports.retainedConfig.map(item => item.key).join(", ")}; run ahub settings reload`); } catch { ports.log("configuration retained notice unavailable"); } }
      ports.lastReloadFailure = failure;
      ports.onJcodeHomeReload();
      ports.writeStatus();
      const applied = [...changes.filter(change => change.applies !== "restart").map(change => change.key), ...routingChanges.filter(key => configApply(key).applies !== "restart")];
      return { ok: true, applied, pendingRestart: ports.pendingRestart, rejected: prepared.rejected,
        ...(prepared.guarded.length ? { confirmation: { token: ports.reloadConfirmation!.token, keys: ports.reloadConfirmation!.keys, changes: prepared.previews } } : {}),
        text: [applied.length ? `configuration reloaded: ${applied.join(", ")}` : ports.pendingRestart.length ? `pending restart: ${ports.pendingRestart.map(item => item.key).join(", ")}` : "configuration unchanged", ...(prepared.rejected.length ? [`retained keys: ${prepared.rejected.map(item => item.key).join(", ")}; review ahub settings reload or revert the file`] : [])].join("\n") };
    } catch (error) {
      const message = sanitize(error instanceof Error ? error.message : "configuration reload could not be confirmed").slice(0, 600);
      const failure = `${fingerprint}:${message}`;
      if (ports.lastReloadFailure !== failure) { ports.lastReloadFailure = failure; try { ports.notify(`configuration reload ${published ? "unconfirmed" : "refused"}: ${message}; run ahub settings reload after reviewing or reverting the file`); } catch { ports.log("configuration reload notice unavailable"); } }
      return { ok: false, error: message, ...(error instanceof OperationalAuthorityError ? { authorityRefused: true, authorityScope: error.scope } : {}), ...(published ? { applied: true } : {}), pendingRestart: ports.pendingRestart };
    }
  }

  // Only the switch's own validated write is trusted. Reading the file back
  // here could silently authorize a concurrent edit to another launch key.
  function acceptJcodeHome(effective: string, local: string | undefined) {
    const trustLayers = structuredClone(ports.acceptedSources.trustLayers);
    let layer = trustLayers.find(item => item.name === "config.local.json");
    if (!layer) { layer = { name: "config.local.json", raw: {} }; trustLayers.push(layer); }
    putConfig(layer.raw, "jcode_home", local);
    acknowledgeConfiguration({ ...ports.acceptedSources, trustLayers }, ["jcode_home"]);
    ports.config.jcode_home = ports.desiredConfig.jcode_home = effective;
    ports.retainedConfig = ports.retainedConfig.filter(row => row.key !== "jcode_home");
    ports.storedConfigCache = ports.reloadConfirmation = undefined;
    ports.configRevision++;
  }

  return {
    acceptJcodeHome,
    configWriteCheck,
    reloadConfig,
    routingWriteCheck,
    runConfigWatch,
  };
}
