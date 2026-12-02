import { declaredKind, resolvedDefinition } from "../declaration-resolution.ts";
import type { AdapterDefinition, KindMap } from "../registry-types.ts";
import { NATIVE_ADAPTER_POLICY as policy } from "./native-adapter-policy.ts";
import { isBuiltinAdapterKind } from "./native-help.ts";

interface LaunchDeclaration {
  identity: AdapterDefinition["identity"];
  pullOnly?: true;
  reviewer?: Pick<NonNullable<AdapterDefinition["reviewer"]>, "declaration">;
  reviewerVariant?: LaunchDeclaration;
  headlessVariant?: LaunchDeclaration;
}

const reviewers = {
  claude: { identity: policy.claudeReviewer.metadata.identity, reviewer: { declaration: "automatic" } },
  codex: { identity: { mcp: "env" }, reviewer: { declaration: "explicit" } },
  kimi: { identity: { mcp: "env" }, reviewer: { declaration: "explicit" } },
  agy: { identity: { mcp: "env" }, reviewer: { declaration: "automatic" } },
} satisfies Record<string, LaunchDeclaration>;

const declarations = new Map<string, LaunchDeclaration>(Object.keys(policy).filter(isBuiltinAdapterKind).map(kind => {
  const reviewer = Object.hasOwn(reviewers, kind) ? reviewers[kind as keyof typeof reviewers] : undefined;
  const value: LaunchDeclaration = {
    identity: policy[kind].metadata.identity,
    ...(kind === "kimi" || kind === "agy" ? { pullOnly: true } : {}),
    ...(reviewer ? { reviewerVariant: reviewer } : {}),
    ...(kind === "claude" ? { headlessVariant: { identity: policy.claudeImplementer.metadata.identity } } : {}),
  };
  return [kind, value];
}));

export function nativeLaunchDeclaration(id: string, instances?: KindMap): LaunchDeclaration | undefined {
  return resolvedDefinition(id, declarations.has(id) ? id : declaredKind(id, instances, declarations), instances, declarations);
}
