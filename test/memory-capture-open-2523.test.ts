import { afterEach, expect, setSystemTime, test } from "bun:test";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CaptureStore } from "@staix/agent-mem";
import { MemoryClient } from "../src/memory/client.ts";
import { RecordCapture } from "../src/memory/records.ts";

const DAY = 86400_000, PROJECT = "project-a", start = Date.now();
const hold = JSON.stringify({ offload_hold: true });
const ends: (() => void)[] = [];
afterEach(() => { setSystemTime(); for (const end of ends.splice(0)) end(); });

/** A home whose shard keeps a tool row for one day, with both capture writers on it. */
function rig() {
  const root = mkdtempSync(join(tmpdir(), "ahub-capture-open-")), base = join(root, "memory"), cwd = join(root, "project");
  mkdirSync(cwd);
  const client = new MemoryClient({ project: PROJECT, check() {}, screen: rows => rows, publicText: () => true, capture: () => ({ memoryDir: base }) });
  ends.push(() => { client.close(); rmSync(root, { recursive: true, force: true }); });
  const rows = () => {
    const stored = new CaptureStore({ memoryDir: base, project: PROJECT });
    try { return { dir: stored.dir, excerpts: stored.rows().map(row => row.excerpt).sort() }; } finally { stored.close(); }
  };
  const shard = rows().dir;
  writeFileSync(join(shard, "config.json"), JSON.stringify({ retention_days: 45, tool_retention_days: 1 }));
  const records = new RecordCapture({ eligible: () => true, policy: () => ({ records: true, current: () => true, project: PROJECT, cwd, memoryDir: base, peer: "codex",
    turn: "turn", session: "session", at: new Date().toISOString(), publicText: () => true, denyPath: () => false }) });
  return { root, base, shard, excerpts: () => rows().excerpts,
    tool: (excerpt: string) => client.appendCapture({ project: PROJECT, agent: "local", event: "PostToolUse", excerpt }),
    record: (text: string) => records.finish(`Shared answer\namem: decision | - | ${text}`) };
}
const line = (text: string) => `amem: decision | - | ${text}`;

for (const [name, lose] of [
  ["is cut off in the middle of a write", (file: string) => writeFileSync(file, hold.slice(0, -1))],
  ["holds JSON that is not an object", (file: string) => writeFileSync(file, "[]")],
  ["is not a file", (file: string) => { rmSync(file); mkdirSync(file); }],
  ["lost its read permission", (file: string) => chmodSync(file, 0)],
] as const) test.skipIf(name.includes("permission") && process.getuid?.() === 0)(`#2523 a Record is not stored and deletes nothing while the hold file ${name}`, async () => {
  const r = rig(), file = join(r.base, "capture-config.json");
  writeFileSync(file, hold);
  setSystemTime(start);
  expect(await r.tool("pending")).toHaveProperty("id");
  setSystemTime(start + 3 * DAY);
  lose(file);
  // The answer is still published without its internal line.
  expect(r.record("no hold")).toEqual({ text: "Shared answer\n", accepted: 0, dropped: 1, bytes: 0 });
  rmSync(file, { recursive: true });
  writeFileSync(file, hold);
  expect(r.record("held again").accepted).toBe(1);
  expect(r.excerpts()).toEqual([line("held again"), "pending"].sort());
});

test("#2523 both writers work with every settings file present in the shape agent-mem writes", async () => {
  const r = rig();
  writeFileSync(join(r.base, "formats.json"), JSON.stringify([{ surface: "capture", minReader: "0.1.0", since: "2026-01-01" }]));
  for (const file of [join(r.base, "capture-config.json"), join(r.shard, "capture-config.json")]) writeFileSync(file, hold);
  for (const name of ["settings.json", "amem.config.json"]) writeFileSync(join(r.base, name), "{}");
  setSystemTime(start);
  expect(await r.tool("pending")).toHaveProperty("id");
  expect(r.record("stored").accepted).toBe(1);
  expect(r.excerpts()).toEqual([line("stored"), "pending"].sort());
});

test("#2523 a hold that is turned on while a Record opens the store applies to that Record", async () => {
  const r = rig(), opening = CaptureStore.prototype as unknown as { migrateLegacy(): number }, original = opening.migrateLegacy;
  setSystemTime(start);
  await r.tool("pending");
  setSystemTime(start + 3 * DAY);
  // migrateLegacy is the constructor's last step, after it read the hold.
  opening.migrateLegacy = function () { opening.migrateLegacy = original; writeFileSync(join(r.base, "capture-config.json"), hold); return original.call(this); };
  try { expect(r.record("late hold").accepted).toBe(1); } finally { opening.migrateLegacy = original; }
  expect(r.excerpts()).toEqual([line("late hold"), "pending"].sort());
});

// agent-mem falls back from a linked shard hold to the home's flag, and refuses a linked settings.json or policy.
for (const [name, where, content] of [
  ["shard capture-config.json", (r: ReturnType<typeof rig>) => r.shard, hold],
  ["home settings.json", (r: ReturnType<typeof rig>) => r.base, "{}"],
  ["home amem.config.json", (r: ReturnType<typeof rig>) => r.base, "{}"],
] as const) test(`#2523 a readable link in place of the ${name} stops both writers and deletes nothing`, async () => {
  const r = rig(), file = join(where(r), name.split(" ")[1]!), target = join(r.root, "target.json");
  writeFileSync(join(r.shard, "capture-config.json"), hold);
  setSystemTime(start);
  await r.tool("pending");
  setSystemTime(start + 3 * DAY);
  writeFileSync(target, content);
  rmSync(file, { force: true });
  symlinkSync(target, file);
  expect(await r.tool("linked")).toBeUndefined();
  expect(r.record("linked").accepted).toBe(0);
  rmSync(file);
  renameSync(target, file);
  expect(await r.tool("plain")).toHaveProperty("id");
  expect(r.excerpts()).toEqual(["pending", "plain"]);
});

test("#2523 a hold the home links to still holds, and a change behind the link is followed", async () => {
  const r = rig(), target = join(r.root, "target.json");
  writeFileSync(target, hold);
  symlinkSync(target, join(r.base, "capture-config.json"));
  setSystemTime(start);
  await r.tool("pending");
  setSystemTime(start + 3 * DAY);
  await r.tool("held");
  expect(r.excerpts()).toEqual(["held", "pending"]);
  writeFileSync(target, JSON.stringify({ offload_hold: false }));
  await r.tool("released");
  expect(r.excerpts()).toEqual(["held", "released"]);
});

test("#2523 a settings file over 64 KiB stops capture, one of exactly 64 KiB does not", async () => {
  const r = rig(), file = join(r.base, "capture-config.json");
  writeFileSync(file, hold + " ".repeat(64 * 1024 - hold.length));
  expect(await r.tool("at the bound")).toHaveProperty("id");
  appendFileSync(file, " ");
  expect(await r.tool("past the bound")).toBeUndefined();
});
