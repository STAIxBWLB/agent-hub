import { afterEach, expect, test } from "bun:test";
import { HubRouteRuntime, type RouteEvent, type RouteHost } from "../src/models/route/runtime.ts";
import { parseHubRoutes, type HubRoute } from "../src/models/route/config.ts";
import type { ChatMessage } from "../src/omniroute/client.ts";

const close: (() => void)[] = [];
afterEach(() => { for (const stop of close.splice(0)) stop(); });

const profile = {
  output_tokens: 256,
  targets: [
    { alias: "fast", tier: "efficient" as const, context_tokens: 32_000 },
    { alias: "coding", tier: "capable" as const, context_tokens: 32_000 },
    { alias: "fast-disabled", tier: "efficient" as const, context_tokens: 32_000, available: false },
    { alias: "fast-small", tier: "efficient" as const, context_tokens: 256 },
    { alias: "fast-diagnose", tier: "efficient" as const, context_tokens: 32_000 },
  ],
  table: [
    { tier: "efficient" as const, activity: "diagnose" as const, alias: "fast-diagnose" },
    { tier: "efficient" as const, activity: "other" as const, alias: "fast" },
    { tier: "capable" as const, activity: "implement" as const, alias: "coding" },
  ],
};
const candidates = [
  { alias: "fast", efforts: ["low", "none"] }, { alias: "coding", efforts: ["high", "none"] },
  { alias: "fast-disabled", efforts: ["low"] }, { alias: "fast-small", efforts: ["low"] },
  { alias: "fast-diagnose", efforts: ["low", "none"] },
];
const diagnosis: ChatMessage[] = [{ role: "user", content: "why does this test fail?" }];
const koreanDiagnosis: ChatMessage[] = [{ role: "user", content: "이 테스트는 왜 실패하나요?" }];

function service(answer?: (body: Record<string, any>) => unknown) {
  const requests: Record<string, any>[] = [];
  let entered!: () => void;
  const arrived = new Promise<void>(resolve => { entered = resolve; });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    expect(new URL(req.url).pathname).toBe("/v1/route");
    expect(req.method).toBe("POST");
    const body = await req.json() as Record<string, any>;
    requests.push(body);
    entered();
    const result = await answer?.(body);
    return result instanceof Response ? result : Response.json(result ?? {
      id: "0123456789abcdef0123456789abcdef", policyId: "ahub.profile", alias: "coding", effort: "high",
      margin: 0.5, abstain: false, reason: "ok", fallbackApplied: false, pinned: false, rules: [], decider: null,
    });
  } });
  close.push(() => server.stop(true));
  const config: HubRoute = { type: "decision", decision_backend: "adec", policy_id: "ahub.profile",
    adec_endpoint: `http://127.0.0.1:${server.port}/v1/route`, decision_mode: "shadow", efficient: "fast", capable: "coding",
    candidates, profile };
  return { requests, arrived, config };
}

function host(extra: Partial<RouteHost> = {}) {
  const calls: { model: string; messages: ChatMessage[]; maxTokens?: number; effort?: string }[] = [];
  const events: RouteEvent[] = [];
  let admissions = 0;
  const runtime = new HubRouteRuntime({ onCampus: async () => true, publicDecisionText: () => true,
    admitDecision: async () => { admissions++; await extra.admitDecision?.(); },
    execute: async (model, messages, _judge, _signal, maxTokens, choice) => {
      choice?.assertCurrent();
      calls.push({ model, messages, ...(maxTokens === undefined ? {} : { maxTokens }), ...(choice ? { effort: choice.effort } : {}) });
      return { message: { role: "assistant", content: "ok" } };
    }, onRoute: event => events.push(event), ...extra });
  return { runtime, calls, events, admissions: () => admissions };
}
const signal = () => new AbortController().signal;

test("profile requires tier defaults and keeps every declared target in the decision candidates", () => {
  const source = service();
  const parse = (value: unknown) => parseHubRoutes({ "hub/profile": { ...source.config, profile: value } })["hub/profile"];
  expect(parse(profile)?.profile).toEqual(profile);
  for (const invalid of [
    { ...profile, targets: profile.targets.filter(target => target.alias !== "fast") },
    { ...profile, targets: profile.targets.filter(target => target.alias !== "coding") },
    { ...profile, table: [...profile.table, { tier: "capable", activity: "diagnose", alias: "fast" }] },
    { ...profile, table: [...profile.table, { tier: "efficient", activity: "diagnose", alias: "missing" }] },
  ]) expect(() => parse(invalid)).toThrow(/routing\.toml/);
  expect(() => parseHubRoutes({ "hub/profile": { ...source.config, candidates: [{ alias: "fast", efforts: ["low"] }], profile } })).toThrow(/routing\.toml/);
});

