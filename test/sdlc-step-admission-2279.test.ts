import { expect, test } from "bun:test";
import { sdlcMessage } from "../src/hub/control/sdlc-messages.ts";
import type { ControlMessage, DaemonScope } from "../src/hub/control/scope.ts";

// #2279 item 3: the control-socket gate in front of a person step. `step` and `accept-departure` are admitted only from the configured
// conductor's own session, in a public turn and outside a PII context, and a `step` names one of the five tools it may run.
const REFUSED = "only the console user or the configured conductor may run this SDLC step; ask the person to run it in a terminal";

interface Seen { step?: { by: string; what: string }; tool?: { by: string; tool: string }; departure?: string; grants?: string[] }

function rig(options: { roles?: Record<string, string[]>; pii?: boolean; privateTurn?: boolean } = {}) {
  const seen: Seen = {};
  const scope = {
    config: { roles: options.roles ?? { claude: ["conductor"], kimi: ["implementer"] } },
    turns: new Map(options.privateTurn ? [["claude", { private: true }]] : []),
    contextPii: () => options.pii === true,
    operationalCurrent: () => () => {},
    taskOpsInFlight: 0,
    tasks: {
      conductorStep: async (by: string, what: string, _command: string, run: () => Promise<string>) => { seen.step = { by, what }; return run(); },
      // #2284: the handler asks the departure step's own grant beside the session before handing the receipt to Tasks. That question's arms are
      // pinned against a real instance in conductor-departure-2279.test.ts; here the fake records who was asked.
      planDepartureAllowed: (by: string) => { (seen.grants ??= []).push(by); return true; },
      acceptPlanDeparture: async (by: string) => { seen.departure = by; },
    },
    taskOp: async (by: string, tool: string) => { seen.tool = { by, tool }; return "recorded"; },
  } as unknown as DaemonScope;
  /** One control-socket message as `c` sent it; the daemon's reply is the assertion's subject. */
  const ask = (op: string, c: Record<string, unknown>, extra: Record<string, unknown> = {}) => new Promise<Record<string, unknown>>(resolve => {
    const caller = c as never;
    sdlcMessage(scope, { sock: { data: caller, readyState: 1 } as never, c: caller, msg: { op, ...extra }, reply: resolve } as ControlMessage);
  });
  return { seen, ask };
}

test("#2279 a step from a tools peer that is not the configured conductor is refused before any tool call", async () => {
  const r = rig();
  expect(await r.ask("step", { role: "tools", peer: "kimi" }, { tool: "hub_sdlc_record", args: { id: 7, receipt: {} } })).toEqual({ ok: false, error: REFUSED });
  expect(r.seen).toEqual({});
});

test("#2279 a step from an ordinary peer connection is refused, whatever it names", async () => {
  const r = rig();
  expect(await r.ask("step", { role: "peer", peer: "claude" }, { tool: "hub_sdlc_record", args: { id: 7, receipt: {} } })).toEqual({ ok: false, error: REFUSED });
  expect(r.seen).toEqual({});
});

test("#2279 a step from the conductor's tools-owner connection is refused: only the session itself carries the instruction", async () => {
  const r = rig();
  expect(await r.ask("step", { role: "tools", peer: "claude", toolsOwner: true }, { tool: "hub_sdlc_record", args: { id: 7, receipt: {} } })).toEqual({ ok: false, error: REFUSED });
  expect(r.seen).toEqual({});
});

test("#2279 a step in a PII context is refused", async () => {
  const r = rig({ pii: true });
  expect(await r.ask("step", { role: "tools", peer: "claude" }, { tool: "hub_sdlc_record", args: { id: 7, receipt: {} } })).toEqual({ ok: false, error: REFUSED });
  expect(r.seen).toEqual({});
});

test("#2279 a step in a private turn is refused", async () => {
  const r = rig({ privateTurn: true });
  expect(await r.ask("step", { role: "tools", peer: "claude" }, { tool: "hub_sdlc_record", args: { id: 7, receipt: {} } })).toEqual({ ok: false, error: REFUSED });
  expect(r.seen).toEqual({});
});

test("#2279 a step naming a tool outside the five is refused after admission, and runs nothing", async () => {
  const r = rig();
  expect(await r.ask("step", { role: "tools", peer: "claude" }, { tool: "hub_task_done", args: { id: 7 } })).toEqual({ ok: false, error: "unknown SDLC step" });
  expect(await r.ask("step", { role: "tools", peer: "claude" }, { tool: "hub_sdlc_record" })).toEqual({ ok: false, error: "unknown SDLC step" });
  expect(await r.ask("step", { role: "tools", peer: "claude" }, { tool: "hub_sdlc_record", args: [] })).toEqual({ ok: false, error: "unknown SDLC step" });
  // A name inherited from Object.prototype is not a step: the lookup reads the table's own keys only.
  for (const tool of ["toString", "constructor", "__proto__"]) expect(await r.ask("step", { role: "tools", peer: "claude" }, { tool, args: { id: 7 } })).toEqual({ ok: false, error: "unknown SDLC step" });
  expect(r.seen).toEqual({});
});

test("#2279 accept-departure is the same person step: an outsider, a tools owner and a PII context are refused", async () => {
  const args = { id: 7, head: "a".repeat(40), reason: "person asked" };
  for (const [c, options] of [[{ role: "tools", peer: "kimi" }, {}], [{ role: "tools", peer: "claude", toolsOwner: true }, {}], [{ role: "tools", peer: "claude" }, { pii: true }], [{ role: "tools", peer: "claude" }, { privateTurn: true }]] as const) {
    const r = rig(options);
    expect(await r.ask("accept-departure", c, args)).toEqual({ ok: false, error: REFUSED });
    expect(r.seen).toEqual({});
  }
});

test("#2279 the configured conductor's own session runs the step's tool, and console runs the departure acceptance", async () => {
  const r = rig();
  expect(await r.ask("step", { role: "tools", peer: "claude" }, { tool: "hub_sdlc_record", args: { id: 7, receipt: { repo: "owner/repo", issue: 7 } } })).toEqual({ ok: true, text: "recorded" });
  expect(r.seen).toEqual({ step: { by: "claude", what: "record lifecycle evidence as the person" }, tool: { by: "claude", tool: "hub_sdlc_record" } });
  const departure = { id: 7, head: "a".repeat(40), reason: "person asked" };
  expect(await r.ask("accept-departure", { role: "tools", peer: "claude" }, departure)).toEqual({ ok: true });
  expect(r.seen.departure).toBe("claude");
  expect(await r.ask("accept-departure", { role: "console" }, departure)).toEqual({ ok: true });
  expect(r.seen.departure).toBe("user");
  // The grant is asked for the step's own asker, so a roster drop or a private turn is answered for the peer that claims the step.
  expect(r.seen.grants).toEqual(["claude", "user"]);
});
