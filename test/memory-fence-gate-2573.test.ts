// #2573: a memory operation re-resolves the whole profile only when the fence stamp moved or the last full pass is old.
import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as agentMem from "@staix/agent-mem";
import { aliasLogPath, appendAlias } from "@staix/agent-mem";
import { Board } from "../src/hub/board.ts";
import { createDaemonStartupMemory } from "../src/hub/daemon-startup-memory.ts";
import { DEFAULT_CONFIG, quietSyncError } from "../src/hub/daemon.ts";
import { FULL_FENCE_MAX_AGE_MS, MEMORY_PROFILE_UNAVAILABLE, MemoryProfileBinding, openProfileMemory } from "../src/hub/memory-profile.ts";
import { memorySyncView } from "../src/hub/memory-sync-state.ts";
import { realPath } from "../src/hub/project.ts";
import { loadRouting } from "../src/hub/routing.ts";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

function bound() {
  const home = realPath(mkdtempSync(join(tmpdir(), "hub-fence-gate-")));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  openProfileMemory({ home }).store.close();
  let now = 1_000;
  const causes: string[] = [];
  const binding = new MemoryProfileBinding({ home }, (_message, cause) => { causes.push(cause); }, undefined, () => now);
  const resolve = spyOn(agentMem, "resolveProfile"); cleanup.push(() => resolve.mockRestore());
  resolve.mockClear();
  return { home, binding, causes, resolve, advance: (ms: number) => { now += ms; } };
}

test("repeated fences on an unchanged home resolve the profile once per window", () => {
  const { binding, resolve, advance } = bound();
  for (let i = 0; i < 50; i++) binding.assertCurrent();
  expect(resolve).toHaveBeenCalledTimes(1);
  advance(FULL_FENCE_MAX_AGE_MS - 1); binding.assertCurrent();
  expect(resolve).toHaveBeenCalledTimes(1);
  // The window runs from the last full pass; an answer from the gate does not extend it.
  advance(1); binding.assertCurrent(); binding.assertCurrent();
  expect(resolve).toHaveBeenCalledTimes(2);
});

test("an ordinary capture queue in the home keeps the reuse; an unfinished intent stops it", () => {
  const { binding, resolve } = bound();
  mkdirSync(join(binding.home, "ingest-pending"));
  for (let i = 0; i < 5; i++) binding.assertCurrent();
  expect(resolve).toHaveBeenCalledTimes(1);
  for (const name of ["sync-placement-writer-renewal.json", `placement-realm-intent-${"a".repeat(64)}.json.pending-1`, ".placement-remote-adoption-1", "purge-intent.json"]) {
    const path = join(binding.home, name);
    Bun.sleepSync(20);   // past the filesystem's timestamp tick, so the new name moves the directory's stamp
    writeFileSync(path, "{}");
    resolve.mockClear();
    // The library's own reaction to the file is not the subject here, only that no earlier pass answers.
    for (let i = 0; i < 3; i++) try { binding.assertCurrent(); } catch { /* refused in full */ }
    expect({ name, full: resolve.mock.calls.length > 1 || binding.fenceStamp() === "unavailable" }).toEqual({ name, full: true });
    rmSync(path);
  }
});

test("a change the stamp covers is refused by the next fence inside the window", () => {
  const { home, binding, causes } = bound();
  binding.assertCurrent();
  writeFileSync(join(home, "memory", "profile.json"), "{invalid");
  expect(() => binding.assertCurrent()).toThrow(MEMORY_PROFILE_UNAVAILABLE);
  expect(() => binding.assertCurrent()).toThrow(MEMORY_PROFILE_UNAVAILABLE);
  expect(causes).toEqual(["metadata-read"]);
});

test("damage the stamp does not cover is refused once the window ends, and at once by the full fence", () => {
  for (const full of [false, true]) {
    const { binding, causes, resolve, advance } = bound();
    binding.assertCurrent();
    resolve.mockImplementation(() => { throw new Error("placement archive damaged"); });
    expect(() => binding.assertCurrent()).not.toThrow();
    if (!full) advance(FULL_FENCE_MAX_AGE_MS);
    expect(() => full ? binding.assertCurrentInFull() : binding.assertCurrent()).toThrow(MEMORY_PROFILE_UNAVAILABLE);
    expect(causes).toEqual(["metadata-read"]);
    resolve.mockRestore();
  }
});

