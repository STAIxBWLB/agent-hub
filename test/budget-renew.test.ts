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

function currentBaseline(budget: Budget, peer = "codex") {
  const window = budget.status()[peer]?.windows.find(reading => reading.kind === "native");
  return window && budget.forecastBaseline(peer, window);
}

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
  return { clock, ledger, transitions, open, sample, file, clean: () => rmSync(dir, { recursive: true, force: true }) };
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
    budget.report("codex", f.sample(1, 60 * 60_000));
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

test("#1806 forecast requires a provider baseline after the latest renewal and warns at the inclusive horizon", () => {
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

test("#1806 older windows use only the post-renewal provider rate", () => {
  const minute = 60_000, hour = 60 * minute, baselineAt = 96 * hour + 20 * minute;
  const input = { windowStart: 0, resetsAt: baselineAt + 72 * hour, lookbackMs: 24 * hour,
    renewedAt: baselineAt - minute, baseline: { at: baselineAt, used: 0.4 } };
  const hourStart = baselineAt - 20 * minute;
  for (const [span, used, remaining] of [[3.5, 0.55, 10.5], [10.5, 0.90, 2.1], [30.5, 0.97, 30.5 * 0.03 / 0.57]] as const) {
    const now = baselineAt + span * hour;
    const expected = { state: "projected", at: Math.round(now + remaining * hour), basis: "renewal" } as const;
    for (const points of [[], [{ at: hourStart, tokens: 5000 }], [{ at: hourStart + hour, tokens: 1_000_000 }]]) {
      expect(projectExhaustion({ ...input, now, used, points })).toEqual(expected);
    }
  }
  const now = baselineAt + 30 * minute;
  for (const used of [0.02, 0.4, 0.8]) {
    const unknown = projectExhaustion({ ...input, now, used, points: [], baseline: { at: baselineAt, used } });
    expect(unknown).toEqual({ state: "unknown", cause: "unknown_usage" });
    expect(earlyBudgetWarning(unknown, input.resetsAt, now)).toBeUndefined();
  }
  const inputAt = (elapsed: number, used = 0.45) => ({ ...input, now: baselineAt + elapsed, used, points: [] });
  expect(projectExhaustion(inputAt(minute))).toEqual({ state: "unknown", cause: "few_points" });
  expect(projectExhaustion(inputAt(15 * minute - 1))).toEqual({ state: "unknown", cause: "few_points" });
  expect(projectExhaustion(inputAt(15 * minute, 0.449999))).toEqual({ state: "unknown", cause: "unknown_usage" });
  expect(projectExhaustion(inputAt(15 * minute))).toEqual({ state: "projected", at: baselineAt + 3 * hour, basis: "renewal" });
  expect(projectExhaustion(inputAt(30 * minute))).toEqual({ state: "projected", at: baselineAt + 6 * hour, basis: "renewal" });
  expect(projectExhaustion({ ...inputAt(15 * minute), resetsAt: baselineAt + hour })).toEqual({ state: "unknown", cause: "reset_first" });
  expect(projectExhaustion({ ...inputAt(15 * minute), stale: true })).toEqual({ state: "unknown", cause: "unknown_usage" });
  expect(projectExhaustion({ ...inputAt(15 * minute), baseline: { at: input.renewedAt - 1, used: 0.4 } })).toEqual({ state: "unknown", cause: "unknown_usage" });
  const newWindow = { ...inputAt(30 * minute), windowStart: input.renewedAt,
    points: [{ at: baselineAt, tokens: 100 }, { at: baselineAt + minute, tokens: 200 }] };
  expect(projectExhaustion(newWindow)).toEqual(projectExhaustion({ ...newWindow, renewedAt: undefined }));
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
  const origin = { processStamp: stampQuotaBoundary() };
  try {
    budget.report("codex", f.sample(0.2));
    f.clock.now++;
    await budget.renew("codex", "reset");
    f.clock.now++;
    const window = f.sample(0.4)[0]!;
    budget.report("codex", [{ ...window, kind: "manual" }]);
    expect(currentBaseline(budget)).toBeUndefined();
    budget.report("codex", [window], false, f.clock.now, undefined, origin);
    expect(currentBaseline(budget)).toEqual({ at: f.clock.now, used: 0.4 });
    budget.close(); budget = f.open();
    expect(currentBaseline(budget)).toBeUndefined();
    f.clock.now++;
    budget.report("codex", f.sample(0.8), false, f.clock.now, undefined, origin);
    expect(currentBaseline(budget)).toEqual({ at: f.clock.now, used: 0.8 });
    f.clock.now++;
    budget.report("codex", f.sample(0.3, 60 * 60_000), false, f.clock.now, undefined, origin);
    expect(currentBaseline(budget)).toEqual({ at: f.clock.now, used: 0.3 });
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
      expect(currentBaseline(budget)).toBeUndefined();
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

test("#1806 repeats within reset jitter stay refused across restart and account siblings", async () => {
  const jitter = 15 * 60_000;
  for (const mode of ["reset", "switched"] as const) {
    for (const offset of [0, 1000, -1000, jitter, -jitter, jitter + 1, -jitter - 1, "before missing", "after missing"] as const) {
      const f = fixture({ allowSwitchedReading: () => true });
      let budget = f.open();
      try {
        const makeWindow = (resetsAt: number | undefined) => [{ id: "5h" as const, used: 1, source: "fixture", resetsAt }];
        const resetsAt = f.sample(1)[0]!.resetsAt;
        budget.report("codex", makeWindow(offset === "before missing" ? undefined : resetsAt), true);
        expect(budget.record("codex")).toBeDefined();
        f.clock.now++;
        await budget.renew("codex-sibling", mode);
        budget.close(); budget = f.open();
        f.clock.now++;
        const next = offset === "after missing" ? undefined : resetsAt + (typeof offset === "number" ? offset : 0);
        budget.report("codex-sibling", makeWindow(next));
        await turn();
        const differentWindow = typeof offset === "number" && Math.abs(offset) > jitter;
        expect(!!budget.record("codex")).toBe(differentWindow);
        if (!differentWindow) {
          budget.report("codex-sibling", makeWindow(next).map(window => ({ ...window, kind: "manual" })));
          await turn();
          expect(budget.record("codex")).toBeDefined();
        }
      } finally { budget.close(); f.clean(); }
    }
  }
});


test("#1806 forecast baseline survives jitter, gradual timing drift and rounding dips", async () => {
  const f = fixture(), budget = f.open();
  const origin = { processStamp: stampQuotaBoundary() };
  try {
    await budget.renew("codex", "reset");
    const first = f.sample(0.35)[0]!, time = ++f.clock.now;
    budget.report("codex", [first], false, f.clock.now, undefined, origin);
    expect(currentBaseline(budget)).toEqual({ at: time, used: 0.35 });
    for (const next of [
      f.sample(0.34)[0]!, f.sample(0.40, 1000)[0]!, f.sample(0.45, -60_000)[0]!, f.sample(0.44)[0]!,
      { ...first, used: 0.5, resetsAt: undefined },
      f.sample(0.55, 10 * 60_000)[0]!, f.sample(0.6, 20 * 60_000)[0]!,
      { ...first, used: 0.61, resetsAt: undefined },
    ]) {
      f.clock.now++;
      budget.report("codex", [next], false, f.clock.now, undefined, origin);
      expect(currentBaseline(budget)).toEqual({ at: time, used: 0.35 });
    }
    const moved = f.sample(0.55, 60 * 60_000)[0]!;
    f.clock.now++;
    budget.report("codex", [moved], false, f.clock.now, undefined, origin);
    expect(currentBaseline(budget)).toEqual({ at: f.clock.now, used: 0.55 });
    const nearFull = { ...moved, used: 0.9 }, emptied = { ...moved, used: 0.05 };
    f.clock.now++;
    budget.report("codex", [nearFull], false, f.clock.now, undefined, origin);
    f.clock.now++;
    budget.report("codex", [emptied], false, f.clock.now, undefined, origin);
    expect(currentBaseline(budget)).toEqual({ at: f.clock.now, used: 0.05 });
  } finally { budget.close(); f.clean(); }
});

test("#1806 older same-process samples cannot move or borrow a newer baseline", async () => {
  const f = fixture(), budget = f.open();
  const origin = { processStamp: stampQuotaBoundary() };
  try {
    await budget.renew("codex", "reset");
    const first = f.sample(0.4)[0]!, baselineAt = ++f.clock.now;
    budget.report("codex", [first], false, f.clock.now, undefined, origin);
    const lateAt = ++f.clock.now;
    const latest = f.sample(0.45)[0]!, latestAt = ++f.clock.now;
    budget.report("codex", [latest], false, latestAt, undefined, origin);
    const current = budget.status().codex!.windows[0]!;
    budget.report("codex", f.sample(0.9, 60 * 60_000), false, lateAt, undefined, origin);
    expect(currentBaseline(budget)).toBeUndefined();
    expect(budget.forecastBaseline("codex", current)).toEqual({ at: baselineAt, used: 0.4 });
  } finally { budget.close(); f.clean(); }
});

test("#1806 forecast retakes a materially earlier or expired reset time and a five-point dip", async () => {
  const minute = 60_000, f = fixture(), budget = f.open();
  const origin = { processStamp: stampQuotaBoundary() };
  try {
    await budget.renew("codex", "reset");
    const first = { ...f.sample(0.55)[0]!, resetsAt: f.clock.now + 30 * minute };
    budget.report("codex", [first], false, ++f.clock.now, undefined, origin);
    const dip = { ...first, used: 0.5 };
    budget.report("codex", [dip], false, ++f.clock.now, undefined, origin);
    expect(currentBaseline(budget)).toEqual({ at: f.clock.now, used: 0.5 });
    const earlier = { ...first, used: 0.6, resetsAt: first.resetsAt - 16 * minute };
    budget.report("codex", [earlier], false, ++f.clock.now, undefined, origin);
    expect(currentBaseline(budget)).toEqual({ at: f.clock.now, used: 0.6 });
    const unknownTime = { ...earlier, used: 0.63, resetsAt: undefined };
    f.clock.now = earlier.resetsAt + 15 * minute + 1;
    budget.report("codex", [unknownTime], false, f.clock.now, undefined, origin);
    expect(currentBaseline(budget)).toEqual({ at: f.clock.now, used: 0.63 });
  } finally { budget.close(); f.clean(); }
});

test("#1806 gradual drift that conceals a reset only delays the provider forecast", async () => {
  const minute = 60_000, hour = 60 * minute, f = fixture(), budget = f.open();
  const origin = { processStamp: stampQuotaBoundary() };
  try {
    await budget.renew("codex", "reset");
    const original = { ...f.sample(0.35)[0]!, resetsAt: f.clock.now + 7 * hour };
    const baselineAt = ++f.clock.now;
    budget.report("codex", [original], false, f.clock.now, undefined, origin);
    const realReset = baselineAt + hour;
    for (const [elapsed, used, drift] of [[1.25, 0.34, 10], [1.5, 0.4, 20], [2, 0.55, 30]] as const) {
      f.clock.now = baselineAt + elapsed * hour;
      const current = { ...original, used, resetsAt: original.resetsAt + drift * minute };
      budget.report("codex", [current], false, f.clock.now, undefined, origin);
    }
    const row = budget.status().codex!.windows[0]!, now = f.clock.now;
    const input = { used: row.used, windowStart: baselineAt - hour, resetsAt: row.resetsAt!, now,
      lookbackMs: hour, points: [], renewedAt: baselineAt - 1 };
    const retained = projectExhaustion({ ...input, baseline: budget.forecastBaseline("codex", row) });
    const knownReset = projectExhaustion({ ...input, baseline: { at: realReset, used: 0 } });
    expect(retained.state).toBe("projected");
    expect(knownReset.state).toBe("projected");
    if (retained.state === "projected" && knownReset.state === "projected") expect(retained.at).toBeGreaterThan(knownReset.at);
  } finally { budget.close(); f.clean(); }
});

test("#1806 forecast separates Claude sessions and launches and bounds its private history", async () => {
  const f = fixture(), budget = f.open();
  const uuid = (n: number) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
  const sample = (used: number, sessionId: unknown, launchId?: unknown) => {
    budget.report("claude", f.sample(used), false, ++f.clock.now, undefined, { forecastSession: { sessionId, launchId } });
    const read = budget.status().claude!.windows[0]!;
    if (typeof sessionId === "string" && sessionId.length > 0) expect(JSON.stringify(read)).not.toContain(sessionId);
    return budget.forecastBaseline("claude", read);
  };
  try {
    await budget.renew("claude", "reset");
    expect(sample(0.4, uuid(1))).toEqual({ at: f.clock.now, used: 0.4 });
    expect(sample(0.2, uuid(2))).toEqual({ at: f.clock.now, used: 0.2 });
    expect(sample(0.5, uuid(1))?.used).toBe(0.4);
    expect(sample(0.35, uuid(2))?.used).toBe(0.2);
    expect(sample(0.6, uuid(1), uuid(100))?.used).toBe(0.6);
    expect(sample(0.7, uuid(1), uuid(101))?.used).toBe(0.7);
    expect(sample(0.8, uuid(1), uuid(100))?.used).toBe(0.6);
    for (const invalid of [undefined, 3, "malformed", "x".repeat(8192)]) expect(sample(0.5, invalid)).toBeUndefined();
    expect(sample(0.5, uuid(1), 7)).toBeUndefined();

    // After another renewal only eight active series fit. Updating the first makes the second the oldest.
    await budget.renew("claude", "reset");
    expect(sample(0.55, uuid(1))?.used).toBe(0.55);
    for (let i = 1; i <= 8; i++) expect(sample(0.2, uuid(i))?.used).toBe(0.2);
    expect(sample(0.35, uuid(1))?.used).toBe(0.2);
    expect(sample(0.2, uuid(9))?.used).toBe(0.2);
    expect(sample(0.4, uuid(1))?.used).toBe(0.2);
    expect(sample(0.35, uuid(2))?.used).toBe(0.35);
  } finally { budget.close(); f.clean(); }
});

test("#1806 Codex processes and siblings have distinct forecast series", async () => {
  const f = fixture(), budget = f.open();
  const runtime = "00000000-0000-4000-8000-000000001819";
  const before = { runtime, order: 1 }, after = { runtime, order: 2 };
  const sample = (peer: string, used: number, processStamp: typeof before) => {
    budget.report(peer, f.sample(used), false, ++f.clock.now, undefined, { processStamp });
    return currentBaseline(budget)?.used;
  };
  try {
    await budget.renew("codex", "reset");
    expect(sample("codex", 0.2, before)).toBe(0.2);
    expect(sample("codex", 0.4, before)).toBe(0.2);
    expect(sample("codex", 0.5, after)).toBe(0.5);
    expect(sample("codex-sibling", 0.6, after)).toBe(0.6);
    expect(sample("codex", 0.7, after)).toBe(0.5);
    expect(sample("codex-sibling", 0.75, after)).toBe(0.6);
    expect(JSON.stringify([budget.status(), f.ledger])).not.toContain(runtime);
    expect(readFileSync(f.file).includes(runtime)).toBe(false);
  } finally { budget.close(); f.clean(); }
});

test("#1806 new handoff source survives a hub restart alongside legacy moves", async () => {
  const f = fixture({
    canHandOff: () => true,
    handoff: async () => [
      { id: 7, title: "old fixture", role: "owner", to: "kimi" },
      { id: 8, title: "new fixture", role: "reviewer", to: "claude", from: "codex-sibling" },
    ],
  });
  let budget = f.open();
  try {
    budget.report("codex", f.sample(1), true);
    await turn();
    expect(budget.record("codex")?.moved).toHaveLength(2);
    budget.close();
    budget = f.open();
    f.clock.now++;
    expect((await budget.renew("codex", "reset")).moved).toEqual([
      { id: 7, role: "owner", to: "kimi" },
      { id: 8, role: "reviewer", to: "claude", from: "codex-sibling" },
    ]);
  } finally { budget.close(); f.clean(); }
});

test("#1806 reviewer home port stays unknown through launch and cleanup", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "ahub-renew-review-port-"));
  const preparation = Promise.withResolvers<void>(), allowLaunch = Promise.withResolvers<void>();
  const cleanup = Promise.withResolvers<void>(), allowCleanup = Promise.withResolvers<void>();
  const deadline = performance.now() + 5000;
  const within = async (condition: Promise<unknown>) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("review port fixture deadline")), Math.max(0, deadline - performance.now()));
    });
    try { await Promise.race([condition, expired]); } finally { clearTimeout(timer); }
  };
  const peer = new ReviewerPrintPeer("fixture-review", {
    cwd, mcpConfig: "{}", systemPrompt: "role", watchdogMs: 3500,
    backend: {
      id: "fixture",
      async prepare(ctx) {
        if (ctx.task !== undefined) { preparation.resolve(); await allowLaunch.promise; }
        return {
          command: [process.execPath, join(import.meta.dir, "fakes/fake-reviewer-print.ts"), join(cwd, "calls.jsonl")],
          args: ["--fresh", ctx.sessionId, "--mcp", ctx.mcpConfig],
          isolation: { backend: "fixture", version: "test", binary: process.execPath, profile: "fixture-profile",
            readOnly: true, strictMcp: true, ephemeral: true, evidence: ["fixture"] },
          cleanup: ctx.task === undefined ? undefined : async () => { cleanup.resolve(); await allowCleanup.promise; },
        };
      },
      failure: () => "quota",
    },
    verdictSince: () => false,
  });
  try {
    await peer.start();
    expect(peer.compareQuotaHome()).toBeUndefined();
    await peer.deliver([newEnvelope(HUB, "Review fixture", {
      kind: "review", to: ["fixture-review"], refs: { task: "21", commit: "a".repeat(40), reviewRevision: "7" },
    })], "quota");
    await within(preparation.promise);
    expect(peer.compareQuotaHome()).toBe("unknown");
    allowLaunch.resolve();
    await within(cleanup.promise);
    expect(peer.compareQuotaHome()).toBe("unknown");
    allowCleanup.resolve();
    while (peer.compareQuotaHome() === "unknown" && performance.now() < deadline) await Bun.sleep(5);
    expect(peer.compareQuotaHome()).toBeUndefined();
  } finally {
    allowLaunch.resolve(); allowCleanup.resolve();
    await peer.stop();
    rmSync(cwd, { recursive: true, force: true });
  }
}, 12000);
