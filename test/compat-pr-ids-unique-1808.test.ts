import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { autoAdmit, planCompatPublish, SOURCE_LEGS, upstreamIdentities, type PublishManifestEntry } from "../scripts/compat-publish.ts";
import { SOURCES, type WatchSource } from "../scripts/agent-compat-watch.ts";

// #1808, #2473: count planned PRs per upstream release. Several eligible ids can share a PR.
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
  expect(capable(manifestFile())).toEqual(["claude-implementer", "jcode", "kimi-acp", "kimi-review", "pi", "qwen"]);
});

// Use the real manifest, including the review-only legs that make a shared PR a draft.
function planned(manifest: Record<string, PublishManifestEntry>, upstreams = upstreamIdentities(SOURCES)) {
  const ids = capable(manifest), version = "9.9.9";
  const artifacts = ids.map(id => {
    const entry = manifest[id]!, method = entry.install.method;
    const integrity = method === "npm-exact" ? "sha512-" + Buffer.alloc(64).toString("base64") : "sha256:" + "a".repeat(64);
    const legs = entry.legs.map(leg => {
      const cause = !leg.runnerOS.includes("macos") ? "platform" : SOURCE_LEGS.has(leg.id) ? "source-review-required" : "ok";
      return { id: leg.id, requiredForAdmission: leg.requiredForAdmission, status: cause === "ok" ? "pass" : "not-run", cause, reason: "", nextStep: "" };
    });
    return { schemaVersion: 1, id, version, procedureReceipt: entry.receipt, runnerOS: "macos", architecture: "arm64", generatedAt: "2027-01-02T00:00:00Z",
      bounds: { totalMs: 100, legMs: 50, cleanupMs: 10, outputMs: 10 }, elapsedMs: 1, ownedStopConfirmed: true, processCleanup: "unproven", processCleanupReason: "",
      containment: "disposable-runner-lifetime", autoAdmit: false, eligible: false, artifact: { method, integrity }, integrity,
      installation: { status: "pass", cause: "ok", reason: "", nextStep: "" }, legs,
      outcome: legs.some(l => l.requiredForAdmission && l.status !== "pass") ? "not-run" : "pass" };
  });
  const { actions } = planCompatPublish({ manifest, upstreams, candidates: ids.map(id => ({ id, version })), artifacts, existingPullRequests: [], dryRun: false });
  const prs = actions.flatMap(a => a.kind === "create-group-pr" ? [a.ids] : a.kind === "create-pr" ? [[a.id]] : []);
  expect(prs.flat().sort()).toEqual(ids);
  for (const group of prs) expect(new Set(group.map(id => identity(SOURCES[id]))).size).toBe(1);
  if (ids.includes("kimi-acp")) expect(actions).toContainEqual(expect.objectContaining({
    kind: "create-group-pr", ids: ["kimi-acp", "kimi-review"], draft: true,
  }));
  return prs;
}

test("one planned PR per upstream release covers every eligible id, including both Kimi contracts", () => {
  const prs = planned(manifestFile());
  expect(duplicates(prs.map(ids => ids[0]!))).toEqual([]);
  expect(prs).toContainEqual(["kimi-acp", "kimi-review"]);
});

test("codex-review and agy never open a PR even with the flag on and every measurable leg passing", () => {
  const manifest = manifestFile();
  for (const id of ["codex-review", "agy"]) {
    manifest[id] = { ...manifest[id]!, autoAdmit: true, legs: manifest[id]!.legs.map(leg => ({ ...leg, requiredForAdmission: !["account-or-model", "tui-desktop"].includes(leg.category) })) };
  }
  expect(capable(manifest)).not.toContain("codex-review");
  expect(capable(manifest)).not.toContain("agy");
});

test("the check detects a separate PR for kimi-capabilities on the same Kimi release", () => {
  const manifest = manifestFile();
  expect(capable(manifest)).not.toContain("kimi-capabilities");
  manifest["kimi-capabilities"] = { ...manifest["kimi-capabilities"]!, autoAdmit: true };
  const ids = capable(manifest);
  expect(ids).toContain("kimi-capabilities");
  const split = planned(manifest, { ...upstreamIdentities(SOURCES), "kimi-capabilities": "npm:split" });
  const found = duplicates(split.map(group => group.at(-1)!));
  expect(found).toHaveLength(1);
  expect(found[0]).toContain("share npm:@moonshot-ai/kimi-code");
  expect(found[0]).toContain("kimi-capabilities");
  expect(found[0]).toContain("kimi-review");
});

test("the same holds for qwen-capabilities and for a fixture whose SOURCES identity differs", () => {
  const manifest = manifestFile();
  manifest["qwen-capabilities"] = { ...manifest["qwen-capabilities"]!, autoAdmit: true };
  const split = planned(manifest, { ...upstreamIdentities(SOURCES), "qwen-capabilities": "npm:split" });
  expect(duplicates(split.map(group => group[0]!))).toHaveLength(1);
  expect(identity(SOURCES["kimi-review"])).toBe(identity(SOURCES["kimi-capabilities"]));
  expect(identity(SOURCES["kimi-review"])).not.toBe(identity(SOURCES["qwen"]));
});
