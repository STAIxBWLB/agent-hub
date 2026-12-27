import { recoveryRefusal } from "./recovery-refusal.ts";
import { resolve } from "node:path";
import { conductorRecoveryBinding, conductorTerminals } from "../cli/conductor-recovery.ts";
import type { ConfigSourceTexts } from "./config-reload.ts";
import { authorizeConductorRecovery, assertConductorRecovery, RecoveryAuthorityError } from "./recovery-authority.ts";
import { captureRecoveryPolicy, readRecoveryPolicyInputs } from "./recovery-policy.ts";
import { readOperation } from "./recovery-store.ts";
import type { Routing } from "./routing.ts";
import { accountKeyFor, baseAccount, instanceAccountEnv as instanceAccountEnvOf } from "./accounts.ts";
import type { Bus } from "./bus.ts";
import { AUTONOMY_UNDO, LEARN_CHECKLIST, projectSettings, settingDef as instanceSettingDef, type SettingDef } from "./settings.ts";
import { lstatSync } from "node:fs";
import { externalInstanceBinding, readExternalInstanceRecord, sameExternalInstanceBinding, type ExternalInstanceBinding } from "./external-instance.ts";
import { hubGitSync } from "./git.ts";
import { DEFAULT_ROLES } from "./hub-tools.ts";
import { readRestartSnapshot } from "./restart.ts";
import { PROTOCOL, PROTOCOL_MIN } from "./control-client.ts";
import { BRIDGE_PROTOCOL_RELEASES, DEFAULT_BRIDGE_WINDOW, bridgeProtocolWindow, bridgeWindowSettings } from "./protocol-window.ts";
import { permissionDefaults, type PermissionMode } from "./permission-mode.ts";
import { peerRosterConfig, staleInstanceKey } from "./roster.ts";
import { peerStartConfig, type PeerStartConfig } from "./start-mode.ts";
import { ADAPTERS, DEFAULT_REVIEW_POOL, REVIEW_POOL_KINDS, definitionOf as builtinDefinitionOf, createProjectAdapterCatalog } from "../adapters/registry.ts";
import { externalModuleIdentity, externalModuleIdentityCurrent, readAdapterModuleDeclarations, type loadExternalAdapterDefinitions } from "../adapters/external-modules.ts";
import { VERSION } from "../version.ts";
import { loadConductorPolicy, type HubConfig } from "./config.ts";
import type { DaemonOptions, loadConfig } from "./daemon.ts";
import { readInstanceConfig, readInstanceConfigLayers } from "./instance-config.ts";
import { checkJcodeInstanceHomes, effectiveInstanceRoles, validateInstances } from "./instances.ts";
import { reviewerPoolConfig } from "./reviewer-pool-config.ts";
import { loadSdlc } from "./sdlc.ts";

interface DaemonStartupConfigScope {
  readonly opts: DaemonOptions;
  readonly startupLayers: ReturnType<typeof readInstanceConfigLayers>;
  readonly recoveryConfiguration: HubConfig | undefined;
  readonly externalDefinitions: Awaited<ReturnType<typeof loadExternalAdapterDefinitions>>;
  readonly loadConfig: typeof loadConfig;
  readonly defaultConfig: HubConfig;
}

