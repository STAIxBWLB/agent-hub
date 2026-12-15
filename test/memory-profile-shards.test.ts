// #237 (agent-mem#15 T2 host prerequisite): the hub opens a split memory home through openShardStore.
import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as agentMem from "@staix/agent-mem";
import { MemoryStore, appendAlias, appendLifecycle, memoryProjectKey, migrateShards, openShardStore, shardDir, shardKeyHash, userShardDir, type NoteInput } from "@staix/agent-mem";
import { realPath } from "../src/hub/project.ts";
import { MEMORY_PROFILE_UNAVAILABLE, MEMORY_REALM_NOT_ADMITTED, MEMORY_SPLIT_INCOMPLETE, bindProfileMemory, memoryCause, memoryProjectFor, memoryProjectForStore, openProfileMemory, profileOpenCause, selectedMemoryProfile } from "../src/hub/memory-profile.ts";
import { hubMemoryRow } from "../src/cli/doctor-memory-profile.ts";
import { checkMemoryProfiles, evaluateMemoryProfileCheck, formatMemoryProfileCheck, type ProfileEvidence } from "../src/hub/memory-profile-check.ts";
import { goalCommand, memoryCommand } from "../src/cli/memory.ts";

const A = "github.com/example/hub-a", B = "github.com/example/hub-b", C = "github.com/example/hub-new";
const homes: string[] = [];
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });
const note = (project: string, text: string, shared = false): NoteInput => ({ op: "note", project, scope: shared ? "shared" : "project", tier: "long", kind: "contract", peer: "person", source: "person", text, about: [] });

/** An old-layout home with a private note per project and one shared note, before any split. */
function seeded() {
  const home = realPath(mkdtempSync(join(tmpdir(), "hub-memory-shards-")));
  homes.push(home);
  const store = new MemoryStore({ home });
  const ids = { a: store.note(note(A, "alpha private contract")), b: store.note(note(B, "beta private contract")), shared: store.note(note(B, "shared contract", true)) };
  const log = join(store.dir, "log", `${store.machine.id}.jsonl`);
  store.close();
  return { home, memory: join(home, "memory"), log, ids };
}
const split = (memory: string) => migrateShards({ memoryDir: memory, mode: "apply", authorizedPerson: true, tty: true });

test("an unsplit home opens as before, with or without a project key", () => {
  const { home, ids } = seeded();
  const plain = openProfileMemory({ home }), keyed = openProfileMemory({ home, project: A });
  try {
    expect(keyed.store.profile).toEqual(plain.store.profile);
    expect(keyed.store.profile.sharded).toBeUndefined();
    expect(keyed.store.get(ids.b, B)?.text).toBe("beta private contract");
    expect(keyed.binding.status(keyed.store).state).toBe("ready");
  } finally { plain.store.close(); keyed.store.close(); }
});

test("a split home opens this project's shard with the shared overlay, never another project's notes", async () => {
  const { home, memory, ids } = seeded();
  await split(memory);
  const { store, binding } = openProfileMemory({ home, project: A });
  try {
    expect(store.profile).toMatchObject({ sharded: true, shardKey: A });
    expect(store.get(ids.a, A)?.text).toBe("alpha private contract");
    expect(store.get(ids.shared, A)?.text).toBe("shared contract");
    expect(store.get(ids.b, B)).toBeUndefined();
    expect(binding.status(store)).toMatchObject({ state: "ready", profile: "generation" });
    const id = binding.run(() => store.note(note(A, "written after the split")));
    expect(store.get(id, A)?.text).toBe("written after the split");
    expect(() => bindProfileMemory(store)).not.toThrow();
  } finally { store.close(); }
});

test("a project first seen after the split gets its own shard", async () => {
  const { home, memory } = seeded();
  await split(memory);
  const { store, binding } = openProfileMemory({ home, project: C });
  try {
    expect(store.profile).toMatchObject({ sharded: true, shardKey: C });
    const id = binding.run(() => store.note(note(C, "new project contract")));
    expect(store.get(id, C)?.text).toBe("new project contract");
  } finally { store.close(); }
});

test("a split home without a project key refuses", async () => {
  const { home, memory } = seeded();
  await split(memory);
  expect(() => openProfileMemory({ home })).toThrow(MEMORY_PROFILE_UNAVAILABLE);
});

