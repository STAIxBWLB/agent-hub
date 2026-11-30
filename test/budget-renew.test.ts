import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Budget, DEFAULT_BUDGET, type BudgetHooks, type BudgetLedgerEntry } from "../src/hub/budget.ts";

import { UsageRollup } from "../src/hub/usage-rollup.ts";

const turn = () => new Promise<void>(resolve => setImmediate(resolve));

function fixture(add: Partial<BudgetHooks> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ahub-budget-renew-"));
  const file = join(dir, "hub.db");
  const clock = { now: 1_800_000_000_000 };
  const ledger: BudgetLedgerEntry[] = [], transitions: string[] = [];
  const hooks: BudgetHooks = {
    account: peer => peer === "codex-sibling" ? "codex" : peer,
    pause: () => transitions.push("pause"),
    resume: () => transitions.push("resume"),
    resumed: () => transitions.push("notice"),
    requestCheckpoint: async () => { transitions.push("checkpoint"); return undefined; },
    platformContext: async () => undefined,
    attached: () => true,
    canHandOff: () => false,
    handoff: async () => [],
    notify() {},
    ledger: event => ledger.push(event),
    ...add,
  };
  const open = () => new Budget(file, DEFAULT_BUDGET, hooks, () => clock.now);
  const sample = (used: number, offset = 0) => [{ id: "5h" as const, used, resetsAt: 1_900_000_000_000 + offset, source: "fixture" }];
  return { clock, ledger, transitions, open, sample, clean: () => rmSync(dir, { recursive: true, force: true }) };
}

test("#1806 reset keeps the gate active and orders the resume notice ahead of the resumed peer", async () => {
  const f = fixture(), budget = f.open();
  try {
    budget.report("codex", f.sample(1));
    await turn();
    expect(budget.record("codex")).toBeDefined();
    f.clock.now++;
    expect(await budget.renew("codex-sibling", "reset")).toEqual({ account: "codex", moved: [] });
    expect(f.transitions).toEqual(["checkpoint", "pause", "notice", "resume"]);
    expect(budget.headroom()).toEqual({});
    expect(budget.record("codex")).toBeUndefined();
    budget.report("codex-sibling", f.sample(1)); // repeated discarded value
    await turn();
    expect(budget.record("codex")).toBeUndefined();
    budget.report("codex", f.sample(1, 1000));
    await turn();
    expect(budget.record("codex")).toBeDefined();
    expect(f.transitions.slice(-2)).toEqual(["checkpoint", "pause"]);
    expect(f.ledger.map(event => event.type)).toEqual(["budget_pause", "budget_renew", "budget_resume", "budget_pause"]);
  } finally { budget.close(); f.clean(); }
});

test("#1806 renewing cancels an older checkpoint evaluation and fences the earlier measurement", async () => {
  const checkpoint = Promise.withResolvers<string | undefined>();
  const f = fixture({ requestCheckpoint: () => checkpoint.promise }), budget = f.open();
  try {
    const measuredAt = f.clock.now;
    budget.report("codex", f.sample(1));
    f.clock.now++;
    await budget.renew("codex", "reset");
    checkpoint.resolve("old checkpoint");
    budget.report("codex", f.sample(1, 1000), false, measuredAt);
    await turn();
    expect(budget.record("codex")).toBeUndefined();
    expect(budget.headroom()).toEqual({});
    expect(f.ledger.map(event => event.type)).toEqual(["budget_renew"]);
  } finally { budget.close(); f.clean(); }
});

test("#1806 a switched marker survives restart and rejects prior process reads and older turn refusals", async () => {
  const f = fixture({ allowSwitchedReading: (_peer, at, origin) => origin?.processStartedAt !== undefined && origin.processStartedAt > at });
  let budget = f.open();
  try {
    const old = f.clock.now;
    budget.report("codex", f.sample(0.4));
    f.clock.now++;
    await budget.renew("codex", "switched");
    budget.close(); budget = f.open();
    f.clock.now++;
    budget.report("codex-sibling", f.sample(0.7), false, f.clock.now, undefined, { processStartedAt: old });
    budget.report("codex", f.sample(1), true, f.clock.now, undefined, { turnStartedAt: old });
    expect(budget.headroom()).toEqual({});
    expect(budget.record("codex")).toBeUndefined();
    budget.report("codex", f.sample(1), true, f.clock.now, undefined, { turnStartedAt: f.clock.now });
    expect(budget.record("codex")).toBeDefined();
    expect(f.ledger.map(event => event.type)).toEqual(["budget_renew", "budget_pause"]);
  } finally { budget.close(); f.clean(); }
});

test("#1806 the roll-up stores only bounded renewal metadata", () => {
  const dir = mkdtempSync(join(tmpdir(), "ahub-budget-renew-rollup-"));
  const log = join(dir, "events.jsonl");
  writeFileSync(log, JSON.stringify({ type: "budget_renew", at: "2026-11-30T00:00:00Z", peer: "codex", mode: "switched", by: "person",
    home: "/fixture/PRIVATE_HOME", credential: "PRIVATE_TOKEN", identity: "PRIVATE_IDENTITY" }) + "\n");
  const rollup = new UsageRollup(join(dir, "hub.db"), log);
  try {
    rollup.catchUp();
    expect(rollup.limits().history).toEqual([{ type: "budget_renew", at: "2026-11-30T00:00:00Z", peer: "codex", window: "unknown",
      detail: { mode: "switched", by: "person" } }]);
  } finally { rollup.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("#1806 a proven later process supplies the new baseline and can repause at the gate", async () => {
  const f = fixture({ allowSwitchedReading: (_peer, at, origin) => origin?.processStartedAt !== undefined && origin.processStartedAt > at });
  const budget = f.open();
  try {
    budget.report("codex", f.sample(0.8));
    f.clock.now++;
    await budget.renew("codex", "switched");
    const renewalTime = f.clock.now;
    f.clock.now++;
    budget.report("codex", f.sample(1), false, f.clock.now, undefined, { processStartedAt: renewalTime });
    budget.report("codex", f.sample(1), false, f.clock.now); // a changed reading without process proof
    await turn();
    expect(budget.headroom()).toEqual({});
    expect(f.transitions).toEqual([]);
    budget.report("codex", f.sample(1), false, f.clock.now, undefined, { processStartedAt: f.clock.now });
    await turn();
    expect(f.transitions).toEqual(["checkpoint", "pause"]);
    expect(f.ledger.map(event => event.type)).toEqual(["budget_renew", "budget_pause"]);
  } finally { budget.close(); f.clean(); }
});
