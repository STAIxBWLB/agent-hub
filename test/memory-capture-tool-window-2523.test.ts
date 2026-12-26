import { Database } from "bun:sqlite";
import { expect, setSystemTime, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

test("#2523 a running hub follows an offload hold that is turned on for one shard", async () => {
  const home = mkdtempSync(join(tmpdir(), "ahub-offload-hold-"));
  const store = new MemoryStore({ home }), candidates = new CandidateStore({ home });
  const client = new MemoryClient({ project: "project-a", store, candidates, check() {}, screen: rows => rows, publicText: () => true, log() {}, capture: () => ({ home }) });
  const rows = () => {
    const stored = new CaptureStore({ home, project: "project-a" });
    try { return { dir: stored.dir, excerpts: stored.rows().map(row => row.excerpt).sort() }; } finally { stored.close(); }
  };
  const shard = rows().dir, start = Date.now();
  const capture = (excerpt: string) => client.appendCapture({ project: "project-a", agent: "local", event: "PostToolUse", excerpt });
  try {
    writeFileSync(join(shard, "config.json"), JSON.stringify({ retention_days: 45, tool_retention_days: 1 }));
    setSystemTime(start);
    await capture("pending");
    writeFileSync(join(shard, "capture-config.json"), JSON.stringify({ offload_hold: true }));
    setSystemTime(start + 3 * DAY);
    await capture("new");
    expect(rows().excerpts).toEqual(["new", "pending"]);
  } finally {
    setSystemTime();
    client.close(); candidates.close(); store.close();
    rmSync(home, { recursive: true, force: true });
  }
});

/** One capture client on its own home, with a reader for what the shard kept. */
function rig() {
  const home = mkdtempSync(join(tmpdir(), "ahub-capture-reopen-"));
  const store = new MemoryStore({ home }), candidates = new CandidateStore({ home });
  const client = new MemoryClient({ project: "project-a", store, candidates, check() {}, screen: rows => rows, publicText: () => true, log() {}, capture: () => ({ home }) });
  const rows = () => {
    const stored = new CaptureStore({ home, project: "project-a" });
    try { return { dir: stored.dir, excerpts: stored.rows().map(row => row.excerpt).sort() }; } finally { stored.close(); }
  };
  const capture = (excerpt: string) => client.appendCapture({ project: "project-a", agent: "local", event: "PostToolUse", excerpt });
  return { base: store.dir, rows, capture, end() { setSystemTime(); client.close(); candidates.close(); store.close(); rmSync(home, { recursive: true, force: true }); } };
}

test("#2523 a policy file that cannot be read stops capture until it is gone", async () => {
  const r = rig(), policy = join(r.base, "amem.config.json");
  try {
    expect(await r.capture("before")).toHaveProperty("id");
    mkdirSync(policy);
    expect(await r.capture("under an unreadable policy")).toBeUndefined();
    rmSync(policy, { recursive: true });
    expect(await r.capture("after")).toHaveProperty("id");
    expect(r.rows().excerpts).toEqual(["after", "before"]);
  } finally { r.end(); }
});

test("#2523 a limit that changes while the store opens applies at the next capture", async () => {
  const r = rig(), config = join(r.rows().dir, "config.json"), start = Date.now();
  const toolDays = (days: number) => writeFileSync(config, JSON.stringify({ retention_days: 45, tool_retention_days: days }));
  // migrateLegacy is the constructor's last step, after it read its limits.
  const opening = CaptureStore.prototype as unknown as { migrateLegacy(): number }, original = opening.migrateLegacy;
  try {
    toolDays(1);
    setSystemTime(start);
    opening.migrateLegacy = function () { opening.migrateLegacy = original; toolDays(30); return original.call(this); };
    await r.capture("old");
    setSystemTime(start + 3 * DAY);
    await r.capture("new");
    expect(r.rows().excerpts).toEqual(["new", "old"]);
  } finally { opening.migrateLegacy = original; r.end(); }
});

test("#2523 a store that opened under another writer's lock is replaced once the lock is gone", async () => {
  const r = rig(), file = join(r.rows().dir, "capture.db");
  // A database without its schema yet: another process is creating the shard.
  for (const suffix of ["", "-wal", "-shm"]) rmSync(file + suffix, { force: true });
  const writer = new Database(file);
  try {
    writer.run("BEGIN EXCLUSIVE");
    expect(await r.capture("while locked")).toEqual({ spooled: true });
    writer.run("ROLLBACK");
    expect(await r.capture("after the lock")).toHaveProperty("id");
    expect(r.rows().excerpts).toEqual(["after the lock", "while locked"]);
  } finally { writer.close(); r.end(); }
});
