import { expect, test } from "bun:test";
import { TaskModelAdec } from "../src/hub/adec-task-model.ts";
import { parseRouting, type Routing } from "../src/hub/routing.ts";
import { adecReply, fakeAdec } from "./fakes/adec.ts";

const routing = (extra = ""): Routing => parseRouting(`
[local]
route = "hub/stage"
fixed_model = "coding"

[classes.implement]
peers = []
route = "hub/stage"

[classes.bulk_edit]
peers = []
fixed_model = "fast"

[classes.plan]
peers = []

[hub_routes."hub/stage"]
type = "stage"
efficient = "fast"
capable = "coding"
${extra}`);

function observer(adec: { endpoint: string; fetch: (url: string, init?: RequestInit) => Promise<Response> },
  init: { mode?: "off" | "shadow"; onCampus?: () => Promise<boolean>; rows: unknown[]; routing?: Routing }) {
  return new TaskModelAdec({
    mode: () => init.mode ?? "shadow",
    endpoint: () => adec.endpoint,
    routing: () => init.routing ?? routing(),
    onCampus: init.onCampus ?? (async () => true),
    log: () => {},
    fetch: adec.fetch,
    record: row => init.rows.push(row),
  });
}

const ask = { task: 7, cls: "implement" as const, peer: "claude", kind: "claude", currentModel: "fast", pii: false, sessionFresh: true };

test("#554 H4a the class offerings are its route's pairs, else its fixed alias, else the hub default route's", async () => {
  const adec = fakeAdec(() => adecReply(null, true));
  const offered = async (r: Routing, cls: Parameters<TaskModelAdec["ask"]>[0]["cls"]) => {
    await observer(adec, { rows: [], routing: r }).ask({ ...ask, cls });
    return Object.keys(adec.seen.at(-1)!.body.questions.decision.criteria);
  };
  expect(await offered(routing(), "implement")).toEqual(["fast__none", "coding__none"]);
  expect(await offered(routing(), "bulk_edit")).toEqual(["fast__none"]);
  // No class route and no fixed alias: the hub default route's offerings.
  expect(await offered(routing(), "plan")).toEqual(["fast__none", "coding__none"]);
  // A class route that is a decision route uses its candidates x efforts and is capped at 26 pairs.
  const decision = parseRouting(`
[local]
fixed_model = "fast"
[classes.implement]
peers = []
route = "hub/decision"
[hub_routes."hub/decision"]
type = "decision"
decision_backend = "adec"
policy_id = "ahub.chat"
candidates = [{ alias = "fast", efforts = ["low", "medium"] }, { alias = "coding", efforts = ["high"] }]
`);
  expect(await offered(decision, "implement")).toEqual(["fast__low", "fast__medium", "coding__high"]);
});

test("shadow records the pick and changes no model", async () => {
  const adec = fakeAdec(() => adecReply("coding__none", false, "dec-1"));
  const rows: unknown[] = [];
  const model = { current: "fast" };
  const result = await observer(adec, { rows }).ask({ ...ask, currentModel: model.current });
  expect(result).toBeUndefined();
  expect(model.current).toBe("fast"); // nothing in the observation can apply a model
  expect(rows).toEqual([{ task: 7, cls: "implement", peer: "claude", kind: "claude", currentModel: "fast",
    model: "coding", effort: "none", sessionFresh: true, pii: false, decision: "dec-1", ms: expect.any(Number) }]);
  const body = adec.seen[0]!.body;
  expect(adec.seen[0]!.url).toBe("/v1/systemone");
  expect(body.adec).toEqual({ questionId: "ahub.task-model", current: "fast__none", tags: ["implement", "claude"] });
  expect(Object.keys(body.questions.decision.criteria)).toEqual(["fast__none", "coding__none"]);
  expect(body.state).toBe("task class: implement\npeer kind: claude\ncurrent model: fast\nfresh session: yes\npii: no");
});

