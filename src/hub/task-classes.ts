export const CLASSES = ["plan", "implement", "bulk_edit", "test", "review", "summarize", "triage"] as const;
export type TaskClass = (typeof CLASSES)[number];

/** What an owner says it will change, before it starts (issue #31). Each list holds short free-text items. */
export const PLAN_KEYS = ["paths", "symbols", "signatures", "insertion_points"] as const;
export const ALL_PLAN_KEYS = [...PLAN_KEYS, "sections", "sources", "claims", "proof", "risks"] as const;