export function loadDaemonStartupConfig(scope: DaemonStartupConfigScope) {
  const { opts, startupLayers, recoveryConfiguration, externalDefinitions, loadConfig, defaultConfig } = scope;
  const externalAdapters = externalDefinitions.map(({ kind, displayName }) => ({ kind, displayName }));
  const externalIds = new Set(externalAdapters.map(item => item.kind));
  const moduleDeclarations = readAdapterModuleDeclarations(opts.cwd, startupLayers).modules;
  const startupDeclarationRows = readInstanceConfig(opts.cwd, startupLayers, externalDefinitions).declaredExternalInstances ?? [];
  const loadedConfig = recoveryConfiguration ?? (opts.config ? { ...opts.config, adapter_modules: moduleDeclarations.length ? moduleDeclarations : undefined }
    : loadConfig(opts.cwd, startupLayers, undefined, externalDefinitions));
  reviewerPoolConfig(loadedConfig.review, DEFAULT_REVIEW_POOL, REVIEW_POOL_KINDS);
  const lifecycleConfig = opts.sdlc ?? loadSdlc(opts.cwd, VERSION);
  /** The file's lifecycle as the status and settings views report it; a supplied fixture config stands in for it. */
  const readSdlcFile = () => opts.sdlc ?? loadSdlc(opts.cwd, VERSION);

  // Preserve embedding-owned policy references, but never publish reloads into shared defaults.
  const ownedConfig = Object.fromEntries(Object.entries(loadedConfig).map(([key, value]) => [key, !opts.config || value === (defaultConfig as unknown as Record<string, unknown>)[key] ? structuredClone(value) : value])) as unknown as HubConfig;
  const adapterCatalog = createProjectAdapterCatalog(loadedConfig.adapters, externalDefinitions);
  const configuredIds = adapterCatalog.definitions.filter(d => !builtinDefinitionOf(d.kind)).map(d => d.kind);
  const declarations = validateInstances(loadedConfig.instances, adapterCatalog);
  checkJcodeInstanceHomes(declarations, loadedConfig.jcode_home); // #685: one native home per Jcode, at startup and never partially
  const extraIds = Object.keys(declarations);
  // #450 I3: channel extras (Claude) attach from the person's terminal; the hub never starts them and their hello is admitted.
  const channelExtras = extraIds.filter(id => adapterCatalog.definitionOf(id, declarations)?.attach?.externalHello === true);
  // #624: every Claude peer whose own state files the daemon reads, keyed on the Claude transport, never on channel-plugin
  // (agy is a channel-plugin peer with no Claude state): the builtin, then its declared instances.
  const channelPeers = [...ADAPTERS.filter(definition => definition.transport === "claude-channel").map(definition => definition.kind),
    ...channelExtras.filter(id => adapterCatalog.definitionOf(id, declarations)?.transport === "claude-channel")];
  return { externalAdapters, externalIds, moduleDeclarations, startupDeclarationRows, loadedConfig, lifecycleConfig, readSdlcFile, ownedConfig, adapterCatalog, configuredIds, declarations, extraIds, channelExtras, channelPeers };
}

interface DaemonPeerConfigScope {
  readonly adapterCatalog: ReturnType<typeof createProjectAdapterCatalog>;
  readonly configuredIds: readonly string[];
  readonly declarations: ReturnType<typeof validateInstances>;
  readonly loadedConfig: HubConfig;
  readonly ownedConfig: HubConfig;
  readonly channelExtras: readonly string[];
  readonly extraIds: readonly string[];
  readonly moduleDeclarations: ReturnType<typeof readAdapterModuleDeclarations>["modules"];
  readonly defaultConfig: HubConfig;
}

