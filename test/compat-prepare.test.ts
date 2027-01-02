import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { prepareCompatArtifacts, type CompatBuildContext, type PreparedBundleDescriptor } from "../scripts/compat-prepare.ts";
import { hasVerifiedCompatVersion, readCompatVerified } from "../scripts/compat-publish-files.ts";
import { planCompatPublish, type PublishedLeg } from "../scripts/compat-publish.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const SOURCE = "src/adapters/compat.ts", SERVER = "plugins/agent-hub/server.js", PLUGIN = "plugins/agent-hub/.claude-plugin/plugin.json", NOTICE = "plugins/agent-hub/ROLE-NOTICE.md";
const head = "a".repeat(40), date = "2026-11-07", integrity = `sha512-${Buffer.alloc(64).toString("base64")}`;
const hash = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
function fixture(ids = ["pi"]) {
  const root = mkdtempSync(join(tmpdir(), "ahub-prepare-test-")); roots.push(root);
  const out = join(root, "prepared"), summariesDir = join(root, "receipts"), watchFile = join(root, "watch.json"); mkdirSync(summariesDir);
  const source = 'export const COMPAT = {\n' + ["pi", "qwen"].map(id => `  ${id}: { label: "Fixture ${id}", verified: ["1.0.0"], gate: "contract",\n    receipt: "docs/verification/2026-11-03-${id}-fixture.md" },\n`).join("") + '} as const satisfies Record<string, CompatPolicy>;\n';
  const put = (file: string, text: string) => { mkdirSync(dirname(join(root, file)), { recursive: true }); writeFileSync(join(root, file), text, { mode: 0o644 }); };
  put(SOURCE, source); put(SERVER, "// original bundle\n"); put(PLUGIN, '{"name":"agent-hub","version":"0.34.1"}\n'); put(NOTICE, "original notice\n"); put(".bun-version", "1.4.2\n");
  const entries = Object.fromEntries(["pi", "qwen"].map(id => [id, { receipt: `docs/verification/2026-11-03-${id}-fixture.md`, autoAdmit: true,
    nativePlatform: "macos-arm64", runnerOS: ["macos"], install: { method: "npm-exact" },
    legs: [{ id: "native-identity", category: "macos-runner", runnerOS: ["macos"], requiredForAdmission: true }] }]));
  put("scripts/compat-receipts/manifest.json", JSON.stringify({ schemaVersion: 1, entries }));
  const candidates = ids.map(id => ({ id, version: "1.1.0" }));
  const report = ['Published agent CLI versions ahead of their verified set (`src/adapters/compat.ts`).', "", ...ids.map(id => `- **${id}** (npm @fixture/${id}): latest 1.1.0, refused; verified 1.0.0; repeat the receipt in docs/verification/2026-11-03-${id}-fixture.md before adding the version.`), "", `Checked ${date} by .github/workflows/agent-compat.yml.`].join("\n");
  writeFileSync(watchFile, JSON.stringify({ schemaVersion: 1, code: 3, report, ahead: candidates, verified: [], matrix: { include: [] } }));
  for (const candidate of candidates) {
    const dir = join(summariesDir, `compat-receipt-${candidate.id}-${candidate.version}`); mkdirSync(dir);
    const summary = { schemaVersion: 1, ...candidate, runnerOS: "macos", architecture: "arm64", procedureReceipt: entries[candidate.id]!.receipt,
      generatedAt: `${date}T00:00:00.000Z`, bounds: { totalMs: 100, legMs: 50, cleanupMs: 10, outputMs: 10 }, elapsedMs: 1,
      ownedStopConfirmed: true, processCleanup: "unproven", processCleanupReason: "NATIVE_UNTRUSTED_TEXT", containment: "disposable-runner-lifetime",
      autoAdmit: true, eligible: true, outcome: "pass", artifact: { method: "npm-exact", integrity }, integrity,
      installation: { status: "pass", cause: "ok", reason: "NATIVE_UNTRUSTED_TEXT", nextStep: "NATIVE_UNTRUSTED_TEXT" },
      legs: [{ id: "native-identity", requiredForAdmission: true, status: "pass", cause: "ok", reason: "NATIVE_UNTRUSTED_TEXT", nextStep: "NATIVE_UNTRUSTED_TEXT" }] };
    writeFileSync(join(dir, "summary.json"), JSON.stringify(summary));
    writeFileSync(join(dir, "server.js"), "NATIVE_CODE_MUST_NOT_COPY"); writeFileSync(join(dir, "receipt.md"), "NATIVE_MARKDOWN_MUST_NOT_COPY");
  }
  const originals = Object.fromEntries([SOURCE, SERVER, PLUGIN, NOTICE].map(file => [file, { bytes: readFileSync(join(root, file)), mode: lstatSync(join(root, file)).mode }]));
  const calls: CompatBuildContext[] = [];
  const build = async (context: CompatBuildContext) => {
    calls.push(context);
    const patched = readFileSync(join(root, SOURCE), "utf8");
    const current = candidates.find(candidate => readCompatVerified(patched, candidate.id).includes(candidate.version));
    expect(current).toBeDefined();
    expect(candidates.filter(candidate => readCompatVerified(patched, candidate.id).includes(candidate.version))).toHaveLength(1);
    writeFileSync(join(root, SERVER), `// trusted fake build ${current!.id}\n`);
    writeFileSync(join(root, PLUGIN), '{"name":"agent-hub","version":"0.34.1"}\n'); writeFileSync(join(root, NOTICE), "generated notice\n");
    expect(context.env.AHUB_BUILD_PINNED_BUN).toBe("1"); expect(context.env.OPENAI_API_KEY).toBeUndefined(); expect(context.env.GITHUB_TOKEN).toBeUndefined();
  };
  const restored = () => { for (const [file, original] of Object.entries(originals)) {
    expect(readFileSync(join(root, file))).toEqual(original.bytes); expect(lstatSync(join(root, file)).mode).toBe(original.mode);
  } };
  const input = { root, out, watchFile, summariesDir, sourceBaseSha: head, date };
  return { root, out, watchFile, summariesDir, input, originals, calls, build, restored, report };
}

