import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assign, parseRouting } from "../src/hub/routing.ts";
import { Budget, DEFAULT_BUDGET } from "../src/hub/budget.ts";
import { accountPace } from "../src/hub/pace.ts";
const windowPace = (w: Parameters<typeof accountPace>[0][number], now: number) => accountPace([w], now).pace;
import type { PeerState } from "../src/hub/envelope.ts";

type Options = NonNullable<Parameters<typeof assign>[3]>;
const instances = { "codex-a": { kind: "codex" }, "codex-b": { kind: "codex" }, "kimi-a": { kind: "kimi" } };
const work = { class: "implement" as const, signals: [] };
const routing = (peers = ["codex", "kimi"]) => parseRouting(`[local]\nfixed_model="fixture"\n[classes.implement]\npeers=${JSON.stringify(peers)}\n`);
const roles = Object.fromEntries(Object.keys(instances).map(peer => [peer, ["implementer"]]));
const isolation = Object.fromEntries(Object.keys(instances).map(peer => [peer, true]));
const choose = (states: Record<string, PeerState>, opts: Options = {}, peers?: string[]) => assign(work, states, routing(peers), { instances, roles, ownerIsolation: isolation, ...opts } as Options);
const idle = { "codex-a": "idle", "codex-b": "idle", kimi: "idle" } as const;

const hotFirst = { "codex-a": { pace: 1.3 }, "codex-b": { pace: 0.4 } };

test("rule 1: pace breaks a tie between adjacent same-kind peers of one rank, and equal pace or no pacing keeps today's order", () => {
  const a = choose(idle, { pacing: hotFirst });
  expect(a.owner).toBe("codex-b");
  expect(a.pace).toEqual({ paces: { "codex-a": 1.3, "codex-b": 0.4 }, reason: "lowest pace of 2 tied same-kind peers" });
  expect(choose(idle, { pacing: { "codex-a": { pace: 0.7 }, "codex-b": { pace: 0.7 } } }).owner).toBe("codex-a");
  expect(choose(idle, {}).owner).toBe("codex-a");
});

test("rule 1: pace never crosses a rank: [codex-a, kimi, codex-b] with a lower pace on codex-b keeps codex-a first", () => {
  const pacing = { "codex-a": { pace: 1.5 }, "codex-b": { pace: 0.2 } };
  const a = choose(idle, { pacing }, ["codex-a", "kimi", "codex-b"]);
  expect(a.owner).toBe("codex-a");
  expect(a.pace).toBeUndefined();
  expect(choose(idle, { pacing }, ["codex", "kimi"]).owner).toBe("codex-b"); // one configured entry (the kind) expands to both: the same rank
  expect(choose(idle, { pacing }, ["codex-a", "codex-b", "kimi"]).owner).toBe("codex-a"); // two configured entries are two ranks, even when adjacent
  // another kind's lower pace never beats the first rank
  expect(choose(idle, { pacing: { "codex-a": { pace: 2 }, "codex-b": { pace: 2 }, "kimi-a": { pace: 0.1 } } }, ["codex", "kimi"]).owner).toBe("codex-a");
});

test("rule 1: a peer of another configured rank that was filtered out still separates its neighbours", () => {
  const pacing = { "codex-a": { pace: 1.5 }, "codex-b": { pace: 0.2 } };
  const states = { "codex-a": "idle", "codex-b": "idle", kimi: "offline" } as const;
  const a = choose(states, { pacing }, ["codex-a", "kimi", "codex-b"]);
  expect(a.owner).toBe("codex-a");
  expect(a.pace).toBeUndefined();
});

test("rule 1: idle, workload, quota order and demotion all decide before pace", () => {
  const pacing = { "codex-a": { pace: 1.9 }, "codex-b": { pace: 0.1 } };
  expect(choose({ ...idle, "codex-b": "busy" }, { pacing }).owner).toBe("codex-a");
  expect(choose(idle, { wip: { "codex-b": 1 }, pacing }).owner).toBe("codex-a");
  expect(choose(idle, { demoted: { "codex-b": 1 }, pacing }).owner).toBe("codex-a"); // a demoted peer never moves ahead
  const h = 3_600_000;
  // quota first: codex-b drains faster, so it leads; pace (lower on codex-a) does not undo it
  const quota = { "codex-a": { headroom: 0.2, resetsAt: 5 * h }, "codex-b": { headroom: 0.9, resetsAt: h } };
  expect(choose(idle, { quota, now: 0, pacing: { "codex-a": { pace: 0.1 }, "codex-b": { pace: 1.9 } } }).owner).toBe("codex-b");
});

test("rule 2: pace applies only when every sibling in the tie group has one; one unknown leaves the order as without pace", () => {
  const unknown = choose(idle, { pacing: { "codex-a": { pace: 1.3 }, "codex-b": {} } });
  expect(unknown.owner).toBe("codex-a");
  expect(unknown.pace).toBeUndefined();
  expect(choose(idle, { pacing: { "codex-a": { pace: 1.3 } } }).owner).toBe("codex-a");
  expect(choose({ "codex-a": "idle", kimi: "idle" }, { pacing: { "codex-a": { pace: 3 } } }).owner).toBe("codex-a");
});

