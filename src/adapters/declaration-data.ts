import { configuredPullDefinition } from "./configured-pull.ts";
import type { ConfiguredPrintAdapterConfig } from "./configured-print.ts";
import type { PermissionMode } from "../hub/permission-mode.ts";
import { shellQuote } from "../cli/shell-quote.ts";
import { readConfiguredAdapters, configuredHeadlessFactory, MODES, freeze } from "./configured-adapter-policy.ts";
import { presetStatusById } from "./presets.ts";
import { defaultPeerRoles } from "./definitions/native-adapter-policy.ts";
import { isBuiltinAdapterKind } from "./definitions/native-help.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readAdapterModuleDeclarations, type AdapterModuleDeclaration } from "./external-declarations.ts";
import { externalMetadataDefinitions, moduleArray, moduleDataObject, moduleText } from "./external-metadata.ts";
import { readControl, stateDirFor } from "../hub/control-client.ts";
import { conductorPeer } from "../hub/conductor-peer.ts";
import { configRefusal } from "../hub/config-trust.ts";
import { isPermissionMode } from "../hub/permission-mode.ts";
import { validateInstances, type InstancesConfig } from "../hub/instances.ts";
import { checkInstanceAccounts, readAccounts, type Accounts } from "../hub/accounts.ts";

import { catalogFromDefinitions } from "./declaration-resolution.ts";
import { freshReviewerPolicy, NATIVE_ADAPTER_POLICY as policy, NATIVE_FRESH_REVIEWER_FACTORY, NATIVE_ROUTING_POLICY, NATIVE_WATCH_CAPABILITIES } from "./definitions/native-adapter-policy.ts";
import { CLAUDE_LAUNCH_POLICY, CODEX_LAUNCH_POLICY } from "./definitions/native-launch-policy.ts";
import { compareNativeRank, isBuiltinAdapterKind } from "./definitions/native-help.ts";
import type { AdapterDefinition, ProjectAdapterCatalog } from "./registry-types.ts";

const builtinFactories = new WeakMap<AdapterDefinition, boolean>();

function declaration(
  row: { metadata: Pick<AdapterDefinition, "api" | "kind" | "family" | "displayName" | "transport" | "roles" | "trust" | "identity" | "permission" | "instances" | "projection" | "optional" | "defaultOnRoster" | "enabledSwitchStartOnly">;
    cli: AdapterDefinition["cli"]; headlessFactory: boolean },
  start: AdapterDefinition["start"],
  extras: Partial<AdapterDefinition> = {},
): AdapterDefinition {
  const definition = freeze<AdapterDefinition>({
    ...row.metadata, start, cli: row.cli, session: { idField: "sessionId", currentId: () => undefined },
    turnEnd: "adapter", display: { palette: { fg: "white", bg: "black" } }, ...extras,
  });
  builtinFactories.set(definition, row.headlessFactory);
  return definition;
}

const member = {
  claudeReviewer: declaration(policy.claudeReviewer, policy.claudeReviewer.start, {
    budget: { account: "claude" }, reviewer: { declaration: "automatic", defaultPool: true }, routing: { reviewOnly: true },
  }),
  claudeImplementer: declaration(policy.claudeImplementer, policy.claudeImplementer.start, { budget: { account: "claude" } }),
};

function isolatedReviewer(kind: "codex" | "kimi" | "agy", displayName: string): AdapterDefinition {
  const headlessFactory = NATIVE_FRESH_REVIEWER_FACTORY[kind];
  const { start, cli, ...metadata } = freshReviewerPolicy(kind, displayName, headlessFactory);
  return declaration({ metadata, cli, headlessFactory }, start, {
    ...(kind === "agy" ? { optional: true } : {}),
    budget: { account: kind }, routing: { reviewOnly: true },
    reviewer: { declaration: kind === "agy" ? "automatic" : "explicit", defaultPool: headlessFactory,
      ...(kind === "agy" ? { unavailable: "agy is an implementer peer (#485)" } : { scope: "code" as const }) },
  });
}

