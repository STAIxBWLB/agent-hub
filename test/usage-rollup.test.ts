import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { appendFileSync, mkdtempSync, renameSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertHubDbCompatible } from "../src/hub/db-schema.ts";
import { UsageRollup, USAGE_GROUPS } from "../src/hub/usage-rollup.ts";
import { createDaemonUsageRotation } from "../src/hub/daemon-usage-rotation.ts";
import { readEvents, type HubEvent } from "../src/hub/events.ts";
import { summarizeByTask } from "../src/hub/report.ts";

// #683 U2: the incremental roll-up. Every test builds its own events.jsonl and hub.db and compares against the existing report code.
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "ahub-rollup-")); dirs.push(dir);
  const log = join(dir, "events.jsonl");
  let second = 0;
  const line = (e: HubEvent, day = 9) => JSON.stringify({ v: 1, at: new Date(Date.UTC(2026, 9, day, 0, 0, second++)).toISOString(), ...e }) + "\n";
  const write = (events: [HubEvent, number?][]) => appendFileSync(log, events.map(([e, d]) => line(e, d)).join(""));
  const open = (opts?: { maxBytesPerPass?: number }) => new UsageRollup(join(dir, "hub.db"), log, opts);
  return { dir, log, write, open, line };
}
const task = (id: number, state = "in_progress", extra: Record<string, unknown> = {}) => ({ type: "task", id, state, class: "implement", event: state, by: "codex", owner: "codex", reviewer: "claude", pii: false, ...extra }) as HubEvent;
const tokens = (peer: string, n: number, t?: number): HubEvent => ({ type: "tokens", peer, n, ...(t ? { task: t, attribution: "delivery" as const } : { attribution: "unattributed" as const }) });
const usage = (peer: string, id: string, c: Record<string, number>, t?: number, extra: Record<string, unknown> = {}): HubEvent =>
  ({ type: "usage", peer, source: "codex_appserver", id, ...c, ...(t ? { task: t, attribution: "delivery" as const } : { attribution: "unattributed" as const }), ...extra }) as HubEvent;

const sample = (f: ReturnType<typeof fixture>) => f.write([
  [task(1)], [task(2, "in_progress", { pii: true })],
  [tokens("codex", 1050, 1)], [usage("codex", "u1", { inputTokens: 1000, cacheReadTokens: 700, outputTokens: 50, reasoningTokens: 20, totalTokens: 1050 }, 1)],
  [tokens("codex", 530, 2)], [usage("codex", "u2", { inputTokens: 500, cacheReadTokens: 400, outputTokens: 30, totalTokens: 530 }, 2, { pii: true })],
  [tokens("jcode", 77)],                                                       // a peer with a hub count and no usage record
  [usage("local", "u3", { inputTokens: 10, outputTokens: 2 }), 10],            // no total reported
  [usage("codex", "u1", { inputTokens: 9999, totalTokens: 9999 }, 1), 10],      // a replay of u1: counted once
  [{ type: "budget_pause", peer: "codex", reason: "5h window at 95% (x)", window: "5h", resetsAt: 1_900_000_000_000, by: "hub" }, 10],
  [{ type: "budget_resume", peer: "codex", reason: "the window has reset", window: "5h", resetsAt: 1_900_000_000_000, by: "hub" }, 11],
  [{ type: "budget_pause", peer: "claude", reason: "week window at 91% (y)", window: "week", resetsAt: 1_900_100_000_000, by: "hub" }, 11],
  [{ type: "quota_reset", peer: "codex", window: "5h", cause: "resets_at_moved", resetsAt: 1_900_000_100_000, previousResetsAt: 1_900_000_000_000, used: 0.02, previousUsed: 0.95 }, 11],
]);

test("a rebuild from byte 0 equals the incremental roll-up, however the passes are cut (#683 U2)", () => {
  const f = fixture(); sample(f);
  const whole = f.open(); whole.catchUp(); const expected = JSON.stringify(whole.dump()); whole.close();
  for (const cap of [64, 300, 1000, 8192]) {
    const fresh = mkdtempSync(join(tmpdir(), "ahub-rollup-")); dirs.push(fresh);
    const r = new UsageRollup(join(fresh, "hub.db"), f.log, { maxBytesPerPass: cap });
    let passes = 0; while (!r.poll().done) passes++;
    expect(JSON.stringify(r.dump()), `cap ${cap}`).toBe(expected);
    if (cap <= 300) expect(passes, `cap ${cap} needed several bounded passes`).toBeGreaterThan(1);
    r.rebuild(); expect(JSON.stringify(r.dump()), `rebuild after cap ${cap}`).toBe(expected);
    r.close();
  }
});

test("the hourly burn series reads back per peer, one point per hour, and a rebuild equals the incremental fold (#1513 AC1)", () => {
  const f = fixture(); sample(f);
  // The same hour holds a provider number and a hub count for codex, and a later hour holds only a provider number.
  f.write([[usage("codex", "u6", { totalTokens: 500 }), 10]]);
  const r = f.open(); r.catchUp();
  const start = Date.UTC(2026, 9, 9), end = Date.UTC(2026, 9, 10, 23, 59);
  const codex = [{ at: Date.UTC(2026, 9, 9), tokens: 1050 + 530 }, { at: Date.UTC(2026, 9, 10), tokens: 500 }];
  // 1580, not 3160: the hour a provider reported is its number, exactly as `total()` chooses native over the count.
  expect(r.points("codex", start, end)).toEqual(codex);
  expect(r.points("jcode", start, end)).toEqual([{ at: Date.UTC(2026, 9, 9), tokens: 77 }]);            // a count with no usage record
  expect(r.points("local", start, end)).toEqual([{ at: Date.UTC(2026, 9, 10), tokens: 10 + 2 }]);        // derived from input and output
  expect(r.points("nobody", start, end)).toEqual([]);
  expect(r.points("codex", Date.UTC(2026, 9, 10), end)).toEqual([{ at: Date.UTC(2026, 9, 10), tokens: 500 }]);
  expect(r.points("codex", end, start)).toEqual([]);                                                    // an inverted range is empty, not a throw
  const incremental = JSON.stringify(r.points("codex", start, end));
  r.rebuild();
  expect(JSON.stringify(r.points("codex", start, end))).toBe(incremental);
  // The point rows ride `dump()` too, so the rebuild-equals-incremental test above covers the new table and not only
  // the daily rows it already held.
  expect((r.dump() as { points: { peer: string }[] }).points.some(p => p.peer === "codex")).toBe(true);
  r.close();
});

