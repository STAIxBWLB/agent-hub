import { expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Budget, DEFAULT_BUDGET } from "../src/hub/budget.ts";
import { KimiUsage, kimiSeedRows } from "../src/hub/kimi-usage.ts";
import { KimiWireReader } from "../src/adapters/kimi-wire-usage.ts";

const initial = 1_790_000_000_000;
const iso = (ms: number) => new Date(ms).toISOString();
const usage = (id: string, recordedAt: number, measuredAt?: string, inputTokens = 100) => ({
  type: "usage", source: "kimi_wire", id, at: iso(recordedAt), measuredAt, inputTokens,
});

test("Kimi replay separates the resume recording cutoff from the renewal measurement cutoff", () => {
  const resume = initial + 10, renew = initial + 5;
  const events = [
    usage("old-no-time", initial), usage("new-no-time", initial + 20), usage("unreadable", initial + 20, "invalid"),
    usage("before-renew", initial + 20, iso(initial + 4)), usage("at-renew", initial + 20, iso(renew)),
    usage("before-resume", initial + 9, iso(initial + 8)), usage("eligible", initial + 20, iso(initial + 8)),
    usage("future", initial + 20, iso(initial + 21)),
  ];
  expect(kimiSeedRows(events, resume, renew).map(row => [row.id, row.counted])).toEqual(
    events.map(row => [row.id, row.id === "eligible" ? 100 : 0]),
  );
  expect(kimiSeedRows(events, resume).map(row => [row.id, row.counted])).toEqual([
    ["old-no-time", 0], ["new-no-time", 100], ["before-renew", 100], ["at-renew", 100],
    ["before-resume", 0], ["eligible", 100], ["future", 100],
  ]);
});

