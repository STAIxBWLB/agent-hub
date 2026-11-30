import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { COMPAT } from "../src/adapters/compat.ts";
import { harnessMatrix } from "../scripts/agent-compat-watch.ts";
import { prepareCompatArtifacts } from "../scripts/compat-prepare.ts";
import { CompatPublishInputError, MAX_COMPAT_IDS, planCompatPublish, type CompatPublishInput, type PublishManifestEntry } from "../scripts/compat-publish.ts";
import { retainManagedReceiptRows, runCompatPublisher, type GithubAPI } from "../scripts/compat-publish-run.ts";

// #1808: the limit on ids in the daily watch and the publish scripts is sixteen. Eight places check it. For each one, sixteen valid distinct items are accepted and
// seventeen are refused, and nothing else in the seventeen-item input is wrong, so only the limit can refuse it. New tests only: the older "more than eight" tests stay as they are.
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const scratch = () => { const root = mkdtempSync(join(tmpdir(), "ahub-limit-1808-")); chmodSync(root, 0o700); roots.push(root); return root; };
const ids = (count: number, prefix = "agent") => Array.from({ length: count }, (_, i) => `${prefix}-${i}`);
const hash = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const BASE = "a".repeat(40);

test("the limit is sixteen", () => { expect(MAX_COMPAT_IDS).toBe(16); });

function entry(): PublishManifestEntry {
  return { receipt: "docs/verification/2026-11-07-fixture.md", autoAdmit: true, nativePlatform: "macos-arm64", runnerOS: ["macos"], install: { method: "npm-exact" },
    legs: [{ id: "native-identity", category: "macos-runner", requiredForAdmission: true, runnerOS: ["macos"] }] };
}
const manifestFor = (names: readonly string[]) => Object.fromEntries(names.map(name => [name, entry()]));

test("agent-compat-watch.ts harnessMatrix: 16 distinct COMPAT ids are accepted, 17 are refused", () => {
  // COMPAT has fewer than 17 ids, so fixture ids join it for the length of this synchronous test and are removed again.
  const fixtureIds = ids(17, "limit-fixture");
  const real = Object.keys(COMPAT);
  const added = fixtureIds.filter(id => !Object.hasOwn(COMPAT, id));
  const template = COMPAT.pi;
  try {
    for (const id of added) Object.defineProperty(COMPAT, id, { value: template, configurable: true, enumerable: true, writable: true });
    const all = [...real, ...added];
    expect(new Set(all).size).toBeGreaterThanOrEqual(17);
    const rows = (count: number) => all.slice(0, count).map(id => ({ id: id as never, version: "9.9.9" }));
    const manifest = { entries: Object.fromEntries(all.map(id => [id, { runnerOS: ["macos"] }])) };
    expect(harnessMatrix(rows(16), manifest).include).toHaveLength(16);
    expect(() => harnessMatrix(rows(17), manifest)).toThrow("agent-compat: invalid candidate set");
  } finally { for (const id of added) delete (COMPAT as Record<string, unknown>)[id]; }
  expect(Object.keys(COMPAT)).toEqual(real);
});

function publishInput(candidateCount: number, artifactCount: number, names = ids(17)): CompatPublishInput {
  const integrity = `sha512-${Buffer.alloc(64).toString("base64")}`;
  const manifest = manifestFor(names);
  const summary = (id: string, version: string) => ({ schemaVersion: 1, id, version, runnerOS: "macos", architecture: "arm64", procedureReceipt: manifest[id]!.receipt,
    generatedAt: "2026-11-07T00:00:00.000Z", bounds: { totalMs: 100, legMs: 50, cleanupMs: 10, outputMs: 10 }, elapsedMs: 1, ownedStopConfirmed: true, processCleanup: "unproven",
    processCleanupReason: "", containment: "disposable-runner-lifetime", autoAdmit: true, eligible: false, outcome: "pass", artifact: { method: "npm-exact", integrity }, integrity,
    installation: { status: "pass", cause: "ok", reason: "", nextStep: "" },
    legs: [{ id: "native-identity", requiredForAdmission: true, status: "pass", cause: "ok", reason: "", nextStep: "" }] });
  return { manifest, candidates: names.slice(0, candidateCount).map(id => ({ id, version: "2.0.0" })),
    artifacts: names.slice(0, artifactCount).map(id => summary(id, "2.0.0")), existingPullRequests: [], dryRun: false };
}