const agyReviewer = isolatedReviewer("agy", "agy reviewer");
const declarations = Object.freeze([
  declaration(policy.claude, { ...policy.claude.start, ...CLAUDE_LAUNCH_POLICY }, { budget: { account: "claude", checkpoint: true },
    turnEnd: "native-hook", reviewerVariant: member.claudeReviewer, headlessVariant: member.claudeImplementer,
    session: { idField: "sessionId", currentId: () => undefined, configDirEnv: "CLAUDE_CONFIG_DIR", launchRecord: true },
  }),
  declaration(policy.codex, { ...policy.codex.start, ...CODEX_LAUNCH_POLICY }, { budget: { account: "codex", checkpoint: true },
    reviewerVariant: isolatedReviewer("codex", "Codex reviewer"),
    session: { idField: "threadId", currentId: () => undefined, configDirEnv: "CODEX_HOME", launchRecord: true },
  }),
  declaration(policy.kimi, policy.kimi.start, { budget: { account: "kimi", resetSoftTokensOnResume: true }, capabilities: NATIVE_WATCH_CAPABILITIES,
    reviewerVariant: isolatedReviewer("kimi", "Kimi reviewer"), attach: { pullOnlyForms: ["tui"] },
  }),
  declaration(policy.pi, policy.pi.start, { budget: { account: "pi", instrumented: true, noQuotaReason: "on-prem backends have no provider quota" }, routing: NATIVE_ROUTING_POLICY.pi, title: "hub", reporting: { tokensNotReported: true }, session: { idField: "sessionId", currentId: () => undefined, launchRecord: true } }),
  declaration(policy.local, policy.local.start, { budget: { account: "local", quotaExempt: true, instrumented: true, noQuotaReason: "on-prem gateway has no provider quota" }, routing: NATIVE_ROUTING_POLICY.local, title: "hub" }),
  declaration(policy.qwen, policy.qwen.start, { budget: { account: "qwen" }, capabilities: NATIVE_WATCH_CAPABILITIES, defaultOnRoster: false }),
  declaration(policy.jcode, policy.jcode.start, { budget: { account: "jcode" } }),
  declaration(policy.agy, policy.agy.start, { routing: NATIVE_ROUTING_POLICY.agy, turnEnd: "native-hook", reviewer: agyReviewer.reviewer, reviewerVariant: agyReviewer, attach: { pullOnlyForms: ["tui"] } }),
]);

/** Startup metadata does not establish runtime admission, native ownership or external factory provenance. */
export function createPolicyCatalog(
  raw?: unknown, external: readonly AdapterDefinition[] = [],
  bindEntry?: (kind: string) => AdapterDefinition["cli"]["entry"],
): ProjectAdapterCatalog {
  const configured = compileConfiguredDefinitions(raw, declarations.map(row => row.kind));
  const seen = new Set(configured.map(row => row.kind));
  for (const row of external) {
    if (row.api !== 1 || isBuiltinAdapterKind(row.kind) || seen.has(row.kind)) throw new Error("external adapter kind or API collision");
    seen.add(row.kind);
  }
  const builtins = bindEntry ? declarations.map(row => {
    const entry = bindEntry(row.kind);
    if (!entry) return row;
    const bound = freeze({ ...row, cli: { ...row.cli, entry } });
    builtinFactories.set(bound, builtinFactories.get(row)!);
    return bound;
  }) : declarations;
  const entries = Object.freeze([...builtins, ...configured, ...external]);
  return catalogFromDefinitions(entries, external, row => builtinFactories.get(row) ?? declaredConfiguredFactory(row));
}

const builtinCatalog = createPolicyCatalog();
export const builtinPolicyOf = builtinCatalog.definitionOf;

export const DECLARATION_SUPPORTED_PEERS = Object.freeze([
  ...declarations.filter(row => !row.optional),
  ...declarations.filter(row => row.optional),
].map(row => row.kind));
export const DECLARATION_PLANNER_PEERS = Object.freeze(declarations.filter(row => row.projection?.plannerEligible).map(row => row.kind));
export const DECLARATION_REVIEW_POOL_KINDS = Object.freeze(declarations.filter(row => (row.reviewerVariant ?? row).reviewer).map(row => row.kind));
export const DECLARATION_DEFAULT_REVIEW_POOL = Object.freeze(declarations.filter(row => (row.reviewerVariant ?? row).reviewer?.defaultPool).map(row => row.kind));

