import { LIGHT_NATIVE_CLI_ENTRIES } from "./definitions/native-light-cli.ts";
import { catalogFromDefinitions } from "./declaration-resolution.ts";
import { configuredAcpDefinitions, declaredConfiguredFactory } from "./configured-acp.ts";
import { freeze } from "./configured-adapter-policy.ts";
import { freshReviewerPolicy, NATIVE_ADAPTER_POLICY as policy, NATIVE_FRESH_REVIEWER_FACTORY, NATIVE_ROUTING_POLICY, NATIVE_WATCH_CAPABILITIES } from "./definitions/native-adapter-policy.ts";
import { CLAUDE_LAUNCH_POLICY, CODEX_LAUNCH_POLICY } from "./definitions/native-launch-policy.ts";
import { compareNativeRank, isBuiltinAdapterKind } from "./definitions/native-help.ts";
import type { AdapterDefinition, ProjectAdapterCatalog } from "./registry-types.ts";

const factories = new WeakMap<AdapterDefinition, boolean>();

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
  factories.set(definition, row.headlessFactory);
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
function entryFor(kind: string): AdapterDefinition["cli"]["entry"] {
  if (!isBuiltinAdapterKind(kind)) return;
  if (Object.hasOwn(LIGHT_NATIVE_CLI_ENTRIES, kind)) {
    const { lifecycleAdmission, execute } = LIGHT_NATIVE_CLI_ENTRIES[kind as keyof typeof LIGHT_NATIVE_CLI_ENTRIES];
    return { lifecycleAdmission, execute };
  }
  return { lifecycleAdmission: kind !== "pi" && kind !== "local", execute: async context => {
    const { definitionOf } = await import("./registry.ts");
    await definitionOf(kind)!.cli.entry!.execute(context);
  } };
}

const declarations = Object.freeze([
  declaration(policy.claude, { ...policy.claude.start, ...CLAUDE_LAUNCH_POLICY }, { cli: { ...policy.claude.cli, entry: entryFor("claude") }, budget: { account: "claude", checkpoint: true },
    turnEnd: "native-hook", reviewerVariant: member.claudeReviewer, headlessVariant: member.claudeImplementer,
    session: { idField: "sessionId", currentId: () => undefined, configDirEnv: "CLAUDE_CONFIG_DIR", launchRecord: true },
  }),
  declaration(policy.codex, { ...policy.codex.start, ...CODEX_LAUNCH_POLICY }, { cli: { ...policy.codex.cli, entry: entryFor("codex") }, budget: { account: "codex", checkpoint: true },
    reviewerVariant: isolatedReviewer("codex", "Codex reviewer"),
    session: { idField: "threadId", currentId: () => undefined, configDirEnv: "CODEX_HOME", launchRecord: true },
  }),
  declaration(policy.kimi, policy.kimi.start, { cli: { ...policy.kimi.cli, entry: entryFor("kimi") }, budget: { account: "kimi", resetSoftTokensOnResume: true }, capabilities: NATIVE_WATCH_CAPABILITIES,
    reviewerVariant: isolatedReviewer("kimi", "Kimi reviewer"), attach: { pullOnlyForms: ["tui"] },
  }),
  declaration(policy.pi, policy.pi.start, { cli: { ...policy.pi.cli, entry: entryFor("pi") }, budget: { account: "pi", instrumented: true, noQuotaReason: "on-prem backends have no provider quota" }, routing: NATIVE_ROUTING_POLICY.pi, title: "hub", reporting: { tokensNotReported: true }, session: { idField: "sessionId", currentId: () => undefined, launchRecord: true } }),
  declaration(policy.local, policy.local.start, { cli: { ...policy.local.cli, entry: entryFor("local") }, budget: { account: "local", quotaExempt: true, instrumented: true, noQuotaReason: "on-prem gateway has no provider quota" }, routing: NATIVE_ROUTING_POLICY.local, title: "hub" }),
  declaration(policy.qwen, policy.qwen.start, { cli: { ...policy.qwen.cli, entry: entryFor("qwen") }, budget: { account: "qwen" }, capabilities: NATIVE_WATCH_CAPABILITIES, defaultOnRoster: false }),
  declaration(policy.jcode, policy.jcode.start, { cli: { ...policy.jcode.cli, entry: entryFor("jcode") }, budget: { account: "jcode" } }),
  declaration(policy.agy, policy.agy.start, { cli: { ...policy.agy.cli, entry: entryFor("agy") }, routing: NATIVE_ROUTING_POLICY.agy, turnEnd: "native-hook", reviewer: agyReviewer.reviewer, reviewerVariant: agyReviewer, attach: { pullOnlyForms: ["tui"] } }),
]);

/** Startup metadata does not establish runtime admission, native ownership or external factory provenance. */
export function createProjectDeclarationCatalog(raw?: unknown, external: readonly AdapterDefinition[] = []): ProjectAdapterCatalog {
  const configured = configuredAcpDefinitions(raw, declarations.map(row => row.kind));
  const seen = new Set(configured.map(row => row.kind));
  for (const row of external) {
    if (row.api !== 1 || isBuiltinAdapterKind(row.kind) || seen.has(row.kind)) throw new Error("external adapter kind or API collision");
    seen.add(row.kind);
  }
  const entries = Object.freeze([...declarations, ...configured, ...external]);
  return catalogFromDefinitions(entries, external, row => factories.get(row) ?? declaredConfiguredFactory(row));
}

const builtinCatalog = createProjectDeclarationCatalog();
export const builtinDeclarationOf = builtinCatalog.definitionOf;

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
  const startable = DECLARATION_SUPPORTED_PEERS.filter(peer => builtinDeclarationOf(peer)?.start.conductorStartable === true);
  const list = (names: readonly string[], joiner: string) => names.length < 2 ? names.join("") : `${names.slice(0, names.length - 1).join(", ")} ${joiner} ${names[names.length - 1]}`;
  const optional = (peer: string) => builtinDeclarationOf(peer)?.optional === true;
  // A kind opens in a terminal when its person-set start mode is tui, and a kind whose own default form is a terminal one starts that way.
  const tui = startable.filter(peer => builtinDeclarationOf(peer)!.start.defaultForm === "tui" && builtinDeclarationOf(peer)!.start.forms.includes("tui"));
  return {
    peers: list(startable, "or"),
    refusal: `only ${list(startable.filter(peer => !optional(peer)), "and")}, plus the opt-in ${list(startable.filter(optional), "and")}, may be started by the conductor`,
    tuiPeers: list(tui, "and"),
  };
}
