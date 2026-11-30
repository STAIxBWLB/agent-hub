import { expect, test } from "bun:test";
import { assessVersion, COMPAT } from "../src/adapters/compat.ts";
import { driftedAgents } from "../src/hub/agent-drift.ts";

// #1808 AC3 (gate half): an `observe` entry never refuses and never queues a planner drift notice. No COMPAT entry uses the gate yet, so the test swaps one in and restores it.
function withObserve<T>(id: "kimi-tui", run: () => T): T {
  const original = COMPAT[id];
  Object.defineProperty(COMPAT, id, { value: { ...original, gate: "observe", verified: ["1.0.0"] }, configurable: true, enumerable: true, writable: true });
  try { return run(); } finally { Object.defineProperty(COMPAT, id, { value: original, configurable: true, enumerable: true, writable: true }); }
}

test("an observe entry is verified, observed or unknown-but-allowed, and never refused", () => {
  withObserve("kimi-tui", () => {
    expect(assessVersion("kimi-tui", "1.0.0", [])).toEqual({ ok: true, state: "verified", version: "1.0.0" });
    expect(assessVersion("kimi-tui", "9.9.9", [])).toMatchObject({ ok: true, state: "observed", version: "9.9.9" });
    expect(assessVersion("kimi-tui", undefined, [])).toMatchObject({ ok: true, state: "observed", version: "unknown" });
    expect(assessVersion("kimi-tui", "not a version", [])).toMatchObject({ ok: true, state: "observed" });
  });
  expect(assessVersion("kimi-tui", "9.9.9", [])).toMatchObject({ ok: false, state: "refused" });
});

test("an observed row is not drift: no planner notice is queued for it", () => {
  const verdict = withObserve("kimi-tui", () => assessVersion("kimi-tui", "9.9.9", []));
  expect(driftedAgents([{ id: "kimi-tui", executable: "/bin/kimi", verdict } as never])).toEqual([]);
  const refused = assessVersion("kimi-tui", "9.9.9", []);
  expect(driftedAgents([{ id: "kimi-tui", executable: "/bin/kimi", verdict: refused } as never]).map(row => row.state)).toEqual(["refused"]);
});
