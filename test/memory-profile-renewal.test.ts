import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryStore, memoryProjectKey, migrateShards, readEffectiveSyncPlacementWriters, readShardedSelection, realPath, resolveShardProfile } from "@staix/agent-mem";
import { AGENT_MEM_VERSION, MEMORY_PROFILE_UNAVAILABLE, MEMORY_REALM_NOT_ADMITTED, openProfileMemory, selectedMemoryProfile } from "../src/hub/memory-profile.ts";
import { VERSION } from "../src/version.ts";
import { evaluateMemoryProfileCheck } from "../src/hub/memory-profile-check.ts";

test("#2157: a same-epoch writer renewal keeps a live binding ready, and a real shard-seal failure still invalidates it", async () => {
  // Only the installed package's test seam can stop synchronously inside a real renewal.
  const src = dirname(fileURLToPath(import.meta.resolve("@staix/agent-mem")));
  const { activatePublicPruneView } = await import(join(src, "memory/public-prune-activation.ts"));
  const { activateSyncPlacement } = await import(join(src, "memory/sync-placement-activation.ts"));
  const { applyRealmAdmission } = await import(join(src, "memory/sync-placement-realm-admission.ts"));
  const root = realPath(mkdtempSync(join(tmpdir(), "ahub-renewal-"))), memoryDir = join(root, "memory");
  const prior = process.env.AMEM_HOME;
  process.env.AMEM_HOME = memoryDir;
  try {
    const seed = new MemoryStore({ memoryDir, deferPromotions: true });
    try {
      seed.note({ op: "note", project: "github.com/example/seed", scope: "project", tier: "long", kind: "contract",
        peer: "person", source: "person", text: "initial project", about: [] });
    } finally { seed.close(); }
    const migration = { memoryDir, mode: "apply" as const, authorizedPerson: true, tty: true };
    await migrateShards(migration);
    await activatePublicPruneView(migration);
    writeFileSync(join(memoryDir, "formats.json"), JSON.stringify([{ surface: "home", minReader: "0.22.0", since: "2026-11-06" }]), { mode: 0o600 });
    const ownRoot = dirname(src);
    await activateSyncPlacement({ memoryDir, mode: "apply", ownRoot, writerRoots: [ownRoot], authorize: () => true });
    const project = memoryProjectKey(root), options = { project, projectKey: project, deferPromotions: true };
    const selected = selectedMemoryProfile();
    const identity = { projectId: "p_fixture", instanceId: "fixture", pid: 1234, cwd: root };
    const check = (memoryProfile: unknown) => evaluateMemoryProfileCheck(selectedMemoryProfile(), [{
      project: { id: identity.projectId, root, stateDir: root, basePort: 4600, pid: identity.pid, instanceId: identity.instanceId, pidSignature: "signed" },
      descriptor: { ...identity, url: "ws://127.0.0.1:4601", token: "t", pidSignature: "signed" },
      liveness: "live", canonicalHome: memoryDir, status: { ...identity, version: VERSION, memoryProfile },
    }]).daemons[0];
    const missing = { state: "unavailable", home: memoryDir, agentMemVersion: AGENT_MEM_VERSION };
    const refused = { ...missing, error: MEMORY_REALM_NOT_ADMITTED };
    expect(() => openProfileMemory(options)).toThrow(MEMORY_REALM_NOT_ADMITTED);
    const before = check(missing);
    expect(before?.reason).toContain(MEMORY_REALM_NOT_ADMITTED);
    expect(check(refused)?.reason).toContain(MEMORY_REALM_NOT_ADMITTED);
    // An admitted extension makes the shard's inventory check re-read writer history.
    await applyRealmAdmission(memoryDir, project, { mode: "apply" });
    const after = check(missing);
    const resumed = check(refused);
    expect(resumed).toMatchObject({ diagnosis: "missing-handle", quiesced: true });
    expect(resumed?.reason).toContain("ahub restart --dry-run");
    expect(JSON.stringify(resumed)).not.toContain("--admit");
    expect(refused.error).toBe(MEMORY_REALM_NOT_ADMITTED);
    const { store, binding } = openProfileMemory(options);
    try {
      const writer = join(root, "writer");
      for (const dir of ["src", "bin"]) mkdirSync(join(writer, dir), { recursive: true, mode: 0o700 });
      writeFileSync(join(writer, "package.json"), JSON.stringify({ name: "@staix/agent-mem", version: AGENT_MEM_VERSION }), { mode: 0o600 });
      for (const file of ["src/index.ts", "bin/amem.js"]) writeFileSync(join(writer, file), "// synthetic writer\n", { mode: 0o700 });
      let locked: ReturnType<typeof check> = undefined;
      const samples: unknown[] = [];
      const sample = (stage: string) => {
        const inspect = (read: () => unknown) => {
          try { read(); return "ok"; } catch (error) { return (error as NodeJS.ErrnoException).code ?? (error as Error).name; }
        };
        // Force the same full entry fence even when successive directory changes share a filesystem tick.
        try { binding.assertCurrent(); } catch { /* Read back the sticky state below. */ }
        samples.push([stage, existsSync(join(memoryDir, "profile.lock")), inspect(() => readShardedSelection(memoryDir)),
          inspect(() => readEffectiveSyncPlacementWriters(memoryDir)), inspect(() => resolveShardProfile(memoryDir, { project })),
          binding.status(store).state]);
        if (stage === "intent-cleared") locked = check(binding.status(store));
      };
      expect(binding.status(store).state).toBe("ready");
      const renewed = await activateSyncPlacement({ memoryDir, mode: "apply", ownRoot, writerRoots: [ownRoot, writer],
        authorize: () => { sample("lock"); return true; },
        renewalCheckpoint: (stage: string) => { if (["intent-started", "intent-published", "intent-cleared"].includes(stage)) sample(stage); },
      });
      expect(renewed).toMatchObject({ renewed: true, epochHash: binding.profile.placementHead, sequence: 1 });
      // The v3 selector remains readable and the writer inventory still reads staging, then pending. Since agent-mem 0.61.0 (agent-mem#876)
      // sealed profile checks stay available during a same-epoch renewal, so the shard check and the live binding stay ok and ready.
      expect(samples).toEqual([
        ["lock", true, "ok", "ok", "ok", "ready"],
        ["intent-started", true, "ok", "staging", "ok", "ready"],
        ["intent-published", true, "ok", "pending", "ok", "ready"],
        ["intent-cleared", true, "ok", "ok", "ok", "ready"],
      ]);
      expect(selectedMemoryProfile()).toEqual(selected);
      expect(locked).toMatchObject({ ready: true, memoryProfile: { state: "ready" } });
      expect(binding.status(store).state).toBe("ready");
      expect(() => binding.assertCurrent()).not.toThrow();
      expect(before).toMatchObject({ diagnosis: "unopenable", quiesced: true });
      expect(after).toMatchObject({ diagnosis: "missing-handle", quiesced: true });
      expect(check(binding.status(store))).toMatchObject({ ready: true });
      // A real cause still invalidates the binding: the shard seal goes unreadable for a moment, then is restored.
      const seal = join(memoryDir, "shards.json"), sealed = readFileSync(seal);
      rmSync(seal);
      try { binding.assertCurrent(); } catch { /* The sticky state is read below. */ }
      writeFileSync(seal, sealed, { mode: 0o600 });
      expect(binding.status(store).state).toBe("unavailable");
      expect(check(binding.status(store))).toMatchObject({ diagnosis: "invalidated", ready: false });
      expect(() => binding.assertCurrent()).toThrow(MEMORY_PROFILE_UNAVAILABLE);
    } finally { store.close(); }
  } finally {
    if (prior === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = prior;
    rmSync(root, { recursive: true, force: true });
  }
});