export function bindDaemonPeerConfig(scope: DaemonPeerConfigScope) {
  const { adapterCatalog, configuredIds, declarations, loadedConfig, ownedConfig, channelExtras, extraIds, moduleDeclarations, defaultConfig } = scope;
  const roles = { ...Object.fromEntries(adapterCatalog.definitions.filter(d => configuredIds.includes(d.kind)).map(d => [d.kind, [...d.roles]])), ...loadedConfig.roles };
  const permissionModesFromInstances: Record<string, PermissionMode> = {};
  const startModesFromInstances: PeerStartConfig = {};
  const instancePermissionSources: NonNullable<HubConfig["permission_default_sources"]> = {};
  for (const [id, declaration] of Object.entries(declarations)) {
    roles[id] = effectiveInstanceRoles(id, declarations, loadedConfig.roles, adapterCatalog);
    if (!channelExtras.includes(id)) startModesFromInstances[id] = { start_mode: "headless" };
    if (declaration.permission_mode !== undefined) {
      permissionModesFromInstances[id] = declaration.permission_mode;
      instancePermissionSources[id] = { mode: declaration.permission_mode, source: ".agenthub/config.local.json" };
    }
  }
  const config: HubConfig = { ...ownedConfig, ...(extraIds.length ? { instances: declarations } : {}),
    roster: peerRosterConfig(loadedConfig.roster, declarations, adapterCatalog, moduleDeclarations.length > 0),
    permission_modes: { ...permissionModesFromInstances, ...permissionDefaults(loadedConfig.permission_modes, declarations, adapterCatalog) },
    peers: { ...startModesFromInstances, ...peerStartConfig(loadedConfig.peers, declarations, adapterCatalog) },
    ...(extraIds.length ? { permission_default_sources: { ...instancePermissionSources, ...loadedConfig.permission_default_sources } } : {}),
    roles, conductor: { ...defaultConfig.conductor, ...loadedConfig.conductor } };
  const [[oldestBridgeProtocol]] = BRIDGE_PROTOCOL_RELEASES;
  const bridgeSettings = bridgeWindowSettings(config.upgrade);
  const requestedBridgeWindow = bridgeProtocolWindow(bridgeSettings, oldestBridgeProtocol, Date.now());
  const bridgeProtocolFloorLimited = requestedBridgeWindow.vMin < PROTOCOL_MIN
    && (bridgeSettings.bridge_window_days > DEFAULT_BRIDGE_WINDOW.bridge_window_days
      || bridgeSettings.bridge_window_min > DEFAULT_BRIDGE_WINDOW.bridge_window_min);
  const acceptedBridgeWindow = { v: PROTOCOL, vMin: Math.max(PROTOCOL_MIN, requestedBridgeWindow.vMin) };
  // The resolver and catalogs are bound to this daemon, never published into the process-global builtin registry.
  const definitionOf = (peer: string) => adapterCatalog.definitionOf(peer, declarations);
  return { config, definitionOf, bridgeProtocolFloorLimited, acceptedBridgeWindow };
}

interface DaemonExternalStartupScope {
  readonly opts: DaemonOptions;
  readonly config: HubConfig;
  readonly declarations: DaemonPeerConfigScope["declarations"];
  readonly definitionOf: ReturnType<typeof bindDaemonPeerConfig>["definitionOf"];
  readonly externalInstanceIds: string[];
  readonly startupDeclarationRows: ReturnType<typeof loadDaemonStartupConfig>["startupDeclarationRows"];
  readonly externalDefinitions: DaemonStartupConfigScope["externalDefinitions"];
  readonly externalBindings: Map<string, ExternalInstanceBinding>;
  readonly externalSessions: Map<string, string>;
  readonly restored: ReturnType<typeof readRestartSnapshot>;
  readonly resolveExecutionCwd: (peer: string, declarations: ReturnType<typeof readInstanceConfig>["instances"], roles: readonly string[], catalog: ReturnType<typeof createProjectAdapterCatalog>) => string;
}

