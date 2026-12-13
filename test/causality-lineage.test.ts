import { expect, test } from "bun:test";
import { createDaemonOperationalView } from "../src/hub/daemon-operational-view.ts";
import { EVENTS_SCHEMA, type HubEvent } from "../src/hub/events.ts";
import { projectEventRow } from "../src/hub/events-export-row.ts";
import { KimiEventWriter } from "../src/hub/kimi-events.ts";
import { operationalView } from "../src/hub/operational-view.ts";
import { eventTurnId } from "../src/hub/turn-attribution.ts";

test("event turn ids require the originating turn to remain open at the event time", () => {
  const origin = { id: "codex#abc.1", startedAt: 100 };
  expect(eventTurnId(origin, origin, 100)).toBe(origin.id);
  expect(eventTurnId(origin, { id: "codex#abc.2", startedAt: 200 }, 250)).toBeUndefined();
  expect(eventTurnId(origin, undefined, 250)).toBeUndefined();
  expect(eventTurnId(origin, origin, 99)).toBeUndefined();
});

test("direct operational agent_cli events carry the current turn", () => {
  const events: unknown[] = [];
  const runtime = createDaemonOperationalView({
    activeRouting: () => ({}) as never,
    auditConduct: () => {},
    board: {} as never,
    boundedSafe: () => true,
    checkMemory: () => {},
    config: { roles: { codex: ["conductor"] } } as never,
    configRevision: 0,
    contextPii: () => false,
    event: (value: HubEvent) => { events.push(value); return true; },
    log: () => {},
    membershipAllowed: () => true,
    memoryProject: "fixture",
    memoryStore: undefined,
    opts: { cwd: "/fixture" } as never,
    readOnlyPeer: () => false,
    redact: (value: unknown) => value as never,
    stopping: false,
    tasks: {} as never,
    openTurnId: () => "codex#abc.1",
  } as never);
  const sock = { data: { peer: "codex", role: "tools", toolsOwner: false }, readyState: 1 };

  runtime.admitOperational(sock as never, "status");

  expect(events).toEqual([{ type: "agent_cli", peer: "codex", command: "status", refused: false, turn: "codex#abc.1" }]);
});

test("the operational view accepts a real turn id containing the peer separator", () => {
  const view = operationalView({ tasks: [], isPii: () => false, publicView: () => ({}), publicMetadataText: () => true, redact: value => value });
  const event = { v: 1, at: "2026-12-11T00:00:00.000Z", type: "agent_cli", peer: "codex", command: "status", refused: false, turn: "codex#abc.1" };

  expect(view.event(event)).toMatchObject({ type: "agent_cli", turn: "codex#abc.1" });
});

test("the events export projects turn for all attributed event rows", () => {
  const row = (type: string, extra: object) => projectEventRow(JSON.stringify({ v: EVENTS_SCHEMA, type, at: "2026-12-11T00:00:00.000Z", ...extra }));
  expect(row("permission", { id: "p1", peer: "codex", event: "requested", turn: "codex#abc.1" })?.turnId).toBe("codex#abc.1");
  expect(row("question", { set: "q1", peer: "codex", event: "asked", turn: "codex#abc.1" })?.turnId).toBe("codex#abc.1");
  expect(row("agent_cli", { peer: "codex", command: "status", refused: false, turn: "codex#abc.1" })?.turnId).toBe("codex#abc.1");
  expect(row("tokens", { peer: "codex", n: 3, turn: "codex#abc.1" })?.turnId).toBe("codex#abc.1");
  expect(row("usage", { peer: "codex", source: "codex_appserver", id: "u1", turn: "codex#abc.1" })?.turnId).toBe("codex#abc.1");
  expect(row("tokens", { peer: "codex", n: 3 })).not.toHaveProperty("turnId");
  // A PII row of these kinds carries no turnId (#1732 amendment 6); the kinds that exported turnId before are unchanged.
  for (const [kind, fields] of [
    ["permission", { id: "p1", peer: "codex", event: "requested" }], ["question", { set: "q1", peer: "codex", event: "asked" }],
    ["agent_cli", { peer: "codex", command: "status", refused: false }], ["tokens", { peer: "codex", n: 3 }],
    ["usage", { peer: "local", source: "omniroute", id: "u1", inputTokens: 3 }],
  ] as const) {
    const projected = row(kind, { ...fields, turn: "local#abc.1", pii: true });
    expect(projected, kind).toMatchObject({ kind, pii: true });
    expect(projected, kind).not.toHaveProperty("turnId");
    // A private question can have no task, so only the private mark is there to say so.
    expect(row(kind, { ...fields, turn: "local#abc.1", private: true }), kind).not.toHaveProperty("turnId");
    // A damaged turn is unparsed on these rows as on a public one, never a quiet pass.
    for (const mark of [{}, { pii: true }, { private: true }]) expect(row(kind, { ...fields, turn: 7, ...mark }), kind).toBeUndefined();
  }
  expect(row("usage", { peer: "local", source: "omniroute", id: "u1", inputTokens: 3, turn: "local#abc.1", pii: true })?.usage).toEqual({ inputTokens: 3 });
  const ofTask = row("usage", { peer: "local", source: "omniroute", id: "u1", inputTokens: 3, task: 7, turn: "local#abc.1", pii: true });
  expect(ofTask).toMatchObject({ taskId: 7, pii: true });
  expect(ofTask).not.toHaveProperty("turnId");
});

test("a Kimi wire row inside a turn projects turnId on its tokens and usage events", () => {
  const events: any[] = [];
  const writer = new KimiEventWriter({ append: event => { events.push(event); return true; }, read: () => events });
  writer.write("kimi", { id: "r1", at: 1, model: "m", inputOther: 1, inputCacheRead: 0, inputCacheCreation: 0, output: 1 } as never, 2, { attribution: { attribution: "unattributed" }, turn: "kimi#abc.1" });
  expect(events.map(event => event.turn)).toEqual(["kimi#abc.1", "kimi#abc.1"]);
  const partial = [events[0]!];
  const reseeded = new KimiEventWriter({ append: event => { partial.push(event); return true; }, read: () => partial }, partial);
  reseeded.write("kimi", { id: "r1", at: 1, model: "m", inputOther: 1, inputCacheRead: 0, inputCacheCreation: 0, output: 1 } as never, 2, { attribution: { attribution: "unattributed" } });
  expect(partial).toHaveLength(2);
  expect(partial[1]).toMatchObject({ type: "usage", turn: "kimi#abc.1" });
});
