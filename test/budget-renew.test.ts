import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReviewerPrintPeer } from "../src/adapters/reviewer-print.ts";
import { HUB, newEnvelope } from "../src/hub/envelope.ts";
import { renderBudget } from "../src/cli/output.ts";
import { Budget, DEFAULT_BUDGET, type BudgetHooks, type BudgetLedgerEntry } from "../src/hub/budget.ts";

import { UsageRollup } from "../src/hub/usage-rollup.ts";

import { stampQuotaBoundary } from "../src/hub/quota-origin.ts";

import { earlyBudgetWarning, projectExhaustion } from "../src/hub/budget-projection.ts";
import { consoleNeeds, attentionCommand } from "../src/cli/attention.ts";
import { needs } from "../src/ui/needs.ts";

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
    budget.report("codex", f.sample(1), false, f.clock.now, undefined, { processStartedAt: f.clock.now, processStamp: stampQuotaBoundary() });
    await turn();
    expect(f.transitions).toEqual(["checkpoint", "pause"]);
    expect(f.ledger.map(event => event.type)).toEqual(["budget_renew", "budget_pause"]);
  } finally { budget.close(); f.clean(); }
});

test("#1806 a stalled handoff times out without saving a renewal or taking its later move notice", async () => {
  const held = Promise.withResolvers<{ id: number; title: string; to: string; role: "owner" }[]>();
  const f = fixture({ canHandOff: () => true, handoff: () => held.promise, renewHandoffWaitMs: 10 });
  const budget = f.open();
  try {
    budget.report("codex", f.sample(1), true);
    await turn();
    await expect(budget.renew("codex", "reset")).rejects.toThrow("renewal was not saved; a task handoff may still be running");
    expect(budget.record("codex")?.handedOff).toBe(false);
    expect(f.ledger.map(event => event.type)).toEqual(["budget_pause"]);
    expect(f.transitions).toEqual(["pause"]);

    held.resolve([{ id: 71, title: "private fixture title", to: "other", role: "owner" }]);
    await turn();
    expect(await budget.renew("codex", "reset")).toEqual({ account: "codex", moved: [{ id: 71, to: "other", role: "owner" }] });
    expect(f.transitions).toEqual(["pause", "notice", "resume"]);
    expect(f.ledger.map(event => event.type)).toEqual(["budget_pause", "budget_renew", "budget_resume"]);
  } finally { budget.close(); f.clean(); }
});

test("#1806 spawn issuance, equal timestamps and rollback cannot cross a saved renewal boundary", async () => {
  const f = fixture({ allowSwitchedReading: (_peer, _at, origin) => !!origin?.processStamp });
  let budget = f.open();
  try {
    const issuedBeforeSave = stampQuotaBoundary();
    await budget.renew("codex", "switched");
    const savedAt = f.clock.now;
    f.clock.now++;
    // A callback observed after the commit cannot turn an earlier spawn issuance into a new process.
    budget.report("codex", f.sample(1), false, f.clock.now, undefined,
      { processStartedAt: f.clock.now, processStamp: issuedBeforeSave });
    budget.report("codex", f.sample(1), false, f.clock.now, undefined,
      { processStartedAt: savedAt, processStamp: stampQuotaBoundary() });
    budget.close(); budget = f.open();
    // The saved boundary still wins if the wall clock went back during the next launch.
    budget.report("codex", f.sample(1), false, f.clock.now, undefined,
      { processStartedAt: savedAt - 1, processStamp: stampQuotaBoundary() });
    await turn();
    expect(budget.headroom()).toEqual({});
    expect(f.transitions).toEqual([]);
    budget.report("codex", f.sample(1), false, f.clock.now, undefined,
      { processStartedAt: f.clock.now, processStamp: stampQuotaBoundary() });
    await turn();
    expect(f.transitions).toEqual(["checkpoint", "pause"]);
  } finally { budget.close(); f.clean(); }
});

test("#1806 forecast discards every bucket before the latest renewal and warns at the inclusive horizon", () => {
  const hour = 60 * 60_000, now = 5 * hour, resetsAt = now + 2 * hour;
  const input = { used: 0.9, windowStart: hour, resetsAt, now, lookbackMs: 5 * hour,
    points: [{ at: hour, tokens: 80 }, { at: 2 * hour, tokens: 20 }, { at: 4 * hour, tokens: 400 }] };
  expect(projectExhaustion({ ...input, renewedAt: 3 * hour })).toEqual({ state: "unknown", cause: "unknown_usage" });
  expect(earlyBudgetWarning({ state: "projected", at: now + hour, basis: "lookback" }, resetsAt, now)).toBe(now + hour);
  expect(earlyBudgetWarning({ state: "projected", at: now + hour + 1, basis: "lookback" }, resetsAt, now)).toBeUndefined();
  expect(earlyBudgetWarning({ state: "projected", at: now + hour, basis: "lookback" }, now + hour, now)).toBeUndefined();
  expect(earlyBudgetWarning({ state: "unknown", cause: "no_burn" }, resetsAt, now)).toBeUndefined();
});

