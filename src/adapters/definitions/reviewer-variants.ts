import { freshReviewerPolicy, NATIVE_FRESH_REVIEWER_FACTORY } from "./native-adapter-policy.ts";
import type { AdapterDefinition } from "../registry-types.ts";
import { claudeReviewerBackend } from "../claude-print.ts";
import { codexReviewerBackend } from "../codex-review-isolation.ts";
import { kimiReviewerBackend } from "../kimi-review.ts";
import { createReviewer, createCodexReviewer } from "./native-factories.ts";
import { CODEX_DISPLAY, KIMI_DISPLAY } from "./native-display.ts";

export { claudeReviewerBackend };
function reviewerVariant(kind: keyof typeof NATIVE_FRESH_REVIEWER_FACTORY, displayName: string, reviewer: NonNullable<AdapterDefinition["reviewer"]>, display: AdapterDefinition["display"]): AdapterDefinition {
  const hasFactory = NATIVE_FRESH_REVIEWER_FACTORY[kind];
  const policy = freshReviewerPolicy(kind, displayName, hasFactory);
  return {
    ...policy,
    start: { ...policy.start, ...(hasFactory ? { create: createReviewer } : {}) },
    session: { idField: "sessionId", currentId: () => undefined, freshOnRestore: true, launchKind: "reviewer-print", crashPlan: () => ({ resume: {}, how: "starts a fresh isolated review session" }) },
    turnEnd: "adapter", budget: { account: kind }, routing: { reviewOnly: true },
    // A fresh reviewer never inherits a long-lived ACP setter through a base/variant merge.
    modelOverride: undefined,
    reviewer, display,
  };
}
const codexVariant = reviewerVariant("codex", "Codex reviewer", { backend: codexReviewerBackend, defaultPool: true, declaration: "explicit", scope: "code" }, CODEX_DISPLAY);
export const CODEX_REVIEWER_VARIANT: AdapterDefinition = { ...codexVariant, modelOverride: { boundary: "turn" }, start: { ...codexVariant.start, create: createCodexReviewer } };
export const KIMI_REVIEWER_VARIANT = reviewerVariant("kimi", "Kimi reviewer", { backend: kimiReviewerBackend, defaultPool: true, declaration: "explicit", scope: "code" }, KIMI_DISPLAY);
/** Data-only declared placeholder for route explanations; no factory, backend or native argv. */
export const AGY_REVIEWER_VARIANT: AdapterDefinition = {
  ...reviewerVariant("agy", "agy reviewer", { defaultPool: false, declaration: "automatic", unavailable: "agy is an implementer peer (#485)" }, { palette: { fg: "#6558a6", bg: "#f1effa" } }),
  optional: true,
};
