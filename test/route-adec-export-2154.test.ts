import { afterEach, expect, test } from "bun:test";
import { EVENTS_SCHEMA } from "../src/hub/events.ts";
import { projectEventRow } from "../src/hub/events-export-row.ts";
import { HubRouteRuntime, type RouteEvent, type RouteHost } from "../src/models/route/runtime.ts";
import type { HubRoute } from "../src/models/route/config.ts";
import type { ChatMessage } from "../src/omniroute/client.ts";

const ID = "0123456789abcdef0123456789abcdef";
const messages: ChatMessage[] = [{ role: "user", content: "Implement the task" }];
const stops: (() => void)[] = [];
afterEach(() => { for (const stop of stops.splice(0)) stop(); });

function routeRun(
  mode: "shadow" | "enforce",
  alias: string,
  effort: string,
  candidates: NonNullable<HubRoute["candidates"]> = [
    { alias: "fast", efforts: ["low"] },
    { alias: "coding", efforts: ["high"] },
  ],
) {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => Response.json({
      id: ID,
      policyId: "ahub.test",
      alias,
      effort,
      margin: 0.4,
      abstain: false,
      reason: "ok",
      fallbackApplied: false,
      pinned: false,
      rules: [],
      decider: null,
    }),
  });
  stops.push(() => server.stop(true));
  const config: HubRoute = {
    type: "decision",
    decision_backend: "adec",
    decision_mode: mode,
    policy_id: "ahub.test",
    adec_endpoint: "http://127.0.0.1:" + server.port + "/v1/route",
    candidates,
  };
  const routes: RouteEvent[] = [], outcomes: { decision: string }[] = [], calls: { model: string; effort?: string }[] = [];
  const host: RouteHost = {
    onCampus: async () => true,
    execute: async (model, _sent, _judge, _signal, _maxTokens, choice) => {
      choice?.assertCurrent();
      calls.push({ model, ...(choice ? { effort: choice.effort } : {}) });
      return { message: { role: "assistant", content: "done" } };
    },
    onRoute: event => routes.push(event),
    onRouteOutcome: event => outcomes.push(event),
  };
  const runtime = new HubRouteRuntime(host);
  return { config, runtime, routes, outcomes, calls };
}

async function call(run: ReturnType<typeof routeRun>) {
  run.runtime.beginTurn({ turn: "turn-1", pii: false });
  await run.runtime.call("hub/test", run.config, messages, "scope", false, new AbortController().signal);
  const route = run.routes[0]!;
  run.runtime.endTurn("turn-1", "completed");
  return { route, outcome: run.outcomes[0] };
}

function exportRoute(route: RouteEvent, pii = false) {
  return projectEventRow(JSON.stringify({
    v: EVENTS_SCHEMA,
    at: new Date().toISOString(),
    type: "route",
    peer: "local",
    ...route,
    pii,
  }));
}

test("decision route keeps adecId separate from the outcome join and exports the executed pair result", async () => {
  expect(EVENTS_SCHEMA).toBe(1);
  const run = routeRun("enforce", "coding", "high");
  const { route, outcome } = await call(run);
  expect(route.adecId).toBe(ID);
  expect(route.decision).toMatch(/^[0-9a-f-]{36}$/);
  expect(route.decision).not.toBe(route.adecId);
  expect(outcome?.decision).toBe(route.decision);
  expect(run.calls).toEqual([{ model: "coding", effort: "high" }]);
  expect(route.adecApplied).toBe(true);

  const row = exportRoute(route);
  expect(row?.adecId).toBe(ID);
  expect(row?.adecApplied).toBe(true);
});

test("shadow reports a known alias mismatch and omits applied when execution effort is unknown", async () => {
  const different = routeRun("shadow", "coding", "high");
  const mismatch = await call(different);
  expect(different.calls).toEqual([{ model: "fast" }]);
  expect(mismatch.route.adecApplied).toBe(false);
  expect(exportRoute(mismatch.route)?.adecApplied).toBe(false);

  const sameAlias = routeRun("shadow", "fast", "low");
  const unknownEffort = await call(sameAlias);
  expect(sameAlias.calls).toEqual([{ model: "fast" }]);
  expect(Object.hasOwn(unknownEffort.route, "adecApplied")).toBe(false);

  const heuristicNotOffered = routeRun("shadow", "coding", "high", [{ alias: "coding", efforts: ["high"] }]);
  const notExecuted = await call(heuristicNotOffered);
  expect(heuristicNotOffered.calls).toEqual([{ model: "fast" }]);
  expect(notExecuted.route.adecApplied).toBe(false);
});

test("PII route rows omit adec fields and malformed ids do not discard a row", () => {
  const base = {
    route: "hub/test",
    tier: "fast",
    source: "decision",
    score: 0,
    ms: 1,
    adecId: ID,
    adecApplied: true,
  } as RouteEvent;
  const pii = exportRoute(base, true);
  expect(pii).toBeDefined();
  expect(pii?.pii).toBe(true);
  expect(Object.hasOwn(pii ?? {}, "adecId")).toBe(false);
  expect(Object.hasOwn(pii ?? {}, "adecApplied")).toBe(false);

  const malformed = exportRoute({ ...base, adecId: "not-an-adec-id" });
  expect(malformed).toBeDefined();
  expect(Object.hasOwn(malformed ?? {}, "adecId")).toBe(false);
  expect(Object.hasOwn(malformed ?? {}, "adecApplied")).toBe(false);

  const unrelated = projectEventRow(JSON.stringify({
    v: EVENTS_SCHEMA,
    at: new Date().toISOString(),
    type: "state",
    peer: "local",
    state: "ready",
    adecId: ID,
    adecApplied: true,
  }));
  expect(unrelated).toBeDefined();
  expect(Object.hasOwn(unrelated ?? {}, "adecId")).toBe(false);
  expect(Object.hasOwn(unrelated ?? {}, "adecApplied")).toBe(false);
});