for (const mode of ["reset", "switched"] as const) for (const paused of [false, true]) {
  test(`Kimi ${mode} renewal counts only later live and replayed rows (paused: ${paused})`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "ahub-kimi-renewal-"));
    const session = "session_aaaa-1111", sessionDir = join(dir, "sessions", "wd_fixture", session);
    const agentDir = join(sessionDir, "agents", "main"), wire = join(agentDir, "wire.jsonl");
    const eventRows: ReturnType<typeof usage>[] = [], reports: number[] = [];
    const account = (_peer: string) => "kimi";
    let now = initial;
    const open = () => new Budget(join(dir, "hub.db"), DEFAULT_BUDGET, {
      account, pause() {}, resume() {}, resumed() {}, requestCheckpoint: async () => undefined, platformContext: async () => undefined,
      attached: () => false, canHandOff: () => false, handoff: async () => [], notify() {},
    }, () => now);
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(dir, "session_index.jsonl"), JSON.stringify({ sessionId: session, sessionDir, workDir: "/fixture" }) + "\n");
    writeFileSync(wire, '{"type":"metadata","protocol_version":"1.5"}\n');
    let budget = open();
    const counter = () => new KimiUsage({
      home: dir, now: () => now, ceiling: () => 100, renewalAt: () => budget.renewalAt("kimi"),
      session: () => session,
      record(_peer, row, counted) { eventRows.push(usage(row.id, now, iso(row.at), counted)); },
      report(peer, window) { reports.push(window.used); budget.reportKimiCount(peer, window); },
      forget(peer) { budget.forget(peer, "tokens", "count"); }, notice() {},
    });
    const live = (at: number, tokens: number) => appendFileSync(wire, JSON.stringify({
      type: "usage.record", usageScope: "turn", time: at,
      usage: { inputOther: tokens, output: 0, inputCacheCreation: 0, inputCacheRead: 0 },
    }) + "\n");
    const restart = () => {
      budget.close(); budget = open();
      const next = counter();
      next.seed(kimiSeedRows(eventRows, 0, budget.renewalAt("kimi")));
      return next;
    };
    const reviewer = (id: string, at: number, inputOther: number) => ({
      id: id.repeat(32), at, inputOther, output: 0, inputCacheCreation: 0, inputCacheRead: 0,
    });
    const unattributed = { attribution: { attribution: "unattributed" as const } };
    try {
      let source = counter();
      source.turnStarted("kimi");
      live(now, 40); source.collect("kimi");
      expect(reports).toEqual([0.4]);
      if (paused) budget.report("kimi", [{ id: "5h", used: 1, source: "fixture" }], true);
      expect(!!budget.record("kimi")).toBe(paused);

      now += 20;
      await budget.renew("kimi-review", mode);
      expect(budget.record("kimi")).toBeUndefined();
      const boundary = now;
      if (paused) source = restart();
      expect(budget.renewalAt("kimi")).toBe(boundary);
      source.turnStarted("kimi");
      live(boundary - 1, 90); live(boundary, 90); live(boundary + 30, 90);
      now += 1;
      source.collect("kimi");
      expect(source.observeReviewer("kimi-review", reviewer("a", boundary - 1, 90), unattributed)).toBe(true);
      expect(eventRows).toHaveLength(5);
      expect(budget.status().kimi?.windows ?? []).toEqual([]);
      expect(reports).toEqual([0.4]);

      // A provider cannot earn the counter's special admission by labeling its reading.
      if (mode === "switched") {
        budget.report("kimi", [{ id: "tokens", kind: "count", used: 1, source: "fixture" }]);
        expect(budget.record("kimi")).toBeUndefined();
      }
      live(now, 40); source.collect("kimi");
      expect(reports).toEqual([0.4, 0.4]);
      expect(budget.status().kimi?.windows).toEqual([expect.objectContaining({ kind: "count", used: 0.4 })]);

      source = restart();
      now += 35;
      expect(source.observeReviewer("kimi-review", reviewer("b", now, 60), unattributed)).toBe(true);
      expect(reports.at(-1)).toBe(1);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(budget.record("kimi")).toBeDefined();
      expect(eventRows).toHaveLength(7);

      // A live row naturally moves resetsAt. Check the exact discarded pair as well.
      const repeated = { used: 0.4, resetsAt: now + 1000, ceiling: 100 };
      budget.reportKimiCount("kimi", repeated);
      await budget.renew("kimi-review", mode);
      budget.reportKimiCount("kimi", repeated);
      expect(budget.status().kimi?.windows).toEqual([expect.objectContaining({ kind: "count", used: 0.4, resetsAt: repeated.resetsAt })]);
    } finally {
      budget.close(); rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("Kimi retains an unreadable replay row's id and will not count it on a later wire read", () => {
  const dir = mkdtempSync(join(tmpdir(), "ahub-kimi-renew-dedupe-"));
  const session = "session_aaaa-1111", sessionDir = join(dir, "sessions", "wd_fixture", session);
  const agentDir = join(sessionDir, "agents", "main"), wire = join(agentDir, "wire.jsonl");
  try {
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(dir, "session_index.jsonl"), JSON.stringify({ sessionId: session, sessionDir, workDir: "/fixture" }) + "\n");
    writeFileSync(wire, '{"type":"metadata","protocol_version":"1.5"}\n' + JSON.stringify({
      type: "usage.record", usageScope: "turn", time: initial + 1,
      usage: { inputOther: 100, output: 0, inputCacheCreation: 0, inputCacheRead: 0 },
    }) + "\n");
    const read = new KimiWireReader({ home: dir, sessionId: session }).read();
    if (read.status !== "ok" || read.rows.length !== 1) throw new Error("fixture did not produce one measured row");
    const id = read.rows[0]!.id, replayed = usage(id, initial + 2, "unreadable");
    expect(kimiSeedRows([replayed])).toEqual([]);
    const recorded: string[] = [], reports: number[] = [];
    const source = new KimiUsage({
      home: dir, now: () => initial + 2, ceiling: () => 100, renewalAt: () => initial,
      session: () => session, record: (_peer, row) => { recorded.push(row.id); },
      report: (_peer, window) => { reports.push(window.used); }, notice() {}, forget() {},
    });
    source.seed(kimiSeedRows([replayed], 0, initial));
    source.collect("kimi");
    expect(recorded).toEqual([]);
    expect(reports).toEqual([]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