export function bindDaemonExternalStartup(scope: DaemonExternalStartupScope) {
  const {
    opts, config, declarations, definitionOf, externalInstanceIds, startupDeclarationRows,
    externalDefinitions, externalBindings, externalSessions, resolveExecutionCwd,
  } = scope;
  // Instance declarations and their effective role ceiling are restart-bound, even for a fresh native session.
  const externalStartupPolicies = new Map(externalInstanceIds.map(id => [id, { declaration: structuredClone(declarations[id]!), roles: [...(config.roles[id] ?? [])] }]));
  const externalRefusedRows = new Map(startupDeclarationRows.map(row => [row.id, row]));
  const allExternalInstanceIds = () => [...new Set([...(scope.restored?.peers ?? []).filter(row => row.externalInstance).map(row => row.id), ...externalInstanceIds, ...externalRefusedRows.keys()])];
  // ponytail: each instance costs about 10 synchronous Git calls per fresh turn (64 instances maximum);
  // a stat-keyed evidence cache is the upgrade path, preserving fresh effect-boundary rechecks.
  const externalEvidenceThisTurn = new Map<string, { binding: ExternalInstanceBinding; workspace: string } | undefined>();
  let externalEvidenceExpiryQueued = false;
  function externalEvidence(peer: string, fresh = false): { binding: ExternalInstanceBinding; workspace: string } | undefined {
    if (!fresh && externalEvidenceThisTurn.has(peer)) return externalEvidenceThisTurn.get(peer);
    let evidence: { binding: ExternalInstanceBinding; workspace: string } | undefined;
    try {
      if (externalRefusedRows.has(peer)) throw new Error("external instance module refused");
      const binding = captureExternalBinding(peer);
      const retained = externalBindings.get(peer);
      if (retained && !sameExternalInstanceBinding(retained, binding)) throw new Error("external instance binding changed");
      evidence = { binding, workspace: externalWorkspaceIdentity(binding.executionCwd) };
      externalBindings.set(peer, binding);
    } catch { /* Unavailable evidence is cached only for this synchronous turn, never authority. */ }
    externalEvidenceThisTurn.set(peer, evidence);
    if (!externalEvidenceExpiryQueued) {
      externalEvidenceExpiryQueued = true;
      queueMicrotask(() => { externalEvidenceThisTurn.clear(); externalEvidenceExpiryQueued = false; });
    }
    return evidence;
  }
  function externalWorkspaceIdentity(cwd: string): string {
    const info = lstatSync(cwd);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("external workspace directory changed");
    const branch = hubGitSync(["-C", cwd, "symbolic-ref", "-q", "HEAD"], { encoding: "utf8", timeout: 1000, maxBuffer: 4096 });
    if (branch.error || branch.status !== 0 && branch.status !== 1) throw new Error("external workspace branch evidence unavailable");
    return `${info.dev}:${info.ino}:${branch.status === 0 ? branch.stdout.trim() : "detached"}`;
  }
  function captureExternalBinding(peer: string, resumeSessionId?: string): ExternalInstanceBinding {
    const definition = definitionOf(peer), identity = definition && externalModuleIdentity(definition);
    if (!identity || !externalModuleIdentityCurrent(definition!)) throw new Error("external instance module binding changed");
    const current = readInstanceConfig(opts.cwd, undefined, externalDefinitions);
    const declaration = current.instances?.[peer];
    if (!declaration || declaration.kind !== declarations[peer]?.kind) throw new Error("external instance declaration changed");
    const policy = loadConductorPolicy(opts.cwd, undefined, current, DEFAULT_ROLES);
    const currentRoles = effectiveInstanceRoles(peer, current.instances, policy.roles, current.catalog);
    const cwd = resolveExecutionCwd(peer, current.instances, currentRoles, current.catalog);
    const binding = externalInstanceBinding(identity, peer, declaration, currentRoles, cwd);
    const startup = externalStartupPolicies.get(peer);
    if (!startup || binding.policyDigest !== externalInstanceBinding(identity, peer, startup.declaration, startup.roles, cwd).policyDigest) throw new Error("external instance policy changed; restart the hub before starting under its new policy");
    const record = readExternalInstanceRecord(opts.stateDir, peer);
    const sameBinding = record && sameExternalInstanceBinding(record.externalInstance, binding);
    if (resumeSessionId !== undefined) {
      if (record && !sameBinding) throw new Error("external instance retained record binding changed");
      if (!record || record.sessionId !== resumeSessionId) throw new Error("external instance resume requires its recorded native session id");
    }
    if (sameBinding) externalSessions.set(peer, record.sessionId);
    else externalSessions.delete(peer); // Changed continuity does not prevent a person's fresh session. Successful start replaces the record.
    return binding;
  }
  function retainedExternalBinding(peer: string, fresh = false): ExternalInstanceBinding | undefined {
    return externalEvidence(peer, fresh)?.binding;
  }
  return { externalRefusedRows, allExternalInstanceIds, externalEvidence, externalWorkspaceIdentity, captureExternalBinding, retainedExternalBinding };
}

