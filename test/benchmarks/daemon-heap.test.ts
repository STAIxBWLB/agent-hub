import { expect, test } from "bun:test";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { Board } from "../../src/hub/board.ts";
import { DeliveryJournal } from "../../src/hub/delivery-journal.ts";
import { parseFootprint, seedHeapFixture } from "../../scripts/benchmarks/daemon-heap-fixture.ts";
import { realPath } from "../../src/hub/project.ts";
import { stopOwnedProcess } from "../../src/hub/child-process.ts";
import { heapMatrix, measureRun } from "../../scripts/benchmarks/daemon-heap.ts";

for (const blocked of [false, true]) test(`#2128 pre-ready child retains its fixture until exit (signal failure: ${blocked})`, async () => {
  let child: ChildProcessWithoutNullStreams | undefined, root = "", presentAtExit = false;
  let restore: (() => void) | undefined;
  const launch = (cwd: string, env: NodeJS.ProcessEnv) => {
    root = dirname(cwd);
    // Reject the handshake only after the TERM handler is installed. Stay alive despite stdin EOF.
    const proc = spawn(process.execPath, ["-e", `
      process.on("SIGTERM", () => {});
      console.log(JSON.stringify({ ready: 0 }));
      setTimeout(() => process.exit(1), 30000);
    `], { cwd, env });
    child = proc;
    proc.once("exit", () => { presentAtExit = existsSync(join(root, "state", "hub.db")); });
    if (blocked) {
      const kill = proc.kill;
      restore = () => { proc.kill = kill; };
      proc.kill = () => {
        queueMicrotask(() => proc.emit("error", new Error("synthetic signal failure")));
        return false;
      };
    }
    return proc;
  };
  try {
    const run = measureRun({ smoke: true, size: 0, smol: false, copy: false }, new AbortController().signal, launch);
    const failure = await run.then(() => undefined, (error: Error) => error.message);
    expect(failure).toContain(blocked ? "scratch retained" : "child readiness");
    if (blocked) {
      expect(failure).toContain(root);
      expect(child!.exitCode).toBeNull();
      expect(child!.signalCode).toBeNull();
      expect(existsSync(join(root, "state", "hub.db"))).toBe(true);
    } else {
      expect(child!.signalCode).toBe("SIGKILL");
      expect(presentAtExit).toBe(true);
      expect(existsSync(root)).toBe(false);
    }
  } finally {
    restore?.();
    if (blocked) child?.ref();
    if (child) await stopOwnedProcess(child, { termMs: 100 });
    if (root) rmSync(root, { recursive: true, force: true });
  }
}, 20_000);

test("#2128 the readiness deadline reaps a silent child before removing its scratch directory", async () => {
  let child: ChildProcessWithoutNullStreams | undefined, root = "", exited = false;
  try {
    const run = measureRun({ smoke: true, size: 0, smol: false, copy: false }, new AbortController().signal, (cwd, env) => {
      root = dirname(cwd);
      child = spawn(process.execPath, ["-e", "setTimeout(() => process.exit(1), 30000)"], { cwd, env });
      child.once("exit", () => { exited = true; });
      return child;
    }, 100);
    await expect(run).rejects.toThrow("child timeout");
    expect(exited).toBe(true);
    expect(child!.signalCode).toBe("SIGTERM");
    expect(existsSync(root)).toBe(false);
  } finally {
    if (child) await stopOwnedProcess(child);
    if (exited) rmSync(root, { recursive: true, force: true });
  }
}, 20_000);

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
