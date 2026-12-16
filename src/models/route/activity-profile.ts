import type { ChatMessage } from "../../omniroute/client.ts";
import type { HubRoute } from "./config.ts";
import type { DecisionTrace } from "./decision.ts";
import type { RouteActivity, RouteProfile } from "./profile-config.ts";
import type { StageEvidence } from "./stage-evidence.ts";
import { ambiguousStage, planStageSwitch, type FallbackStageResult, type StageTier, type StaySwitchPolicy } from "./stage-fallback.ts";

export interface ProfileTrace {
  policy: string;
  activity: RouteActivity;
  band: "normal" | "ambiguous" | "recovery";
  tier: StageTier;
  table: string;
  gate: "mapping" | "default" | "fit" | "recovery" | "tool_loop" | "prefill_bound";
  eligible: number;
  attempted: string;
  effort?: string;
  served?: string;
  shadow?: "pending" | "skipped" | "unavailable" | DecisionTrace;
}

function activityOf(messages: ChatMessage[], evidence: StageEvidence): RouteActivity {
  if (evidence.turn === "tool_result") {
    if (evidence.dimensions.severity > 0 || evidence.signals.tests === "fail") return "diagnose";
    if (evidence.signals.mutations) return "implement";
    if (evidence.signals.reads) return "explore";
  }
  // Inspect only the most recent user text. No conversation fragments leave the classifier.
  for (let i = messages.length - 1; i >= Math.max(0, messages.length - 64); i--) {
    const message = messages[i];
    if (message?.role !== "user") continue;
    const text = message.content?.slice(-2048) ?? "";
    const cues: RouteActivity[] = [];
    if (/\b(?:fail(?:s|ed|ing|ure)?|debug|diagnose|error|exception)\b|실패|디버그|오류|에러/i.test(text)) cues.push("diagnose");
    if (/\b(?:implement|modify|refactor|edit)\b|구현|수정|리팩터링/i.test(text)) cues.push("implement");
    if (/\b(?:review|audit)\b|리뷰|검토/i.test(text)) cues.push("review");
    if (/\b(?:explore|locate|find|search)\b|탐색|검색|찾아/i.test(text)) cues.push("explore");
    return cues.length === 1 ? cues[0]! : "other";
  }
  return "other";
}

/** Filter before choosing. The same immutable list constrains the Table result and the adec question. */
export function planProfile(config: HubRoute, profile: RouteProfile, evidence: StageEvidence, fallback: FallbackStageResult,
  messages: ChatMessage[], inputTokens: number, stay: StaySwitchPolicy | undefined, pin?: string) {
  const activity = activityOf(messages, evidence);
  const recovery = fallback.source === "override" || fallback.source === "hold";
  const band: ProfileTrace["band"] = recovery ? "recovery"
    : ambiguousStage(fallback, { confidenceThreshold: config.confidence_threshold }) ? "ambiguous" : "normal";
  const fits = profile.targets.filter(t => t.available !== false && t.context_tokens >= inputTokens + profile.output_tokens
    && (!recovery || t.tier === "capable"));
  if (!fits.length) throw new Error(`no eligible profile target: none is available with a context window of at least ${inputTokens + profile.output_tokens} tokens (input ${inputTokens} plus output ${profile.output_tokens})${recovery ? " and tier capable" : ""}; raise a target's context_tokens, mark it available, or lower output_tokens in the route profile`);
  const prior = fits.find(t => t.alias === pin);
  const staged = planStageSwitch(stay, prior?.tier, fallback, evidence.turn, {
    inputTokens, fits: tier => fits.some(t => t.tier === tier),
  });
  let eligible = fits;
  let gate: ProfileTrace["gate"] | undefined;
  if (!recovery && prior && stay?.stay_switch === "enforce") {
    if (evidence.turn === "tool_result") {
      eligible = [prior];
      gate = "tool_loop";
    } else if (evidence.turn === "user" && prior.tier === "capable" && inputTokens > stay.max_switch_prefill_tokens) {
      eligible = fits.filter(t => t.tier === "capable");
      gate = "prefill_bound";
    }
  }
  const tier = eligible.some(t => t.tier === staged.tier) ? staged.tier : eligible[0]!.tier;
  const mapping = profile.table.find(row => row.tier === tier && row.activity === activity);
  const match = eligible.find(t => t.alias === mapping?.alias);
  const standard = eligible.find(t => t.alias === config[tier]);
  const table = match ?? standard ?? eligible.find(t => t.tier === tier)!;
  const allowed = new Set(eligible.map(t => t.alias));
  const candidates = config.candidates?.filter(c => allowed.has(c.alias)) ?? [];
  if (!candidates.some(c => c.alias === table.alias)) throw new Error("profile target has no eligible effort");
  const trace: ProfileTrace = {
    policy: config.policy_id!, activity, band, tier, table: table.alias, attempted: table.alias, eligible: eligible.length,
    gate: gate ?? (recovery ? "recovery" : tier !== fallback.tier || !match && !standard ? "fit" : match ? "mapping" : "default"),
  };
  return { trace, switchTrace: staged.trace, candidates, inputTokens, activity, tier, band,
    stayMode: stay?.stay_switch, prefillLimit: stay?.max_switch_prefill_tokens };
}