for (const marker of ['{"schema":"agent-mem.shards/v1","phase":"captured"}', "malformed"]) {
  test(`a ${marker === "malformed" ? "malformed" : "captured"} split marker refuses with the resume remedy and reads nothing`, () => {
    const { home, memory, log } = seeded();
    writeFileSync(join(memory, "shards.json"), marker);
    const before = readFileSync(log);
    expect(() => openProfileMemory({ home, project: A })).toThrow(MEMORY_SPLIT_INCOMPLETE);
    expect(() => openProfileMemory({ home })).toThrow(MEMORY_SPLIT_INCOMPLETE);
    expect(readFileSync(log)).toEqual(before);
  });
}

test("a split marker that appears under an open unsplit binding latches it unavailable", () => {
  const { home, memory } = seeded();
  const { store, binding } = openProfileMemory({ home, project: A });
  try {
    writeFileSync(join(memory, "shards.json"), '{"schema":"agent-mem.shards/v1","phase":"captured"}');
    expect(() => binding.run(() => store.note(note(A, "must not append")))).toThrow(MEMORY_PROFILE_UNAVAILABLE);
    expect(binding.status(store).state).toBe("unavailable");
  } finally { store.close(); }
});

test("a split home reached through a symlink opens the same shard the binding resolves", async () => {
  const { home, memory, ids } = seeded();
  const link = join(realPath(mkdtempSync(join(tmpdir(), "hub-memory-link-"))), "home");
  homes.push(join(link, ".."));
  symlinkSync(home, link);
  await split(memory);
  const { store, binding } = openProfileMemory({ home: link, project: A });
  try {
    expect(store.profile).toMatchObject({ sharded: true, shardKey: A, home: memory });
    expect(store.get(ids.a, A)?.text).toBe("alpha private contract");
    expect(binding.status(store).state).toBe("ready");
  } finally { store.close(); }
});

