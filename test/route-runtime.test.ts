import { expect, test } from "bun:test";
import { HubRouteRuntime, type RouteEvent } from "../src/models/route/runtime.ts";
import type { HubRoute } from "../src/models/route/config.ts";
import { DecisionPolicyChangedError } from "../src/models/route/decision.ts";
import type { RouteLabelEvent } from "../src/models/route/labels.ts";
import type { ChatMessage } from "../src/omniroute/client.ts";

const messages: ChatMessage[] = [{ role: "user", content: "finish" }, { role: "assistant", content: "held answer" }];
test("optional judges have one deadline and back off instead of delaying every answer", async () => {
  let n = 0, cancelled = false;
  const runtime = new HubRouteRuntime({ onCampus: async () => true, execute: async (_model, _messages, _judge, signal) => { n++; return new Promise(resolve => signal.addEventListener("abort", () => { cancelled = true; resolve({ message: { role: "assistant", content: "APPROVE" } }); }, { once: true })); } }, 15);
  const start = performance.now();
  expect(await runtime.review("hub/review", { type: "advisor" }, messages, "s", false, new AbortController().signal)).toBeUndefined();
  expect(performance.now() - start).toBeLessThan(300);
  expect(cancelled).toBe(true);
  expect(await runtime.review("hub/review", { type: "advisor" }, messages, "s", false, new AbortController().signal)).toBeUndefined();
  expect(n).toBe(1);
});

test("PII optional judges skip transport when campus confirmation is absent", async () => {
  let n = 0;
  const runtime = new HubRouteRuntime({ onCampus: async () => false, execute: async () => { n++; return { message: { role: "assistant", content: "REDO leak" } }; } });
  expect(await runtime.review("hub/review", { type: "advisor" }, messages, "private", true, new AbortController().signal)).toBeUndefined();
  expect(n).toBe(0);
});

test("escalation confirms fresh same-category verdicts and then replaces the efficient answer", async () => {
  const models: string[] = [];
  const runtime = new HubRouteRuntime({ onCampus: async () => true, execute: async (model, _messages, judge, _signal, maxTokens) => { if (judge) expect(maxTokens).toBe(256); models.push(`${model}:${judge}`); return { message: { role: "assistant", content: judge ? JSON.stringify({ escalate: true, category: "repetition", new_evidence: true, reason: "same failure" }) : model } }; } });
  const route = { type: "escalation" as const };
  const signal = new AbortController().signal;
  expect((await runtime.call("hub/esc", route, messages, "s", false, signal)).message.content).toBe("fast");
  expect((await runtime.call("hub/esc", route, messages, "s", false, signal)).message.content).toBe("coding");
  expect((await runtime.call("hub/esc", route, messages, "s", false, signal)).message.content).toBe("coding");
  expect(models).toEqual(["fast:false", "coding:true", "fast:false", "coding:true", "coding:false", "coding:false"]);
});

test("profileApplies is false for a sensitive or observer-excluded turn, so the fixed-model fallback stays", async () => {
  const { HubRouteRuntime } = await import("../src/models/route/runtime.ts");
  const profiled = { type: "decision", profile: { output_tokens: 1, table: [], targets: [] } } as never;
  const plain = { type: "decision" } as never;
  const make = (context: { private: boolean; excluded: boolean }) => new HubRouteRuntime({ onCampus: async () => true, execute: async () => ({ message: { role: "assistant", content: "x" } }), decisionContext: () => context } as never, 15);
  expect(make({ private: false, excluded: false }).profileApplies(profiled, false)).toBe(true);
  expect(make({ private: false, excluded: false }).profileApplies(profiled, true)).toBe(false);
  expect(make({ private: true, excluded: false }).profileApplies(profiled, false)).toBe(false);
  expect(make({ private: false, excluded: true }).profileApplies(profiled, false)).toBe(false);
  expect(make({ private: false, excluded: false }).profileApplies(plain, false)).toBe(false);
});

test("an unsizable profiled request says why and what to change", async () => {
  const { HubRouteRuntime } = await import("../src/models/route/runtime.ts");
  const config = { type: "decision", decision_backend: "adec", policy_id: "p", decision_mode: "enforce", adec_endpoint: "http://127.0.0.1:1/v1/route", efficient: "fast", capable: "coding",
    candidates: [{ alias: "fast", efforts: ["low"] }, { alias: "coding", efforts: ["high"] }],
    profile: { output_tokens: 8, table: [], targets: [{ alias: "fast", tier: "efficient", context_tokens: 1000 }, { alias: "coding", tier: "capable", context_tokens: 1000 }] } } as never;
  const runtime = new HubRouteRuntime({ onCampus: async () => true, execute: async () => ({ message: { role: "assistant", content: "x" } }) } as never, 15);
  const run = runtime.call("hub/t", config, [{ role: "user", content: "hi" }] as never, "s", false, new AbortController().signal, "not-an-array" as never);
  await expect(run).rejects.toThrow(/profile input size unavailable: model input size is unavailable; provide bounded JSON messages and tool schemas\. Reduce the delivered input, or remove or adjust \[route\.profile\]/);
});