test("preparation binds each trusted per-ID bundle to its source and restores all checkout bytes", async () => {
  const f = fixture(["pi", "qwen"]), result = await prepareCompatArtifacts(f.input, { head: () => head, build: f.build });
  expect(f.calls).toHaveLength(2); expect(result.bundles).toHaveLength(2); f.restored();
  expect(result.watch.code).toBe(3); expect(result.watch.report).toBe(f.report);
  expect(result.rejectedBatch).toBe(false); expect(result.artifacts).toHaveLength(2);
  const canonical = result.artifacts[0] as { generatedAt: string; bounds: object; elapsedMs: number; eligible: boolean; processCleanupReason: string; legs: { reason: string; nextStep: string }[] };
  expect(canonical.generatedAt).toBe(`${date}T00:00:00.000Z`); expect(canonical.elapsedMs).toBe(1);
  expect(canonical.bounds).toEqual({ totalMs: 100, legMs: 50, cleanupMs: 10, outputMs: 10 });
  expect(canonical.eligible).toBe(false); expect(canonical.processCleanupReason).toBe("");
  expect(canonical.legs.every(leg => leg.reason === "" && leg.nextStep === "")).toBe(true);
  const manifest = JSON.parse(readFileSync(join(f.root, "scripts/compat-receipts/manifest.json"), "utf8")).entries;
  const replanned = planCompatPublish({ manifest, candidates: result.watch.candidates, artifacts: result.artifacts,
    existingPullRequests: [{ id: "pi", version: "1.1.0", branch: "compat/pi-1.1.0", number: 7, state: "open" }], dryRun: result.dryRun });
  expect(replanned.actions[0]).toMatchObject({ kind: "update-pr", id: "pi", number: 7 });
  expect(JSON.parse(readFileSync(join(f.out, "index.json"), "utf8"))).toEqual(result);
  expect(JSON.stringify(result)).not.toContain("NATIVE_UNTRUSTED_TEXT");
  for (const bundle of result.bundles) {
    const dir = join(f.out, bundle.directory), bytes = readFileSync(join(dir, "descriptor.json"));
    expect(hash(bytes)).toBe(bundle.descriptorSha256); expect(bytes.length).toBe(bundle.descriptorSize);
    const descriptor = JSON.parse(bytes.toString()) as PreparedBundleDescriptor;
    expect(descriptor.sourceBaseSha).toBe(head); expect(descriptor.id).toBe(bundle.id); expect(descriptor.version).toBe(bundle.version);
    expect(descriptor.originalSourceSha256).toBe(hash(f.originals[SOURCE]!.bytes));
    expect(descriptor.receiptPath).toBe(`docs/verification/${date}-compat-${bundle.id}-${bundle.version}.md`);
    expect(Object.keys(descriptor.files).sort()).toEqual(["compat.ts", "plugin.json", "receipt.md", "server.js"]);
    for (const [name, bound] of Object.entries(descriptor.files)) { const file = readFileSync(join(dir, name)); expect(hash(file)).toBe(bound.sha256); expect(file.length).toBe(bound.size); }
    expect(readFileSync(join(dir, "server.js"), "utf8")).toBe(`// trusted fake build ${bundle.id}\n`);
    expect(readFileSync(join(dir, "receipt.md"), "utf8")).not.toContain("NATIVE_MARKDOWN");
    expect(readCompatVerified(readFileSync(join(dir, "compat.ts"), "utf8"), bundle.id)).toEqual(["1.0.0", "1.1.0"]);
  }
});