test("each pass reads at most the cap, a later append is folded from the stored offset, and a half-written last line waits (#683 U2)", () => {
  const f = fixture(); f.write([[task(1)], [tokens("codex", 5, 1)]]);
  const r = f.open({ maxBytesPerPass: 100_000 });
  const first = r.poll(); expect(first.done).toBe(true);
  const before = r.query({ by: "peer" }).throughOffset;
  expect(r.poll()).toEqual({ bytes: 0, done: true });                                  // nothing new: no work
  const inFlight = f.line(tokens("codex", 7, 1));                                        // one line, written in two parts
  appendFileSync(f.log, inFlight.slice(0, 25));                                           // a write in flight: no newline yet
  expect(r.poll().bytes).toBe(0);
  expect(r.query({ by: "peer" }).throughOffset).toBe(before);                              // nothing was folded and the offset did not move
  expect(r.query({ by: "peer" }).rows[0]!.counted).toEqual({ value: 5, source: "count" });
  appendFileSync(f.log, inFlight.slice(25) + f.line(tokens("codex", 11, 1)));              // the rest arrives, and one more line
  r.poll();
  expect(r.query({ by: "peer" }).rows[0]!.counted).toEqual({ value: 5 + 7 + 11, source: "count" }); // the completed line counts exactly once
  r.close();
});

test("a log that was replaced by a shorter one is folded again from the start (#683 U2)", () => {
  const f = fixture(); sample(f);
  const r = f.open(); r.catchUp();
  writeFileSync(f.log, ""); f.write([[tokens("claude", 3)]]);
  r.poll();
  expect(r.query({ by: "peer" }).rows.map(x => x.key)).toEqual(["claude"]);
  r.close();
});

test("usage --by task equals the per-task tokens and totals of `ahub report --by task` on the same events (#683 U2 acceptance)", () => {
  const f = fixture(); sample(f); f.write([[tokens("claude", 40, 1)], [usage("claude", "c1", { inputTokens: 30, cacheReadTokens: 5, outputTokens: 10, totalTokens: 40 }, 1, { source: "claude_transcript" })]]);
  const r = f.open(); r.catchUp();
  const report = summarizeByTask(readEvents(f.log)), q = r.query({ by: "task" });
  const sumPeers = (peers: Record<string, any>, pick: (p: any) => number | null) => Object.values(peers).reduce<number | null>((a, p) => pick(p) === null ? a : (a ?? 0) + pick(p)!, null);
  for (const [id, t] of Object.entries(report.tasks)) {
    const row = q.rows.find(x => x.key === id || x.key === `#${id}`);
    expect(row, `task ${id}`).toBeDefined();
    expect(row!.counted.value, `task ${id} counted`).toBe(sumPeers(t.peers, p => p.tokens));
    expect(row!.total.value, `task ${id} total`).toBe(sumPeers(t.peers, p => p.usage.totalTokens));
    expect(row!.cacheRead.value, `task ${id} cache read`).toBe(sumPeers(t.peers, p => p.usage.cacheReadTokens));
  }
  expect(q.unattributed!.counted.value).toBe(report.unattributed.tokens);
  r.close();
});

test("unknown is never zero: a counter nobody reported is `unknown` with source unknown, and the total is shown with and without cache reads (#683 U2)", () => {
  const f = fixture(); sample(f);
  const r = f.open(); r.catchUp();
  const peers = new Map(r.query({ by: "peer" }).rows.map(x => [x.key, x]));
  const local = peers.get("local")!;
  expect(local.total).toEqual({ value: null, source: "unknown" });                      // no totalTokens was ever reported
  expect(local.reasoning).toEqual({ value: null, source: "unknown" });
  expect(local.input).toEqual({ value: 10, source: "native" });
  const jcode = peers.get("jcode")!;
  expect(jcode.total.source).toBe("unknown"); expect(jcode.counted).toEqual({ value: 77, source: "count" });
  const codex = peers.get("codex")!;
  expect(codex.total).toEqual({ value: 1580, source: "native" });                       // u1 once (the replay is ignored) plus u2
  expect(codex.cacheRead).toEqual({ value: 1100, source: "native" });
  expect(codex.totalWithoutCache).toEqual({ value: 480, source: "native" });
  expect(codex.reasoning).toEqual({ value: 20, source: "native" });
  r.close();
});

test("a private task shows its id and [pii] and nothing else, in every view (#683 U2)", () => {
  const f = fixture(); sample(f);
  const r = f.open(); r.catchUp();
  const byTask = r.query({ by: "task" });
  const secret = byTask.rows.find(x => x.pii);
  expect(secret).toMatchObject({ key: "#2", label: "[pii]", pii: true });
  for (const group of USAGE_GROUPS) {
    const text = JSON.stringify(r.query({ by: group }, id => id === 2 ? { issue: 640, release: 7 } : undefined));
    expect(text).not.toMatch(/title|body|detail":"|summary/i);
  }
  r.close();
});

test("issue, pr and release group the board's current links and leave a task with none under unattributed (#683 U2)", () => {
  const f = fixture(); sample(f);
  const r = f.open(); r.catchUp();
  const links = (id: number) => id === 1 ? { issue: 640, pr: 645, release: 3 } : id === 2 ? { issue: 640 } : undefined;
  const byIssue = r.query({ by: "issue" }, links);
  expect(byIssue.rows.map(x => x.key)).toEqual(["640"]);
  expect(byIssue.rows[0]!.total.value).toBe(1050 + 530);                                // tasks 1 and 2 are one issue
  expect(byIssue.unattributed!.input.value).toBe(10);                                   // the local record has no task
  expect(r.query({ by: "pr" }, links).rows.map(x => x.key)).toEqual(["645"]);
  expect(r.query({ by: "release" }, links).rows.map(x => x.key)).toEqual(["3"]);
  // A task linked after its usage was written is grouped under its issue for the history it already spent.
  expect(r.query({ by: "issue" }, id => id === 1 ? { issue: 700 } : undefined).rows.map(x => x.key)).toEqual(["700"]);
  r.close();
});

test("since and until cut by day, and day and model are groups of their own (#683 U2)", () => {
  const f = fixture(); sample(f);
  const r = f.open(); r.catchUp();
  expect(r.query({ by: "day" }).rows.map(x => x.key)).toEqual(["2026-10-09", "2026-10-10"]);
  const only10 = r.query({ by: "peer", since: Date.UTC(2026, 9, 10) });
  expect(only10.rows.map(x => x.key)).toEqual(["local"]);                                // day 10 held u3 and a replay of u1, which is ignored: codex has no row that day
  expect(r.query({ by: "model" }).rows.map(x => x.key)).toEqual(["unknown"]);
  expect(r.query({ by: "peer", until: Date.UTC(2026, 9, 9) }).rows.map(x => x.key)).toEqual(["codex", "jcode"]);   // until is inclusive of that day, so day 10 is out
  r.close();
});

test("limits keeps every pause, resume and reset, and lists a pause with no later resume as open (#683 U2)", () => {
  const f = fixture(); sample(f);
  const r = f.open(); r.catchUp();
  const limits = r.limits();
  expect(limits.history.map(h => `${h.type}:${h.peer}`)).toEqual(["budget_pause:codex", "budget_resume:codex", "budget_pause:claude", "quota_reset:codex"]);
  expect(limits.open).toEqual([{ peer: "claude", window: "week", since: expect.any(String), resetsAt: 1_900_100_000_000 }]);
  expect(r.limits("codex").history).toHaveLength(3);
  expect(JSON.stringify(limits)).not.toContain("5h window at");                         // the reason text stays out of the roll-up
  r.close();
});

