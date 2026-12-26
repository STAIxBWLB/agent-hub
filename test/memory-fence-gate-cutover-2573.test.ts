// #2573: on a split home with an active placement, every change the full fence refuses is refused at once by the gated fence too,
// except damage inside the placement publication archive and checkpoints, which the window bounds. The full fence is the oracle, file by file.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { appendAlias, MemoryStore, memoryProjectKey, migrateShards, realPath } from "@staix/agent-mem";
import { AGENT_MEM_VERSION, FULL_FENCE_MAX_AGE_MS, MemoryProfileBinding } from "../src/hub/memory-profile.ts";

/** What the stamp does not cover: the epoch's per-record, per-publication and per-revision files, and the checkpoint windows. */
const ARCHIVE = /^(sync-placement-checkpoints\/|sync-placement\/epochs\/[a-f0-9]+\/(records-|publication-|writer-revision-))/;
const passes = (fence: () => void): boolean => { try { fence(); return true; } catch { return false; } };

test("the gated fence refuses at once whatever the full fence refuses, outside the placement archive", async () => {
  const src = dirname(fileURLToPath(import.meta.resolve("@staix/agent-mem")));
  const { activatePublicPruneView } = await import(join(src, "memory/public-prune-activation.ts"));
  const { activateSyncPlacement } = await import(join(src, "memory/sync-placement-activation.ts"));
  const { applyRealmAdmission } = await import(join(src, "memory/sync-placement-realm-admission.ts"));
  const root = realPath(mkdtempSync(join(tmpdir(), "ahub-fence-cutover-"))), memoryDir = join(root, "memory");
  const prior = process.env.AMEM_HOME;
  process.env.AMEM_HOME = memoryDir;
  try {
    const project = memoryProjectKey(root);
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
    await applyRealmAdmission(memoryDir, project, { mode: "apply" });

    const writer = join(root, "writer");
    for (const dir of ["src", "bin"]) mkdirSync(join(writer, dir), { recursive: true, mode: 0o700 });
    writeFileSync(join(writer, "package.json"), JSON.stringify({ name: "@staix/agent-mem", version: AGENT_MEM_VERSION }), { mode: 0o600 });
    for (const file of ["src/index.ts", "bin/amem.js"]) writeFileSync(join(writer, file), "// synthetic writer\n", { mode: 0o700 });
    await activateSyncPlacement({ memoryDir, mode: "apply", ownRoot, writerRoots: [ownRoot, writer], authorize: () => true });

    let now = 1_000;
    const primed = () => {
      const binding = new MemoryProfileBinding({ project, projectKey: project }, undefined, undefined, () => now);
      binding.assertCurrent();
      return binding;
    };
    expect(primed().profile.placementHead).toBeString();
    const files = (readdirSync(memoryDir, { recursive: true, withFileTypes: true }))
      .filter(entry => entry.isFile() && !/\.db(-|$)/.test(entry.name)).map(entry => relative(memoryDir, join(entry.parentPath, entry.name))).sort();
    const refused: string[] = [], late: string[] = [];
    for (const file of files) for (const damage of ["rewrite", "remove"] as const) {
      const path = join(memoryDir, file), bytes = readFileSync(path);
      const gated = primed(), full = primed();
      if (damage === "remove") rmSync(path); else writeFileSync(path, "{invalid");
      try {
        if (passes(() => full.assertCurrentInFull())) continue;
        refused.push(`${damage} ${file}`);
        if (!passes(() => gated.assertCurrent())) continue;
        late.push(`${damage} ${file}`);
        now += FULL_FENCE_MAX_AGE_MS;
        expect(passes(() => gated.assertCurrent())).toBe(false);
      } finally { writeFileSync(path, bytes, { mode: 0o600 }); }
    }
    if (process.env.FENCE_DUMP) console.log(files.join("\n"), "\nLATE\n" + late.join("\n"));
    // Not vacuous: the oracle does refuse the selector, the shard selector and the active placement.
    for (const file of ["profile.json", "shards.json", "sync-placement/active.json", "placement-realm-extensions.jsonl"]) expect(refused).toContain(`rewrite ${file}`);
    expect(late.filter(change => !ARCHIVE.test(change.slice(change.indexOf(" ") + 1)))).toEqual([]);

    // A real cutover inside the window: another process remaps this project.
    const gated = primed();
    appendAlias(memoryDir, { alias: project, key: "github.com/example/seed", actor: "person", machine: "fence-gate" });
    expect(passes(() => gated.assertCurrent())).toBe(false);
  } finally {
    if (prior === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = prior;
    rmSync(root, { recursive: true, force: true });
  }
});