test("a missing, malformed or out-of-options answer records nothing; an abstention records the row without a pair", async () => {
  for (const answer of [() => new Response("not json", { status: 200 }), () => adecReply("other__high"), () => new Response("no", { status: 500 })]) {
    const adec = fakeAdec(answer);
    const rows: unknown[] = [];
    await observer(adec, { rows }).ask(ask);
    expect(rows).toEqual([]);
  }
  const abstain = fakeAdec(() => adecReply(null, true, "dec-9"));
  const rows: unknown[] = [];
  await observer(abstain, { rows }).ask(ask);
  expect(rows).toEqual([{ task: 7, cls: "implement", peer: "claude", kind: "claude", currentModel: "fast",
    sessionFresh: true, pii: false, decision: "dec-9", abstain: true, ms: expect.any(Number) }]);
});

test("AC3 a PII task off campus sends nothing and builds no state; on campus adec is told pii", async () => {
  const adec = fakeAdec(() => adecReply("fast__none"));
  const rows: unknown[] = [];
  await observer(adec, { rows, onCampus: async () => false }).ask({ ...ask, pii: true });
  expect(adec.seen).toEqual([]);
  expect(rows).toEqual([]);
  await observer(adec, { rows }).ask({ ...ask, pii: true });
  expect(adec.seen.length).toBe(1);
  expect(adec.seen[0]!.body.adec.pii).toBe(true);
  expect(adec.seen[0]!.body.state).toContain("pii: yes");
  // The state is closed facts: no task title, detail or path is ever part of it.
  expect(adec.seen[0]!.body.state).not.toContain("secret");
});

test("off sends nothing, and an unoffered class asks nothing", async () => {
  const adec = fakeAdec(() => adecReply("fast__none"));
  const rows: unknown[] = [];
  await observer(adec, { rows, mode: "off" }).ask(ask);
  expect(adec.seen).toEqual([]);
  const empty = parseRouting(`[local]\nfixed_model = "fast"\n[classes.plan]\npeers = []\nroute = "hub/missing"\n[hub_routes."hub/stage"]\ntype = "stage"\nefficient = "fast"\ncapable = "coding"\n`);
  await observer(adec, { rows, routing: empty }).ask({ ...ask, cls: "plan" });
  expect(adec.seen).toEqual([]);
});

test("a settled task posts the first verdict as adec's closed outcome label, once", async () => {
  const adec = fakeAdec(() => adecReply("fast__none", false, "dec-4"));
  const rows: unknown[] = [];
  const o = observer(adec, { rows });
  await o.ask(ask);
  await o.settled(7, { accepted: true, rejections: 0 });
  expect(adec.seen[1]).toEqual({ url: "/v1/shadow/label", body: { id: "dec-4", label: "accepted" } });
  await o.settled(7, { accepted: true, rejections: 0 });
  expect(adec.seen.length).toBe(2); // posted once

  await o.ask({ ...ask, task: 8 });
  await o.settled(8, { accepted: false, rejections: 2 });
  expect(adec.seen[3]).toEqual({ url: "/v1/shadow/label", body: { id: "dec-4", label: "rejected" } });

  // An approval after rework is not a first pass: its rejection count keeps the label rejected.
  await o.ask({ ...ask, task: 9 });
  await o.settled(9, { accepted: true, rejections: 1 });
  expect(adec.seen[5]).toEqual({ url: "/v1/shadow/label", body: { id: "dec-4", label: "rejected" } });
});

test("the mode is off by default, only off or shadow load, and enforce names H4c and #554", () => {
  const base = `[local]\nfixed_model = "fast"\n`;
  expect(parseRouting(base).inference).toEqual({ triage_adec: "off", triage_adec_endpoint: "http://127.0.0.1:8740/v1/systemone",
    task_model: "off", task_model_endpoint: "http://127.0.0.1:8740/v1/systemone" });
  expect(parseRouting(`${base}\n[inference]\ntask_model = "shadow"\n`).inference.task_model).toBe("shadow");
  expect(() => parseRouting(`${base}\n[inference]\ntask_model = "enforce"\n`)).toThrow("H4c lands (#554)");
  expect(() => parseRouting(`${base}\n[inference]\ntask_model = "auto"\n`)).toThrow('must be "off" or "shadow"');
  expect(() => parseRouting(`${base}\n[inference]\ntask_model_endpoint = "http://example.com/v1/systemone"\n`)).toThrow("loopback");
  expect(() => parseRouting(`${base}\n[inference]\ntask_models = "shadow"\n`)).toThrow("not a key");
});