test("rule 3: the assignment records pace and reason only when pace decided the owner", () => {
  const first = choose(idle, { pacing: { "codex-a": { pace: 0.4 }, "codex-b": { pace: 1.3 } } }); // the configured first already has the lowest pace
  expect(first.owner).toBe("codex-a");
  expect(first.pace).toBeUndefined();
  expect(choose(idle, { pacing: hotFirst }).pace).toBeDefined();
  expect(choose(idle, { wip: { "codex-b": 1 }, pacing: hotFirst }).pace).toBeUndefined(); // workload decided
  expect(choose(idle, {}).pace).toBeUndefined();
});

test("rule 4: pacing does not nominate a reviewer or produce a reviewer trace", () => {
  const both = { ...roles, "codex-a": ["implementer", "reviewer"], "codex-b": ["implementer", "reviewer"], "kimi-a": ["implementer", "reviewer"] };
  const run = (opts: Options) => assign(work, idle, routing(["kimi"]), { instances, roles: both, ownerIsolation: isolation, ...opts } as Options);
  for (const options of [{ pacing: hotFirst }, {}]) {
    const result = run(options);
    expect(result.reviewer).toBeUndefined();
    expect(result.trace.some(line => line.includes("reviewer"))).toBe(false);
  }
});

test("pace arithmetic: used over elapsed share of the window, unknown when the window is too young or unbounded", () => {
  const now = 1_000_000_000_000, h = 3_600_000;
  const at = (hoursLeft: number, used: number, extra = {}) => ({ id: "5h", used, resetsAt: now + hoursLeft * h, ...extra });
  expect(windowPace(at(2.5, 0.5), now)).toBeCloseTo(1, 5);
  expect(windowPace(at(4, 0.13), now)).toBeCloseTo(0.65, 5); // one of five hours elapsed
  expect(windowPace(at(4.9, 0.01), now)).toBeUndefined(); // 2% elapsed: too young
  expect(windowPace({ id: "5h", used: 0.5 }, now)).toBeUndefined(); // no reset
  expect(windowPace({ id: "tokens", used: 0.5, resetsAt: now + h }, now)).toBeUndefined(); // no window length
  expect(windowPace({ id: "tokens", used: 0.5, resetsAt: now + h, windowMins: 120 }, now)).toBeCloseTo(1, 5);
  expect(windowPace(at(1, 1.5), now)).toBeUndefined();
  expect(accountPace([at(4, 0.13), { id: "week", used: 0.9, resetsAt: now + 6 * 24 * h }], now).pace).toBeGreaterThan(1); // the hot week decides
});

test("pace is taken at the time the reading was measured, not at assignment time", () => {
  const dir = mkdtempSync(join(tmpdir(), "agenthub-pace-at-"));
  try {
    const clock = { now: 1_800_000_000_000 }, h = 3_600_000, min = 60_000;
    const budget = new Budget(join(dir, "hub.db"), { ...DEFAULT_BUDGET, gate: 0.99 }, {
      pause: () => {}, resume: () => {}, requestCheckpoint: async () => undefined, platformContext: async () => undefined,
      canHandOff: () => false, attached: () => false, handoff: async () => [], resumed: () => {}, notify: () => {},
    }, () => clock.now);
    // 10 minutes into a 5 h window: below the 5% floor when measured
    budget.report("codex-a", [{ id: "5h", used: 0.1, resetsAt: clock.now + 5 * h - 10 * min, source: "native" }]);
    expect(budget.pace()["codex-a"]).toBeUndefined();
    clock.now += 10 * min; // read 20 minutes in: assignment-time elapsed would be past the floor, the measurement was not
    expect(budget.pace()["codex-a"]?.pace).toBeUndefined();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("AC3 Budget.pace carries pace from gating readings only, and a count-only reading adds none", () => {
  const dir = mkdtempSync(join(tmpdir(), "agenthub-pace-"));
  try {
    const clock = { now: 1_800_000_000_000 }, h = 3_600_000;
    const budget = new Budget(join(dir, "hub.db"), { ...DEFAULT_BUDGET, gate: 0.99 }, {
      pause: () => {}, resume: () => {}, requestCheckpoint: async () => undefined, platformContext: async () => undefined,
      canHandOff: () => false, attached: () => false, handoff: async () => [], resumed: () => {}, notify: () => {},
    }, () => clock.now);
    budget.report("codex-a", [{ id: "5h", used: 0.5, resetsAt: clock.now + 2.5 * h, source: "native" }]);
    budget.report("codex-b", [{ id: "tokens", used: 0.5, resetsAt: clock.now + 2.5 * h, source: "count" }]);
    const rows = budget.pace();
    expect(rows["codex-a"]?.pace).toBeCloseTo(1, 5);
    expect(rows["codex-b"]?.pace).toBeUndefined(); // a count window has no length
    expect(JSON.stringify(rows)).not.toMatch(/[\\/@]/); // numbers only: no home path, no email
    clock.now += 6 * h;
    expect(budget.pace()["codex-a"]).toBeUndefined(); // a stale reading says nothing
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