test("off and shadow send the same Table executor request with a fixed output cap and no reasoning effort", async () => {
  const source = service(), table = host(), shadow = host();
  for (const current of [table, shadow]) current.runtime.beginTurn({ turn: "same-turn", pii: false });
  await table.runtime.call("hub/profile", { ...source.config, decision_mode: "off" }, diagnosis, "table", false, signal());
  await shadow.runtime.call("hub/profile", source.config, diagnosis, "shadow", false, signal());
  expect(shadow.calls).toEqual(table.calls);
  expect(table.calls).toEqual([{ model: "fast-diagnose", messages: diagnosis, maxTokens: 256 }]);
  expect(shadow.calls[0]?.effort).toBeUndefined();
  expect(shadow.admissions()).toBe(0);
  await source.arrived;
  expect(source.requests).toHaveLength(1);
  expect(source.requests[0]?.candidates).toEqual(["fast", "coding", "fast-diagnose"]);
  expect(JSON.stringify(source.requests)).not.toContain("why does this test fail?");
  expect(source.requests[0]?.evidence).not.toContain("fail");
});

test("English and Korean diagnosis use the diagnosis row; unknown activity uses the tier default", async () => {
  const source = service(), h = host();
  const cases: [string, ChatMessage[]][] = [["en", diagnosis], ["ko", koreanDiagnosis], ["other", [{ role: "user", content: "hello there" }]]];
  for (const [turn, messages] of cases) {
    h.runtime.beginTurn({ turn, pii: false });
    await h.runtime.call("hub/profile", { ...source.config, decision_mode: "off" }, messages, turn, false, signal());
  }
  expect(h.calls.map(call => call.model)).toEqual(["fast-diagnose", "fast-diagnose", "fast"]);
});

test("enforce applies only a valid eligible alias and effort; malformed picks and abstention fall back without effort", async () => {
  const answers = [
    { alias: "coding", effort: "high", abstain: false },
    { alias: "outside", effort: "high", abstain: false },
    { alias: "coding", effort: "invalid", abstain: false },
    { alias: null, effort: null, abstain: true },
  ];
  for (let index = 0; index < answers.length; index++) {
    const picked = answers[index]!;
    const source = service(() => ({ id: "0123456789abcdef0123456789abcdef", policyId: "ahub.profile", margin: 0.5,
      reason: picked.abstain ? "no_candidate" : "ok", fallbackApplied: false, pinned: false, rules: [], decider: null, ...picked }));
    const h = host(); h.runtime.beginTurn({ turn: `enforce-${index}`, pii: false });
    await h.runtime.call("hub/profile", { ...source.config, decision_mode: "enforce" }, diagnosis, "scope", false, signal());
    if (index === 0) expect(h.calls[0]).toEqual({ model: "coding", messages: diagnosis, maxTokens: 256, effort: "high" });
    else expect(h.calls[0]).toEqual({ model: "fast-diagnose", messages: diagnosis, maxTokens: 256 });
    expect(h.admissions()).toBe(1);
  }
});

test("disabled and too-small context targets are excluded from the proposal candidates", async () => {
  const source = service(), h = host(); h.runtime.beginTurn({ turn: "narrow", pii: false });
  await h.runtime.call("hub/profile", { ...source.config, decision_mode: "enforce" }, diagnosis, "scope", false, signal());
  expect(source.requests[0]?.candidates).toEqual(["fast", "coding", "fast-diagnose"]);
  expect(JSON.stringify(source.requests[0])).not.toContain("fast-disabled");
  expect(JSON.stringify(source.requests[0])).not.toContain("fast-small");
});

test("profile refuses before dispatch when no target can fit", async () => {
  const source = service(), h = host(); h.runtime.beginTurn({ turn: "no-target", pii: false });
  const config = { ...source.config, profile: { ...profile, targets: profile.targets.map(target => ({ ...target, available: false })) } };
  await expect(h.runtime.call("hub/profile", config, diagnosis, "scope", false, signal())).rejects.toThrow();
  expect(h.calls).toHaveLength(0);
  expect(source.requests).toHaveLength(0);
});

