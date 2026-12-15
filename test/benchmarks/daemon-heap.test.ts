import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Board } from "../../src/hub/board.ts";
import { DeliveryJournal } from "../../src/hub/delivery-journal.ts";
import { parseFootprint, seedHeapFixture } from "../../scripts/benchmarks/daemon-heap-fixture.ts";
import { realPath } from "../../src/hub/project.ts";
import { heapMatrix } from "../../scripts/benchmarks/daemon-heap.ts";

test("the full matrix pairs every size with a floor and a large --smol control, without copy input", () => {
  const runs = heapMatrix(["--synthetic"]);
  expect(runs).toHaveLength(15);
  expect(runs.every(run => !run.smoke && !run.copy)).toBe(true);
  for (const trial of [1, 2, 3]) {
    expect(runs.filter(r => r.trial === trial).map(r => [r.size, r.smol])).toEqual([
      [0, false], [128, false], [768, false], [2048, false], [2048, true],
    ]);
  }
  expect(heapMatrix(["--project-copy"])).toEqual([{ trial: 1, size: -1, smol: false, copy: true, smoke: false }]);
  expect(heapMatrix(["--smoke", "0"])[0]?.size).toBe(0);
  for (const args of [[], ["--child"], ["--synthetic", "1"], ["--project-copy", "hub.db"], ["--smoke", "2049"]]) {
    expect(() => heapMatrix(args)).toThrow();
  }
});

test("heap benchmark seeds a readable synthetic board and completed journal once", () => {
  const root = realPath(mkdtempSync(join(tmpdir(), "ahub-heap-test-")));
  try {
    mkdirSync(join(root, "project"));
    mkdirSync(join(root, "state"));
    expect(() => seedHeapFixture(root, -1)).toThrow();
    seedHeapFixture(root, 16);
    expect(() => seedHeapFixture(root, 16)).toThrow();
    const file = join(root, "state", "hub.db");
    const board = new Board(file);
    try {
      expect(board.list()).toHaveLength(16);
      expect(board.get(1)?.history).toHaveLength(10);
      expect(board.sweepCandidates().map(row => row.id)).toEqual([16]);
    } finally { board.close(); }
    const journal = new DeliveryJournal({ file, projectRoot: join(root, "project"), projectId: "synthetic", instanceId: "test" });
    try {
      expect(journal.list()).toHaveLength(16);
      expect(journal.unresolved()).toHaveLength(0);
      const row = journal.get("del-15")!;
      expect(row.originals[0]?.body.length).toBe(4096);
      expect(row.out).toEqual(row.originals);
    } finally { journal.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("footprint parser uses the kernel reading and checks both category sums without leaking labels", () => {
  const text = [
    "Dirty  Clean  Reclaimable  Regions  Category",
    "80 B   1 B   35 B  2  App-Specific Tag 1",
    "12 B   3 B    0 B  1  SQLite page cache",
    "8 B    5 B   15 B  3  private-canary",
    "100 B  9 B   50 B  6  TOTAL",
    "phys_footprint: 101 B",
    "phys_footprint_peak: 999 B",
  ].join("\n");
  const result = parseFootprint(text);
  expect(result.physical).toBe(101);
  expect(result.dirty).toMatchObject({ app: 80, sqlite: 12, other: 8 });
  expect(result.reclaimable).toMatchObject({ app: 35, sqlite: 0, other: 15 });
  expect(JSON.stringify(result)).not.toContain("canary");
  for (const source of [text.replace("101 B", "1 MB"), text.replace("50 B", "30 B"), text.replace("100 B", "88 B"), text.replace("TOTAL", "partial")]) {
    expect(() => parseFootprint(source)).toThrow();
  }
});
