import { Database } from "bun:sqlite";
import { expect, setSystemTime, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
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
  return { base: store.dir, home, rows, capture, end() { setSystemTime(); client.close(); candidates.close(); store.close(); rmSync(home, { recursive: true, force: true }); } };
}

test("#2523 a policy file that cannot be read stops capture until it is gone", async () => {
  const r = rig(), policy = join(r.base, "amem.config.json");
  try {
    expect(await r.capture("before")).toHaveProperty("id");
    mkdirSync(policy);
    expect(await r.capture("under an unreadable policy")).toBeUndefined();
    rmSync(policy, { recursive: true });
    expect(await r.capture("between")).toHaveProperty("id");
    symlinkSync(join(r.base, "no-such-file"), policy);
    expect(await r.capture("under a dangling link")).toBeUndefined();
    rmSync(policy);
    expect(await r.capture("after")).toHaveProperty("id");
    expect(r.rows().excerpts).toEqual(["after", "before", "between"]);
  } finally { r.end(); }
});

test("#2523 a limit that changes while the store opens applies before that capture deletes anything", async () => {
  const r = rig(), config = join(r.rows().dir, "config.json"), start = Date.now();
  const toolDays = (days: number) => writeFileSync(config, JSON.stringify({ retention_days: 45, tool_retention_days: days }));
  // migrateLegacy is the constructor's last step, after it read its limits.
  const opening = CaptureStore.prototype as unknown as { migrateLegacy(): number; close(): void }, original = opening.migrateLegacy, close = opening.close;
  try {
    toolDays(30);
    setSystemTime(start);
    await r.capture("old");
    setSystemTime(start + 3 * DAY);
    toolDays(1);
    opening.migrateLegacy = function () { opening.migrateLegacy = original; toolDays(30); return original.call(this); };
    expect(await r.capture("new")).toHaveProperty("id");
    expect(r.rows().excerpts).toEqual(["new", "old"]);
    // Settings that never hold still: the capture is skipped, nothing is deleted and no store stays open.
    toolDays(1);
    let opened = 0, closed = 0;
    opening.migrateLegacy = function () { toolDays(++opened + 1); writeFileSync(join(r.base, "settings.json"), " ".repeat(opened) + "{}"); return original.call(this); };
    opening.close = function () { closed++; close.call(this); };
    expect(await r.capture("skipped")).toBeUndefined();
    expect([opened, closed]).toEqual([3, 4]);
    opening.migrateLegacy = original; opening.close = close;
    toolDays(30);
    expect(r.rows().excerpts).toEqual(["new", "old"]);
  } finally { opening.migrateLegacy = original; opening.close = close; r.end(); }
});

test("#2523 a home that refuses this version is left unchanged by the first capture", async () => {
  const r = rig(), identity = join(r.base, "machine.json"), listing = () => readdirSync(r.home, { recursive: true }).sort();
  try {
    rmSync(identity, { force: true });
    writeFileSync(join(r.base, "formats.json"), JSON.stringify([{ surface: "capture", minReader: "99.0.0", since: "2026-12-27" }]));
    const before = listing();
    expect(await r.capture("refused")).toBeUndefined();
    expect(existsSync(identity)).toBe(false);
    expect(listing()).toEqual(before);
    // The refusal came from the floor: without it the same capture is stored and the home gets its identity.
    rmSync(join(r.base, "formats.json"));
    expect(await r.capture("stored")).toHaveProperty("id");
    expect(existsSync(identity)).toBe(true);
  } finally { r.end(); }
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

const hold = JSON.stringify({ offload_hold: true });
for (const [name, lose] of [
  ["is not a file", (file: string) => { rmSync(file); mkdirSync(file); }],
  ["is cut off in the middle of a write", (file: string) => writeFileSync(file, hold.slice(0, -1))],
  ["lost its read permission", (file: string) => chmodSync(file, 0)],
] as const) test.skipIf(name.includes("permission") && process.getuid?.() === 0)(`#2523 a hold file that ${name} stops capture and deletes nothing`, async () => {
  const r = rig(), file = join(r.base, "capture-config.json"), start = Date.now();
  try {
    writeFileSync(join(r.rows().dir, "config.json"), JSON.stringify({ retention_days: 45, tool_retention_days: 1 }));
    writeFileSync(file, hold);
    setSystemTime(start);
    expect(await r.capture("pending")).toHaveProperty("id");
    setSystemTime(start + 3 * DAY);
    lose(file);
    expect(await r.capture("without a readable hold")).toBeUndefined();
    rmSync(file, { recursive: true });
    writeFileSync(file, hold);
    expect(await r.capture("held again")).toHaveProperty("id");
    expect(r.rows().excerpts).toEqual(["held again", "pending"]);
  } finally { r.end(); }
});

test("#2523 a refused home with a damaged machine identity sees no write attempt", async () => {
  const r = rig();
  try {
    writeFileSync(join(r.base, "machine.json"), "{");
    writeFileSync(join(r.base, "formats.json"), JSON.stringify([{ surface: "capture", minReader: "99.0.0", since: "2026-12-27" }]));
    // A temporary file that was linked and removed again still moves the directory's time.
    const old = new Date("2026-01-01T00:00:00Z");
    utimesSync(r.base, old, old);
    expect(await r.capture("refused")).toBeUndefined();
    expect(statSync(r.base).mtimeMs).toBe(old.getTime());
  } finally { r.end(); }
});
