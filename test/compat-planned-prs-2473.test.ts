import { expect, test } from "bun:test";
import { planCompatPublish, upstreamIdentities, type PublishManifestEntry } from "../scripts/compat-publish.ts";
import { SOURCES } from "../scripts/agent-compat-watch.ts";

// #2473 E1: the #1808 rule moves from the set of PR-capable ids to the planned PRs. Whatever ids qualify, two planned PRs never share an upstream release.
const integrity = `sha512-${Buffer.alloc(64).toString("base64")}`;
const upstreams = upstreamIdentities(SOURCES);
const ids = Object.keys(upstreams).sort();
const entry: PublishManifestEntry = { receipt: "docs/verification/x.md", runnerOS: ["macos"], nativePlatform: "macos-arm64", autoAdmit: true, install: { method: "npm-exact" },
  legs: [{ id: "identity", category: "macos-runner", runnerOS: ["macos"], requiredForAdmission: true }] };
const summary = (id: string, version: string) => ({ schemaVersion: 1, id, version, procedureReceipt: entry.receipt, runnerOS: "macos", architecture: "arm64", generatedAt: "2026-11-07T00:00:00.000Z",
  bounds: { totalMs: 100, legMs: 50, cleanupMs: 10, outputMs: 10 }, elapsedMs: 1, ownedStopConfirmed: true, processCleanup: "unproven", processCleanupReason: "",
  containment: "disposable-runner-lifetime", autoAdmit: true, eligible: false, outcome: "pass", artifact: { method: "npm-exact", integrity }, integrity,
  installation: { status: "pass", cause: "ok", reason: "", nextStep: "" }, legs: [{ id: "identity", category: "macos-runner", requiredForAdmission: true, status: "pass", cause: "ok", reason: "", nextStep: "" }] });

function planned(subset: string[]) {
  const manifest = Object.fromEntries(subset.map(id => [id, entry]));
  const plan = planCompatPublish({ manifest, candidates: subset.map(id => ({ id, version: "9.9.9" })), artifacts: subset.map(id => summary(id, "9.9.9")), existingPullRequests: [], dryRun: false, upstreams });
  return plan.actions.flatMap(action => action.kind === "create-group-pr" ? [{ upstream: upstreams[action.ids[0]!], ids: action.ids }]
    : action.kind === "create-pr" ? [{ upstream: upstreams[action.id], ids: [action.id] }] : []);
}

test("the source table has ids that share an upstream, so the rule is exercised on real identities", () => {
  const counts = new Map<string, number>(); for (const id of ids) counts.set(upstreams[id]!, (counts.get(upstreams[id]!) ?? 0) + 1);
  expect([...counts.values()].some(count => count > 1)).toBe(true);
});

test("for every subset of up to three ids and for the full set, planned PRs never share an upstream release and cover every qualifying id once", () => {
  const subsets: string[][] = [ids];
  for (let a = 0; a < ids.length; a++) { subsets.push([ids[a]!]); for (let b = a + 1; b < ids.length; b++) { subsets.push([ids[a]!, ids[b]!]); for (let c = b + 1; c < ids.length; c++) subsets.push([ids[a]!, ids[b]!, ids[c]!]); } }
  for (const subset of subsets) {
    const prs = planned(subset), keys = prs.map(row => row.upstream);
    expect(new Set(keys).size).toBe(keys.length);
    expect(prs.flatMap(row => row.ids).sort()).toEqual(subset.filter(id => id !== "codex-review" && id !== "agy").sort()); // the one admission policy keeps these two out even with the flag on
  }
});

test("the upstream map read from the watcher's text equals the one built from SOURCES, so a Node script needs no Bun import", async () => {
  const { readFileSync } = await import("node:fs");
  const { upstreamIdentitiesFromSource } = await import("../scripts/compat-publish.ts");
  expect(upstreamIdentitiesFromSource(readFileSync(new URL("../scripts/agent-compat-watch.ts", import.meta.url), "utf8"))).toEqual(upstreams);
  expect(() => upstreamIdentitiesFromSource("export const SOURCES = {\n  weird line\n};")).toThrow();
});
