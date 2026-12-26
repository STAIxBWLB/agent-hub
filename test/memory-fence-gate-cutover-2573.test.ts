// #2573: on a split home with an active placement, every change the full fence refuses is refused at once by the gated fence too,
// except damage inside the placement publication archive and checkpoints, which the window bounds. The full fence is the oracle, file by file.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { appendAlias, MemoryStore, memoryProjectKey, migrateShards, realPath, resolveShardProfile } from "@staix/agent-mem";
import { AGENT_MEM_VERSION, FULL_FENCE_MAX_AGE_MS, MemoryProfileBinding } from "../src/hub/memory-profile.ts";

/** What the stamp does not cover: the epoch's per-record, per-publication and per-revision files, and the checkpoint windows. */
const ARCHIVE = /^(sync-placement-checkpoints\/|sync-placement\/epochs\/[a-f0-9]+\/(records-|publication-|writer-revision-))/;
const passes = (fence: () => void): boolean => { try { fence(); return true; } catch { return false; } };

test("the gated fence refuses at once whatever the full fence refuses, outside the placement archive", async () => {
  const src = dirname(fileURLToPath(import.meta.resolve("@staix/agent-mem")));
  const { activatePublicPruneView } = await import(join(src, "memory/public-prune-activation.ts"));
  const { activateSyncPlacement } = await import(join(src, "memory/sync-placement-activation.ts"));
  const { applyRealmAdmission } = await import(join(src, "memory/sync-placement-realm-admission.ts"));
  const { advancePublicPruneView } = await import(join(src, "memory/public-prune-advance.ts"));
  const { readPublicPruneViewForActivation } = await import(join(src, "memory/public-prune-view.ts"));
  const { preparePublicPruneInput, persistPublicPruneInput } = await import(join(src, "memory/public-prune-inputs.ts"));
  const { readSelector } = await import(join(src, "memory/generation.ts"));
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
    let now = 1_000;
    const primed = () => {
      const binding = new MemoryProfileBinding({ project, projectKey: project }, undefined, undefined, () => now);
      binding.assertCurrent();
      return binding;
    };
    expect(primed().profile.placementHead).toBeString();
    /** Damages every file of the home, or those `only` picks, in turn: what the full fence refuses, and what the gated fence refuses late. */
    const sweep = (only: (file: string) => boolean = () => true) => {
      const files = readdirSync(memoryDir, { recursive: true, withFileTypes: true })
        .filter(entry => entry.isFile() && !/\.db(-|$)/.test(entry.name)).map(entry => relative(memoryDir, join(entry.parentPath, entry.name))).filter(only).sort();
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
      return { refused, late: late.filter(change => !ARCHIVE.test(change.slice(change.indexOf(" ") + 1))) };
    };

    // A writer renewal stopped after it published its intent: the full fence reads the intent, so the gated one must too.
    let renewing: ReturnType<typeof sweep> | undefined;
    await activateSyncPlacement({ memoryDir, mode: "apply", ownRoot, writerRoots: [ownRoot, writer], authorize: () => true,
      renewalCheckpoint: (stage: string) => { if (stage === "intent-published") renewing = sweep(file => file === "sync-placement-writer-renewal.json"); } });
    expect(renewing).toEqual({ refused: ["rewrite sync-placement-writer-renewal.json"], late: [] });

    const active = sweep();
    // Not vacuous: the oracle does refuse the selector, the shard selector and the active placement.
    for (const file of ["profile.json", "shards.json", "sync-placement/active.json", "placement-realm-extensions.jsonl"]) expect(active.refused).toContain(`rewrite ${file}`);
    expect(active.late).toEqual([]);

    // Public-prune maintenance after the activation: the full fence now also reads the activation's view and the changed realm's input chain.
    const initialView = primed().profile.pruneInputSetHash!;
    const revision = readSelector(memoryDir).revision, view = readPublicPruneViewForActivation(memoryDir, initialView, primed().profile.generation);
    const scope = { realm: { scope: "user" }, receivingGeneration: primed().profile.generation, selectorRevision: revision, inputSetHash: view.realms.user ?? null };
    const input = persistPublicPruneInput(preparePublicPruneInput({ dir: resolveShardProfile(memoryDir, { user: true }).dir, binding: scope, current: () => scope, input: null }));
    await advancePublicPruneView({ memoryDir, view: { ...view, realms: { ...view.realms, user: input.inputSetHash } }, expectedRevision: revision });
    expect(primed().profile.pruneInputSetHash).not.toBe(initialView);
    const advanced = sweep();
    expect(advanced.refused).toContain(`rewrite public-prune-input-sets/${initialView}.json`);
    expect(advanced.refused.some(change => change.endsWith(`/public-prune-input-sets/${input.inputSetHash}.json`))).toBe(true);
    expect(advanced.late).toEqual([]);

    // A real cutover inside the window: another process remaps this project.
    const gated = primed();
    appendAlias(memoryDir, { alias: project, key: "github.com/example/seed", actor: "person", machine: "fence-gate" });
    expect(passes(() => gated.assertCurrent())).toBe(false);
  } finally {
    if (prior === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = prior;
    rmSync(root, { recursive: true, force: true });
  }
});