test("ahub memory names the resume remedy on an inactive split instead of the generic profile refusal", async () => {
  const { home, memory } = seeded();
  writeFileSync(join(memory, "shards.json"), '{"schema":"agent-mem.shards/v1","phase":"captured"}');
  const previous = process.env.AMEM_HOME;
  process.env.AMEM_HOME = memory;
  try { await expect(memoryCommand(["list"], home, { person: true })).rejects.toThrow(MEMORY_SPLIT_INCOMPLETE); }
  finally { if (previous === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = previous; }
});

/** A cwd whose raw key is aliased to A, as `amem alias add <raw> <A>` would record it. */
function aliasedCwd(memory: string, machine: string) {
  const cwd = realPath(mkdtempSync(join(tmpdir(), "hub-memory-alias-cwd-")));
  homes.push(cwd);
  const raw = memoryProjectKey(cwd);
  appendAlias(memory, { alias: raw, key: A, actor: "person", machine });
  return { cwd, raw };
}

for (const sharded of [false, true]) test(`the hub binds the alias-resolved project key the amem CLI uses (${sharded ? "split" : "unsplit"} home)`, async () => {
  const { home, memory, ids } = seeded();
  const machine = (() => { const s = new MemoryStore({ home }); try { return s.machine.id; } finally { s.close(); } })();
  if (sharded) await split(memory);
  const { cwd, raw } = aliasedCwd(memory, machine);
  expect(raw).not.toBe(A);
  const project = memoryProjectFor(cwd, { home });
  expect(project).toBe(A);
  const { store, binding } = openProfileMemory({ home, project });
  try {
    expect(store.get(ids.a, project)?.text).toBe("alpha private contract");
    const id = binding.run(() => store.note(note(project, "written by the hub under the canonical key")));
    if (sharded) {
      // What standalone amem opens for this cwd: the canonical shard, which holds the hub's write.
      const amem = openShardStore({ home, project: A });
      try { expect(amem.get(id, A)?.text).toBe("written by the hub under the canonical key"); } finally { amem.close(); }
    } else expect(store.get(id, A)?.project).toBe(A);
  } finally { store.close(); }
});

test("ahub memory reads the alias-resolved project the amem CLI binds", async () => {
  const { home, memory } = seeded();
  const machine = (() => { const s = new MemoryStore({ home }); try { return s.machine.id; } finally { s.close(); } })();
  await split(memory);
  const { cwd } = aliasedCwd(memory, machine);
  const previous = process.env.AMEM_HOME;
  process.env.AMEM_HOME = memory;
  try { expect(await memoryCommand(["list"], cwd, { person: true })).toContain("alpha private contract"); }
  finally { if (previous === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = previous; }
});

// #240: an injected store is bound to its own home, so its alias log, not the ambient home's, names the project.
for (const sharded of [false, true]) test(`ahub memory and goal resolve the alias against an injected store's own home (${sharded ? "split" : "unsplit"} home)`, async () => {
  const { home, memory } = seeded();
  const machine = (() => { const s = new MemoryStore({ home }); try { return s.machine.id; } finally { s.close(); } })();
  if (sharded) await split(memory);
  const { cwd } = aliasedCwd(memory, machine);
  const ambient = realPath(mkdtempSync(join(tmpdir(), "hub-memory-ambient-")));
  homes.push(ambient);
  expect(memoryProjectFor(cwd, { home: ambient })).not.toBe(A); // the ambient home has no such alias
  const previous = process.env.AMEM_HOME;
  process.env.AMEM_HOME = join(ambient, "memory");
  const { store } = openProfileMemory({ home, project: A });
  try {
    expect(await memoryCommand(["list"], cwd, { store, person: true })).toContain("alpha private contract");
    // A goal written through the injected store lands under the injected home's canonical key, not the raw one.
    const created = await goalCommand(["new", "injected goal", "--milestone", "m1"], cwd, { store, person: true });
    expect(created).toContain("injected goal");
    expect(store.goals(A).some(goal => goal.title === "injected goal")).toBe(true);
    expect(await goalCommand(["list"], cwd, { store, person: true })).toContain("injected goal");
  } finally { store.close(); if (previous === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = previous; }
});

// #240 review (P1): a sharded store opened for A must not run as B after the alias moves, through A's shard.
test("an injected sharded store refuses when the alias now resolves to another project, and a later remap latches it", async () => {
  const { home, memory } = seeded();
  const machine = (() => { const s = new MemoryStore({ home }); try { return s.machine.id; } finally { s.close(); } })();
  await split(memory);
  const { cwd, raw } = aliasedCwd(memory, machine);
  const { store } = openProfileMemory({ home, project: A });
  try {
    // Matching alias: the command runs.
    expect(await memoryCommand(["list"], cwd, { store, person: true })).toContain("alpha private contract");
    // The alias moves to B while A's store is still in use: refuse, never operate as B through A's shard.
    appendAlias(memory, { alias: raw, key: B, actor: "person", machine });
    expect(memoryProjectForStore(store, cwd)).toBe(B);
    await expect(memoryCommand(["list"], cwd, { store, person: true })).rejects.toThrow(MEMORY_PROFILE_UNAVAILABLE);
    await expect(goalCommand(["list"], cwd, { store, person: true })).rejects.toThrow(MEMORY_PROFILE_UNAVAILABLE);
    expect(store.list({ project: A }).every(row => !row.text.includes("beta"))).toBe(true);
  } finally { store.close(); }
  // Bound while the alias still matched, then remapped: the live binding latches unavailable instead of writing.
  const other = aliasedCwd(memory, machine);
  const second = openProfileMemory({ home, project: A });
  try {
    const bound = bindProfileMemory(second.store, undefined, other.raw);
    expect(() => bound.binding.assertCurrent()).not.toThrow(); // other.raw -> A still
    appendAlias(memory, { alias: other.raw, key: B, actor: "person", machine });
    expect(() => bound.binding.assertCurrent()).toThrow(MEMORY_PROFILE_UNAVAILABLE);
    expect(bound.binding.status(second.store).state).toBe("unavailable");
  } finally { second.store.close(); }
});

test("a dangling split marker refuses new opens with the resume remedy and latches an open unsplit binding", () => {
  const { home, memory, log } = seeded();
  const { store, binding } = openProfileMemory({ home, project: A });
  try {
    symlinkSync(join(memory, "missing-shards.json"), join(memory, "shards.json"));
    const before = readFileSync(log);
    expect(() => binding.run(() => store.note(note(A, "must not append behind a dangling marker")))).toThrow(MEMORY_PROFILE_UNAVAILABLE);
    expect(binding.status(store).state).toBe("unavailable");
    expect(readFileSync(log)).toEqual(before);
  } finally { store.close(); }
  expect(() => openProfileMemory({ home, project: A })).toThrow(MEMORY_SPLIT_INCOMPLETE);
});

for (const sharded of [false, true]) test(`an alias added under a running binding latches it unavailable (${sharded ? "split" : "unsplit"} home)`, async () => {
  const { home, memory } = seeded();
  const machine = (() => { const s = new MemoryStore({ home }); try { return s.machine.id; } finally { s.close(); } })();
  if (sharded) await split(memory);
  const cwd = realPath(mkdtempSync(join(tmpdir(), "hub-memory-late-alias-")));
  homes.push(cwd);
  const raw = memoryProjectKey(cwd);
  const { store, binding } = openProfileMemory({ home, project: memoryProjectFor(cwd, { home }), projectKey: raw });
  try {
    expect(() => binding.run(() => store.list({ project: raw }))).not.toThrow();
    appendAlias(memory, { alias: raw, key: A, actor: "person", machine });
    expect(() => binding.run(() => store.note(note(raw, "must not write under the superseded key")))).toThrow(MEMORY_PROFILE_UNAVAILABLE);
    expect(binding.status(store).state).toBe("unavailable");
  } finally { store.close(); }
});

// #536: profile-check and status inspection read a split home the way the bound hubs do.
function hubEvidence(home: string, root: string, reported: Record<string, unknown>): ProfileEvidence {
  const project = { id: "p_split", root, stateDir: join(home, "state"), basePort: 4600, pid: 1234, instanceId: "instance-1", pidSignature: "signed-owner" };
  return { project, liveness: "live", canonicalHome: join(home, "memory"),
    descriptor: { url: "ws://127.0.0.1:4601", token: "t", projectId: project.id, instanceId: project.instanceId, cwd: root, pid: 1234, pidSignature: "signed-owner" },
    status: { pid: 1234, projectId: project.id, instanceId: project.instanceId, cwd: root, version: "0.12.40", memoryProfile: { ...reported, agentMemVersion: "0.4.0" } } };
}

test("#536: a split home inspects as the shard generation and a bound hub passes profile-check", async () => {
  const { home, memory } = seeded();
  await split(memory);
  const root = realPath(mkdtempSync(join(tmpdir(), "hub-memory-root-")));
  homes.push(root);
  const key = memoryProjectFor(root, { home });
  const { store, binding } = openProfileMemory({ home, project: key });
  try {
    const bound = binding.status(store);
    const selected = selectedMemoryProfile({ home });
    expect(selected).toMatchObject({ profile: "generation", generation: bound.generation, selectorRevision: bound.selectorRevision, state: "ready" });
    const report = evaluateMemoryProfileCheck({ home: selected.home, profile: selected.profile, generation: selected.generation, selectorRevision: selected.selectorRevision }, [hubEvidence(home, root, bound as unknown as Record<string, unknown>)]);
    expect(report).toMatchObject({ ready: true });
    const stale = evaluateMemoryProfileCheck({ home: selected.home, profile: selected.profile, generation: selected.generation, selectorRevision: selected.selectorRevision }, [hubEvidence(home, root, { ...bound, generation: "c".repeat(32) })]);
    expect(stale.ready).toBe(false);
    expect(stale.daemons[0]?.reason).toBe("running memory binding differs from the selected profile");
  } finally { store.close(); }
});

test("#536: an inactive split reports the resume remedy instead of a profile", () => {
  const { home, memory } = seeded();
  writeFileSync(join(memory, "shards.json"), '{"schema":"agent-mem.shards/v1","phase":"captured"}');
  expect(() => selectedMemoryProfile({ home })).toThrow(MEMORY_SPLIT_INCOMPLETE);
  const report = evaluateMemoryProfileCheck({ home: memory, profile: "shared-v1", selectorRevision: "absent" }, [hubEvidence(home, home, { profile: "shared-v1", state: "ready", selectorRevision: "absent", home: memory })]);
  expect(report.ready).toBe(false);
  expect(report.daemons[0]?.reason).toBe(MEMORY_SPLIT_INCOMPLETE);
});


// #2155: the admission state is a read-only predicate over the home, so the mapping is provable on any machine, with no
// placement activation and no store: only a v3 selector plus a shard without `generation.json` reaches it.
function placementHome(selector: unknown, migration: "none" | "absent" | "present") {
  const home = realPath(mkdtempSync(join(tmpdir(), "hub-memory-admission-")));
  homes.push(home);
  const memory = join(home, "memory"), project = join(memory, "projects", shardKeyHash(A));
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, "project.json"), "{}");
  writeFileSync(join(memory, "shards.json"), '{"schema":"agent-mem.shards/v3","phase":"active"}');
  writeFileSync(join(memory, "profile.json"), typeof selector === "string" ? selector : JSON.stringify(selector));
  if (migration === "present") writeFileSync(join(project, "generation.json"), "{}");
  return { home, memory, project };
}
const failure = new Error("sync placement realm was not activated; review a complete realm inventory before opening a new curated shard");

test("#2155 a v3 selector with no curated generation names the admission step", () => {
  for (const migration of ["none", "absent"] as const) {
    const { memory, project } = placementHome({ schema: "agent-mem.profile/v3" }, migration);
    const before = readdirSync(project).sort();
    const cause = profileOpenCause(memory, A, failure);
    expect(cause).toBeInstanceOf(Error);
    expect((cause as Error).message).toBe(MEMORY_REALM_NOT_ADMITTED);
    expect((cause as Error).message).toContain("amem migrate --sync-placement --admit . --dry-run");
    // Read-only: the check creates no shard, lease or lock.
    expect(readdirSync(project).sort()).toEqual(before);
  }
});

test("#2155 every other open failure keeps its own error", () => {
  const cases = [
    ["a curated generation is present", { schema: "agent-mem.profile/v3" }, "present"],
    ["the selector is not v3", { schema: "agent-mem.profile/v2" }, "none"],
    ["the selector is unreadable", "not json", "none"],
  ] as const;
  for (const [, selector, migration] of cases) {
    const { memory } = placementHome(selector, migration);
    expect(profileOpenCause(memory, A, failure)).toBe(failure);
  }
  // An unsplit home and an unknown project never claim the admission state.
  const unsplit = realPath(mkdtempSync(join(tmpdir(), "hub-memory-admission-")));
  homes.push(unsplit);
  expect(profileOpenCause(unsplit, A, failure)).toBe(failure);
  const { memory } = placementHome({ schema: "agent-mem.profile/v3" }, "none");
  expect(profileOpenCause(memory, undefined, failure)).toBe(failure);
  expect(memoryCause(failure)).toBeUndefined();
});

// AC2: the doctor row for an unbound hub carries the cause and next step, and never a raw error or a path.
test("#2155 doctor names an unbound hub's cause without leaking a path", () => {
  const unbound = { state: "unavailable", home: "/somewhere/private/memory", agentMemVersion: "0.55.0" };
  const caused = hubMemoryRow({ ...unbound, error: MEMORY_REALM_NOT_ADMITTED });
  expect(caused).toMatchObject({ ok: undefined, name: "hub memory" });
  expect(caused?.detail).toContain("amem migrate --sync-placement --admit");
  expect(caused?.detail).toContain("ahub memory profile-check");
  const bare = hubMemoryRow(unbound);
  expect(bare?.detail).toContain("memory handle unavailable; quiesced");
  const raw = hubMemoryRow({ ...unbound, error: "open /somewhere/private/memory/projects/x failed" });
  expect(raw?.detail).not.toContain("/somewhere");
  expect(raw?.detail).toContain("memory handle unavailable");
  expect(hubMemoryRow({ profile: "generation", state: "ready" })).toBeUndefined();
  expect(hubMemoryRow(undefined)).toBeUndefined();
});

const selectionRefusal = /^memory profile unavailable; could not verify the selected profile\. Inspect the profile selector and any user shard, then rerun ahub memory profile-check\.$/;

test("#2157: a retained profile lock preserves only the base selector's fixed migration remedies", async () => {
  const generation = "a".repeat(32), placementHead = "b".repeat(64);
  const owner = { pid: process.pid, signature: "c".repeat(64), token: "d".repeat(32) };
  const unknown = "memory profile unknown; retry the check when the home is accessible and stable";
  const profile = { schema: "agent-mem.profile/v3", generation, placementHead };
  const active = { schema: "agent-mem.shards/v3", phase: "active", generation, placementHead };
  const cases = [
    ["captured", MEMORY_SPLIT_INCOMPLETE],
    ["prune", "An interrupted or still-running public-prune view migration retains profile.lock; wait for it to finish or run amem migrate --public-prune-view --resume."],
    ["activation", "An interrupted or still-running sync-placement activation retains profile.lock; run amem migrate --sync-placement --resume, or amem migrate --sync-placement --abandon only while both markers retain their original v2 bytes."],
    ["renewal", "An interrupted or still-running writer-inventory renewal retains profile.lock; run amem migrate --sync-placement --resume, or amem migrate --sync-placement --abandon only before the first commit-log byte."],
    ["staging", "An interrupted or still-running writer-inventory renewal retains profile.lock and unpublished intent staging; run amem migrate --sync-placement --abandon, then amem migrate --sync-placement --dry-run before another apply."],
    ["plain", unknown],
  ] as const;
  for (const [state, expected] of cases) {
    const { home, memory } = seeded();
    const write = (name: string, data: object) => writeFileSync(join(memory, name), JSON.stringify(data), { mode: 0o600 });
    write("profile.lock", owner);
    // A torn v3 pair can carry a more specific recovery instruction than the split fallback.
    switch (state) {
      case "captured": write("shards.json", { schema: "agent-mem.shards/v1", generation, phase: "captured", selectorRevision: "absent" }); break;
      case "prune": write("public-prune-view.intent.json", { schema: "agent-mem.public-prune-activation/v1", home: memory, generation }); break;
      case "activation": write("sync-placement-activation.json", { schema: "agent-mem.sync-placement-activation/v1", home: memory, epoch: { generation } }); break;
      case "renewal":
        write("profile.json", profile);
        write("sync-placement-writer-renewal.json", { schema: "agent-mem.sync-placement-writer-renewal/v1", home: memory,
          revision: { schema: "agent-mem.sync-placement-writer-revision/v1", generation, epochHash: placementHead } });
        break;
      case "staging":
        write("profile.json", profile);
        write("shards.json", active);
        write("sync-placement-writer-renewal.json.pending-" + placementHead, {});
        break;
      case "plain": write("profile.json", {}); break;
    }
    expect(() => selectedMemoryProfile({ home })).toThrow(new Error(expected));
    if (state === "staging") {
      expect(() => agentMem.readShardedSelection(memory)).toThrow(new Error(expected));
      expect(() => openProfileMemory({ home, project: A })).toThrow(new Error(expected));
    }
    if (state === "captured") {
      expect(() => openProfileMemory({ home, project: A })).toThrow(MEMORY_SPLIT_INCOMPLETE);
      const selected = { home: memory, profile: "shared-v1", selectorRevision: "absent" } as const;
      const report = evaluateMemoryProfileCheck(selected, [hubEvidence(home, home, { ...selected, state: "ready" })]);
      expect(report.daemons[0]?.reason).toBe(MEMORY_SPLIT_INCOMPLETE);
      const prior = process.env.AMEM_HOME;
      process.env.AMEM_HOME = memory;
      try {
        await expect(memoryCommand(["list"], home, { person: true })).rejects.toThrow(MEMORY_SPLIT_INCOMPLETE);
        await expect(goalCommand(["list"], home, { person: true })).rejects.toThrow(MEMORY_SPLIT_INCOMPLETE);
      } finally { if (prior === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = prior; }
    }
    if (state === "activation") {
      const refuse = spyOn(agentMem, "resolveProfile").mockImplementation(() => {
        throw Object.assign(new Error(expected + " private detail " + memory), { name: "SyncPlacementRuntimeError" });
      });
      try {
        expect(() => selectedMemoryProfile({ home })).toThrow(new Error(unknown));
        expect(refuse).toHaveBeenCalled();
      } finally { refuse.mockRestore(); }
    }
    expect(readFileSync(join(memory, "profile.lock"), "utf8")).toBe(JSON.stringify(owner));
  }
});

test("#2157: a malformed selector gives a safe next step and leaves the selector intact", () => {
  const { home, memory } = seeded();
  const selector = join(memory, "profile.json");
  writeFileSync(selector, "{private-selector-detail");
  expect(() => selectedMemoryProfile({ home })).toThrow(selectionRefusal);
  expect(readFileSync(selector, "utf8")).toBe("{private-selector-detail");
});

test("#2157: the package's curated read gate takes precedence over both restart diagnoses", async () => {
  const { home, memory } = seeded();
  const selected = selectedMemoryProfile({ home });
  const missing = { home: memory, state: "unavailable", error: MEMORY_REALM_NOT_ADMITTED };
  const check = (reported: object) => {
    const item = hubEvidence(home, home, { ...reported });
    return checkMemoryProfiles(selected, { registryHome: home, projects: [item.project], probe: async () => item });
  };
  const formats = join(memory, "formats.json");
  const floor = (surface: string, minReader: string) => JSON.stringify([{ surface, minReader, since: "private-detail" }]);
  for (const [contents, remedy] of [
    [floor("curated", "999.0.0"), "Upgrade amem to 999.0.0 or later."],
    [floor("home", "999.0.0"), "Upgrade amem to 999.0.0 or later."],
    [floor("curated", "999.0.0-private-detail"), "Upgrade amem to 999.0.0 or later."],
    ["{private-detail", "Fix or restore the file"],
  ] as const) {
    writeFileSync(formats, contents);
    expect(() => openProfileMemory({ home })).toThrow();
    const before = readdirSync(memory).sort();
    for (const receipt of [missing, { ...selected, state: "unavailable" }]) {
      const report = await check(receipt);
      const row = report.daemons[0]!;
      expect(row.diagnosis).toBe("unopenable");
      expect(row.ready).toBe(receipt === missing);
      expect(row.reason).toContain(remedy);
      expect(row.reason).not.toContain(memory);
      expect(formatMemoryProfileCheck(report)).toContain(row.reason!);
      expect(JSON.stringify(report)).not.toMatch(/private-detail|ahub restart|--admit|deactivate|FormatFloorError/);
    }
    expect(readdirSync(memory).sort()).toEqual(before);
    expect(readFileSync(formats, "utf8")).toBe(contents);
  }
  writeFileSync(formats, floor("capture", "999.0.0"));
  expect((await check(missing)).daemons[0]?.diagnosis).toBe("missing-handle");
  writeFileSync(join(memory, "purge-intent.json"), "{}");
  const pending = await check(missing);
  expect(pending.daemons[0]?.reason).toBe("A local purge is pending; keep the home closed and use amem doctor to check status.");
  expect(formatMemoryProfileCheck(pending)).not.toContain("ahub restart");
});

test("#2157: a damaged shard still refuses, and a verified selection never repairs a failed handle", async () => {
  const { home, memory } = seeded();
  await split(memory);
  const { store, binding } = openProfileMemory({ home, project: A });
  const { cwd, raw } = aliasedCwd(memory, store.machine.id);
  const selected = selectedMemoryProfile({ home });
  const missing = { home: memory, state: "unavailable", error: "private startup exception" };
  const check = (reported: object) => evaluateMemoryProfileCheck(selected, [hubEvidence(home, cwd, { ...reported })]);
  const seal = join(store.dir, "generation-seal.json"), bytes = readFileSync(seal);
  try {
    expect(binding.status(store).state).toBe("ready");
    writeFileSync(seal, "{}");
    expect(() => binding.assertCurrent()).toThrow(MEMORY_PROFILE_UNAVAILABLE);
    const invalidated = binding.status(store);
    expect(invalidated.error).not.toContain("deactivate");
    for (const receipt of [missing, invalidated]) {
      const refused = check(receipt);
      expect(refused.daemons[0]?.diagnosis).toBe("unopenable");
      expect(refused.daemons[0]?.reason).toBe(MEMORY_PROFILE_UNAVAILABLE);
      expect(formatMemoryProfileCheck(refused)).not.toContain("ahub restart");
      expect(readFileSync(seal, "utf8")).toBe("{}");
    }
    const damaged = check({ ...missing, error: MEMORY_REALM_NOT_ADMITTED });
    expect(damaged.daemons[0]?.diagnosis).toBe("unopenable");
    expect(JSON.stringify(damaged)).not.toContain("--admit");
    writeFileSync(seal, bytes);
    const recovered = check({ ...missing, error: MEMORY_SPLIT_INCOMPLETE });
    expect(formatMemoryProfileCheck(recovered)).toStartWith("memory profile-check: ready (1 unbound)");
    expect(JSON.stringify(recovered)).not.toContain("--resume");
    for (const [receipt, diagnosis] of [[missing, "missing-handle"], [invalidated, "invalidated"]] as const) {
      const report = check(receipt), row = report.daemons[0]!;
      expect(row.diagnosis).toBe(diagnosis);
      expect(report.ready).toBe(receipt === missing);
      expect(row.quiesced).toBe(receipt === missing ? true : undefined);
      const text = formatMemoryProfileCheck(report);
      expect(text).toContain("ahub restart --dry-run");
      expect(text).toContain("ahub restart --yes");
      for (const secret of [raw, A, "private startup exception", "deactivate"]) {
        expect(text).not.toContain(secret);
        expect(JSON.stringify(report)).not.toContain(secret);
      }
    }
    expect(() => binding.run(() => store.list({ project: A }))).toThrow(MEMORY_PROFILE_UNAVAILABLE);
    expect(selectedMemoryProfile({ home })).toEqual(selected);
    const overlay = join(userShardDir(memory), "generation-seal.json"), overlayBytes = readFileSync(overlay);
    writeFileSync(overlay, "{}");
    expect(check(invalidated).daemons[0]?.diagnosis).toBe("unopenable");
    expect(() => selectedMemoryProfile({ home })).toThrow(selectionRefusal);
    expect(readFileSync(overlay, "utf8")).toBe("{}");
    writeFileSync(overlay, overlayBytes);
    appendLifecycle(memory, { op: "archive", key: A, machine: store.machine.id, actor: "person" });
    const archived = check(missing);
    expect(archived.daemons[0]?.diagnosis).toBe("unopenable");
    expect(JSON.stringify(archived)).not.toContain(A);
  } finally { store.close(); }
});

test("#2157: inspecting a missing shard creates nothing and a genuine selector change stays blocked", async () => {
  const { home, memory } = seeded();
  const original = openProfileMemory({ home });
  const machine = original.store.machine.id;
  original.store.close();
  await split(memory);
  const selected = selectedMemoryProfile({ home });
  const before = readdirSync(memory, { recursive: true }).sort();
  const missing = evaluateMemoryProfileCheck(selected, [hubEvidence(home, home, { state: "unavailable", home: memory })]);
  expect(missing.daemons[0]?.diagnosis).toBe("unopenable");
  expect(formatMemoryProfileCheck(missing)).not.toContain("ahub restart");
  expect(readdirSync(memory, { recursive: true }).sort()).toEqual(before);
  const { cwd } = aliasedCwd(memory, machine);
  expect(() => original.binding.assertCurrent()).toThrow(MEMORY_PROFILE_UNAVAILABLE);
  const changed = evaluateMemoryProfileCheck(selected, [hubEvidence(home, cwd, { ...original.binding.status() })]);
  expect(changed).toMatchObject({ ready: false, daemons: [{ diagnosis: "selection-changed", ready: false }] });
  expect(formatMemoryProfileCheck(changed)).not.toContain("ahub restart");
});

test("#2157: a revision-only selector change is distinct from an invalidated matching binding", () => {
  const { home, memory } = seeded();
  const { store, binding } = openProfileMemory({ home });
  try {
    const prior = selectedMemoryProfile({ home });
    writeFileSync(join(memory, "profile.json"), JSON.stringify({ schema: "agent-mem.profile/v1", kind: "shared-v1" }));
    const current = selectedMemoryProfile({ home });
    expect(current.profile).toBe(prior.profile);
    expect(current.selectorRevision).not.toBe(prior.selectorRevision);
    const bound = binding.status(store);
    expect(bound.state).toBe("unavailable");
    const evidence = hubEvidence(home, home, { ...bound });
    const changed = evaluateMemoryProfileCheck(current, [evidence]);
    expect(changed.daemons[0]).toMatchObject({ ready: false, diagnosis: "selection-changed" });
    expect(changed.daemons[0]?.nextStep).toMatch(/quiesce.*close.*reopen.*ahub memory profile-check/i);
    expect(formatMemoryProfileCheck(changed)).toContain(changed.daemons[0]!.nextStep!);
    const raced = evaluateMemoryProfileCheck(prior, [evidence]);
    expect(raced.daemons[0]).toMatchObject({ ready: false, diagnosis: "unknown" });
    expect(raced.daemons[0]?.nextStep).toBeUndefined();
    for (const report of [changed, raced]) expect(formatMemoryProfileCheck(report)).not.toContain("ahub restart");
  } finally { store.close(); }
});