test("lifetime totals name their source: native where the provider reported, a hub count otherwise, unknown with neither (#683 U2)", () => {
  const f = fixture(); sample(f); f.write([[usage("pi", "p1", { inputTokens: 3 })]]);       // pi: usage with no total and no hub count
  const r = f.open(); r.catchUp();
  const total = r.total(), by = new Map(total.peers.map(p => [p.peer, p]));
  expect(by.get("codex")!.tokens).toEqual({ value: 1580, source: "native" });
  expect(by.get("codex")!.withoutCache).toEqual({ value: 480, source: "native" });
  expect(by.get("jcode")!.tokens).toEqual({ value: 77, source: "count" });
  expect(by.get("jcode")!.withoutCache).toEqual({ value: null, source: "unknown" });     // a count has no cache split
  expect(by.get("pi")!.tokens).toEqual({ value: null, source: "unknown" });
  // local (usage with no total) and pi are unknown, so the overall figure is a lower bound: partial, with both named, never a sum that counts them as 0.
  expect(total.overall.tokens).toEqual({ value: 1580 + 77, source: "partial" });
  expect(total.unknownPeers.tokens).toEqual(["local", "pi"]); expect(total.unknownPeers.withoutCache).toEqual(["jcode", "local", "pi"]);
  expect(total.overall.withoutCache).toEqual({ value: null, source: "unknown" });       // one peer has no split, so no understated figure
  expect(total.since).toMatch(/^2026-10-09T/);
  r.close();
});

test("a task event with the private mark keeps the task private for records written before it (#683 U2)", () => {
  const f = fixture();
  f.write([[tokens("codex", 9, 5)], [task(5, "in_progress", { pii: true })]]);
  const r = f.open(); r.catchUp();
  expect(r.query({ by: "task" }).rows[0]).toMatchObject({ key: "#5", label: "[pii]" });
  r.close();
});

test("a corrupt or cut line, an unknown event type and a negative counter are skipped without failing the pass (#683 U2)", () => {
  const f = fixture();
  appendFileSync(f.log, "{not json\n" + JSON.stringify({ v: 1, at: "2026-10-09T00:00:00Z", type: "something_new", x: 1 }) + "\n" + JSON.stringify({ v: 1, at: "2026-10-09T00:00:01Z", type: "tokens", peer: "codex", n: -5 }) + "\n");
  f.write([[tokens("codex", 4)]]);
  const r = f.open(); r.catchUp();
  expect(r.query({ by: "peer" }).rows.map(x => [x.key, x.counted.value])).toEqual([["codex", 4]]);
  r.close(); truncateSync(f.log, 0);
});

// Found when the first version hung: with a cap smaller than one line, a pass could never complete a line and the fold never advanced.
test("a line longer than the pass cap is read whole, and an unbounded line is skipped, so the fold always advances (#683 U2)", () => {
  const f = fixture(); f.write([[tokens("codex", 3)]]);
  const long = JSON.stringify({ v: 1, at: "2026-10-09T01:00:00Z", type: "tokens", peer: "codex", n: 4, attribution: "unattributed", pad: "x".repeat(5_000) }) + "\n";
  appendFileSync(f.log, long); f.write([[tokens("codex", 5)]]);
  const r = f.open({ maxBytesPerPass: 100 });                                        // far below the length of one event
  let passes = 0; while (!r.poll().done && passes < 10_000) passes++;
  expect(passes).toBeLessThan(10_000);
  expect(r.query({ by: "peer" }).rows[0]!.counted).toEqual({ value: 3 + 4 + 5, source: "count" });
  // A line with no end inside the bound is dropped as corrupt and the lines after it are still counted.
  const g = fixture(); g.write([[tokens("claude", 1)]]);
  appendFileSync(g.log, "{" + "y".repeat(4 * 1024 * 1024 + 10) + "\n"); g.write([[tokens("claude", 2)]]);
  const s = g.open({ maxBytesPerPass: 1024 * 1024 });
  let n = 0; while (!s.poll().done && n < 10_000) n++;
  expect(n).toBeLessThan(10_000);
  expect(s.query({ by: "peer" }).rows[0]!.counted).toEqual({ value: 3, source: "count" });
  r.close(); s.close();
});

// Found by running the roll-up on the project's real log: Claude's transcript usage has no totalTokens (5,649 of 5,656 real records), so its total read
// `unknown` although every component was known.
test("Claude's total is the sum of its four counters when none was reported, and no total is invented for sources where cache is part of input (#683 U2)", () => {
  const f = fixture();
  f.write([[usage("claude", "m1", { inputTokens: 2, outputTokens: 789, cacheReadTokens: 26783, cacheWriteTokens: 73159 }, undefined, { source: "claude_transcript" })],
    [usage("claude", "m2", { inputTokens: 10, outputTokens: 5 }, undefined, { source: "claude_transcript" })],           // no cache counters: the sum is input + output
    [usage("claude", "m3", { outputTokens: 5 }, undefined, { source: "claude_transcript" })],                            // no input: nothing to derive from
    [usage("gateway", "g1", { inputTokens: 100, cacheReadTokens: 60, outputTokens: 4 }, undefined, { source: "omniroute" })]]); // cached is inside input: no total
  const r = f.open(); r.catchUp();
  const rows = new Map(r.query({ by: "peer" }).rows.map(x => [x.key, x]));
  const claude = rows.get("claude")!;
  expect(claude.total).toEqual({ value: (2 + 789 + 26783 + 73159) + (10 + 5), source: "native" });
  expect(claude.totalWithoutCache).toEqual({ value: (2 + 789 + 73159) + (10 + 5), source: "native" });
  expect(rows.get("gateway")!.total).toEqual({ value: null, source: "unknown" });
  // An explicit total always wins over the derived one.
  const g = fixture(); g.write([[usage("claude", "m4", { inputTokens: 1, outputTokens: 1, cacheReadTokens: 1, totalTokens: 50 }, undefined, { source: "claude_transcript" })]]);
  const s = g.open(); s.catchUp(); expect(s.query({ by: "peer" }).rows[0]!.total).toEqual({ value: 50, source: "native" });
  r.close(); s.close();
});