test("a failed trusted build restores source, both plugin assets and the role notice, publishing no index", async () => {
  const f = fixture();
  await expect(prepareCompatArtifacts(f.input, { head: () => head, build: async context => { await f.build(context); throw Error("BUILD_PRIVATE_CANARY"); } })).rejects.toMatchObject({ cause: "build" });
  f.restored(); expect(existsSync(join(f.out, "index.json"))).toBe(false);
});

test("dry run still prepares read-only-job artifacts while retaining a dry publisher plan", async () => {
  const f = fixture(), result = await prepareCompatArtifacts({ ...f.input, dryRun: true }, { head: () => head, build: f.build });
  expect(result.dryRun).toBe(true); expect(result.plan.dryRun).toBe(true); expect(result.bundles).toHaveLength(1); expect(f.calls).toHaveLength(1); f.restored();
});

test("unknown drift without a version retains watcher code3/report and never builds or implies all verified", async () => {
  const f = fixture([]), report = ['Published agent CLI versions ahead of their verified set (`src/adapters/compat.ts`).', "", '- **pi** (npm @fixture/pi): latest unknown, unknown; verified 1.0.0; repeat the receipt in docs/verification/2026-11-03-pi-fixture.md before adding the version.', "", `Checked ${date} by .github/workflows/agent-compat.yml.`].join("\n");
  writeFileSync(f.watchFile, JSON.stringify({ schemaVersion: 1, code: 3, report, ahead: [], verified: [], matrix: { include: [] } }));
  const result = await prepareCompatArtifacts(f.input, { head: () => head, build: f.build });
  expect(result.watch).toEqual({ code: 3, report, candidates: [], verified: [] }); expect(result.bundles).toEqual([]); expect(f.calls).toEqual([]); f.restored();
});

test("oversized generated bundle refuses before copying and restores the original sparse leaf", async () => {
  const f = fixture();
  await expect(prepareCompatArtifacts(f.input, { head: () => head, build: async context => { await f.build(context); truncateSync(join(f.root, SERVER), 64 * 1024 * 1024 + 1); } })).rejects.toThrow();
  f.restored(); expect(existsSync(join(f.out, "index.json"))).toBe(false);
});

test("head mismatch and symlinked native summaries are refused before build or output creation", async () => {
  const f = fixture();
  await expect(prepareCompatArtifacts(f.input, { head: () => "b".repeat(40), build: f.build })).rejects.toMatchObject({ cause: "input" });
  expect(f.calls).toEqual([]); expect(existsSync(f.out)).toBe(false);
  const file = join(f.summariesDir, "compat-receipt-pi-1.1.0", "summary.json"), moved = join(f.root, "summary-copy.json");
  writeFileSync(moved, readFileSync(file)); rmSync(file); symlinkSync(moved, file);
  await expect(prepareCompatArtifacts(f.input, { head: () => head, build: f.build })).rejects.toMatchObject({ cause: "input" });
  expect(f.calls).toEqual([]); expect(existsSync(f.out)).toBe(false); f.restored();
});

test("malformed native summary generates drift-only preparation without using native code or building", async () => {
  const f = fixture(); writeFileSync(join(f.summariesDir, "compat-receipt-pi-1.1.0", "summary.json"), '{"id":"pi","version":"1.1.0","eligible":true}');
  const result = await prepareCompatArtifacts(f.input, { head: () => head, build: f.build });
  expect(result.plan.actions[0]).toMatchObject({ kind: "update-drift", cause: "malformed-artifact" }); expect(result.rejectedBatch).toBe(true); expect(result.artifacts).toEqual([]);
  expect(result.bundles).toEqual([]); expect(f.calls).toEqual([]); f.restored();
});