export const DECLARATION_START_MODE_PEERS = Object.freeze(declarations
  .filter(row => row.start.forms.includes("tui") && row.start.forms.includes("headless"))
  .sort((left, right) => compareNativeRank(left.projection?.startRank, right.projection?.startRank))
  .map(row => row.kind));

/** Preserve the tool schema's legacy preferred order without spreading native names into tools. */
const CONDUCTOR_START_PRIORITY = ["local", "kimi", "pi"] as const;
export const CONDUCTOR_START_PEERS = [
  ...CONDUCTOR_START_PRIORITY,
  ...declarations.filter(adapter => !(CONDUCTOR_START_PRIORITY as readonly string[]).includes(adapter.kind)).map(adapter => adapter.kind),
];

/**
 * The words a person reads about which kinds a conductor may start, derived from the definitions in registry order so a new kind is named without a text edit (#1408 R5).
 * `refusal` keeps the sentence the conductor always got, with the kinds read from `conductorStartable` and `optional`.
 */
export function conductorStartText(): { peers: string; refusal: string; tuiPeers: string } {
  const startable = DECLARATION_SUPPORTED_PEERS.filter(peer => builtinPolicyOf(peer)?.start.conductorStartable === true);
  const list = (names: readonly string[], joiner: string) => names.length < 2 ? names.join("") : `${names.slice(0, names.length - 1).join(", ")} ${joiner} ${names[names.length - 1]}`;
  const optional = (peer: string) => builtinPolicyOf(peer)?.optional === true;
  // A kind opens in a terminal when its person-set start mode is tui, and a kind whose own default form is a terminal one starts that way.
  const tui = startable.filter(peer => builtinPolicyOf(peer)!.start.defaultForm === "tui" && builtinPolicyOf(peer)!.start.forms.includes("tui"));
  return {
    peers: list(startable, "or"),
    refusal: `only ${list(startable.filter(peer => !optional(peer)), "and")}, plus the opt-in ${list(startable.filter(optional), "and")}, may be started by the conductor`,
    tuiPeers: list(tui, "and"),
  };
}

type ConfiguredAcpPolicy = Extract<ReturnType<typeof readConfiguredAdapters>[number], { type: "acp" }>;
type Create = NonNullable<AdapterDefinition["start"]["create"]>;
export interface ConfiguredRuntimeFactories {
  print(declaration: ConfiguredPrintAdapterConfig): Create;
  acp(policy: ConfiguredAcpPolicy): Create;
}

function configuredPrintDefinition(kind: string, declaration: ConfiguredPrintAdapterConfig, factories?: ConfiguredRuntimeFactories): AdapterDefinition {
  const { displayName, roles: advisory } = declaration;
  return freeze<AdapterDefinition>({
    api: 1, kind, family: kind, displayName, roles: advisory, transport: "hub-native", optional: true, defaultOnRoster: false,
    trust: { onPrem: false, hubSandboxed: true }, identity: { mcp: "none" },
    start: {
      daemonPort: "configured-print", forms: ["headless"], defaultForm: "headless", conductorStartable: false, hubSwitches: [], ownedFlags: [],
      preflight: request => request.form && request.form !== "headless" ? "configured print supports headless only" : undefined,
      ...(factories ? { create: factories.print(declaration) } : {}),
    },
    permission: { unmanaged: "configured print has no native approval channel; read-only sandbox applies" },
    session: { idField: "sessionId", currentId: () => undefined, recoveryRefusal: () => "configured print has no retained session; stop it before recovery and start it again afterwards" },
    turnEnd: "adapter", cli: { command: kind, launchConfigKeys: [`adapters.${kind}.command`, `adapters.${kind}.args`], startWords: () => [kind] },
    display: { palette: { fg: "white", bg: "black" } },
  });
}

const configuredFactories = new WeakMap<AdapterDefinition, boolean>();

export function declaredConfiguredFactory(definition: AdapterDefinition): boolean | undefined {
  return configuredFactories.get(definition);
}

/** Bind the checked declarations to drivers only in the executable registry. */
export function compileConfiguredDefinitions(raw: unknown, builtinKinds: readonly string[], factories?: ConfiguredRuntimeFactories): readonly AdapterDefinition[] {
  return Object.freeze(readConfiguredAdapters(raw, builtinKinds).map(policy => {
    const definition = configuredDefinition(policy, factories);
    configuredFactories.set(definition, configuredHeadlessFactory(policy));
    return definition;
  }));
}

