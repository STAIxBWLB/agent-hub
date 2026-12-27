import { expect, test } from "bun:test";
import { reconcileMemoryBatches } from "../src/hub/reconcile-memory-batches.ts";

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