test("two roll-ups on one hub.db fold a byte range once: a pass that started from a stale offset is abandoned", () => {
  // A restart can overlap the old process. Force the worst order: b reads the stored offset, a commits a whole pass, then b folds its stale slice.
  const f = fixture();
  f.write(Array.from({ length: 100 }, () => [tokens("codex", 4)] as [HubEvent]));
  const a = f.open(), b = f.open();
  const real = (b as unknown as { state: () => { offset: number } }).state.bind(b); let armed = true;
  (b as unknown as { state: () => { offset: number } }).state = () => { const s = real(); if (armed) { armed = false; a.poll(); } return s; };
  b.poll();
  const c = f.open(); expect(c.query({ by: "peer" }).rows[0]!.counted).toEqual({ value: 400, source: "count" });
  const fresh = new UsageRollup(join(f.dir, "ref.db"), f.log); fresh.catchUp();
  expect(JSON.stringify(c.dump())).toBe(JSON.stringify(fresh.dump()));
  a.close(); b.close(); c.close(); fresh.close();
});

test("a pass that dies inside its transaction leaves nothing half applied, and the next pass folds the range exactly once", () => {
  const f = fixture();
  f.write(Array.from({ length: 200 }, (_, i) => [tokens("codex", 4, 1 + (i % 3))] as [HubEvent]));
  const r = f.open({ maxBytesPerPass: 5_000 }); r.poll(); const mid = JSON.stringify(r.dump()); r.close();
  const raw = new Database(join(f.dir, "hub.db")); raw.run("BEGIN"); raw.run("UPDATE rollup_state SET byte_offset = byte_offset + 999999 WHERE id = 1"); raw.close();
  const r2 = f.open({ maxBytesPerPass: 5_000 }); expect(JSON.stringify(r2.dump())).toBe(mid);
  r2.catchUp(); const fresh = new UsageRollup(join(f.dir, "ref.db"), f.log); fresh.catchUp();
  expect(JSON.stringify(r2.dump())).toBe(JSON.stringify(fresh.dump())); expect(fresh.query({ by: "peer" }).rows[0]!.counted.value).toBe(800);
  r2.close(); fresh.close();
});

test("the overall total is a lower bound when a peer is unknown, and unknown when every peer is (#683 U2, review)", () => {
  const f = fixture(); f.write([[usage("pi", "p1", { inputTokens: 3 })], [usage("kimi", "k1", { outputTokens: 4 })]]);
  const r = f.open(); r.catchUp();
  const none = r.total();
  expect(none.overall.tokens).toEqual({ value: null, source: "unknown" }); expect(none.unknownPeers.tokens).toEqual(["kimi", "pi"]);
  f.write([[tokens("jcode", 10)]]); r.catchUp();
  const some = r.total();
  expect(some.overall.tokens).toEqual({ value: 10, source: "partial" }); expect(some.unknownPeers.tokens).toEqual(["kimi", "pi"]);
  f.write([[usage("kimi", "k2", { totalTokens: 5 })], [usage("pi", "p2", { totalTokens: 6 })]]); r.catchUp();
  const all = r.total();
  expect(all.unknownPeers.tokens).toEqual([]); expect(all.overall.tokens.source).not.toBe("partial");
  r.close();
});

test("limits: a pause the hub no longer holds is ended with an unknown end, not open forever; a held one stays open (#683 U2, review)", () => {
  const f = fixture(); sample(f);
  f.write([[{ type: "budget_pause", peer: "gemini", reason: "x", window: "5h", resetsAt: 1_900_000_000_000, by: "hub" } as HubEvent]]);
  const r = f.open(); r.catchUp();
  expect(r.limits().open.map(o => o.peer)).toEqual(["claude", "gemini"]);                           // no live set: every event-open pause is open
  const withLive = r.limits(undefined, { live: new Set(["gemini"]) });
  expect(withLive.open.map(o => o.peer)).toEqual(["gemini"]);
  expect(withLive.endedUnknown.map(o => o.peer)).toEqual(["claude"]);                                // ahub reset cleared claude's record and wrote no resume
  expect(r.limits(undefined, { live: new Set() }).open).toEqual([]);
  r.close();
});

test("limits never drops rows silently: a cut says how many are omitted, a bigger limit shows them, and the limit is bounded (#683 U2, review)", () => {
  const f = fixture();
  f.write(Array.from({ length: 30 }, (_, i) => [{ type: "quota_reset", peer: "codex", window: "week", cause: "resets_at_moved", resetsAt: 1_900_000_000_000 + i * 1e9 } as HubEvent] as [HubEvent]));
  const r = f.open(); r.catchUp();
  const cut = r.limits(undefined, { limit: 10 });
  expect(cut).toMatchObject({ total: 30, shown: 10, truncated: true, omitted: 20, limit: 10 }); expect(cut.history).toHaveLength(10);
  expect(cut.history.at(-1)!.detail.resetsAt).toBe(1_900_000_000_000 + 29 * 1e9);                    // the newest are kept
  const all = r.limits(undefined, { limit: 30 });
  expect(all).toMatchObject({ total: 30, shown: 30, truncated: false, omitted: 0 });
  expect(r.limits("nobody")).toMatchObject({ total: 0, shown: 0, truncated: false });
  for (const bad of [0, -1, 1.5, r.limits().maxLimit + 1]) expect(() => r.limits(undefined, { limit: bad })).toThrow(/limit is an integer/);
  r.close();
});

test("a task filter returns that task's tokens per peer, marks a private task, and an unknown task is empty, not zero (#683 U3)", () => {
  const f = fixture(); sample(f);
  const r = f.open(); r.catchUp();
  const one = r.query({ by: "peer", task: 1 });
  expect(one.task).toBe(1); expect(one.taskPii).toBeUndefined();
  expect(one.rows.map(row => row.key)).toEqual(["codex"]);
  expect(one.rows[0]!.total).toEqual({ value: 1050, source: "native" }); expect(one.rows[0]!.counted).toEqual({ value: 1050, source: "count" });
  const pii = r.query({ by: "peer", task: 2 });
  expect(pii.taskPii).toBe(true); expect(pii.rows.map(row => row.key)).toEqual(["codex"]);    // task 2 is private: ids and numbers only
  const none = r.query({ by: "peer", task: 999 });
  expect(none.rows).toEqual([]); expect(none.taskPii).toBeUndefined();
  expect(r.query({ by: "peer", task: 1, since: Date.UTC(2026, 9, 10) }).rows).toEqual([]);   // the filter combines with the period
  r.close();
});

test("catchUp with a time budget says when the roll-up is still behind the log, and finishes when it is not (#683 U3)", () => {
  const f = fixture();
  f.write(Array.from({ length: 400 }, () => [tokens("codex", 4)] as [HubEvent]));
  const r = f.open({ maxBytesPerPass: 2_000 });
  expect(r.catchUp(0)).toBe(false);                                                         // one pass, no time left: behind, and it says so
  expect(r.query({ by: "peer" }).rows[0]!.counted.value).toBeLessThan(1600);
  expect(r.catchUp(5_000)).toBe(true);
  expect(r.query({ by: "peer" }).rows[0]!.counted.value).toBe(1600);
  expect(r.catchUp(0)).toBe(true);                                                          // nothing left to fold: not behind
  r.close();
});

