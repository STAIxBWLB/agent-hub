import { expect, test } from "bun:test";
import { roadmapIssueStates } from "../src/hub/roadmap-issue-states.ts";

/** Answers as `gh api graphql` does: a null node exits 1 with the data and a NOT_FOUND error. */
function fakeGh(options: { missing?: number[]; fail?: (numbers: number[]) => boolean; hold?: () => Promise<void>; labels?: (n: number) => unknown } = {}) {
  const chunks: number[][] = [];
  let inFlight = 0, peak = 0;
  const gh = async (args: string[]) => {
    const numbers = [...(args.find(a => a.startsWith("query="))?.matchAll(/i(\d+):issue/g) ?? [])].map(m => Number(m[1]));
    chunks.push(numbers); inFlight++; peak = Math.max(peak, inFlight);
    try {
      await options.hold?.();
      if (options.fail?.(numbers)) return { code: 1, stdout: "" };
      const repository: Record<string, unknown> = {}, errors: unknown[] = [];
      for (const n of numbers) {
        if (options.missing?.includes(n)) { repository[`i${n}`] = null; errors.push({ type: "NOT_FOUND", path: ["repository", `i${n}`] }); }
        else repository[`i${n}`] = { number: n, url: `https://github.com/example/repo/issues/${n}`, state: n % 2 ? "OPEN" : "CLOSED", milestone: null,
          labels: options.labels ? options.labels(n) : { pageInfo: { hasNextPage: false }, nodes: [] } };
      }
      return { code: errors.length ? 1 : 0, stdout: JSON.stringify(errors.length ? { data: { repository }, errors } : { data: { repository } }) };
    } finally { inFlight--; }
  };
  return { gh, chunks, peak: () => peak };
}
const refs = (from: number, to: number) => new Set(Array.from({ length: to - from + 1 }, (_, i) => `example/repo#${from + i}`));

test("more than 100 refs resolve in 50-issue chunks, and a NOT_FOUND node leaves only its own ref unknown", async () => {
  const f = fakeGh({ missing: [7] });
  const started = performance.now();
  const states = await roadmapIssueStates(refs(1, 150), f.gh, () => {});
  expect(performance.now() - started).toBeLessThan(5000);
  expect(f.chunks.map(c => c.length).sort()).toEqual([50, 50, 50]);
  expect(states.size).toBe(149); expect(states.has("example/repo#7")).toBe(false);
  expect(states.get("example/repo#2")?.state).toBe("closed"); expect(states.get("example/repo#3")?.state).toBe("open");
});

test("a failed chunk leaves its refs unknown and keeps the others", async () => {
  const f = fakeGh({ fail: numbers => numbers.includes(1120) });
  const states = await roadmapIssueStates(refs(1000, 1149), f.gh, () => {});
  expect(states.size).toBe(100); expect(states.has("example/repo#1120")).toBe(false); expect(states.has("example/repo#1001")).toBe(true);
});

test("the 1,000 ref ceiling reads nothing past the 1,000th ref", async () => {
  const f = fakeGh();
  const states = await roadmapIssueStates(refs(10000, 11199), f.gh, () => {});
  expect(states.size).toBe(1000);
  expect(f.chunks.flat()).not.toContain(11000);
  expect(f.chunks.flat()).toHaveLength(1000);
});

test("at most four chunk reads are in flight", async () => {
  const gate = Promise.withResolvers<void>();
  let started = 0;
  const f = fakeGh({ hold: async () => { started++; if (started === 4) gate.resolve(); if (started <= 4) await gate.promise; } });
  await roadmapIssueStates(refs(1, 400), f.gh, () => {});   // eight chunks
  expect(f.chunks).toHaveLength(8);
  expect(f.peak()).toBe(4);
});

/** #2118: the tracking label reads true only from complete, well-formed label data; anything else is unknown, never false. */
test("the tracking label comes from the same chunk, and unreadable label data is unknown", async () => {
  const labels = (n: number) => n === 1
    ? { pageInfo: { hasNextPage: false }, nodes: [{ name: "bug" }, { name: "Tracking" }] }
    : n === 2 ? { pageInfo: { hasNextPage: false }, nodes: [{ name: "bug" }] }
      : n === 3 ? { pageInfo: { hasNextPage: true }, nodes: [{ name: "bug" }] }
        : n === 4 ? { pageInfo: { hasNextPage: false }, nodes: [{ name: 7 }] }
          : { pageInfo: { hasNextPage: false } };
  const states = await roadmapIssueStates(refs(1, 5), fakeGh({ labels }).gh, () => {});
  // GitHub label names compare case-insensitively, so `Tracking` marks the same issue as `tracking`.
  expect(states.get("example/repo#1")?.tracking).toBe(true);
  expect(states.get("example/repo#2")?.tracking).toBe(false);
  // A cut page, a malformed node and missing nodes are all unknown: rule 2 must not read them as "not tracking".
  expect(states.get("example/repo#3")?.tracking).toBeUndefined();
  expect(states.get("example/repo#4")?.tracking).toBeUndefined();
  expect(states.get("example/repo#5")?.tracking).toBeUndefined();
  expect(states.get("example/repo#1")?.state).toBe("open");
});