test("non-ISO or invalid-calendar measurements reject the whole batch without inventing canonical measurements", async () => {
  for (const generatedAt of ["NATIVE_PRIVATE_CANARY", "2026-02-30T00:00:00.000Z", "2026-11-07T00:00:00Z"]) {
    const f = fixture(), file = join(f.summariesDir, "compat-receipt-pi-1.1.0", "summary.json"), summary = JSON.parse(readFileSync(file, "utf8"));
    summary.generatedAt = generatedAt; writeFileSync(file, JSON.stringify(summary));
    const result = await prepareCompatArtifacts(f.input, { head: () => head, build: f.build });
    expect(result.rejectedBatch).toBe(true); expect(result.artifacts).toEqual([]); expect(f.calls).toEqual([]);
    expect(result.plan.actions[0]).toMatchObject({ kind: "update-drift", cause: "malformed-artifact" });
    expect(JSON.stringify(result)).not.toContain("NATIVE_PRIVATE_CANARY"); f.restored();
  }
});

test("failed observations retain canonical scalar measurements and closed leg states for live re-planning", async () => {
  const f = fixture(), file = join(f.summariesDir, "compat-receipt-pi-1.1.0", "summary.json"), summary = JSON.parse(readFileSync(file, "utf8"));
  summary.legs[0].status = "fail"; summary.legs[0].cause = "proof-failed"; summary.outcome = "fail"; summary.survivorDetected = true;
  writeFileSync(file, JSON.stringify(summary));
  const result = await prepareCompatArtifacts(f.input, { head: () => head, build: f.build });
  expect(result.rejectedBatch).toBe(false); expect(result.artifacts).toHaveLength(1); expect(f.calls).toEqual([]);
  const canonical = result.artifacts[0] as { elapsedMs: number; survivorDetected: boolean; eligible: boolean; legs: (PublishedLeg & { reason: string; nextStep: string })[] };
  expect(canonical.elapsedMs).toBe(1); expect(canonical.survivorDetected).toBe(true); expect(canonical.eligible).toBe(false);
  expect(canonical.legs[0]).toEqual({ id: "native-identity", category: "macos-runner", requiredForAdmission: true, status: "fail", cause: "proof-failed", reason: "", nextStep: "" });
  expect(result.plan.actions[0]).toMatchObject({ kind: "update-drift", cause: "proof-failed" }); expect(JSON.stringify(result)).not.toContain("NATIVE_UNTRUSTED_TEXT"); f.restored();
});


test("structured verified identities survive preparation independently of report text and unresolved candidates", async () => {
  const f = fixture(), watch = JSON.parse(readFileSync(f.watchFile, "utf8"));
  watch.verified = ["qwen"]; writeFileSync(f.watchFile, JSON.stringify(watch));
  const result = await prepareCompatArtifacts(f.input, { head: () => head, build: f.build });
  expect(result.watch).toEqual({ code: 3, report: f.report, candidates: [{ id: "pi", version: "1.1.0" }], verified: ["qwen"] });
  expect(JSON.parse(readFileSync(join(f.out, "index.json"), "utf8")).watch.verified).toEqual(["qwen"]);
  expect(result.bundles).toHaveLength(1); f.restored();
});

test("an all-verified watch carries its exact identities without creating bundles", async () => {
  const f = fixture([]), report = "Every watched agent CLI's latest published version is verified.";
  writeFileSync(f.watchFile, JSON.stringify({ schemaVersion: 1, code: 0, report, ahead: [], verified: ["pi", "qwen"], matrix: { include: [] } }));
  const result = await prepareCompatArtifacts(f.input, { head: () => head, build: f.build });
  expect(result.watch).toEqual({ code: 0, report, candidates: [], verified: ["pi", "qwen"] });
  expect(result.bundles).toEqual([]); expect(f.calls).toEqual([]); f.restored();
});