// #2373: `rollup_seen` is a WITHOUT ROWID table. A database from before keeps its rowid table until a bounded, atomic copy has moved every key.
const recordsOf = (dir: string, peer: string) => {
  const raw = new Database(join(dir, "hub.db"), { readonly: true });
  try { return (raw.query("SELECT COALESCE(SUM(records), 0) AS n FROM usage_rollup WHERE peer = ?").get(peer) as { n: number }).n; } finally { raw.close(); }
};
const seenLayout = (dir: string) => {
  const raw = new Database(join(dir, "hub.db"), { readonly: true });
  try {
    const tables = (raw.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map(row => row.name);
    const sql = (raw.query("SELECT sql FROM sqlite_master WHERE name = 'rollup_seen'").get() as { sql: string }).sql;
    return { rowid: !/WITHOUT\s+ROWID/i.test(sql), copying: tables.includes("rollup_seen_copy") || tables.includes("rollup_seen_wr"), keys: (raw.query("SELECT COUNT(*) AS n FROM rollup_seen").get() as { n: number }).n };
  } finally { raw.close(); }
};
/** A hub.db as an older release left it: the same rows, `rollup_seen` as a rowid table, plus `extra` synthetic keys. */
function legacyFixture(extra = 5000) {
  const f = fixture();
  f.write([[usage("codex", "u1", { inputTokens: 100, totalTokens: 100 })], [usage("codex", "u2", { inputTokens: 50, totalTokens: 50 })], [tokens("codex", 7)]]);
  const first = f.open(); first.catchUp(); first.close();
  const raw = new Database(join(f.dir, "hub.db"));
  raw.run("CREATE TABLE rollup_seen_legacy (key TEXT PRIMARY KEY)");
  raw.run("INSERT INTO rollup_seen_legacy SELECT key FROM rollup_seen");
  raw.run("DROP TABLE rollup_seen"); raw.run("ALTER TABLE rollup_seen_legacy RENAME TO rollup_seen");
  const insert = raw.prepare("INSERT INTO rollup_seen (key) VALUES (?)");
  raw.transaction(() => { for (let i = 0; i < extra; i++) insert.run(`peer${i}\0src\0id${i}`); })();
  raw.close();
  return f;
}

test("a new database creates rollup_seen WITHOUT ROWID and a reopen copies nothing (#2373)", () => {
  const f = fixture(); f.write([[usage("codex", "u1", { inputTokens: 5, totalTokens: 5 })]]);
  const r = f.open(); r.catchUp(); r.close();
  expect(seenLayout(f.dir)).toEqual({ rowid: false, copying: false, keys: 1 });
  const again = f.open(); again.poll(); again.close();
  expect(seenLayout(f.dir)).toEqual({ rowid: false, copying: false, keys: 1 });
});

test("an old rowid rollup_seen is copied a slice per pass and swapped atomically, counting every replay once (#2373)", () => {
  const f = legacyFixture();
  const before = seenLayout(f.dir);
  expect(before).toMatchObject({ rowid: true, keys: 5002 });
  const r = f.open();
  expect(seenLayout(f.dir)).toMatchObject({ rowid: true, copying: true });          // the copy has begun and nothing is swapped yet
  // While copying, a replay of a record whose key is only in the old table is not counted again, and a key differing only after a NUL is a new record.
  f.write([[usage("codex", "u1", { inputTokens: 9999, totalTokens: 9999 })], [usage("codex", "u1\0", { inputTokens: 1, totalTokens: 1 })], [usage("peer0", "id0", { inputTokens: 3 }, undefined, { source: "src" })]]);
  r.poll();
  expect(seenLayout(f.dir)).toMatchObject({ rowid: true, copying: true });          // one slice of 2000 keys cannot finish 5,002
  for (let i = 0; i < 20 && seenLayout(f.dir).copying; i++) r.poll();
  expect(seenLayout(f.dir)).toEqual({ rowid: false, copying: false, keys: 5002 + 1 });  // u1\0 is the only new key; the replays were already known
  expect(recordsOf(f.dir, "codex")).toBe(3);                                      // u1, u2 and u1\0: the u1 replay is not counted again
  expect(recordsOf(f.dir, "peer0")).toBe(0);                                      // peer0/src/id0 was only in the old table, and is still known
  r.close();
});

test("an interrupted copy resumes on reopen and two openers finish it once (#2373)", () => {
  const f = legacyFixture();
  const a = f.open(); a.poll(); a.close();                                          // crashes after one slice
  expect(seenLayout(f.dir)).toMatchObject({ rowid: true, copying: true });
  const b = f.open(), c = f.open();                                                 // two openers on a copy in progress
  for (let i = 0; i < 30 && seenLayout(f.dir).copying; i++) { b.poll(); c.poll(); }
  expect(seenLayout(f.dir)).toEqual({ rowid: false, copying: false, keys: 5002 });
  f.write([[usage("codex", "u1", { inputTokens: 9999, totalTokens: 9999 })]]); b.catchUp(); c.catchUp();
  expect(recordsOf(f.dir, "codex")).toBe(2);
  b.close(); c.close();
  const reopened = f.open(); reopened.poll(); reopened.close();
  expect(seenLayout(f.dir)).toEqual({ rowid: false, copying: false, keys: 5002 });
});

test("a reset during the copy leaves the new layout and an empty key set (#2373)", () => {
  const f = legacyFixture();
  const r = f.open(); r.poll();
  expect(seenLayout(f.dir)).toMatchObject({ copying: true });
  r.rebuild();
  for (let i = 0; i < 5 && seenLayout(f.dir).copying; i++) r.poll();
  expect(seenLayout(f.dir)).toEqual({ rowid: false, copying: false, keys: 2 });
  const fresh = new UsageRollup(join(f.dir, "ref.db"), f.log); fresh.catchUp();
  expect(JSON.stringify(r.dump())).toBe(JSON.stringify(fresh.dump()));
  r.close(); fresh.close();
});

// #2373 review: the copy must hold against an older release working on the same hub.db. That class cannot be imported next to this one, so these
// tests reproduce its statements exactly: a lookup `SELECT 1 FROM rollup_seen WHERE key = ?`, an `INSERT INTO rollup_seen (key) VALUES (?)`, and its reset
// `DELETE FROM rollup_seen` (it knows no side table).
const olderRelease = (dir: string) => {
  const raw = new Database(join(dir, "hub.db"));
  raw.run("PRAGMA busy_timeout = 3000");
  return {
    knows: (key: string) => !!raw.query("SELECT 1 FROM rollup_seen WHERE key = ?").get(key),
    fold: (key: string) => { if (raw.query("SELECT 1 FROM rollup_seen WHERE key = ?").get(key)) return false; raw.run("INSERT INTO rollup_seen (key) VALUES (?)", [key]); return true; },
    reset: () => raw.run("DELETE FROM rollup_seen"),
    raw,
  };
};
const drain = (dir: string, r: UsageRollup, max = 40) => { for (let i = 0; i < max && seenLayout(dir).copying; i++) r.poll(); };
const seenKeys = (dir: string) => {
  const raw = new Database(join(dir, "hub.db"), { readonly: true });
  try { return new Set((raw.query("SELECT key FROM rollup_seen").all() as { key: string }[]).map(row => row.key)); } finally { raw.close(); }
};

test("a key folded while the copy runs is known to an older release, which then counts no replay of it (#2373 A)", () => {
  const f = legacyFixture();
  const r = f.open(); r.poll();
  expect(seenLayout(f.dir)).toMatchObject({ rowid: true, copying: true });
  f.write([[usage("codex", "during", { inputTokens: 4, totalTokens: 4 })]]);
  r.poll();
  const older = olderRelease(f.dir);
  expect(older.knows("codex\0codex_appserver\0during")).toBe(true);                    // it was folded into the table the older release reads
  expect(older.fold("codex\0codex_appserver\0during")).toBe(false);                    // so its replay is not counted
  older.raw.close();
  drain(f.dir, r);
  expect(seenLayout(f.dir)).toEqual({ rowid: false, copying: false, keys: 5002 + 1 });
  expect(seenKeys(f.dir).has("codex\0codex_appserver\0during")).toBe(true);
  expect(recordsOf(f.dir, "codex")).toBe(3);
  r.close();
});

test("an older release's reset and refill mid-copy never loses a live key or keeps a stale one through the swap (#2373 B)", () => {
  const f = legacyFixture();
  const r = f.open(); r.poll();
  expect(seenLayout(f.dir)).toMatchObject({ rowid: true, copying: true });
  const older = olderRelease(f.dir);
  older.reset();
  const live = Array.from({ length: 3000 }, (_, i) => `live${i}\0src\0id${i}`);
  older.raw.transaction(() => { for (const key of live) older.fold(key); })();
  older.raw.close();
  drain(f.dir, r);
  expect(seenLayout(f.dir)).toMatchObject({ rowid: false, copying: false, keys: 3000 });
  const keys = seenKeys(f.dir);
  expect(live.every(key => keys.has(key))).toBe(true);
  expect(keys.has("peer0\0src\0id0")).toBe(false);                                     // a key from before the reset is gone
  r.close();
});

test("an older release's reset that is not refilled leaves an empty key set after the swap (#2373 B)", () => {
  const f = legacyFixture();
  const r = f.open(); r.poll();
  const older = olderRelease(f.dir); older.reset(); older.raw.close();
  drain(f.dir, r);
  expect(seenLayout(f.dir)).toEqual({ rowid: false, copying: false, keys: 0 });
  r.close();
});

test("a copy that cannot take the write lock is deferred: poll returns at once and a later poll finishes it (#2373 C)", () => {
  const f = legacyFixture();
  const r = f.open();
  const holder = new Database(join(f.dir, "hub.db"));
  holder.run("BEGIN IMMEDIATE");
  const started = performance.now();
  expect(r.poll()).toEqual({ bytes: 0, done: true });                                  // nothing to fold, so exactly main's result
  expect(performance.now() - started).toBeLessThan(500);                               // not the 3 s busy timeout
  expect(r.copyError).toBeUndefined();                                                 // a lock held elsewhere is a deferral, not a failure
  expect(seenLayout(f.dir)).toMatchObject({ rowid: true, copying: true });
  holder.run("ROLLBACK"); holder.close();
  drain(f.dir, r);
  expect(seenLayout(f.dir)).toEqual({ rowid: false, copying: false, keys: 5002 });
  r.close();
});

test("the compatibility probe before the copy connection waits only as long as the copy does (#2448)", () => {
  const dir = mkdtempSync(join(tmpdir(), "probe-wait-"));
  const file = join(dir, "hub.db");
  const holder = new Database(file);
  holder.run("CREATE TABLE t (x)"); holder.run("BEGIN EXCLUSIVE");                    // a rollback-journal exclusive lock blocks readers
  const started = performance.now();
  expect(() => assertHubDbCompatible(file, undefined, true)).toThrow();
  expect(performance.now() - started).toBeLessThan(500);                               // not the full hub.db busy timeout
  holder.run("ROLLBACK"); holder.close(); rmSync(dir, { recursive: true, force: true });
});

test("the copy connection's compatibility probe defers on a held exclusive lock and the copy finishes after it (#2448)", () => {
  const f = legacyFixture();
  const r = f.open();
  const holder = new Database(join(f.dir, "hub.db"));
  holder.run("BEGIN EXCLUSIVE");                                                       // rollback-journal mode: readers are blocked too
  const started = performance.now();
  expect(() => (r as unknown as { copyConnection(): Database }).copyConnection()).toThrow();
  expect(performance.now() - started).toBeLessThan(1500);                              // not the 3 s hub.db busy wait
  expect(r.copyError).toBeUndefined();
  holder.run("ROLLBACK"); holder.close();
  drain(f.dir, r);
  expect(seenLayout(f.dir)).toEqual({ rowid: false, copying: false, keys: 5002 });
  expect(r.copyError).toBeUndefined();
  r.close();
});

test("a spent budget with the copy writer open does its cleanup read through that writer, not the main connection's full wait (#2448)", () => {
  const f = legacyFixture();
  const r = f.open(); r.poll();                                                        // the first slice opens the copy writer
  const holder = new Database(join(f.dir, "hub.db"));
  holder.run("BEGIN EXCLUSIVE");
  const started = performance.now();
  (r as unknown as { migrateSeen(deadline: number): void }).migrateSeen(0);            // budget already spent
  expect(performance.now() - started).toBeLessThan(1500);                              // not the 3 s hub.db busy wait
  expect(r.copyError).toBeUndefined();
  holder.run("ROLLBACK"); holder.close();
  drain(f.dir, r);
  expect(seenLayout(f.dir)).toEqual({ rowid: false, copying: false, keys: 5002 });
  r.close();
});

test("a busy writer does not make a fold pass wait on the copy, and the next pass still folds (#2373 C)", () => {
  const f = legacyFixture();
  const r = f.open();
  f.write([[usage("codex", "u9", { inputTokens: 1, totalTokens: 1 })]]);
  expect(r.poll().bytes).toBeGreaterThan(0);                                           // folds, then copies a slice
  const holder = new Database(join(f.dir, "hub.db")); holder.run("BEGIN IMMEDIATE");
  const started = performance.now();
  r.poll();
  expect(performance.now() - started).toBeLessThan(500);
  holder.run("ROLLBACK"); holder.close();
  f.write([[usage("codex", "u10", { inputTokens: 1, totalTokens: 1 })]]);
  expect(r.poll().bytes).toBeGreaterThan(0);                                           // the next pass still folds with the normal busy wait
  drain(f.dir, r);
  expect(recordsOf(f.dir, "codex")).toBe(4);
  r.close();
});

test("a spent pass budget opens no copy transaction and idle polls finish the copy (#2373 4)", () => {
  const f = legacyFixture();
  const r = f.open();
  for (let i = 0; i < 5; i++) r.poll(0);                                               // no budget: nothing is copied
  expect(seenLayout(f.dir)).toMatchObject({ rowid: true, copying: true });
  const raw = new Database(join(f.dir, "hub.db"), { readonly: true });
  expect((raw.query("SELECT after_rowid AS n FROM rollup_seen_copy").get() as { n: number }).n).toBe(0);
  raw.close();
  drain(f.dir, r, 30);
  expect(seenLayout(f.dir)).toEqual({ rowid: false, copying: false, keys: 5002 });
  r.close();
});

test("the loser of a swap returns normally and the layout is swapped once (#2373 3)", () => {
  const f = legacyFixture();
  const a = f.open(), b = f.open();
  a.poll();
  const stale = a as unknown as { copySlice(deadline: number): void };
  drain(f.dir, b);                                                                     // b finishes the copy and the swap while a still believes it is copying
  expect(seenLayout(f.dir)).toEqual({ rowid: false, copying: false, keys: 5002 });
  expect(() => stale.copySlice(Number.POSITIVE_INFINITY)).not.toThrow();               // a's slice rechecks inside its write transaction and does nothing
  expect(() => a.poll()).not.toThrow();
  expect(seenLayout(f.dir)).toEqual({ rowid: false, copying: false, keys: 5002 });
  a.close(); b.close();
});

test("a failure inside the real copy rolls the slice back, is reported, and a later poll retries (#2373 crash)", () => {
  const f = legacyFixture();
  const r = f.open();
  const raw = new Database(join(f.dir, "hub.db"));
  raw.run("CREATE TRIGGER inject_copy BEFORE INSERT ON rollup_seen_wr BEGIN SELECT RAISE(ABORT, 'injected copy failure'); END");
  expect(() => r.poll()).not.toThrow();
  expect(r.copyError).toContain("injected copy failure");
  expect(seenLayout(f.dir)).toMatchObject({ rowid: true, copying: true, keys: 5002 });
  const check = new Database(join(f.dir, "hub.db"), { readonly: true });
  expect((check.query("SELECT after_rowid AS n FROM rollup_seen_copy").get() as { n: number }).n).toBe(0);
  check.close();
  raw.run("DROP TRIGGER inject_copy"); raw.close();
  drain(f.dir, r);
  expect(r.copyError).toBeUndefined();
  expect(seenLayout(f.dir)).toEqual({ rowid: false, copying: false, keys: 5002 });
  r.close();
});

test("a failure inside the real swap leaves the old table whole and a later poll swaps (#2373 crash)", () => {
  const f = legacyFixture(1000);
  const r = f.open();
  for (let i = 0; i < 10 && !(() => { const c = new Database(join(f.dir, "hub.db"), { readonly: true }); try { return (c.query("SELECT after_rowid AS n FROM rollup_seen_copy").get() as { n: number }).n >= 1002; } finally { c.close(); } })(); i++) r.poll();
  // The last statement of the swap, DROP TABLE rollup_seen_copy, fails on a foreign key held by another table, after the table was dropped and the new one renamed.
  (r as unknown as { copyConnection(): Database }).copyConnection().run("PRAGMA foreign_keys = ON");
  const raw = new Database(join(f.dir, "hub.db"));
  raw.run("CREATE TABLE inject_child (id INTEGER REFERENCES rollup_seen_copy(id))"); raw.run("INSERT INTO inject_child VALUES (1)");
  expect(() => r.poll()).not.toThrow();
  expect(r.copyError).toContain("FOREIGN KEY");
  expect(seenLayout(f.dir)).toMatchObject({ rowid: true, copying: true, keys: 1002 });   // the DROP and the RENAME were rolled back with it
  raw.run("DROP TABLE inject_child"); raw.close();
  drain(f.dir, r);
  expect(r.copyError).toBeUndefined();
  expect(seenLayout(f.dir)).toEqual({ rowid: false, copying: false, keys: 1002 });
  r.close();
});

test("dropped rotated segments while the copy runs still end with every live key (#2373 rotation)", () => {
  const f = legacyFixture(3000);
  const r = f.open(); r.poll();
  expect(seenLayout(f.dir)).toMatchObject({ copying: true });
  // A reference on its own database follows the same log through the same steps without any conversion (the synthetic keys match no record).
  const reference = new UsageRollup(join(f.dir, "ref.db"), f.log); reference.catchUp();
  const folded = statSync(f.log).size;                                                 // everything up to here is folded
  f.write([[usage("codex", "lostA", { inputTokens: 1, totalTokens: 1 })]]);              // never folded: its segment is dropped below
  const lost = statSync(f.log).size - folded;
  renameSync(f.log, `${f.log}.${folded}`);
  f.write([[usage("codex", "kept", { inputTokens: 2, totalTokens: 2 })]]);
  const kept = statSync(f.log).size;
  renameSync(f.log, `${f.log}.${folded + lost}`);
  f.write([[usage("codex", "live", { inputTokens: 3, totalTokens: 3 })]]);
  rmSync(`${f.log}.${folded}`);                                                        // retention dropped the oldest segment: the offset is below the first kept one
  expect(kept).toBeGreaterThan(0);
  r.catchUp(); drain(f.dir, r);
  reference.catchUp();
  expect(seenLayout(f.dir)).toMatchObject({ rowid: false, copying: false });
  expect(JSON.stringify(r.dump())).toBe(JSON.stringify(reference.dump()));            // same aggregates and the same stored offset as without a conversion
  reference.close();
  const keys = seenKeys(f.dir);
  for (const id of ["kept", "live", "u1"]) expect(keys.has(`codex\0codex_appserver\0${id}`), id).toBe(true);
  expect(keys.has("codex\0codex_appserver\0lostA")).toBe(false);
  expect(keys.has("peer0\0src\0id0")).toBe(true);
  r.close();
});

test("a task marked private while the copy runs stays private and the copy finishes (#2373 private mark)", () => {
  const f = legacyFixture(3000);
  const r = f.open(); r.poll();
  f.write([[tokens("codex", 9, 5)], [task(5, "in_progress", { pii: true })], [usage("codex", "priv", { inputTokens: 3, totalTokens: 3 }, 5)]]);
  r.catchUp();
  expect(seenLayout(f.dir)).toMatchObject({ rowid: true, copying: true });
  drain(f.dir, r);
  expect(seenLayout(f.dir)).toMatchObject({ rowid: false, copying: false });
  expect(seenKeys(f.dir).has("codex\0codex_appserver\0priv")).toBe(true);
  const fresh = new UsageRollup(join(f.dir, "ref.db"), f.log); fresh.catchUp();
  expect(JSON.stringify((r.dump() as { pii: unknown }).pii)).toBe(JSON.stringify((fresh.dump() as { pii: unknown }).pii));
  expect(JSON.stringify(r.dump())).toBe(JSON.stringify(fresh.dump()));
  r.close(); fresh.close();
});

// #2448 follow-ups: the copy connection is a second writer of hub.db, so it obeys the same schema check and does not outlive the swap.
test("a hub.db written by a newer build is refused by the copy connection, which stays unopened (#2448 AC2)", () => {
  const f = legacyFixture();
  const r = f.open();
  const raw = new Database(join(f.dir, "hub.db"));
  raw.run("UPDATE hub_schema SET schema = 99, required_version = '99.0.0'"); raw.close();
  expect(() => r.poll()).not.toThrow();
  expect(r.copyError).toContain("99.0.0");
  expect((r as unknown as { copyDb: unknown }).copyDb).toBeUndefined();                   // the writable open never happened
  expect(seenLayout(f.dir)).toMatchObject({ rowid: true, copying: true, keys: 5002 });
  const check = new Database(join(f.dir, "hub.db"), { readonly: true });
  expect((check.query("SELECT after_rowid AS n FROM rollup_seen_copy").get() as { n: number }).n).toBe(0);
  check.close(); r.close();
});

test("a schema marker advanced after the first slice stops the next slice before any write (#2454 AC5)", () => {
  const f = legacyFixture();
  const r = f.open(); r.poll();                                                        // the first slice copies and opens the copy writer
  const raw = new Database(join(f.dir, "hub.db"));
  const before = { cursor: raw.query("SELECT after_rowid AS n FROM rollup_seen_copy").get(), copied: raw.query("SELECT count(*) AS n FROM rollup_seen_wr").get() };
  raw.run("UPDATE hub_schema SET schema = 99, required_version = '99.0.0'");
  expect(() => r.poll()).not.toThrow();                                                // an idle log: only the copy slice could write
  expect(r.copyError).toContain("99.0.0");
  expect({ cursor: raw.query("SELECT after_rowid AS n FROM rollup_seen_copy").get(), copied: raw.query("SELECT count(*) AS n FROM rollup_seen_wr").get() }).toEqual(before);
  expect(seenLayout(f.dir)).toMatchObject({ rowid: true, copying: true, keys: 5002 });   // no swap
  raw.close(); r.close();
});

test("a finished copy by another opener clears an old copy error, a busy probe and a skipped pass do not (#2454 AC6)", () => {
  const f = legacyFixture();
  const first = f.open();
  const raw = new Database(join(f.dir, "hub.db"));
  raw.run("CREATE TRIGGER inject_copy BEFORE INSERT ON rollup_seen_wr BEGIN SELECT RAISE(ABORT, 'injected copy failure'); END");
  first.poll();
  expect(first.copyError).toContain("injected copy failure");                          // a failed slice
  raw.run("BEGIN EXCLUSIVE");                                                          // a lock held elsewhere: a deferral, the error stays
  (first as unknown as { migrateSeen(deadline: number): void }).migrateSeen(performance.now() + 1000);
  expect(first.copyError).toContain("injected copy failure");
  (first as unknown as { migrateSeen(deadline: number): void }).migrateSeen(0);        // a skipped pass: the error stays too
  expect(first.copyError).toContain("injected copy failure");
  raw.run("ROLLBACK"); raw.run("DROP TRIGGER inject_copy"); raw.close();
  const second = f.open();                                                             // another opener finishes the swap
  drain(f.dir, second);
  expect(seenLayout(f.dir)).toEqual({ rowid: false, copying: false, keys: 5002 });
  first.poll();
  expect(first.copyError).toBeUndefined();
  first.close(); second.close();
});

test("no copy connection stays open after the swap, and later polls and folds still work (#2448 AC3)", () => {
  const f = legacyFixture();
  const r = f.open();
  const held = r as unknown as { copyDb: Database | undefined };
  r.poll();
  expect(held.copyDb).toBeDefined();                                                    // open while the copy runs
  const during = held.copyDb!;
  drain(f.dir, r);
  expect(seenLayout(f.dir)).toEqual({ rowid: false, copying: false, keys: 5002 });
  expect(held.copyDb).toBeUndefined();
  expect(() => during.query("SELECT 1").get()).toThrow();                               // the connection itself was closed, not just forgotten
  f.write([[usage("codex", "after-swap", { inputTokens: 2, totalTokens: 2 })]]);
  expect(r.poll().bytes).toBeGreaterThan(0);
  expect(held.copyDb).toBeUndefined();
  expect(recordsOf(f.dir, "codex")).toBe(3);
  r.close();
});

test("an opener that lost the swap closes its copy connection on its next poll (#2448 AC3)", () => {
  const f = legacyFixture();
  const a = f.open(), b = f.open();
  const held = a as unknown as { copyDb: Database | undefined };
  a.poll();
  expect(held.copyDb).toBeDefined();
  drain(f.dir, b);                                                                      // b copies the rest and swaps while a still holds its writer
  expect(seenLayout(f.dir)).toEqual({ rowid: false, copying: false, keys: 5002 });
  expect(held.copyDb).toBeDefined();
  a.poll();
  expect(held.copyDb).toBeUndefined();
  expect(seenLayout(f.dir)).toEqual({ rowid: false, copying: false, keys: 5002 });
  a.close(); b.close();
});

test("the daemon logs a repeated copy error once per distinct message and again after it clears (#2448)", () => {
  const dir = mkdtempSync(join(tmpdir(), "ahub-rollup-log-")); dirs.push(dir);
  const lines: string[] = [];
  const rollup = { copyError: undefined as string | undefined, polls: 0, poll() { this.polls++; } };
  const runtime = createDaemonUsageRotation({ board: {} as never, log: line => lines.push(line), opts: { stateDir: dir } as never, researchPending: new Map(), reviewerJournalRows: [],
    startupTimings: { mark() {} } as never, usageRollup: rollup as never });
  const copyLines = () => lines.filter(line => line.includes("dedupe-table copy failed"));
  runtime.pollUsageRollup();
  expect(copyLines()).toHaveLength(0);
  rollup.copyError = "disk I/O error";
  runtime.pollUsageRollup(); runtime.pollUsageRollup(); runtime.pollUsageRollup();
  expect(copyLines()).toHaveLength(1);                                                  // the same message three times: one line
  expect(copyLines()[0]).toContain("disk I/O error");
  rollup.copyError = "database disk image is malformed";
  runtime.pollUsageRollup(); runtime.pollUsageRollup();
  expect(copyLines()).toHaveLength(2);                                                  // a different message is a new line
  rollup.copyError = undefined;
  runtime.pollUsageRollup();
  rollup.copyError = "database disk image is malformed";                                // the message reported last before the recovery
  runtime.pollUsageRollup();
  expect(copyLines()).toHaveLength(3);                                                  // after the copy recovered, the same message is news again
  expect(copyLines()[2]).toContain("database disk image is malformed");
  expect(rollup.polls).toBeGreaterThan(5);
});