test("compat-publish.ts candidates: 16 are planned, 17 refuse the whole plan", () => {
  expect(planCompatPublish(publishInput(16, 0)).actions).toHaveLength(16);
  expect(() => planCompatPublish(publishInput(17, 0))).toThrow(CompatPublishInputError);
});

test("compat-publish.ts artifacts: 16 are planned, 17 refuse the whole plan (every candidate stays valid)", () => {
  expect(planCompatPublish(publishInput(16, 16)).actions.map(action => action.kind)).toEqual(Array(16).fill("create-pr"));
  // Sixteen valid candidates and seventeen artifacts: the extra artifact has no candidate, which on its own only marks the batch malformed and never throws.
  const input = publishInput(16, 17);
  expect(() => planCompatPublish(input)).toThrow(CompatPublishInputError);
  const relaxed = { ...input, artifacts: input.artifacts.slice(0, 16) };
  expect(planCompatPublish(relaxed).actions).toHaveLength(16);
});

const SOURCE = "src/adapters/compat.ts", SERVER = "plugins/agent-hub/server.js", PLUGIN = "plugins/agent-hub/.claude-plugin/plugin.json", NOTICE = "plugins/agent-hub/ROLE-NOTICE.md";

function prepareRoot(names: readonly string[], verified: readonly string[]) {
  const root = scratch(), out = join(root, "prepared"), summariesDir = join(root, "receipts"), watchFile = join(root, "watch.json"); mkdirSync(summariesDir, { mode: 0o700 });
  const put = (file: string, text: string) => { mkdirSync(dirname(join(root, file)), { recursive: true }); writeFileSync(join(root, file), text, { mode: 0o644 }); };
  put(SOURCE, "// fixture source\n"); put(SERVER, "// bundle\n"); put(PLUGIN, '{"name":"agent-hub","version":"0.34.1"}\n'); put(NOTICE, "notice\n"); put(".bun-version", "1.4.2\n");
  put("scripts/compat-receipts/manifest.json", JSON.stringify({ schemaVersion: 1, entries: manifestFor(names) }));
  writeFileSync(watchFile, JSON.stringify({ schemaVersion: 1, code: 0, report: "", ahead: [], verified, matrix: { include: [] } }));
  return { root, out, watchFile, summariesDir, sourceBaseSha: BASE, date: "2026-11-07" };
}

test("compat-prepare.ts verified ids: 16 are accepted, 17 are refused (distinct, known, none a candidate)", async () => {
  const names = ids(17);
  const ok = await prepareCompatArtifacts(prepareRoot(names, names.slice(0, 16)), { head: () => BASE });
  expect(ok.watch.verified).toEqual(names.slice(0, 16));
  await expect(prepareCompatArtifacts(prepareRoot(names, names), { head: () => BASE })).rejects.toMatchObject({ cause: "input" });
});

