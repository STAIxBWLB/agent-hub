// #2573: a memory operation re-resolves the whole profile only when the fence stamp moved or the last full pass is old.
import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as agentMem from "@staix/agent-mem";
import { DEFAULT_CONFIG, startDaemon } from "../src/hub/daemon.ts";
import { FULL_FENCE_MAX_AGE_MS, MEMORY_PROFILE_UNAVAILABLE, MemoryProfileBinding, openProfileMemory } from "../src/hub/memory-profile.ts";
import { realPath } from "../src/hub/project.ts";

const cleanup: (() => unknown)[] = [];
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

test("a sync pass fences in full at its entry and after its transport returns", async () => {
  const root = realPath(mkdtempSync(join(tmpdir(), "ahub-fence-sync-")));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "project"), stateDir = join(cwd, "state"); mkdirSync(stateDir, { recursive: true });
  const prior = { AMEM_HOME: process.env.AMEM_HOME, AGENTHUB_HOME: process.env.AGENTHUB_HOME };
  process.env.AMEM_HOME = join(root, "memory"); process.env.AGENTHUB_HOME = join(root, "hub");
  cleanup.push(() => { for (const [key, value] of Object.entries(prior)) if (value === undefined) delete process.env[key]; else process.env[key] = value; });
  const full = spyOn(MemoryProfileBinding.prototype, "assertCurrentInFull"); cleanup.push(() => full.mockRestore());
  let syncNow: (() => Promise<void>) | undefined, atTransport = -1;
  const daemon = await startDaemon({ cwd, stateDir, projectId: "p-fence", instanceId: "i-fence", controlPort: 0, codexAppPort: 0, codexProxyPort: 0,
    memorySyncTrigger: run => { syncNow = run; },
    memorySync: async () => { atTransport = full.mock.calls.length; return { ok: true, pushed: false, entries: 0 }; },
    config: { ...DEFAULT_CONFIG, batch_ms: 0, snapshots: { ...DEFAULT_CONFIG.snapshots, enabled: false },
      memory: { ...DEFAULT_CONFIG.memory, enabled: false, native: true, sync_interval_min: 10 } } });
  cleanup.push(() => daemon.stop());
  // Open the window first, so a gated fence would be answered without a full check.
  (full.mock.contexts.at(-1) as MemoryProfileBinding).assertCurrentInFull();
  full.mockClear();
  await syncNow!();
  expect(atTransport).toBe(1);
  expect(full.mock.calls.length).toBe(2);
});