test("a failed profile executor attempt publishes a route and settles as a failed route_outcome", async () => {
  const { HubRouteRuntime } = await import("../src/models/route/runtime.ts");
  const config = { type: "decision", decision_backend: "adec", policy_id: "p", decision_mode: "off", adec_endpoint: "http://127.0.0.1:1/v1/route", efficient: "fast", capable: "coding",
    candidates: [{ alias: "fast", efforts: ["low"] }, { alias: "coding", efforts: ["high"] }],
    profile: { output_tokens: 8, table: [], targets: [{ alias: "fast", tier: "efficient", context_tokens: 100000 }, { alias: "coding", tier: "capable", context_tokens: 100000 }] } } as never;
  const routes: any[] = [], outcomes: any[] = [];
  const runtime = new HubRouteRuntime({ onCampus: async () => true, execute: async () => { throw new Error("gateway down"); },
    onRoute: (e: any) => routes.push(e), onRouteOutcome: (e: any) => outcomes.push(e) } as never, 15);
  runtime.beginTurn({ turn: "t1", pii: false });
  await expect(runtime.call("hub/t", config, [{ role: "user", content: "hi" }] as never, "s", false, new AbortController().signal)).rejects.toThrow("gateway down");
  runtime.endTurn("t1", "failed");
  expect(routes).toHaveLength(1);
  expect(routes[0].tier).toBe("fast");
  expect(routes[0].source).not.toBe("decision");
  expect(outcomes.map(o => [o.turnId, o.turn])).toEqual([["t1", "failed"]]);
  expect(outcomes[0].profile).toBeDefined();
});

test("an aborted profile attempt settles once, and a refusal before dispatch publishes no route", async () => {
  const { HubRouteRuntime } = await import("../src/models/route/runtime.ts");
  const config = { type: "decision", decision_backend: "adec", policy_id: "p", decision_mode: "off", adec_endpoint: "http://127.0.0.1:1/v1/route", efficient: "fast", capable: "coding",
    candidates: [{ alias: "fast", efforts: ["low"] }, { alias: "coding", efforts: ["high"] }],
    profile: { output_tokens: 8, table: [], targets: [{ alias: "fast", tier: "efficient", context_tokens: 100000 }, { alias: "coding", tier: "capable", context_tokens: 100000 }] } } as never;
  const routes: any[] = [], outcomes: any[] = [];
  const abort = new AbortController();
  const runtime = new HubRouteRuntime({ onCampus: async () => true,
    execute: async (_m: string, _x: unknown, _j: boolean, signal: AbortSignal) => new Promise((_, reject) => { signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }); queueMicrotask(() => abort.abort()); }),
    onRoute: (e: any) => routes.push(e), onRouteOutcome: (e: any) => outcomes.push(e) } as never, 15);
  runtime.beginTurn({ turn: "t2", pii: false });
  await expect(runtime.call("hub/t", config, [{ role: "user", content: "hi" }] as never, "s", false, abort.signal)).rejects.toThrow("aborted");
  runtime.endTurn("t2", "failed");
  expect(routes).toHaveLength(1);
  expect(outcomes.map(o => o.turnId)).toEqual(["t2"]);
  // A request too large for every target is refused before dispatch: no route, no outcome.
  const big = new HubRouteRuntime({ onCampus: async () => true, execute: async () => { throw new Error("must not dispatch"); },
    onRoute: (e: any) => routes.push(e), onRouteOutcome: (e: any) => outcomes.push(e) } as never, 15);
  big.beginTurn({ turn: "t3", pii: false });
  await expect(big.call("hub/t", { ...(config as any), profile: { ...(config as any).profile, output_tokens: 99_999 } }, [{ role: "user", content: "x".repeat(10_000) }] as never, "s", false, new AbortController().signal)).rejects.toThrow("no eligible profile target");
  big.endTurn("t3", "failed");
  expect(routes).toHaveLength(1);
  expect(outcomes).toHaveLength(1);
});