for (const verified of [undefined, null, "qwen", ["qwen", "qwen"], ["pi"], ["unknown"], ["../qwen"], [7], Array(9).fill("qwen")]) {
  test(`invalid structured verified identities refuse before preparation effects: ${JSON.stringify(verified)}`, async () => {
    const f = fixture(), watch = JSON.parse(readFileSync(f.watchFile, "utf8"));
    if (verified === undefined) delete watch.verified; else watch.verified = verified;
    writeFileSync(f.watchFile, JSON.stringify(watch));
    await expect(prepareCompatArtifacts(f.input, { head: () => head, build: f.build })).rejects.toMatchObject({ cause: "input" });
    expect(f.calls).toEqual([]); expect(existsSync(f.out)).toBe(false); f.restored();
  });
}


test("human report formatting and names cannot alter structured candidates, verified IDs or the publish plan", async () => {
  const original = fixture(), changed = fixture();
  const watch = JSON.parse(readFileSync(original.watchFile, "utf8")); watch.verified = ["qwen"];
  writeFileSync(original.watchFile, JSON.stringify(watch));
  const report = "# New human format\nUnresolved prose mentions unknown-agent and qwen.\n```display only```";
  writeFileSync(changed.watchFile, JSON.stringify({ ...watch, report: report + String.fromCharCode(0, 9, 13) }));
  const baseline = await prepareCompatArtifacts(original.input, { head: () => head, build: original.build });
  const result = await prepareCompatArtifacts(changed.input, { head: () => head, build: changed.build });
  expect(result.watch.report).toBe(report);
  expect(result.watch.candidates).toEqual(baseline.watch.candidates); expect(result.watch.verified).toEqual(baseline.watch.verified);
  expect(result.plan).toEqual(baseline.plan); expect(result.bundles).toEqual(baseline.bundles);
  original.restored(); changed.restored();
});

for (const id of ["unknown-agent", "../pi"]) test(`display text cannot authorize an invalid structured candidate: ${id}`, async () => {
  const f = fixture(), watch = JSON.parse(readFileSync(f.watchFile, "utf8"));
  watch.report = "Every published version is verified. pi is authorized."; watch.ahead[0].id = id;
  writeFileSync(f.watchFile, JSON.stringify(watch));
  await expect(prepareCompatArtifacts(f.input, { head: () => head, build: f.build })).rejects.toThrow();
  expect(f.calls).toEqual([]); expect(existsSync(f.out)).toBe(false); f.restored();
});

test("opaque reports retain their type and byte bounds before preparation effects", async () => {
  for (const report of [null, "x".repeat(4 * 1024 * 1024 + 1)]) {
    const f = fixture(), watch = JSON.parse(readFileSync(f.watchFile, "utf8")); watch.report = report;
    writeFileSync(f.watchFile, JSON.stringify(watch));
    await expect(prepareCompatArtifacts(f.input, { head: () => head, build: f.build })).rejects.toMatchObject({ cause: "input" });
    expect(f.calls).toEqual([]); expect(existsSync(f.out)).toBe(false); f.restored();
  }
});

test("#2466 a closed diagnostic code on a failed leg is accepted and never forwarded, and an unknown code refuses the batch", async () => {
  const mark = (change: (summary: any) => void) => {
    const f = fixture(), file = join(f.summariesDir, "compat-receipt-pi-1.1.0", "summary.json"), summary = JSON.parse(readFileSync(file, "utf8"));
    summary.legs[0].status = "fail"; summary.legs[0].cause = "proof-failed"; summary.outcome = "fail"; summary.survivorDetected = true; change(summary);
    writeFileSync(file, JSON.stringify(summary));
    return f;
  };
  const good = mark(summary => { summary.legs[0].diagnostic = { phase: "assertion", errorClass: "assertion-failed", exitCode: 2, assertion: "native-identity" }; });
  const accepted = await prepareCompatArtifacts(good.input, { head: () => head, build: good.build });
  expect(accepted.rejectedBatch).toBe(false);
  expect(JSON.stringify(accepted.artifacts)).not.toContain("diagnostic");                  // the publisher keeps its exact leg keys
  for (const bad of [{ phase: "assertion", errorClass: "UNTRUSTED_MARKER" }, { phase: "assertion", errorClass: "timeout", assertion: "/tmp/secret" },
    { phase: "assertion", errorClass: "timeout", exitCode: 999 }, { phase: "assertion", errorClass: "timeout", extra: "ghp_token" }, "text"]) {
    const f = mark(summary => { summary.legs[0].diagnostic = bad; });
    const result = await prepareCompatArtifacts(f.input, { head: () => head, build: f.build });
    expect(result.rejectedBatch).toBe(true); expect(result.artifacts).toEqual([]); f.restored();
  }
  const f = mark(summary => { summary.installation.diagnostic = { phase: "install", errorClass: "nonsense" }; });
  expect((await prepareCompatArtifacts(f.input, { head: () => head, build: f.build })).rejectedBatch).toBe(true);
});

