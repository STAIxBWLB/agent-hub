// #2573: on a split home with an active placement, every change the full fence refuses is refused at once by the gated fence too,
// except a file rewritten inside a placement window a checkpoint has frozen, which the time limit bounds. The full fence is the oracle, file by file.
import { expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import * as agentMem from "@staix/agent-mem";
import { appendAlias, MemoryStore, memoryProjectKey, migrateShards, realPath, resolveShardProfile } from "@staix/agent-mem";
import { AGENT_MEM_VERSION, FULL_FENCE_MAX_AGE_MS, MemoryProfileBinding } from "../src/hub/memory-profile.ts";

const passes = (fence: () => void): boolean => { try { fence(); return true; } catch { return false; } };

test("the gated fence refuses at once whatever the full fence refuses, except a rewrite in a frozen placement window", async () => {
  const src = dirname(fileURLToPath(import.meta.resolve("@staix/agent-mem")));
  const { activatePublicPruneView } = await import(join(src, "memory/public-prune-activation.ts"));
  const { activateSyncPlacement } = await import(join(src, "memory/sync-placement-activation.ts"));
  const { applyRealmAdmission } = await import(join(src, "memory/sync-placement-realm-admission.ts"));
  const { advancePublicPruneView } = await import(join(src, "memory/public-prune-advance.ts"));
  const { readPublicPruneViewForActivation } = await import(join(src, "memory/public-prune-view.ts"));
  const { preparePublicPruneInput, persistPublicPruneInput } = await import(join(src, "memory/public-prune-inputs.ts"));
  const { abandonPlacementCheckpointPerson, confirmPlacementCheckpoint, previewPlacementCheckpoint } = await import(join(src, "memory/sync-placement-checkpoint-person.ts"));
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
    writeFileSync(join(memoryDir, "formats.json"), JSON.stringify([{ surface: "home", minReader: "0.30.0", since: "2026-11-06" }]), { mode: 0o600 });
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
    // The reuse this gate exists for: one full check per window on an active placement, with an ordinary capture queue in the home.
    mkdirSync(join(memoryDir, "ingest-pending"));
    const reused = primed(), full = spyOn(agentMem, "resolveShardProfile");
    try {
      for (let i = 0; i < 20; i++) reused.assertCurrent();
      now += FULL_FENCE_MAX_AGE_MS - 1; reused.assertCurrent();
      expect(full).toHaveBeenCalledTimes(0);
      now += 1; reused.assertCurrent(); reused.assertCurrent();
      expect(full).toHaveBeenCalledTimes(1);
    } finally { full.mockRestore(); }
    // A placement directory over the listing bound gives no stamp, so nothing is reused and the full fence decides.
    const crowded = primed(), windows = join(memoryDir, "sync-placement-checkpoints", crowded.profile.placementHead!, "windows");
    mkdirSync(windows, { recursive: true, mode: 0o700 });
    for (let i = 0; i <= 4096; i++) writeFileSync(join(windows, String(i)), "");
    expect(crowded.fenceStamp()).not.toBe(crowded.fenceStamp());
    expect(passes(() => crowded.assertCurrent())).toBe(false);
    rmSync(join(memoryDir, "sync-placement-checkpoints"), { recursive: true });
    /** Damages every file of the home, or those `only` picks, in turn: what the full fence refuses, and what the gated fence refuses late. */
    const sweep = (only: (file: string) => boolean = () => true, frozen?: RegExp) => {
      const files = readdirSync(memoryDir, { recursive: true, withFileTypes: true })
        .filter(entry => entry.isFile() && !/\.db(-|$)/.test(entry.name)).map(entry => relative(memoryDir, join(entry.parentPath, entry.name))).filter(only).sort();
      const refused: string[] = [], late: string[] = [];
      for (const file of files) for (const damage of ["rewrite", "remove"] as const) {
        const path = join(memoryDir, file), bytes = readFileSync(path);
        const gated = primed(), full = primed();
        if (damage === "remove") rmSync(path); else writeFileSync(path, "{invalid\n");
        try {
          if (passes(() => full.assertCurrentInFull())) continue;
          refused.push(`${damage} ${file}`);
          if (!passes(() => gated.assertCurrent())) continue;
          late.push(`${damage} ${file}`);
          now += FULL_FENCE_MAX_AGE_MS;
          expect(passes(() => gated.assertCurrent())).toBe(false);
        } finally { writeFileSync(path, bytes, { mode: 0o600 }); }
      }
      return { refused, late: late.filter(change => !frozen?.test(change)) };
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

    // An append that stopped while writing its intent: the full fence accepts the torn file and refuses a complete invalid one.
    const epochDir = `sync-placement/epochs/${primed().profile.placementHead}`, intent = `${epochDir}/append-intent.json`;
    writeFileSync(join(memoryDir, intent), "{", { mode: 0o600 });
    expect(sweep(file => file === intent)).toEqual({ refused: [`rewrite ${intent}`], late: [] });
    rmSync(join(memoryDir, intent));

    // Two checkpoints move the live journal to the second window: the epoch's own files and the first window are frozen, everything else is live.
    const writerRoots = [ownRoot, writer], frozen = new RegExp(`^rewrite (${epochDir}/(?!epoch\\.json|activation\\.json)|sync-placement-checkpoints/[a-f0-9]+/windows/00001/)`);
    for (const window of [1, 2]) {
      const plan = await previewPlacementCheckpoint(memoryDir, { writerRoots, ownRoot });
      // A checkpoint that stopped with its window staged but not committed is refused at once, whatever window is live.
      const gated = primed(), stop = (phase: string) => { if (phase === "staged-fsync") throw new Error("stopped"); };
      await expect(confirmPlacementCheckpoint(memoryDir, plan, { writerRoots, ownRoot, phase: stop })).rejects.toThrow("stopped");
      expect(readdirSync(join(memoryDir, "sync-placement-checkpoints", basename(epochDir), "windows"))).toHaveLength(window);
      expect(passes(() => gated.assertCurrent())).toBe(false);
      await abandonPlacementCheckpointPerson(memoryDir);
      expect((await confirmPlacementCheckpoint(memoryDir, plan, { writerRoots, ownRoot })).window).toBe(window);
    }
    const live = `sync-placement-checkpoints/${primed().profile.placementHead}`;
    const checkpointed = sweep(() => true, frozen);
    for (const file of ["commits.jsonl", "windows/00002/checkpoint-manifest.json", "windows/00002/writer-revision-00001.json"]) expect(checkpointed.refused).toContain(`rewrite ${live}/${file}`);
    expect(checkpointed.late).toEqual([]);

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
}, 60_000);
