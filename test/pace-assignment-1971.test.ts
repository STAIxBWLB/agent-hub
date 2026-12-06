import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assign, parseRouting } from "../src/hub/routing.ts";
import { Budget, DEFAULT_BUDGET } from "../src/hub/budget.ts";
import { accountPace, typicalTaskMs } from "../src/hub/pace.ts";
const windowPace = (w: Parameters<typeof accountPace>[0][number], now: number) => accountPace([w], now).pace;
const exhaustsInMs = (w: Parameters<typeof accountPace>[0][number], now: number) => accountPace([w], now).exhaustsInMs;
import type { PeerState } from "../src/hub/envelope.ts";

type Options = NonNullable<Parameters<typeof assign>[3]>;
const instances = { "codex-a": { kind: "codex" }, "codex-b": { kind: "codex" }, "kimi-a": { kind: "kimi" } };
const work = { class: "implement" as const, signals: [] };
const routing = (peers = ["codex", "kimi"]) => parseRouting(`[local]\nfixed_model="fixture"\n[classes.implement]\npeers=${JSON.stringify(peers)}\n`);
const roles = Object.fromEntries(Object.keys(instances).map(peer => [peer, ["implementer"]]));
const isolation = Object.fromEntries(Object.keys(instances).map(peer => [peer, true]));
const choose = (states: Record<string, PeerState>, opts: Options = {}, peers?: string[]) => assign(work, states, routing(peers), { instances, roles, ownerIsolation: isolation, ...opts } as Options);
const idle = { "codex-a": "idle", "codex-b": "idle", kimi: "idle" } as const;

test("AC1 two same-kind peers at pace 1.3 and 0.4: the task goes to the 0.4 peer; at equal pace today's order holds", () => {
  const hot = { "codex-a": { pace: 1.3 }, "codex-b": { pace: 0.4 } };
  const a = choose(idle, { pacing: hot });
  expect(a.owner).toBe("codex-b");
  expect(a.pace).toEqual({ pace: 0.4, reason: "lowest of 2 same-kind peers" });
  expect(choose(idle, { pacing: { "codex-a": { pace: 0.7 }, "codex-b": { pace: 0.7 } } }).owner).toBe("codex-a"); // equal pace: declared order
  expect(choose(idle, {}).owner).toBe("codex-a"); // no pacing at all
});

test("pace never reorders across kinds or ahead of idle and workload", () => {
  // kimi is the class's second kind: a lower pace there never beats the first rank.
  expect(choose(idle, { pacing: { "codex-a": { pace: 2 }, "codex-b": { pace: 2 }, "kimi-a": { pace: 0.1 } } }, ["codex", "kimi"]).owner).toBe("codex-a");
  // a busy peer with the lowest pace still loses to an idle one
  expect(choose({ ...idle, "codex-b": "busy" }, { pacing: { "codex-a": { pace: 1.9 }, "codex-b": { pace: 0.1 } } }).owner).toBe("codex-a");
  // workload decides before pace
  expect(choose(idle, { wip: { "codex-b": 1 }, pacing: { "codex-a": { pace: 1.9 }, "codex-b": { pace: 0.1 } } }).owner).toBe("codex-a");
});

test("AC2 an unknown pace on any sibling leaves today's order unchanged, and a peer about to run out is deprioritized, not excluded", () => {
  const unknown = choose(idle, { pacing: { "codex-a": { pace: 1.3 }, "codex-b": {} } });
  expect(unknown.owner).toBe("codex-a");
  expect(unknown.pace?.reason).toContain("unknown");
  const early = choose(idle, { pacing: { "codex-a": { pace: 0.1, early: true }, "codex-b": { pace: 1.2 } } });
  expect(early.owner).toBe("codex-b");
  expect(early.pace?.reason).toContain("deprioritized for early exhaustion: codex-a");
  // deprioritized is not excluded: the only eligible peer still takes the task
  expect(choose({ "codex-a": "idle", kimi: "idle" }, { pacing: { "codex-a": { pace: 3, early: true } } }).owner).toBe("codex-a");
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
  // 60% used after 1 of 5 hours: out in 40 minutes, well before the 4 h that remain
  expect(exhaustsInMs(at(4, 0.6), now)! / 60_000).toBeCloseTo(40, 3);
  expect(exhaustsInMs(at(2.5, 0.2), now)).toBeUndefined(); // lasts past the reset
  expect(accountPace([at(4, 0.13), { id: "week", used: 0.9, resetsAt: now + 6 * 24 * h }], now).pace).toBeGreaterThan(1); // the hot week decides
  expect(typicalTaskMs("implement")).toBeGreaterThan(typicalTaskMs("summarize"));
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

test("pace only reorders peers at one preference rank: [codex-a, kimi, codex-b] with a lower pace on codex-b keeps codex-a first", () => {
  const a = choose(idle, { pacing: { "codex-a": { pace: 1.5 }, "codex-b": { pace: 0.2 } } }, ["codex-a", "kimi", "codex-b"]);
  expect(a.owner).toBe("codex-a");
  // adjacent same-rank peers are still reordered by pace
  expect(choose(idle, { pacing: { "codex-a": { pace: 1.5 }, "codex-b": { pace: 0.2 } } }, ["codex-a", "codex-b", "kimi"]).owner).toBe("codex-b");
});

test("AC3 the assignment carries pace and reason when the configured first sibling already has the lowest pace", () => {
  const a = choose(idle, { pacing: { "codex-a": { pace: 0.4 }, "codex-b": { pace: 1.3 } } });
  expect(a.owner).toBe("codex-a");
  expect(a.pace).toEqual({ pace: 0.4, reason: "lowest of 2 same-kind peers" });
});