test("a privacy change during a failing profile executor call publishes no profile route", async () => {
  const { HubRouteRuntime } = await import("../src/models/route/runtime.ts");
  const config = { type: "decision", decision_backend: "adec", policy_id: "p", decision_mode: "off", adec_endpoint: "http://127.0.0.1:1/v1/route", efficient: "fast", capable: "coding",
    candidates: [{ alias: "fast", efforts: ["low"] }, { alias: "coding", efforts: ["high"] }],
    profile: { output_tokens: 8, table: [], targets: [{ alias: "fast", tier: "efficient", context_tokens: 100000 }, { alias: "coding", tier: "capable", context_tokens: 100000 }] } } as never;
  let priv = false; const routes: any[] = [], outcomes: any[] = [];
  const runtime = new HubRouteRuntime({ onCampus: async () => true, decisionContext: () => ({ private: priv, excluded: false }),
    execute: async () => { priv = true; throw new Error("gateway down"); },
    onRoute: (e: any) => routes.push(e), onRouteOutcome: (e: any) => outcomes.push(e) } as never, 15);
  runtime.beginTurn({ turn: "t4", pii: false });
  await expect(runtime.call("hub/t", config, [{ role: "user", content: "hi" }] as never, "s", false, new AbortController().signal)).rejects.toThrow("gateway down");
  runtime.endTurn("t4", "failed");
  expect(routes).toHaveLength(0);
  for (const o of outcomes) expect(o.profile).toBeUndefined();
});

const watchdogProfile: HubRoute = {
  type: "decision", decision_backend: "adec", policy_id: "watchdog", decision_mode: "off", efficient: "fast", capable: "coding",
  candidates: [{ alias: "fast", efforts: ["low"] }, { alias: "coding", efforts: ["high"] }],
  profile: { output_tokens: 256, table: [], targets: [{ alias: "fast", tier: "efficient", context_tokens: 100_000 }, { alias: "coding", tier: "capable", context_tokens: 100_000 }] },
};

test("#2238 a late executor rejection cannot settle a new turn or duplicate the cancelled profile", async () => {
  const routes: RouteEvent[] = [], outcomes: RouteLabelEvent[] = [];
  const runtime = new HubRouteRuntime({
    onCampus: async () => true,
    execute: async (_model, _messages, _judge, signal) => new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
    }),
    onRoute: event => routes.push(event), onRouteOutcome: event => outcomes.push(event),
  });
  const first = new AbortController(), second = new AbortController();
  runtime.beginTurn({ turn: "first", pii: false });
  const one = runtime.call("hub/profile", watchdogProfile, messages, "scope", false, first.signal);
  runtime.endTurn("first", "failed");
  first.abort();
  runtime.beginTurn({ turn: "second", pii: false });
  const two = runtime.call("hub/profile", watchdogProfile, messages, "scope", false, second.signal);
  await expect(one).rejects.toThrow("cancelled");
  runtime.endTurn("first", "failed");
  expect(outcomes.map(event => event.turnId)).toEqual(["first"]);
  runtime.endTurn("second", "failed");
  second.abort();
  await expect(two).rejects.toThrow("cancelled");
  expect(routes.map(event => event.turn)).toEqual(["first", "second"]);
  for (const event of routes) expect(event.decision).toBeTruthy();
  expect(routes.map(event => event.decision)).toEqual(outcomes.map(event => event.decision));
  expect(outcomes.map(event => event.turn)).toEqual(["failed", "failed"]);
});

for (const change of ["private", "pii", "excluded", "stale", "policy"] as const) {
  test("#2238 profile settlement stays silent on " + change, async () => {
    const events: unknown[] = [];
    let changed = false;
    const abort = new AbortController();
    const runtime = new HubRouteRuntime({
      onCampus: async () => true,
      decisionContext: () => ({ private: changed && change === "private", pii: changed && change === "pii", excluded: changed && change === "excluded" }),
      profileCurrent: () => !changed || change !== "stale",
      execute: async (_model, _messages, _judge, signal) => {
        changed = true;
        if (change === "policy") throw new DecisionPolicyChangedError();
        return new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
      },
      onRoute: event => events.push(event), onRouteOutcome: event => events.push(event),
    });
    runtime.beginTurn({ turn: "held", pii: false });
    const pending = runtime.call("hub/profile", watchdogProfile, messages, "scope", false, abort.signal);
    expect(changed).toBe(true);
    if (change === "policy") {
      await expect(pending).rejects.toBeInstanceOf(DecisionPolicyChangedError);
      runtime.endTurn("held", "failed");
    } else {
      runtime.endTurn("held", "failed");
      abort.abort();
      await expect(pending).rejects.toThrow("aborted");
    }
    expect(events).toEqual([]);
  });
}
