import type { StageTier as RouteTier } from "./stage-fallback.ts";

export type RouteActivity = typeof ACTIVITIES[number];
export interface RouteProfile {
  output_tokens: number;
  targets: { alias: string; tier: RouteTier; context_tokens: number; available?: boolean }[];
  table: { tier: RouteTier; activity: RouteActivity; alias: string }[];
}

const TIERS = ["efficient", "capable"] as const;
const ACTIVITIES = ["diagnose", "implement", "review", "explore", "other"] as const;
const TOKEN_CAP = 200_000;

/** Strictly validate a decision route's optional, operator-authored comparison profile. */
export function parseRouteProfile(id: string, value: unknown, defaults: Record<string, unknown>, candidateAliases: ReadonlySet<string>): RouteProfile {
  function problem(field: string, detail: string): never { throw new Error(`routing.toml: invalid ${id}.profile.${field}: ${detail}`); }
  const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
  const safeKeys = (v: Record<string, unknown>, allowed: readonly string[]) => Object.keys(v).every(k => allowed.includes(k));
  const tokens = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) > 0 && Number(v) <= TOKEN_CAP;
  if (!object(value) || !safeKeys(value, ["output_tokens", "targets", "table"]) || !tokens(value.output_tokens)) problem("output_tokens", `keys must be only output_tokens, targets and table, and output_tokens must be a whole number from 1 to ${TOKEN_CAP}; remove the extra key or set output_tokens inside that range`);
  if (!Array.isArray(value.targets)) problem("targets", "targets must be an array of { alias, tier, context_tokens }; write one entry per candidate alias");
  const targets: RouteProfile["targets"] = [];
  const byAlias = new Map<string, RouteTier>();
  for (const raw of value.targets) {
    if (!object(raw) || !safeKeys(raw, ["alias", "tier", "context_tokens", "available"]) || typeof raw.alias !== "string" || !TIERS.includes(raw.tier as RouteTier) || !tokens(raw.context_tokens) || (raw.available !== undefined && typeof raw.available !== "boolean")) problem("targets", `each target needs a string alias, tier "efficient" or "capable", context_tokens from 1 to ${TOKEN_CAP}, and optionally a boolean available, with no other keys; fix the target that breaks this`);
    if (byAlias.has(raw.alias)) problem("targets", `alias "${raw.alias}" is listed twice; list each candidate alias once`);
    if (!candidateAliases.has(raw.alias)) problem("targets", `alias "${raw.alias}" is not a candidate of this route; use one of: ${[...candidateAliases].join(", ")}`);
    const tier = raw.tier as RouteTier;
    byAlias.set(raw.alias, tier);
    targets.push({ alias: raw.alias, tier, context_tokens: raw.context_tokens as number, ...(raw.available === undefined ? {} : { available: raw.available as boolean }) });
  }
  for (const tier of TIERS) {
    const alias = defaults[tier];
    if (typeof alias !== "string" || byAlias.get(alias) !== tier) problem(`targets.${tier}`, `the route default for tier ${tier} must be a listed target with tier ${tier}; add that target or change the default`);
  }
  if (targets.length !== candidateAliases.size) problem("targets", `list every candidate alias exactly once (${[...candidateAliases].join(", ")}); ${candidateAliases.size - targets.length} missing`);
  if (!Array.isArray(value.table) || value.table.length > TIERS.length * ACTIVITIES.length) problem("table", `table must be an array of at most ${TIERS.length * ACTIVITIES.length} { tier, activity, alias } rows; remove extra rows`);
  const table: RouteProfile["table"] = [];
  const seen = new Set<string>();
  for (const raw of value.table) {
    if (!object(raw) || !safeKeys(raw, ["tier", "activity", "alias"]) || !TIERS.includes(raw.tier as RouteTier) || !ACTIVITIES.includes(raw.activity as RouteActivity) || typeof raw.alias !== "string") problem("table", `each row needs tier ${TIERS.join(" or ")}, activity ${ACTIVITIES.join(", ")} and a string alias, with no other keys; fix the row that breaks this`);
    const tier = raw.tier as RouteTier, activity = raw.activity as RouteActivity, key = `${tier}:${activity}`;
    if (seen.has(key)) problem("table", `the pair ${key} is mapped twice; keep one row per tier and activity`);
    if (byAlias.get(raw.alias) !== tier) problem("table", `alias "${raw.alias}" is not a listed target of tier ${tier}; map ${key} to a target of that tier`);
    seen.add(key);
    table.push({ tier, activity, alias: raw.alias });
  }
  return { output_tokens: value.output_tokens, targets, table };
}
