import { catalogFromDefinitions } from "./declaration-resolution.ts";
import { configuredAcpDefinitions, declaredConfiguredFactory } from "./configured-acp.ts";
import { freeze } from "./configured-adapter-policy.ts";
import { freshReviewerPolicy, NATIVE_ADAPTER_POLICY as policy, NATIVE_FRESH_REVIEWER_FACTORY } from "./definitions/native-adapter-policy.ts";
import { CLAUDE_LAUNCH_POLICY, CODEX_LAUNCH_POLICY } from "./definitions/native-launch-policy.ts";
import { isBuiltinAdapterKind } from "./definitions/native-help.ts";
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
    reviewer: { declaration: "automatic", defaultPool: true }, routing: { reviewOnly: true },
  }),
  claudeImplementer: declaration(policy.claudeImplementer, policy.claudeImplementer.start),
};

function isolatedReviewer(kind: "codex" | "kimi" | "agy", displayName: string): AdapterDefinition {
  const headlessFactory = NATIVE_FRESH_REVIEWER_FACTORY[kind];
  const { start, cli, ...metadata } = freshReviewerPolicy(kind, displayName, headlessFactory);
  return declaration({ metadata, cli, headlessFactory }, start, {
    ...(kind === "agy" ? { optional: true } : {}),
    routing: { reviewOnly: true },
    reviewer: { declaration: kind === "agy" ? "automatic" : "explicit", defaultPool: headlessFactory,
      ...(kind === "agy" ? { unavailable: "agy is an implementer peer (#485)" } : { scope: "code" as const }) },
  });
}

const agyReviewer = isolatedReviewer("agy", "agy reviewer");
const declarations = Object.freeze([
  declaration(policy.claude, { ...policy.claude.start, ...CLAUDE_LAUNCH_POLICY }, {
    turnEnd: "native-hook", reviewerVariant: member.claudeReviewer, headlessVariant: member.claudeImplementer,
    session: { idField: "sessionId", currentId: () => undefined, configDirEnv: "CLAUDE_CONFIG_DIR", launchRecord: true },
  }),
  declaration(policy.codex, { ...policy.codex.start, ...CODEX_LAUNCH_POLICY }, {
    reviewerVariant: isolatedReviewer("codex", "Codex reviewer"),
    session: { idField: "threadId", currentId: () => undefined, configDirEnv: "CODEX_HOME", launchRecord: true },
  }),
  declaration(policy.kimi, { daemonPort: "acp", forms: ["tui", "headless"], defaultForm: "tui", conductorStartable: true, upStart: { allowed: true }, hubSwitches: [], ownedFlags: [] }, {
    reviewerVariant: isolatedReviewer("kimi", "Kimi reviewer"), attach: { pullOnlyForms: ["tui"] },
  }),
  declaration(policy.pi, policy.pi.start, { title: "hub", reporting: { tokensNotReported: true }, session: { idField: "sessionId", currentId: () => undefined, launchRecord: true } }),
  declaration(policy.local, policy.local.start, { title: "hub" }),
  declaration(policy.qwen, policy.qwen.start, { defaultOnRoster: false }),
  declaration(policy.jcode, policy.jcode.start),
  declaration(policy.agy, policy.agy.start, { turnEnd: "native-hook", reviewer: agyReviewer.reviewer, reviewerVariant: agyReviewer, attach: { pullOnlyForms: ["tui"] } }),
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