function configuredDefinition(policy: ReturnType<typeof readConfiguredAdapters>[number], factories?: ConfiguredRuntimeFactories): AdapterDefinition {
  if (policy.type === "print") return configuredPrintDefinition(policy.kind, policy.declaration, factories);
  if (policy.type === "pull") return configuredPullDefinition(policy.kind, policy.declaration);
  const { kind, command, args, argv, roles, identity, preset, modes, nativePolicy } = policy;
  // #1809: a kind written from a preset carries its status word wherever its name is shown; a preset the file does not know is untested.
  const displayName = preset === undefined ? policy.displayName : `${policy.displayName} (${presetStatusById(preset)})`;
  const definition: AdapterDefinition = {
    api: 1, kind, family: kind, displayName, transport: "acp", roles, optional: true, defaultOnRoster: false,
    trust: { onPrem: false, hubSandboxed: false }, identity: { mcp: "acp-session" }, instances: { mode: "headless" },
    start: {
      daemonPort: "acp", forms: ["headless"], defaultForm: "headless", conductorStartable: true, hubSwitches: [], ownedFlags: [],
      exclusiveStartRefusal: "configured ACP start already in progress; retry after it settles",
      preflight: request => request.form !== undefined && request.form !== "headless" ? `${kind}: configured ACP supports headless only`
        : !identity ? `${kind}: native identity is unverified; configure the observed name/version pin before starting` : undefined,
      launch: context => {
        if (context.form !== "headless") throw new Error(`${kind}: configured ACP supports headless only`);
        return { cmd: command, args: [...args], metadata: { packageEntrypoint: context.entrypoint, argv: [...argv], command: argv.map(shellQuote).join(" "), env: {} } };
      },
      ...(factories && policy.type === "acp" ? { create: factories.acp(policy) } : {}),
      conductorStartArgs: args => args.length ? new Error("configured ACP starts accept no launch overrides") : {},
    },
    permission: { genericAcp: nativePolicy, grants: Object.fromEntries(MODES.map(mode => [mode, modes?.[mode as PermissionMode] ? `${kind}: asks native ACP to select configured ${mode} mode; native tool policy applies; NO hub sandbox` : `${kind}: no configured native mapping for ${mode}; NO hub sandbox`])), ...(!modes || !Object.keys(modes).length ? { unmanaged: `${kind}: native policy unmanaged; no configured permission map; NO hub sandbox` } : {}) },
    // ponytail: configured ACP has no verified controlled-recovery driver. Add catalog-bound restoration
    // with native session/group receipts before enabling controlled recovery; explicit/crash load stays fenced.
    session: { idField: "sessionId", currentId: peer => { const id = peer.recoveryMetadata?.().sessionId; return typeof id === "string" ? id : undefined; }, launchKind: "acp", resumeById: true, recoveryRefusal: () => "configured ACP has no verified controlled-recovery driver; stop it explicitly and restart with its recorded native session id" },
    turnEnd: "adapter", cli: { command: kind, launchConfigKeys: [`adapters.${kind}.command`, `adapters.${kind}.args`], startWords: () => [kind] },
    display: { palette: { fg: "white", bg: "black" } },
  };
  return freeze(definition);
}

export const INSTANCE_CONFIG_FILES = ["config.json", "config.local.json"] as const;
export interface InstanceConfigLayer { name: typeof INSTANCE_CONFIG_FILES[number]; raw: Record<string, unknown> }