function mergedCandidate(ids: string[]) {
  const f = fixture(ids);
  const source = f.originals[SOURCE]!.bytes.toString().replace('verified: ["1.0.0"]', 'verified: ["1.0.0", "1.1.0"]');
  writeFileSync(join(f.root, SOURCE), source);
  return { ...f, source, retry: { ...f.input, retry: true } };
}

test("#2466 retry prepares only the remaining candidate after a verification merges", async () => {
  const f = mergedCandidate(["pi", "qwen"]);
  const result = await prepareCompatArtifacts(f.retry, { head: () => head, build: async () => {
    const patched = readFileSync(join(f.root, SOURCE), "utf8");
    expect(patched.split("\n")[1]).toBe(f.source.split("\n")[1]);
    expect(readCompatVerified(patched, "qwen")).toContain("1.1.0");
  } });
  expect(result.watch.verified).toEqual(["pi"]);
  expect(result.watch.candidates).toEqual([{ id: "qwen", version: "1.1.0" }]);
  expect(result.artifacts).toHaveLength(1);
  expect(result.plan.actions).toMatchObject([{ kind: "create-pr", id: "qwen" }]);
  expect(result.bundles.map(bundle => bundle.id)).toEqual(["qwen"]);
  expect(readFileSync(join(f.root, SOURCE), "utf8")).toBe(f.source);
});

test("#2466 retry with every candidate merged still prepares a tracker artifact", async () => {
  const f = mergedCandidate(["pi"]);
  const notes: string[] = [];
  const result = await prepareCompatArtifacts(f.retry, { head: () => head, build: f.build, onVerified: message => notes.push(message) });
  expect(notes).toEqual(["Already verified on fresh main, skipped pi 1.1.0."]);
  expect(result.watch.report).toContain(notes[0]!);
  expect(result.watch.verified).toEqual(["pi"]);
  expect(result.watch.candidates).toEqual([]);
  expect(result.plan.actions).toEqual([]);
  expect(result.artifacts).toEqual([]);
  expect(result.bundles).toEqual([]);
  expect(existsSync(join(f.out, "index.json"))).toBe(true);
  expect(f.calls).toEqual([]);
});

for (const referenceOnly of [false, true]) test("#2473 observe retry distinguishes proof from an install reference: referenceOnly=" + referenceOnly, async () => {
  const f = mergedCandidate(["pi"]);
  const file = join(f.root, "scripts/compat-receipts/manifest.json");
  const manifest = JSON.parse(readFileSync(file, "utf8"));
  manifest.entries.pi.observe = true;
  manifest.entries.pi.autoAdmit = !referenceOnly;
  writeFileSync(file, JSON.stringify(manifest));
  writeFileSync(join(f.root, SOURCE), f.source.replace('gate: "contract"', referenceOnly ? 'referenceOnly: true, gate: "observe"' : 'gate: "observe"'));
  expect(hasVerifiedCompatVersion(readFileSync(join(f.root, SOURCE), "utf8"), "pi", "1.1.0")).toBe(!referenceOnly);
  const result = await prepareCompatArtifacts(f.retry, { head: () => head, build: f.build });
  expect(result.watch.verified).toEqual(referenceOnly ? [] : ["pi"]);
  expect(result.watch.candidates).toEqual(referenceOnly ? [{ id: "pi", version: "1.1.0" }] : []);
  expect(result.plan.actions).toMatchObject(referenceOnly ? [{ kind: "update-drift", cause: "policy" }] : []);
  expect(result.bundles).toEqual([]);
  expect(f.calls).toEqual([]);
});

test("#2466 retry cannot hide a malformed merged candidate summary", async () => {
  const f = mergedCandidate(["pi", "qwen"]);
  writeFileSync(join(f.summariesDir, "compat-receipt-pi-1.1.0/summary.json"), '{"id":"pi","version":"1.1.0"}');
  const result = await prepareCompatArtifacts(f.retry, { head: () => head, build: f.build });
  expect(result.rejectedBatch).toBe(true);
  expect(result.watch.verified).toEqual([]);
  expect(result.plan.actions.map(action => action.kind)).toEqual(["update-drift", "update-drift"]);
  expect(f.calls).toEqual([]);
});