test("a recovery hold keeps the capable Table request when Auto proposes an efficient target", async () => {
  const source = service(() => ({ id: "0123456789abcdef0123456789abcdef", policyId: "ahub.profile", alias: "fast", effort: "low",
    margin: 0.8, abstain: false, reason: "ok", fallbackApplied: false, pinned: false, rules: [], decider: null }));
  const h = host(); h.runtime.beginTurn({ turn: "recovery-hold", pii: false });
  const failed: ChatMessage[] = [
    { role: "user", content: "why does this test fail?" },
    { role: "assistant", content: "", tool_calls: [{ id: "test", type: "function", function: { name: "bash", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "test", content: "segmentation fault", is_error: true },
  ];
  await h.runtime.call("hub/profile", { ...source.config, decision_mode: "enforce" }, failed, "scope", false, signal());
  expect(h.calls).toEqual([{ model: "coding", messages: failed, maxTokens: 256 }]);
  expect(source.requests[0]?.candidates).toEqual(["coding"]);
  expect(h.events[0]?.profile?.gate).toBe("recovery");
  await h.runtime.call("hub/profile", { ...source.config, decision_mode: "enforce" }, diagnosis, "scope", false, signal());
  expect(h.calls[1]?.model).toBe("coding");
  expect(h.events[1]?.source).toBe("hold");
});

test("PII turns never make a profile comparison request", async () => {
  const source = service(), h = host({ decisionContext: () => ({ private: false, excluded: false }) });
  h.runtime.beginTurn({ turn: "pii", pii: true });
  await h.runtime.call("hub/profile", source.config, [{ role: "user", content: "PII_SENTINEL" }], "scope", true, signal());
  expect(source.requests).toHaveLength(0);
  expect(JSON.stringify(h.events)).not.toContain("PII_SENTINEL");
});

test("a held Shadow comparison does not delay execution and never charges decision admission", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; }); close.push(release);
  const source = service(async () => { await gate; return undefined; });
  const h = host({ admitDecision: async () => { throw new Error("Shadow must not admit"); } });
  h.runtime.beginTurn({ turn: "shadow-barrier", pii: false });
  const result = h.runtime.call("hub/profile", source.config, diagnosis, "scope", false, signal());
  try {
    await source.arrived;
    expect(h.calls).toEqual([{ model: "fast-diagnose", messages: diagnosis, maxTokens: 256 }]);
    expect(h.admissions()).toBe(0);
  } finally {
    release();
    await result;
  }
});

test("ordinary routes without a profile keep the existing executor request", async () => {
  const h = host(); h.runtime.beginTurn({ turn: "legacy", pii: false });
  await h.runtime.call("hub/legacy", { type: "decision", decision_mode: "off" }, diagnosis, "scope", false, signal());
  expect(h.calls).toEqual([{ model: "fast", messages: diagnosis }]);
});

test("an enforced tool-loop pin narrows both engines and a fresh user turn releases it", async () => {
  const s = service(), h = host({ staySwitch: () => ({ stay_switch: "enforce", max_switch_prefill_tokens: 32000 }) });
  const config = { ...s.config, decision_mode: "off" as const };
  h.runtime.beginTurn({ turn: "first", pii: false });
  await h.runtime.call("hub/profile", config, diagnosis, "scope", false, signal());
  await h.runtime.call("hub/profile", config, [...diagnosis,
    { role: "assistant", content: null, tool_calls: [{ id: "1", type: "function", function: { name: "read", arguments: "{}" } }] },
    { role: "tool", content: "source text", tool_call_id: "1" }], "scope", false, signal());
  expect(h.events[1]?.profile).toMatchObject({ gate: "tool_loop", eligible: 1, activity: "explore" });
  h.runtime.endTurn("first", "completed");
  h.runtime.beginTurn({ turn: "next", pii: false });
  await h.runtime.call("hub/profile", config, [{ role: "user", content: "review this" }], "scope", false, signal());
  expect(h.calls.map(c => c.model)).toEqual(["fast-diagnose", "fast-diagnose", "fast"]);
  expect(s.requests).toHaveLength(0);
});

test("a changed policy or expired turn during selection cannot dispatch or publish an applied proposal", async () => {
  for (const change of ["hold", "expiry", "privacy"]) {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const s = service(async () => { await gate; });
    let active = true, sensitive = false;
    const h = host({ profileCurrent: () => active, decisionContext: () => ({ private: sensitive, excluded: false }) });
    h.runtime.beginTurn({ turn: "select", pii: false });
    const result = h.runtime.call("hub/profile", { ...s.config, decision_mode: "enforce" }, diagnosis, "scope", false, signal());
    const refused = result.then(() => undefined, (error: unknown) => error);
    await s.arrived;
    if (change === "hold") active = false;
    if (change === "expiry") h.runtime.endTurn("select", "failed");
    if (change === "privacy") sensitive = true;
    release();
    expect(await refused).toBeInstanceOf(Error);
    expect(h.calls).toHaveLength(0);
    expect(h.events).toHaveLength(0);
  }
});