interface StartupPeerSettingsScope {
  readonly config: HubConfig;
  readonly declarations: DaemonPeerConfigScope["declarations"];
  readonly adapterCatalog: DaemonPeerConfigScope["adapterCatalog"];
  readonly definitionOf: DaemonExternalStartupScope["definitionOf"];
  readonly supportedPeers: readonly string[];
  readonly bus: Bus;
}

export function bindStartupPeerSettings(scope: StartupPeerSettingsScope) {
  const { config, declarations, adapterCatalog, definitionOf, supportedPeers } = scope;
  const SETTINGS = projectSettings(declarations, adapterCatalog);
  // #225: a roster key whose instance was undeclared has no row of its own. The only thing a person can do with it is delete it,
  // so it gets a boolean roster row that checkSettingValue below only accepts as a removal.
  const staleRosterKey = (key: unknown): string | undefined => {
    const peer = typeof key === "string" && key.startsWith("roster.") ? key.slice("roster.".length) : undefined;
    return peer !== undefined && !declarations[peer] && Object.hasOwn(config.roster, peer) && staleInstanceKey(peer, adapterCatalog) ? peer : undefined;
  };
  const settingDef = (key: unknown): SettingDef | string => {
    const found = instanceSettingDef(key, declarations, adapterCatalog), stale = staleRosterKey(key);
    return typeof found === "string" && stale ? { key: `roster.${stale}`, group: "Roster", label: `${stale}: stale roster key (instance no longer declared)`, type: "boolean", store: "config", applies: "live", risk: "raises", floor: false, path: ["roster", stale] } : found;
  };
  // #514b: undo resolves the managed checklist key, which is not a settings row, and every other key through the project-scoped lookup above (declared instances, the adapter catalog, a stale roster key).
  const undoableDef = (key: unknown): SettingDef | string => key === AUTONOMY_UNDO.key ? AUTONOMY_UNDO : key === LEARN_CHECKLIST.key ? LEARN_CHECKLIST : settingDef(key);
  // #1810/#1941: declared kinds use `<kind>:<label>` or `<kind>:default`; other kinds keep the bare key.
  // An account key resolves to itself, and no peer id contains a colon.
  // Any peer that carries an `accountLabel` (the channel peer does) reports it; this is a read of a display label, not a host branch on the peer class.
  // A session's label comes from its home; a daemon-owned instance's from its declared `account` (#1810 AC3), so both budget under `<kind>:<label>`.
  const peerAccountLabel = (peer: string): string | undefined => (scope.bus.peers.get(peer) as { accountLabel?: string } | undefined)?.accountLabel ?? declarations[peer]?.account;
  const defaultAccountNamed = (account: string): boolean => Object.values(config.accounts ?? {}).some(declared => declared.kind === account); // #1941
  const accountOf = (peer: string): string => accountKeyFor(peer, definitionOf(peer)?.budget?.account, declarations[peer]?.kind, peerAccountLabel(peer), defaultAccountNamed);
  // The account a handoff compares: the budget key, or just its kind when `budget.cross_account_handoff` is off (two labels of one kind are then siblings).
  const handoffAccountOf = (peer: string): string => config.budget.cross_account_handoff === false ? baseAccount(accountOf(peer)) : accountOf(peer);
  // #1810 AC3: a daemon-owned instance that names an account starts with that account's home in its kind's own variable. The home is read here from the loaded config and goes only into the child's environment.
  const instanceAccountEnv = (peer: string): NodeJS.ProcessEnv | undefined => instanceAccountEnvOf(declarations[peer]?.account, config.accounts, definitionOf(peer)?.session.configDirEnv);
  const accountMembers = (account: string, keyOf = accountOf) => [...new Set([...supportedPeers, ...Object.keys(declarations)])].filter(peer => keyOf(peer) === account);
  return { SETTINGS, staleRosterKey, settingDef, undoableDef, peerAccountLabel, defaultAccountNamed, accountOf, handoffAccountOf, instanceAccountEnv, accountMembers };
}