/** One valid prepared bundle directory for `agent-<n>` at 1.0.0, as `load()` expects it. */
function bundles(root: string, count: number): { id: string; version: string; directory: string; descriptorSha256: string; descriptorSize: number }[] {
  return ids(count).map(id => {
    const version = "1.0.0", key = `${id}-${version}`, target = join(root, key); mkdirSync(target, { mode: 0o700 });
    const contents: Record<string, string> = { "compat.ts": `// ${id}\n`, "receipt.md": `# ${id}\n`, "server.js": "// bundle\n", "plugin.json": "{}\n" };
    const files = Object.fromEntries(Object.entries(contents).map(([name, text]) => { writeFileSync(join(target, name), text, { mode: 0o600 }); return [name, { sha256: hash(text), size: Buffer.byteLength(text) }]; }));
    const descriptor = JSON.stringify({ schemaVersion: 1, id, version, sourceBaseSha: BASE, originalSourceSha256: hash("original"), receiptPath: `docs/verification/2026-11-07-compat-${id}-${version}.md`, files });
    writeFileSync(join(target, "descriptor.json"), descriptor, { mode: 0o600 });
    return { id, version, directory: key, descriptorSha256: hash(descriptor), descriptorSize: Buffer.byteLength(descriptor) };
  });
}
function preparedDir(count: number): string {
  const root = scratch();
  const rows = bundles(root, count);
  writeFileSync(join(root, "index.json"), JSON.stringify({ schemaVersion: 1, sourceBaseSha: BASE, dryRun: false, watch: { code: 0, report: "", candidates: [], verified: [] }, artifacts: [],
    rejectedBatch: false, plan: { dryRun: false, actions: [] }, projections: [], bundles: rows }), { mode: 0o600 });
  return root;
}
const sentinel = (calls: string[]): GithubAPI => ({ request: async (method, route) => { calls.push(`${method} ${route}`); throw new Error("SENTINEL_STOP"); } });

test("compat-publish-run.ts bundles (index.bundles, both checks): 16 pass load, 17 are refused before any GitHub call", async () => {
  const accepted: string[] = [];
  await expect(runCompatPublisher({ preparedDir: preparedDir(16), repository: "example/agent-hub", sourceBaseSha: BASE, dryRun: true }, sentinel(accepted))).rejects.toThrow("SENTINEL_STOP");
  expect(accepted).toEqual(["GET /repos/example/agent-hub"]); // load() accepted all sixteen and the first API call was reached
  const refused: string[] = [];
  await expect(runCompatPublisher({ preparedDir: preparedDir(17), repository: "example/agent-hub", sourceBaseSha: BASE, dryRun: true }, sentinel(refused))).rejects.toThrow("index");
  expect(refused).toEqual([]);
});

const ROW_START = "<!-- agent-compat-receipt:start ", ROW_END = "<!-- agent-compat-receipt:end -->";
/** The canonical managed issue block of a drift row, as `driftBlock()` renders it (checked by the one-row case below). */
function block(id: string): string {
  const row = { id, version: "1.0.0", cause: "missing-artifact", legs: [{ id: "native-identity", category: "macos-runner", requiredForAdmission: true, status: "not-run", cause: "platform" }] };
  return `${ROW_START}${JSON.stringify(row)} -->\n### ${id} 1.0.0\n\nCause: missing-artifact.\nNext step: Run the committed model-free procedure on its required runner.\n- native-identity: not-run (platform).\n${ROW_END}`;
}

test("compat-publish-run.ts issue markers: 16 are read, 17 are refused", () => {
  const body = (count: number) => ids(count).map(block).join("\n\n") + "\n";
  expect(retainManagedReceiptRows("report\n", body(1))).toContain(block("agent-0")); // the format above is the canonical one
  const kept = retainManagedReceiptRows("report\n", body(16));
  for (const id of ids(16)) expect(kept).toContain(block(id));
  expect(() => retainManagedReceiptRows("report\n", body(17))).toThrow("issue-marker");
});

test("compat-publish-run.ts verified-ids, candidate list: 16 are accepted, 17 are refused", () => {
  const known = ids(17);
  expect(retainManagedReceiptRows("r\n", "", [], known, known.slice(0, 16))).toBe("r\n");
  expect(() => retainManagedReceiptRows("r\n", "", [], known, known)).toThrow("verified-ids");
});

test("compat-publish-run.ts verified-ids, verified list: 16 are accepted, 17 are refused", () => {
  const known = ids(17);
  expect(retainManagedReceiptRows("r\n", "", known.slice(0, 16), known, [])).toBe("r\n");
  expect(() => retainManagedReceiptRows("r\n", "", known, known, [])).toThrow("verified-ids");
});
