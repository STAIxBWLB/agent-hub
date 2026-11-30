import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { autoAdmit, type PublishManifestEntry } from "../scripts/compat-publish.ts";
import { SOURCES, type WatchSource } from "../scripts/agent-compat-watch.ts";

// #1808: one published CLI release must open at most one compatibility PR, because the bundles of two PRs edit the same compat.ts and server.js from one base.
// So no two ids that can open a PR may share an upstream package or repository. An id can open one when the real auto-admit rule of the publisher allows it
// (the manifest flag, the codex-review and agy exclusions, and no required account or TUI leg), read from the real manifest.
const ROOT = resolve(import.meta.dir, "..");
const manifestFile = (): Record<string, PublishManifestEntry> => (JSON.parse(readFileSync(resolve(ROOT, "scripts/compat-receipts/manifest.json"), "utf8")) as { entries: Record<string, PublishManifestEntry> }).entries;
const capable = (manifest: Record<string, PublishManifestEntry>): string[] => Object.entries(manifest).filter(([id, entry]) => autoAdmit(id, entry)).map(([id]) => id).sort();
const identity = (source: WatchSource | undefined): string | undefined => !source || source.kind === "none" ? undefined : source.kind === "npm" ? `npm:${source.pkg}` : `github:${source.repo}`;
const duplicates = (ids: string[]): string[] => {
  const seen = new Map<string, string>(), dup: string[] = [];
  for (const id of ids) { const key = identity(SOURCES[id]); if (!key) { dup.push(`${id} has no upstream identity`); continue; } const other = seen.get(key); if (other) dup.push(`${other} and ${id} share ${key}`); else seen.set(key, id); }
  return dup;
};

test("the PR-capable ids are the ones the policy names, so the set cannot grow unnoticed", () => {
  expect(capable(manifestFile())).toEqual(["claude-implementer", "jcode", "kimi-review", "pi", "qwen"]);
});

test("no two PR-capable ids share an upstream package or repository, so one CLI release opens at most one PR", () => {
  expect(duplicates(capable(manifestFile()))).toEqual([]);
});

test("codex-review and agy never open a PR even with the flag on and every measurable leg passing", () => {
  const manifest = manifestFile();
  for (const id of ["codex-review", "agy"]) {
    manifest[id] = { ...manifest[id]!, autoAdmit: true, legs: manifest[id]!.legs.map(leg => ({ ...leg, requiredForAdmission: !["account-or-model", "tui-desktop"].includes(leg.category) })) };
  }
  expect(capable(manifest)).not.toContain("codex-review");
  expect(capable(manifest)).not.toContain("agy");
});

test("making kimi-capabilities PR-capable makes the check fail, because it shares kimi-review's package", () => {
  const manifest = manifestFile();
  expect(capable(manifest)).not.toContain("kimi-capabilities");
  manifest["kimi-capabilities"] = { ...manifest["kimi-capabilities"]!, autoAdmit: true };
  const ids = capable(manifest);
  expect(ids).toContain("kimi-capabilities");
  const found = duplicates(ids);
  expect(found).toHaveLength(1);
  expect(found[0]).toContain("share npm:@moonshot-ai/kimi-code");
  expect(found[0]).toContain("kimi-capabilities");
  expect(found[0]).toContain("kimi-review");
});

test("the same holds for qwen-capabilities and for a fixture whose SOURCES identity differs", () => {
  const manifest = manifestFile();
  manifest["qwen-capabilities"] = { ...manifest["qwen-capabilities"]!, autoAdmit: true };
  expect(duplicates(capable(manifest))).toHaveLength(1);
  expect(identity(SOURCES["kimi-review"])).toBe(identity(SOURCES["kimi-capabilities"]));
  expect(identity(SOURCES["kimi-review"])).not.toBe(identity(SOURCES["qwen"]));
});