interface StartupConfigSourceScope {
  readonly opts: DaemonOptions;
  readonly projectId: string;
  readonly sourcePackageDigest: string | undefined;
  readonly loadConfig: typeof loadConfig;
}

export function startupConfigSources({ opts, projectId, sourcePackageDigest, loadConfig }: StartupConfigSourceScope) {
  let startupLayers: ReturnType<typeof readInstanceConfigLayers>;
  let conductorRestore: { operationId: string; proof?: ReturnType<typeof authorizeConductorRecovery>; terminals: ReturnType<typeof conductorTerminals> } | undefined;
  let recoveryConfiguration: HubConfig | undefined, recoveryRouting: Routing | undefined, recoverySources: ConfigSourceTexts | undefined, recoveryDefaultRouting: string | undefined;
  const recoveryInitiator = process.env.AGENTHUB_RECOVERY_CONDUCTOR;
  if (recoveryInitiator !== undefined) {
    // Before module imports or factories: the exact startup snapshot must match the source-issued policy.
    try {
      const operationId = process.env.AGENTHUB_RECOVERY_OPERATION;
      if (!operationId) throw new RecoveryAuthorityError("operation-id");
      const operation = readOperation<import("../cli/upgrade.ts").RecoveryOperation>(operationId);
      if (!operation || operation.id !== operationId) throw new RecoveryAuthorityError("operation-id");
      const snapshot = readRestartSnapshot(opts.stateDir, { projectRoot: opts.cwd, projectId, operationId });
      if (!snapshot) throw new RecoveryAuthorityError("checkpoint");
      const inputs = readRecoveryPolicyInputs(opts.cwd, operation.conductorRoutingDefaults?.[projectId]);
      const candidate = loadConfig(opts.cwd, inputs.layers, inputs.routing.retired ?? [], []);
      const expected = conductorRecoveryBinding(operation, { root: opts.cwd, id: projectId, stateDir: opts.stateDir }, recoveryInitiator, { config: candidate, inputs });
      if (expected.sourceInstanceId !== snapshot.sourceInstanceId || expected.targetRoot !== resolve(import.meta.dir, "../..") || expected.targetDigest !== sourcePackageDigest) throw new RecoveryAuthorityError("startup-binding");
      const proof = authorizeConductorRecovery(opts.stateDir, expected, () => { const value = captureRecoveryPolicy({ root: opts.cwd, id: projectId, stateDir: opts.stateDir }, recoveryInitiator, candidate, inputs); return value.policyDigest === expected.policyDigest && value.boardDigest === expected.boardDigest; });
      assertConductorRecovery(proof);
      // Keep the issuer and sealed roster across env cleanup. Never infer either from the launch request.
      conductorRestore = { operationId, proof, terminals: conductorTerminals(operation.plan, recoveryInitiator) };
      startupLayers = inputs.layers; recoveryConfiguration = candidate; recoveryRouting = inputs.routing; recoverySources = inputs.texts; recoveryDefaultRouting = inputs.routingFallback;
    } catch (error) { throw recoveryRefusal(error, "target-startup"); }
    delete process.env.AGENTHUB_RECOVERY_CONDUCTOR;
    delete process.env.AGENTHUB_RECOVERY_CONTINUATION;
    if (process.env.AGENTHUB_PEER_ID === recoveryInitiator) delete process.env.AGENTHUB_PEER_ID;
  } else {
    try { startupLayers = readInstanceConfigLayers(opts.cwd); }
    catch (error) { if (!opts.config) throw error; startupLayers = []; }
  } // Explicit embeddings may ignore unreadable file config; no code is loaded from it.
  return { startupLayers, recoveryConfiguration, recoveryRouting, recoverySources, recoveryDefaultRouting, conductorRestore };
}