test("profile admission counts tool schemas and preserves the original input", async () => {
  const s = service(), h = host();
  h.runtime.beginTurn({ turn: "fit", pii: false });
  const config: HubRoute = { ...s.config, decision_mode: "off",
    profile: { ...profile, targets: profile.targets.map(t => ({ ...t, context_tokens: t.tier === "efficient" ? 512 : 32000 })) } };
  await h.runtime.call("hub/profile", config, diagnosis, "scope", false, signal(), [{ description: "x".repeat(5000) }]);
  expect(h.calls[0]).toEqual({ model: "coding", messages: diagnosis, maxTokens: 256 });
  expect(h.events[0]?.profile?.gate).toBe("fit");
});

test("budget holds skip comparison and served evidence stays separate from the configured alias", async () => {
  const s = service();
  const outcomes: import("../src/models/route/labels.ts").RouteLabelEvent[] = [];
  const h = host({
    shadowAllowed: () => false,
    onRouteOutcome: row => outcomes.push(row),
    execute: async () => ({ message: { role: "assistant", content: "done" }, servedModel: "provider/model-v1", servedModelExact: true }),
  });
  h.runtime.beginTurn({ turn: "budget", pii: false });
  await h.runtime.call("hub/profile", s.config, diagnosis, "scope", false, signal());
  h.runtime.endTurn("budget", "completed");
  expect(outcomes[0]?.profile).toMatchObject({ attempted: "fast-diagnose", served: "provider/model-v1", shadow: "skipped" });
  expect(outcomes[0]?.decision).toBe(h.events[0]?.decision);
  expect(h.events[0]?.adecApplied).toBeUndefined();
  expect(s.requests).toHaveLength(0);
});

test("a late comparison cannot cross turn settlement or overwrite another turn", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const s = service(async () => { await gate; });
  const outcomes: import("../src/models/route/labels.ts").RouteLabelEvent[] = [];
  const h = host({ onRouteOutcome: row => outcomes.push(row) });
  h.runtime.beginTurn({ turn: "t1", pii: false });
  await h.runtime.call("hub/profile", s.config, diagnosis, "scope", false, signal());
  await s.arrived;
  h.runtime.endTurn("t1", "completed");
  const atEnd = structuredClone(outcomes);
  release();
  h.runtime.beginTurn({ turn: "t2", pii: false });
  await h.runtime.call("hub/profile", { ...s.config, decision_mode: "off" }, diagnosis, "scope", false, signal());
  expect(outcomes).toEqual(atEnd);
  expect(h.calls[1]).toEqual(h.calls[0]);
  expect(h.events[1]?.profile?.shadow).toBeUndefined();
  expect(h.events[1]?.adecApplied).toBeUndefined();
});

test("a completed Shadow disagreement stays local and is never marked as the executed proposal", async () => {
  let read!: () => void;
  const screened = new Promise<void>(resolve => { read = resolve; });
  const s = service(() => ({
    id: "0123456789abcdef0123456789abcdef", policyId: "ahub.profile", alias: "coding", effort: "high",
    margin: 0.8, abstain: false, reason: "ok", fallbackApplied: false, pinned: false, rules: [],
    decider: { provider: "local", model: "model-v1", latencyMs: 4 },
  }));
  const outcomes: import("../src/models/route/labels.ts").RouteLabelEvent[] = [];
  const h = host({
    publicDecisionText: () => { read(); return true; },
    onRouteOutcome: row => outcomes.push(row),
    execute: async () => {
      await screened;
      await new Promise<void>(resolve => setImmediate(resolve));
      return { message: { role: "assistant", content: "ok" } };
    },
  });
  h.runtime.beginTurn({ turn: "observed", pii: false });
  await h.runtime.call("hub/profile", s.config, diagnosis, "scope", false, signal());
  h.runtime.endTurn("observed", "completed");
  const event = h.events[0]!;
  expect(outcomes[0]?.profile?.shadow).toMatchObject({
    chosenAlias: "coding", chosenEffort: "high", adecApplied: false, adecId: "0123456789abcdef0123456789abcdef",
  });
  expect(outcomes[0]?.decision).toBe(event.decision);
  expect(event.tier).toBe("fast-diagnose");
  expect(event.adecId).toBeUndefined();
  expect(outcomes[0]?.profile?.served).toBeUndefined();
  expect(JSON.stringify(outcomes)).not.toContain("why does this test fail?");
});

test("transport discovery rechecks the current profile before a Table dispatch", async () => {
  let valid = true, sent = false;
  const h = host({
    profileCurrent: () => valid,
    execute: async (_model, _messages, _judge, _signal, _tokens, _choice, admission) => {
      valid = false;
      admission?.assertCurrent();
      sent = true;
      return { message: { role: "assistant", content: "ok" } };
    },
  });
  h.runtime.beginTurn({ turn: "held", pii: false });
  await expect(h.runtime.call("hub/profile", { ...service().config, decision_mode: "off" }, diagnosis, "scope", false, signal())).rejects.toThrow();
  expect(sent).toBe(false);
  expect(h.events).toHaveLength(0);
});