/** One source capture can feed declaration validation and the ordinary config loader. */
export function readInstanceConfigLayers(cwd: string): InstanceConfigLayer[] {
  return INSTANCE_CONFIG_FILES.flatMap(name => {
    try { return [{ name, raw: JSON.parse(readFileSync(join(cwd, ".agenthub", name), "utf8")) as Record<string, unknown> }]; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
  });
}

/** Declaration authority is file provenance, never a suffix or a claim made by a native child. */
export interface DeclaredExternalInstance {
  readonly id: string;
  readonly kind: string;
  readonly availability: "declared-unknown" | "refused";
  readonly refusalCode: "catalog-unavailable" | "module-refused" | "kind-unavailable";
}
export interface InstanceRoleConfig {
  adapter_modules?: readonly AdapterModuleDeclaration[];
  adapters?: Readonly<Record<string, import("./configured-adapter-policy.ts").ConfiguredAdapterConfig>>;
  /** #1810: declared accounts (label to kind and home path), machine-local like `adapters`. */
  accounts?: Accounts;
  instances?: InstancesConfig;
  /** Unresolved or refused module declarations, excluded from executable policy. */
  declaredExternalInstances?: readonly DeclaredExternalInstance[];
  catalog: ProjectAdapterCatalog;
  ignored: string[];
}
/** Keep valid dormant policy on disk, but never admit it through an unavailable module's identity. */
export function withoutInertInstancePolicy(raw: Record<string, unknown>, rows: readonly DeclaredExternalInstance[] = []): Record<string, unknown> {
  if (!rows.length) return raw;
  const ids = new Set(rows.flatMap(row => [row.id, row.kind]));
  const result = { ...raw };
  for (const key of ["permission_modes", "peers"] as const) {
    if (raw[key] === undefined) continue;
    const block = moduleDataObject(raw[key]);
    result[key] = Object.fromEntries(Object.entries(block).filter(([id, value]) => {
      if (!ids.has(id)) return true;
      if (key === "permission_modes") {
        if (!isPermissionMode(value)) throw new Error(`permission_modes.${id}: invalid dormant mode`);
      } else {
        const settings = moduleDataObject(value);
        if (Object.keys(settings).some(field => field !== "start_mode") || settings.start_mode !== undefined && settings.start_mode !== "headless") throw new Error(`peers.${id}: invalid dormant headless setting`);
      }
      return false;
    }));
  }
  return result;
}

export function readInstanceConfigWithCatalog(
  cwd: string, layers: readonly InstanceConfigLayer[], externalDefinitions: readonly AdapterDefinition[] | undefined,
  createCatalog: typeof createPolicyCatalog,
): InstanceRoleConfig {
  const moduleConfig = readAdapterModuleDeclarations(cwd, layers);
  const ignored: string[] = [...moduleConfig.ignored];
  let adapters: Readonly<Record<string, import("./configured-adapter-policy.ts").ConfiguredAdapterConfig>> | undefined, rawInstances: unknown, rawAccounts: unknown;
  for (const { name, raw } of layers) {
    const keys = ["adapters", "instances", "accounts"].filter(key => raw[key] !== undefined);
    if (!keys.length) continue;
    const refusal = name !== "config.local.json" ? "declarations are machine-local config.local.json values" : configRefusal(cwd, name);
    if (refusal) { ignored.push(`${keys.join(", ")} in .agenthub/${name} ignored: ${refusal}`); continue; }
    if (raw.adapters !== undefined) adapters = raw.adapters as Readonly<Record<string, import("./configured-adapter-policy.ts").ConfiguredAdapterConfig>>;
    if (raw.instances !== undefined) rawInstances = raw.instances;
    if (raw.accounts !== undefined) rawAccounts = raw.accounts;
  }
  const accounts = readAccounts(rawAccounts);
  let external = externalDefinitions;
  if (external === undefined) {
    // Metadata discovery is optional: retained recovery receipts may name a project that no longer exists.
    let metadata;
    try { metadata = readControl(stateDirFor(cwd))?.externalAdapters; } catch { /* no running catalog available */ }
    external = externalMetadataDefinitions(metadata);
  }
  const catalog = createCatalog(adapters, external);
  // A descriptor on disk is display evidence only. It cannot turn module kinds into executable
  // definitions or establish live policy. Only the daemon's explicit captured definitions can.
  const runtimeDefinitions = new Set(externalDefinitions?.filter(definition => typeof definition.start.create === "function"));
  const declaredExternalInstances: DeclaredExternalInstance[] = [];
  let executableInstances = rawInstances;
  if (moduleConfig.modules.length && rawInstances !== undefined) {
    const entries = moduleDataObject(rawInstances);
    if (Object.keys(entries).length > 64) throw new Error("instances: at most 64 extra instances are supported");
    const executable: Record<string, unknown> = Object.create(null);
    for (const [id, value] of Object.entries(entries)) {
      const row = moduleDataObject(value), kind = row.kind;
      const definition = typeof kind === "string" ? catalog.definitionOf(kind) : undefined;
      const inert = !definition || catalog.externalDefinitions.includes(definition) && !runtimeDefinitions.has(definition);
      if (!inert) { executable[id] = value; continue; }
      if (!/^[a-z][a-z0-9-]{0,31}$/.test(id) || typeof kind !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(kind)
        || !id.startsWith(`${kind}-`) || !/^[a-z0-9][a-z0-9-]*$/.test(id.slice(kind.length + 1))) throw new Error("instances: invalid unresolved module instance declaration");
      if (Object.keys(row).some(key => !["kind", "roles", "start_mode", "permission_mode", "worktree", "readOnly"].includes(key))) throw new Error("instances: unsupported external instance field");
      if (Object.hasOwn(row, "roles")) {
        const roles = moduleArray(row.roles, 3);
        if (roles.some(role => typeof role !== "string" || !["implementer", "verifier", "reviewer"].includes(role)) || new Set(roles).size !== roles.length) throw new Error("instances: unsupported external instance role");
      }
      if (Object.hasOwn(row, "start_mode") && row.start_mode !== "headless") throw new Error("instances: external instances require headless mode");
      if (Object.hasOwn(row, "readOnly") && typeof row.readOnly !== "boolean") throw new Error("instances: readOnly must be a boolean");
      if (Object.hasOwn(row, "permission_mode") && (typeof row.permission_mode !== "string" || !["ask", "ask-when-needed", "never-ask"].includes(row.permission_mode))) throw new Error("instances: unknown permission mode");
      if (row.readOnly === true && Object.hasOwn(row, "permission_mode")) throw new Error("instances: read-only instances cannot select a permission mode");
      if (Object.hasOwn(row, "worktree")) moduleText(row.worktree, 4096);
      declaredExternalInstances.push(Object.freeze(externalDefinitions === undefined
        ? { id, kind, availability: "declared-unknown", refusalCode: "catalog-unavailable" }
        : { id, kind, availability: "refused", refusalCode: "kind-unavailable" }));
    }
    executableInstances = executable;
  }
  const instances = validateInstances(executableInstances, catalog);
  checkInstanceAccounts(instances, accounts);
  return { ...(moduleConfig.modules.length ? { adapter_modules: moduleConfig.modules } : {}), ...(adapters !== undefined ? { adapters } : {}), ...(Object.keys(accounts).length ? { accounts } : {}), ...(Object.keys(instances).length ? { instances } : {}), ...(declaredExternalInstances.length ? { declaredExternalInstances: Object.freeze(declaredExternalInstances) } : {}), catalog, ignored };
}

export function readInstanceRoles(declarationConfig: InstanceRoleConfig, layers: readonly InstanceConfigLayer[]): InstanceRoleConfig & { roles: Record<string, string[]> } {
  const roles = defaultPeerRoles(false);
  for (const definition of declarationConfig.catalog.definitions) if (!isBuiltinAdapterKind(definition.kind)) roles[definition.kind] = [...definition.roles];
  for (const name of INSTANCE_CONFIG_FILES) {
    const raw = layers.find(layer => layer.name === name)?.raw;
    if (raw?.roles !== undefined) {
      conductorPeer(raw.roles); // Preserve the ordinary loader's ids, role-list and conductor validation exactly.
      for (const [id, list] of Object.entries(raw.roles as Record<string, string[]>)) roles[id] = [...list];
    }
  }
  // Unresolved rows and display-only module definitions grant no roles through id or kind aliases.
  for (const row of declarationConfig.declaredExternalInstances ?? []) { delete roles[row.id]; delete roles[row.kind]; }
  for (const definition of declarationConfig.catalog.externalDefinitions) delete roles[definition.kind];
  conductorPeer(roles);
  return { ...declarationConfig, roles };
}

export function readChannelInstanceConfig(cwd: string): InstanceRoleConfig {
  return readInstanceConfigWithCatalog(cwd, readInstanceConfigLayers(cwd), undefined, createPolicyCatalog);
}