test("#1806 the shared Attention result deduplicates window warnings and offers both renewal modes", () => {
  const now = 1_800_000_000_000;
  const budget = { codex: { warnings: [{ window: "5h", at: now + 1000 }, { window: "5h", at: now + 2000 }] } };
  const dashboard = needs({ budget }, now);
  const terminal = consoleNeeds({ budget, approvals: [], permissionDefaults: [], peers: {} }, now);
  expect(terminal).toEqual(dashboard);
  expect(terminal.items).toHaveLength(1);
  expect(attentionCommand(terminal.items[0]!)).toBe("ahub budget");
});

test("#1806 the Claude tee keeps only quota fields and opaque launch/session ids", () => {
  const dir = mkdtempSync(join(tmpdir(), "ahub-renew-tee-"));
  const input = JSON.stringify({ session_id: "00000000-0000-4000-8000-000000001806",
    rate_limits: { accountId: "PRIVATE_ID_TEST", five_hour: { used_percentage: 30, resets_at: "1900000000", credential: "PRIVATE_TOKEN_TEST" } },
    home: "PRIVATE_HOME_TEST" });
  try {
    const run = Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/cli/statusline-tee.ts")], {
      cwd: dir, env: { HOME: dir, AGENTHUB_STATE_DIR: dir, AGENTHUB_LAUNCH_ID: "00000000-0000-4000-8000-000000001807" },
      stdin: Buffer.from(input), timeout: 5000,
    });
    expect(run.exitCode).toBe(0);
    const raw = readFileSync(join(dir, "claude-usage.json"), "utf8");
    expect(raw).not.toContain("PRIVATE_");
    expect(JSON.parse(raw)).toMatchObject({ sessionId: "00000000-0000-4000-8000-000000001806",
      launchId: "00000000-0000-4000-8000-000000001807", rate_limits: { five_hour: { used_percentage: 30, resets_at: 1_900_000_000 } } });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("#1806 the forecast never attributes old provider spend to post-renewal tokens", () => {
  const minute = 60_000, hour = 60 * minute, now = 96 * hour;
  const renewedAt = now - 30 * minute;
  const input = { windowStart: 0, resetsAt: now + 72 * hour, now, lookbackMs: 24 * hour, renewedAt,
    points: [25, 15, 5].map(before => ({ at: now - before * minute, tokens: 2000 })) };
  for (const used of [0.02, 0.4, 0.8]) {
    expect(projectExhaustion({ ...input, used })).toEqual({ state: "unknown", cause: "unknown_usage" });
    expect(projectExhaustion({ ...input, used, baseline: { at: renewedAt, used } })).toEqual({ state: "unknown", cause: "unknown_usage" });
  }
  expect(projectExhaustion({ ...input, used: 0.8, baseline: { at: renewedAt, used: 0.78 } })).toEqual({ state: "unknown", cause: "unknown_usage" });
  const rise = projectExhaustion({ ...input, used: 0.8, baseline: { at: renewedAt, used: 0.6 } });
  expect(rise.state).toBe("projected");
  expect(earlyBudgetWarning(rise, input.resetsAt, now)).toBeDefined();
  expect(projectExhaustion({ ...input, used: 0.8, baseline: { at: renewedAt, used: 0.6 },
    points: [{ at: renewedAt - minute, tokens: 2000 }, ...input.points],
  })).toEqual({ state: "unknown", cause: "unknown_usage" });
  expect(projectExhaustion({ ...input, used: 0.8, windowStart: renewedAt })).toEqual(
    projectExhaustion({ ...input, used: 0.8, windowStart: renewedAt, renewedAt: undefined }),
  );
});

test("#1806 rounded hard-refusal starts are dropped only when the whole second predates renewal", async () => {
  for (const [offset, latest, accepted] of [[-1000, -1, false], [0, 999, true], [1000, 1999, true], [undefined, undefined, true]] as const) {
    const f = fixture(), budget = f.open();
    try {
      const second = f.clock.now;
      f.clock.now = second + 500;
      await budget.renew("codex", "switched");
      f.clock.now++;
      budget.report("codex", f.sample(1), true, f.clock.now, undefined,
        offset === undefined ? undefined : { turnStartedAt: second + offset, turnStartedAtLatest: second + latest! });
      expect(!!budget.record("codex")).toBe(accepted);
    } finally { budget.close(); f.clean(); }
  }
});

test("#1806 manual readings never establish the provider forecast baseline after restart or reset", async () => {
  const f = fixture(); let budget = f.open();
  try {
    budget.report("codex", f.sample(0.2));
    f.clock.now++;
    await budget.renew("codex", "reset");
    f.clock.now++;
    const window = f.sample(0.4)[0]!;
    budget.report("codex", [{ ...window, kind: "manual" }]);
    expect(budget.forecastBaseline("codex", window)).toBeUndefined();
    budget.report("codex", [window]);
    expect(budget.forecastBaseline("codex", window)).toMatchObject({ at: f.clock.now, used: 0.4 });
    budget.close(); budget = f.open();
    expect(budget.forecastBaseline("codex", window)).toBeUndefined();
    f.clock.now++;
    budget.report("codex", f.sample(0.8));
    expect(budget.forecastBaseline("codex", window)).toMatchObject({ at: f.clock.now, used: 0.8 });
    f.clock.now++;
    const reset = f.sample(0.3, 3000)[0]!;
    budget.report("codex", [reset]);
    expect(budget.forecastBaseline("codex", window)).toBeUndefined();
    expect(budget.forecastBaseline("codex", reset)).toMatchObject({ at: f.clock.now, used: 0.3 });
  } finally { budget.close(); f.clean(); }
});

test("#1806 a manual reading does not admit an old provider observation", async () => {
  for (const mode of ["reset", "switched"] as const) {
    const f = fixture({ allowSwitchedReading: () => false }), budget = f.open();
    try {
      const old = f.clock.now;
      budget.report("codex", f.sample(0.4));
      f.clock.now++;
      await budget.renew("codex", mode);
      budget.report("codex", f.sample(0.4).map(window => ({ ...window, kind: "manual" })));
      budget.report("codex", f.sample(1), false, mode === "reset" ? old : f.clock.now);
      expect(budget.record("codex")).toBeUndefined();
      expect(budget.forecastBaseline("codex", f.sample(1)[0]!)).toBeUndefined();
    } finally { budget.close(); f.clean(); }
  }
});

test("#1806 reviewer fallback carries the attempt start across renewal", async () => {
  for (const renewDuringAttempt of [true, false]) {
    const f = fixture(), budget = f.open();
    f.clock.now = Date.now() - 1000;
    const cwd = mkdtempSync(join(tmpdir(), "ahub-renew-review-"));
    let reportedStart: number | undefined;
    const peer = new ReviewerPrintPeer("fixture-review", {
      cwd, mcpConfig: "{}", systemPrompt: "role", watchdogMs: 5000,
      backend: {
        id: "fixture",
        async prepare(ctx) {
          if (ctx.task !== undefined && renewDuringAttempt) {
            f.clock.now = Date.now() + 1000;
            await budget.renew("codex", "switched");
          }
          return {
            command: [process.execPath, join(import.meta.dir, "fakes/fake-reviewer-print.ts"), join(cwd, "calls.jsonl")],
            args: ["--fresh", ctx.sessionId, "--mcp", ctx.mcpConfig],
            isolation: { backend: "fixture", version: "test", binary: process.execPath, profile: "fixture-profile",
              readOnly: true, strictMcp: true, ephemeral: true, evidence: ["fixture"] },
          };
        },
        failure: () => "quota",
      },
      verdictSince: () => false,
      onUnavailable(failure, _current, turnStartedAt) {
        if (failure.cause !== "quota") return;
        expect(peer.quotaLaunchInFlight()).toBe(true);
        reportedStart = turnStartedAt;
        budget.report("codex", f.sample(1), true, f.clock.now, undefined, { turnStartedAt });
      },
    });
    try {
      if (!renewDuringAttempt) await budget.renew("codex", "switched");
      await peer.start();
      expect(peer.quotaLaunchInFlight()).toBe(false);
      await peer.deliver([newEnvelope(HUB, "Review fixture", {
        kind: "review", to: ["fixture-review"], refs: { task: "21", commit: "a".repeat(40), reviewRevision: "7" },
      })], "quota");
      for (let i = 0; i < 200 && reportedStart === undefined; i++) await Bun.sleep(5);
      expect(reportedStart).toBeNumber();
      expect(!!budget.record("codex")).toBe(!renewDuringAttempt);
    } finally { await peer.stop(); budget.close(); f.clean(); rmSync(cwd, { recursive: true, force: true }); }
  }
});

test("#1806 budget guidance renders separate runnable commands only for renewable peers", () => {
  const rendered = renderBudget({ budget: {
    codex: { renewable: true, paused: { reason: "quota" } },
    exempt: { renewable: false, paused: { reason: "fixture" } },
  } }, 120).map(row => row.map(part => part.text).join(""));
  expect(rendered.filter(line => line.includes("ahub budget renew"))).toEqual([
    expect.stringContaining("ahub budget renew codex --reset"),
    expect.stringContaining("ahub budget renew codex --switched"),
  ]);
});
