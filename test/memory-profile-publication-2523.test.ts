import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryStore, memoryProjectKey, migrateShards, realPath } from "@staix/agent-mem";
import { MEMORY_PROFILE_UNAVAILABLE, openProfileMemory } from "../src/hub/memory-profile.ts";

test("#2523: a sync publishing during the profile check keeps the binding ready, and a damaged journal still latches it", async () => {
  // The package's own activation steps build an admitted placement home; the root entry does not export them.
  const src = dirname(fileURLToPath(import.meta.resolve("@staix/agent-mem")));
  const { activatePublicPruneView } = await import(join(src, "memory/public-prune-activation.ts"));
  const { activateSyncPlacement } = await import(join(src, "memory/sync-placement-activation.ts"));
  const { applyRealmAdmission } = await import(join(src, "memory/sync-placement-realm-admission.ts"));
  const { releasePlacementStorageCaches } = await import(join(src, "memory/sync-placement-journal-storage.ts"));
  const root = realPath(fs.mkdtempSync(join(tmpdir(), "ahub-publication-"))), memoryDir = join(root, "memory");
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
    fs.writeFileSync(join(memoryDir, "formats.json"), JSON.stringify([{ surface: "home", minReader: "0.22.0", since: "2026-11-06" }]), { mode: 0o600 });
    const ownRoot = dirname(src);
    await activateSyncPlacement({ memoryDir, mode: "apply", ownRoot, writerRoots: [ownRoot], authorize: () => true });
    const project = memoryProjectKey(root);
    await applyRealmAdmission(memoryDir, project, { mode: "apply" });
    const { store, binding } = openProfileMemory({ project, projectKey: project, deferPromotions: true });
    try {
      const epochs = join(memoryDir, "sync-placement", "epochs"), dir = join(epochs, fs.readdirSync(epochs)[0]!);
      const slot = join(dir, `publication-${"c".repeat(64)}-receipt.json`);
      // Publish between the check's two inventory scans, as a sync in another process does.
      const open = fs.openSync;
      let published = 0;
      const publishDuringCheck = () => {
        releasePlacementStorageCaches();
        const spy = spyOn(fs, "openSync").mockImplementation(((name: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
          if (name === join(dir, "activation.json") && spy.mock.calls.length) { spy.mockRestore(); published++; fs.appendFileSync(slot, String(published), { mode: 0o600 }); }
          return open(name, flags, mode);
        }) as typeof fs.openSync);
        try { binding.assertCurrentInFull(); } finally { spy.mockRestore(); }
      };
      for (const expected of [1, 2]) { // the slot is created, then rewritten
        expect(publishDuringCheck).not.toThrow();
        expect(published).toBe(expected);
        expect(binding.status(store).state).toBe("ready");
      }
      fs.appendFileSync(join(dir, "activation.json"), "x");
      releasePlacementStorageCaches();
      expect(() => binding.assertCurrentInFull()).toThrow(MEMORY_PROFILE_UNAVAILABLE);
      expect(binding.status(store)).toMatchObject({ state: "unavailable", latchCause: "metadata-read" });
    } finally { store.close(); }
  } finally {
    if (prior === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = prior;
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 60_000);