test("a change made while a full fence runs is seen by the next fence", () => {
  const { home, binding, resolve } = bound();
  const real = resolve.getMockImplementation() ?? agentMem.resolveProfile;
  resolve.mockRestore();
  const during = spyOn(agentMem, "resolveProfile"); cleanup.push(() => during.mockRestore());
  const original = real;
  let first = true;
  during.mockImplementation(((...args: Parameters<typeof agentMem.resolveProfile>) => {
    const profile = original(...args);
    if (first) { first = false; writeFileSync(join(home, "memory", "profile.json"), "{invalid"); }
    return profile;
  }) as typeof agentMem.resolveProfile);
  binding.assertCurrent();
  expect(() => binding.assertCurrent()).toThrow(MEMORY_PROFILE_UNAVAILABLE);
});

test("an alias log behind a link is never answered from an earlier pass: the link's stamp does not see its target change", () => {
  const { home, binding: { home: memoryDir }, causes } = bound(), project = "github.com/example/fence-gate";
  const log = aliasLogPath(memoryDir), outside = join(home, "elsewhere.jsonl");
  const remap = (alias: string) => { appendAlias(memoryDir, { alias, key: "github.com/example/target", actor: "person", machine: "fence-gate" }); return readFileSync(log, "utf8"); };
  const before = remap("github.com/example/other"), after = remap(project);
  writeFileSync(outside, before); rmSync(log); symlinkSync(outside, log);
  const binding = new MemoryProfileBinding({ home, project, projectKey: project }, (_message, cause) => { causes.push(cause); }, undefined, () => 1_000);
  binding.assertCurrent();
  writeFileSync(outside, after);
  expect(() => binding.assertCurrent()).toThrow(MEMORY_PROFILE_UNAVAILABLE);
  expect(causes).toEqual(["alias-changed"]);
});

for (const outcome of ["success", "writer refusal", "policy change", "lost binding"] as const)
  test(`a sync pass fences in full at its entry and after its transport returns: ${outcome}`, async () => {
    const root = realPath(mkdtempSync(join(tmpdir(), "ahub-fence-sync-")));
    cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const cwd = join(root, "project"), stateDir = join(cwd, "state"); mkdirSync(stateDir, { recursive: true });
    const prior = { AMEM_HOME: process.env.AMEM_HOME, AGENTHUB_HOME: process.env.AGENTHUB_HOME };
    process.env.AMEM_HOME = join(root, "memory"); process.env.AGENTHUB_HOME = join(root, "hub");
    cleanup.push(() => { for (const [key, value] of Object.entries(prior)) if (value === undefined) delete process.env[key]; else process.env[key] = value; });
    const full = spyOn(MemoryProfileBinding.prototype, "assertCurrentInFull"); cleanup.push(() => full.mockRestore());
    let atTransport = -1, policy = "before";
    const board = new Board(join(stateDir, "hub.db")); cleanup.push(() => board.close());
    const memory = createDaemonStartupMemory({
      opts: { cwd, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0, memorySync: async (_store, options) => {
        atTransport = full.mock.calls.length;
        if (outcome === "writer refusal") try { options!.placementAttestation!(); } catch { /* the transport returns a generic result */ }
        if (outcome === "policy change") policy = "after";
        if (outcome === "lost binding") writeFileSync(join(memory.memoryBinding!.home, "profile.json"), "{invalid");
        return { ok: outcome !== "writer refusal", pushed: false, entries: 0 };
      } },
      board, config: { ...DEFAULT_CONFIG, memory: { ...DEFAULT_CONFIG.memory, native: true } },
      startupCleanup: cleanup, activeRouting: () => loadRouting(cwd), stopping: false, controlWriteTelemetry: undefined,
      memorySyncPolicyVersion: () => policy, memoryProblem: undefined, quietSyncError, log: () => {},
    });
    // Open the window first, so a gated fence would be answered without a full check.
    memory.memoryBinding!.assertCurrentInFull();
    full.mockClear();
    await memory.syncNow();
    expect(atTransport).toBe(1);
    expect(full.mock.calls.length).toBe(2);
    expect(memorySyncView(memory.memorySyncState, "enabled")).toMatchObject(
      { success: { state: "ok" }, "writer refusal": { state: "failed", cause: "writer" }, "policy change": { state: "failed", cause: "binding" },
        "lost binding": { state: "failed", cause: "binding" } }[outcome]);
  });
