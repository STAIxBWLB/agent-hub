import { readFileSync } from "node:fs";
import { expect, test } from "bun:test";
import { completeMacosShardTimes, MACOS_SHARD_COUNT, shardTimes, type ShardJob } from "../scripts/lib/ci-shards.ts";

const job = (index: number, count = 5): ShardJob => ({
  id: index,
  name: `check (macos-latest) shard ${index}/${count}`,
  conclusion: "success",
  startedAt: "2026-12-01T00:00:00Z",
  completedAt: "2026-12-01T00:15:00Z",
});
const macos = [1, 2, 3, 4, 5].map(index => job(index));

test("timing refresh reads all five macOS jobs in order, ignoring other gates", () => {
  const jobs = [...macos].reverse();
  jobs.push({ ...job(6), name: "check (ubuntu-latest) shard 6/6" });
  jobs.push({ ...job(7), name: "check (macos-latest)" });
  expect(completeMacosShardTimes(shardTimes(jobs))?.map(time => time.id)).toEqual([1, 2, 3, 4, 5]);
});

test("timing refresh rejects incomplete, mixed, reused or duplicate shard results", () => {
  const bad = [
    [1, 2, 3, 4].map(index => job(index, 4)),
    macos.slice(0, -1),
    [...macos.slice(0, -1), job(5, 6)],
    [...macos.slice(0, -1), job(4)],
    [...macos.slice(0, -1), { ...job(5), conclusion: "skipped" }],
    [...macos.slice(0, -1), { ...job(5), completedAt: null }],
  ];
  for (const jobs of bad) expect(completeMacosShardTimes(shardTimes(jobs))).toBeUndefined();
});

test("timing refresh expects the macOS shard count in the check workflow", () => {
  const workflow = Bun.YAML.parse(readFileSync(new URL("../.github/workflows/check.yml", import.meta.url), "utf8")) as {
    jobs: { "macos-shard": { strategy: { matrix: { shard: number[] } } } };
  };
  expect(MACOS_SHARD_COUNT).toBe(workflow.jobs["macos-shard"].strategy.matrix.shard.length);
});