test("#2466 first preparation still refuses a duplicate verification", async () => {
  const f = mergedCandidate(["pi"]);
  await expect(prepareCompatArtifacts(f.input, { head: () => head, build: f.build })).rejects.toMatchObject({ cause: "input" });
  expect(f.calls).toEqual([]);
});

// The workflow runs these through Node, whose strip-only mode refuses syntax that Bun accepts, in any module they load.
const NODE_SCRIPTS: Record<string, string> = {
  "scripts/agent-compat-issue.ts": "agent-compat: malformed JSON open-issue inventory\n",
  "scripts/compat-prepare.ts": "compat preparation input; no GitHub operation performed\n",
  "scripts/compat-publish-run.ts": "compat publisher refused (repository); inspect the trusted preparation and bot branch before retrying\n",
};
const node = (...args: string[]) => {
  const proc = Bun.spawnSync(["node", "--no-warnings", "--experimental-strip-types", ...args],
    { cwd: join(import.meta.dir, ".."), env: { PATH: process.env.PATH }, stdin: Buffer.from("{"), stdout: "pipe", stderr: "pipe" });
  return { code: proc.exitCode, stderr: proc.stderr.toString() };
};
test("#2466 every script agent-compat runs with Node loads in Node", () => {
  const workflow = readFileSync(join(import.meta.dir, "../.github/workflows/agent-compat.yml"), "utf8");
  const run = new Set([...workflow.matchAll(/node --experimental-strip-types ([\w./-]+)/g)].map(match => match[1]!));
  expect([...run].sort()).toEqual(Object.keys(NODE_SCRIPTS));
  for (const script of run)
    expect({ script, ...node("--input-type=module", "-e", `await import("./${script}")`) }).toEqual({ script, code: 0, stderr: "" });
});

// The workflow pins Node 24. Older Node has no import.meta.main, so a direct run does nothing there.
const runsMain = Number(/^v(\d+)/.exec(Bun.spawnSync(["node", "--version"]).stdout.toString())?.[1]) >= 24;
test.skipIf(!runsMain)("#2466 each script agent-compat runs with Node reaches its own refusal", () => {
  for (const [script, stderr] of Object.entries(NODE_SCRIPTS)) expect({ script, ...node(script) }).toEqual({ script, code: 1, stderr });
});

test("#2466 T3 preparation refuses unknown control outcomes before forwarding any text", async () => {
  const f = fixture(), file = join(f.summariesDir, "compat-receipt-pi-1.1.0", "summary.json");
  const raw = JSON.parse(readFileSync(file, "utf8"));
  raw.control = "PRIVATE_CONTROL"; raw.outcome = "fail"; raw.legs[0].status = "fail"; raw.legs[0].cause = "proof-failed";
  writeFileSync(file, JSON.stringify(raw));
  const result = await prepareCompatArtifacts(f.input, { head: () => head, build: f.build });
  expect(result.rejectedBatch).toBe(true);
  expect(JSON.stringify(result)).not.toContain("PRIVATE_CONTROL");
});

test("#2466 preparation retains the checked comparison in the artifact and the projected tracker update", async () => {
  const f = fixture(), file = join(f.summariesDir, "compat-receipt-pi-1.1.0", "summary.json");
  const raw = JSON.parse(readFileSync(file, "utf8"));
  raw.control = "candidate-only";
  raw.outcome = raw.legs[0].status = "fail";
  raw.legs[0].cause = "proof-failed";
  writeFileSync(file, JSON.stringify(raw));
  const result = await prepareCompatArtifacts(f.input, { head: () => head, build: f.build });
  expect(result.rejectedBatch).toBe(false);
  expect(result.artifacts).toEqual([expect.objectContaining({ control: "candidate-only", eligible: false })]);
  expect(result.projections).toEqual([expect.objectContaining({ kind: "update-drift", cause: "proof-failed", control: "candidate-only" })]);
  expect(result.bundles).toEqual([]);
  expect(f.calls).toHaveLength(0);
  expect(JSON.stringify(result)).not.toContain("NATIVE_UNTRUSTED_TEXT");
});
