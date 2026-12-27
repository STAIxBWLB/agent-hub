import { expect, test } from "bun:test";
import { reconcileMemoryBatches } from "../src/hub/reconcile-memory-batches.ts";
import { joinProjectIntervals } from "../scripts/benchmarks/loop-stalls-background.ts";
import { checkReport, privacyFindings, REPORT_SCHEMA } from "../scripts/benchmarks/loop-stalls-2287.ts";

test("#2287 only synchronous recovery work is observed, including discovery and the last batch", async () => {
  let active = false, visited = 0;
  const batches: number[] = [];
  function* tasks() {
    for (let i = 0; i < 10; i++) {
      expect(active).toBe(true);
      visited++;
      yield i !== 0;
    }
  }
  const pass = reconcileMemoryBatches(tasks(), new AbortController().signal, batch => {
    expect(active).toBe(false);
    active = true;
    try { return batch(); }
    finally { active = false; batches.push(visited); }
  });
  expect(batches).toEqual([]);
  expect(await pass).toBe(9);
  expect(batches.length).toBeGreaterThanOrEqual(3);
  expect(batches.at(-1)).toBe(10);
  expect(active).toBe(false);
});

test("#2287 only the parent joins closed, named work across projects sharing the same clock", () => {
  const phase = "background:memory-sync";
  const other = { id: "A-3", expected: 100, actual: 510, names: [phase], intervals: [
    { name: phase, start: 100, end: 510 }, { name: "unreported", start: 0, end: 800 },
    { name: phase, start: 100, end: 510, open: true }, { name: phase, start: 100, end: 510, async: true },
  ] };
  const peer = { id: "B-4", expected: 200, actual: 520, names: [], intervals: [] };
  const joined = joinProjectIntervals([{ project: "A", event: other }, { project: "B", event: peer },
    { project: "B", event: { ...peer, id: "B-5", expected: 510, actual: 820 } }]);
  expect(joined.map(r => r.overlap)).toEqual([false, true, false]);
  expect(joined[1]!.event.intervals).toEqual([{ name: "A/" + phase, start: 200, end: 510 }]);
  expect(peer.names).toEqual([]);
  expect(peer.intervals).toEqual([]);
  const report = { schema: REPORT_SCHEMA, case: "shared", lostEvents: 0, events: [joined[1]!.event] };
  expect(checkReport(report).status).toBe("pass");
  expect(checkReport({ ...report, lostEvents: 1 }).status).toBe("incomplete");
  expect(checkReport({ ...report, events: joined.map(row => row.event) }).status).toBe("fail");
  const truncated = joinProjectIntervals([{ project: "A", event: { ...other, truncated: true } }, { project: "B", event: peer }]);
  expect(truncated[1]?.overlap).toBe(false);
  expect(privacyFindings(JSON.stringify(joined))).toEqual([]);
  expect(privacyFindings(JSON.stringify({ joined, unexpected: "private-fixture" }), ["private-fixture"])).toContain("extra");
});
