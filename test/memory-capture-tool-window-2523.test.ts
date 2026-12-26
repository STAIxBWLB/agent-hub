import { expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CandidateStore, CaptureStore, MemoryStore } from "@staix/agent-mem";
import { MemoryClient } from "../src/memory/client.ts";

const DAY = 86400_000;

for (const [name, path, keys] of [
  ["shard config.json", (_base: string, shard: string) => join(shard, "config.json"), ["retention_days", "tool_retention_days"]],
  ["home capture-config.json", (base: string) => join(base, "capture-config.json"), ["retention_days", "tool_retention_days"]],
  ["home settings.json", (base: string) => join(base, "settings.json"), ["capture.retention_days", "capture.tool_retention_days"]],
] as const) test(`#2523 a running hub follows a change to only the tool window in the ${name}`, async () => {
  const home = mkdtempSync(join(tmpdir(), "ahub-tool-window-"));
  const store = new MemoryStore({ home }), candidates = new CandidateStore({ home });
  const client = new MemoryClient({ project: "project-a", store, candidates, check() {}, screen: rows => rows, publicText: () => true, log() {}, capture: () => ({ home }) });
  const rows = () => {
    const stored = new CaptureStore({ home, project: "project-a" });
    try { return { dir: stored.dir, excerpts: stored.rows().map(row => row.excerpt).sort() }; } finally { stored.close(); }
  };
  const file = path(store.dir, rows().dir);
  const toolDays = (days: number) => writeFileSync(file, JSON.stringify({ [keys[0]]: 45, [keys[1]]: days }));
  const capture = (excerpt: string) => client.appendCapture({ project: "project-a", agent: "local", event: "PostToolUse", excerpt });
  const start = Date.now();
  try {
    toolDays(1);
    setSystemTime(start);
    await capture("old");
    setSystemTime(start + 3 * DAY);
    toolDays(30);
    await capture("new");
    expect(rows().excerpts).toEqual(["new", "old"]);
    toolDays(1);
    await capture("last");
    expect(rows().excerpts).toEqual(["last", "new"]);
  } finally {
    setSystemTime();
    client.close(); candidates.close(); store.close();
    rmSync(home, { recursive: true, force: true });
  }
});
