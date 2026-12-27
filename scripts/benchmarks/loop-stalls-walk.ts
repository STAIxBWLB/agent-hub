// #2287. Load the real snapshot bindings only after the disposable child has installed its filesystem counters.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { initShadow, repoOf, snapshot } from "../../src/hub/snapshots.ts";
import type { git, round } from "./loop-stalls-2287.ts";

export async function measureSnapshotWalk(
  root: string, replay: { git: typeof git; round: typeof round },
  counts: { lstatSync: number; readdirSync: number }, watch: (prefix: string) => void,
) {
  const rows = [];
  for (const shadow of [false, true]) {
    const cwd = join(root, shadow ? "shadow" : "tracked");
    mkdirSync(cwd);
    if (shadow) initShadow(cwd);
    else replay.git(cwd, "init", "--quiet");
    const repo = repoOf(cwd);
    if (!repo) throw new Error("repository not ready");
    const tree = join(cwd, "src");
    mkdirSync(tree);
    for (let i = 0; i < 512; i++) writeFileSync(join(tree, i + ".ts"), "export default " + i);
    if (!shadow) replay.git(cwd, "add", "src");
    const before = snapshot(repo);
    writeFileSync(join(tree, "0.ts"), "export default 'changed'");
    const after = snapshot(repo);
    if (!before || !after || before === after) throw new Error("snapshot trigger unverified");
    for (const enabled of [false, true]) {
      counts.lstatSync = counts.readdirSync = 0;
      watch((shadow ? repo.dir : tree) + "/");
      const cpu = process.cpuUsage(), start = performance.now();
      for (let i = 0; i < 5; i++) {
        if (enabled) {
          const current = repoOf(cwd);
          if (!current || snapshot(current) !== after) throw new Error("walk control unstable");
        }
        await Bun.sleep(100);
      }
      const ms = performance.now() - start, used = process.cpuUsage(cpu);
      watch("");
      if (shadow && enabled && (!counts.lstatSync || !counts.readdirSync)) throw new Error("walk probe inactive");
      rows.push({ enabled, directory: shadow ? ".agenthub/shadow.git" : "src", ...counts, ms: replay.round(ms),
        callsPerMinute: replay.round((counts.lstatSync + counts.readdirSync) * 60_000 / ms),
        processCpuShare: replay.round((used.user + used.system) / 1000 / ms, 4) });
    }
  }
  return rows;
}
