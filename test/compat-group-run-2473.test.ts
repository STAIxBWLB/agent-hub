import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runCompatPublisher } from "../scripts/compat-publish-run.ts";
import { planCompatPublish, type CompatPullRequest, type PublishManifestEntry } from "../scripts/compat-publish.ts";
import { patchCompatSource, renderPublishedReceipt } from "../scripts/compat-publish-files.ts";
import { AGENT_COMPAT_ISSUE_TITLE } from "../scripts/agent-compat-issue.ts";
import { CompatFakeGithub as FakeGithub, FAKE_BASE as BASE, FAKE_PLUGIN as PLUGIN, FAKE_REPO as REPO, FAKE_SERVER as SERVER, FAKE_SOURCE as SOURCE, fakeHash as hash, type FakePull as Pull } from "./helpers/compat-fake-github.ts";
// #2473 E1: ids of one upstream release publish as one branch, one commit and one PR; a group PR is read, verified, updated and superseded.
const IDS = ["pi", "qwen"], UP = { pi: "npm:@vendor/cli", qwen: "npm:@vendor/cli" };
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "ahub-group-publisher-")); chmodSync(root, 0o700);
  const api = new FakeGithub(), source = readFileSync(new URL("../src/adapters/compat.ts", import.meta.url), "utf8");
  const entry: PublishManifestEntry = { receipt: "docs/verification/2026-11-07-fixture.md", runnerOS: ["macos"], nativePlatform: "macos-arm64", autoAdmit: true,
    install: { method: "npm-exact" }, legs: [{ id: "identity", category: "macos-runner", runnerOS: ["macos"], requiredForAdmission: true }] };
  const manifest = { pi: entry, qwen: entry };
  const integrity = `sha512-${Buffer.alloc(64).toString("base64")}`;
  const summary = (id: string, version: string, pass = true) => ({ schemaVersion: 1, id, version, procedureReceipt: entry.receipt, runnerOS: "macos", architecture: "arm64", generatedAt: "2026-11-07T00:00:00.000Z",
    bounds: { totalMs: 100, legMs: 50, cleanupMs: 10, outputMs: 10 }, elapsedMs: 1, ownedStopConfirmed: true, processCleanup: "unproven", processCleanupReason: "",
    containment: "disposable-runner-lifetime", autoAdmit: true, eligible: false, outcome: pass ? "pass" : "fail", artifact: { method: "npm-exact", integrity }, integrity,
    installation: { status: "pass", cause: "ok", reason: "", nextStep: "" }, legs: [{ id: "identity", category: "macos-runner", requiredForAdmission: true, status: pass ? "pass" : "fail", cause: pass ? "ok" : "proof-failed", reason: "", nextStep: "" }] });
  const baseFiles = { [SOURCE]: source, [SERVER]: "trusted old bundle", [PLUGIN]: JSON.stringify({ name: "agent-hub", version: "0.34.1" }), "package.json": JSON.stringify({ version: "0.34.1" }),
    "scripts/compat-receipts/manifest.json": JSON.stringify({ entries: manifest }), "unrelated.txt": "keep this main-owned content" };
  api.addCommit(BASE, baseFiles); api.refs.set("main", BASE);
  function prepare(version = "99.0.0", failing: string[] = [], existing: CompatPullRequest[] = []) {
    const directory = join(root, `prepared-${api.next++}`); mkdirSync(directory, { mode: 0o700 });
    const candidates = IDS.map(id => ({ id, version })), raw = IDS.map(id => summary(id, version, !failing.includes(id)));
    const plan = planCompatPublish({ manifest, candidates, artifacts: raw, existingPullRequests: existing, dryRun: false, upstreams: UP });
    const bundles: unknown[] = [];
    for (const action of plan.actions) if (action.kind === "create-group-pr" || action.kind === "update-group-pr") {
      const dir = `${action.ids.join("+")}-${version}`, target = join(directory, dir); mkdirSync(target, { mode: 0o700 });
      const paths = action.ids.map(id => `docs/verification/2026-11-07-compat-${id}-${version}.md`);
      const contents: Record<string, string> = { "compat.ts": action.ids.reduce((text, id, i) => patchCompatSource(text, id, version, paths[i]!), source), "server.js": "throw new Error('PREPARED_CODE_MUST_NEVER_EXECUTE');", "plugin.json": JSON.stringify({ name: "agent-hub", version: "0.34.1" }) };
      action.ids.forEach((id, i) => { contents[`receipt-${id}.md`] = renderPublishedReceipt(action.receipts[i]!); });
      const files = Object.fromEntries(Object.entries(contents).map(([name, bytes]) => { writeFileSync(join(target, name), bytes, { mode: 0o600 }); return [name, { size: Buffer.byteLength(bytes), sha256: hash(bytes) }]; }));
      const descriptor = JSON.stringify({ schemaVersion: 2, ids: action.ids, version, sourceBaseSha: BASE, originalSourceSha256: hash(source), receipts: action.ids.map((id, i) => ({ id, receiptPath: paths[i] })), files });
      writeFileSync(join(target, "descriptor.json"), descriptor, { mode: 0o600 });
      bundles.push({ id: action.ids[0], ids: action.ids, version, directory: dir, descriptorSha256: hash(descriptor), descriptorSize: Buffer.byteLength(descriptor) });
    }
    const index = { schemaVersion: 1, sourceBaseSha: BASE, dryRun: false, watch: { code: 3, report: "Published agent CLI versions ahead of their verified set (`src/adapters/compat.ts`).\n", candidates, verified: [] as string[] }, artifacts: raw, rejectedBatch: false, plan, projections: plan.actions, bundles, upstreams: UP };
    writeFileSync(join(directory, "index.json"), JSON.stringify(index), { mode: 0o600 });
    return { input: { preparedDir: directory, repository: REPO, sourceBaseSha: BASE, dryRun: false }, plan };
  }
  return { api, source, prepare, manifest, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test("two ids of one release publish one branch, one commit and one PR with a row change and a receipt per id (AC1)", async () => {
  const f = fixture(); try {
    const p = f.prepare(), result = await runCompatPublisher(p.input, f.api);
    expect(result.pullRequests.map(row => row.id)).toEqual(["pi", "qwen"]);
    expect(new Set(result.pullRequests.map(row => row.number)).size).toBe(1);
    expect(f.api.pulls).toHaveLength(1);
    const pull = f.api.pulls[0]!, head = result.pullRequests[0]!.head, files = f.api.files(head);
    expect(pull.head.ref).toBe("compat/pi+qwen-99.0.0");
    expect(pull.title).toBe("chore(compat): verify pi+qwen 99.0.0");
    expect(f.api.commits.get(head)!.parents).toEqual([BASE]);
    expect(files[SOURCE]).toBe(patchCompatSource(patchCompatSource(f.source, "pi", "99.0.0", "docs/verification/2026-11-07-compat-pi-99.0.0.md"), "qwen", "99.0.0", "docs/verification/2026-11-07-compat-qwen-99.0.0.md"));
    expect(Object.keys(files).filter(path => path.startsWith("docs/verification/")).sort()).toEqual(["docs/verification/2026-11-07-compat-pi-99.0.0.md", "docs/verification/2026-11-07-compat-qwen-99.0.0.md"]);
    expect(pull.body).toContain("agent-compat-publisher:v2");
  } finally { f.cleanup(); }
});

test("a second run reads the v2 marker, verifies the owned branch and updates the same PR in place (AC1, bot marker v2)", async () => {
  const f = fixture(); try {
    const first = await runCompatPublisher(f.prepare().input, f.api);
    const again = await runCompatPublisher(f.prepare().input, f.api);
    expect(again.pullRequests.map(row => row.number)).toEqual(first.pullRequests.map(row => row.number));
    expect(f.api.pulls).toHaveLength(1);
    expect(f.api.commits.get(again.pullRequests[0]!.head)!.parents).toContain(first.pullRequests[0]!.head);
  } finally { f.cleanup(); }
});

test("a hand edit of a group branch is refused as manual-head, and a forged marker as bot-marker", async () => {
  const f = fixture(); try {
    const first = await runCompatPublisher(f.prepare().input, f.api);
    f.api.pulls[0]!.body = f.api.pulls[0]!.body.replace("agent-compat-publisher:v2", "agent-compat-publisher:v1");
    await expect(runCompatPublisher(f.prepare().input, f.api)).rejects.toThrow("bot-marker");
    f.api.pulls[0]!.body = f.api.pulls[0]!.body.replace("agent-compat-publisher:v1", "agent-compat-publisher:v2");
    const moved = f.api.token(); f.api.addCommit(moved, f.api.files(first.pullRequests[0]!.head), [first.pullRequests[0]!.head]);
    f.api.refs.set("compat/pi+qwen-99.0.0", moved);
    await expect(runCompatPublisher(f.prepare().input, f.api)).rejects.toThrow("manual-head");
  } finally { f.cleanup(); }
});

test("a group where one id fails publishes the passing id's PR and lists the failed id with its cause in the PR body (AC2)", async () => {
  const f = fixture(); try {
    const p = f.prepare("99.0.0", ["qwen"]);
    const result = await runCompatPublisher(p.input, f.api);
    expect(result.pullRequests.map(row => row.id)).toEqual(["pi"]);
    const pull = f.api.pulls[0]!, files = f.api.files(result.pullRequests[0]!.head);
    expect(pull.head.ref).toBe("compat/pi-99.0.0");
    expect(pull.body).toContain("qwen: proof-failed");
    expect(files[SOURCE]).toBe(patchCompatSource(f.source, "pi", "99.0.0", "docs/verification/2026-11-07-compat-pi-99.0.0.md"));
    expect(Object.keys(files).some(path => path.includes("compat-qwen-"))).toBe(false);
  } finally { f.cleanup(); }
});

// Lifecycle: a release's member set changes between runs while older PRs for it are open.
const open = (f: ReturnType<typeof fixture>) => f.api.pulls.filter(p => p.state === "open");
const note = (f: ReturnType<typeof fixture>, number: number) => f.api.comments.filter(c => c.number === number).map(c => c.body);

test("run 1 passes only pi and run 2 only qwen: one PR stays open for the release, and the old one is replaced as a whole (disjoint winners)", async () => {
  const f = fixture(); try {
    const first = await runCompatPublisher(f.prepare("99.0.0", ["qwen"]).input, f.api);
    const second = await runCompatPublisher(f.prepare("99.0.0", ["pi"]).input, f.api);
    expect(open(f).map(p => p.head.ref)).toEqual(["compat/qwen-99.0.0"]);
    expect(f.api.pulls.find(p => p.number === first.pullRequests[0]!.number)!.state).toBe("closed");
    expect(second.pullRequests.map(row => row.id)).toEqual(["qwen"]);
    expect(open(f)[0]!.body).toContain("pi: proof-failed");
    expect(note(f, first.pullRequests[0]!.number)).toHaveLength(1);
  } finally { f.cleanup(); }
});

test("pi, then pi+qwen, then pi again at one version reuses pi's own closed branch instead of colliding (returning subset)", async () => {
  const f = fixture(); try {
    await runCompatPublisher(f.prepare("99.0.0", ["qwen"]).input, f.api);
    await runCompatPublisher(f.prepare("99.0.0").input, f.api);
    expect(open(f).map(p => p.head.ref)).toEqual(["compat/pi+qwen-99.0.0"]);
    const again = await runCompatPublisher(f.prepare("99.0.0", ["qwen"]).input, f.api);
    expect(open(f).map(p => p.head.ref)).toEqual(["compat/pi-99.0.0"]);
    expect(again.pullRequests.map(row => row.id)).toEqual(["pi"]);
    expect(f.api.commits.get(again.pullRequests[0]!.head)!.parents).toHaveLength(2);
  } finally { f.cleanup(); }
});

test("after a refused close both PRs are open, and the next run resumes: it updates the replacement and closes the old one, also for a newer version", async () => {
  const f = fixture(); try {
    await runCompatPublisher(f.prepare("99.0.0", ["qwen"]).input, f.api);
    f.api.closeFails = true;
    await expect(runCompatPublisher(f.prepare("99.0.0").input, f.api)).rejects.toThrow("supersede-close-refused");
    expect(open(f)).toHaveLength(2);
    f.api.closeFails = false;
    await runCompatPublisher(f.prepare("99.0.0").input, f.api);
    expect(open(f).map(p => p.head.ref)).toEqual(["compat/pi+qwen-99.0.0"]);
    await runCompatPublisher(f.prepare("100.0.0").input, f.api);
    expect(open(f).map(p => p.head.ref)).toEqual(["compat/pi+qwen-100.0.0"]);
  } finally { f.cleanup(); }
});

test("an old group PR stays open for a newer release when only some of its members qualify", async () => {
  const f = fixture(); try {
    await runCompatPublisher(f.prepare("98.0.0").input, f.api);
    await runCompatPublisher(f.prepare("99.0.0", ["pi"]).input, f.api);
    expect(open(f).map(p => p.head.ref).sort()).toEqual(["compat/pi+qwen-98.0.0", "compat/qwen-99.0.0"]);
  } finally { f.cleanup(); }
});

const openRows = (f: ReturnType<typeof fixture>): CompatPullRequest[] => f.api.pulls.filter(p => p.state === "open").map(p => {
  const m = /^compat\/(.+)-(\d[^-]*)$/.exec(p.head.ref)!, ids = m[1]!.split("+");
  return { number: p.number, id: ids[0]!, version: m[2]!, state: "open", branch: p.head.ref, ...(p.body.includes("agent-compat-publisher:v2") ? { ids } : {}) };
});

test("a newer open PR covers pi: preparation plans against it, so qwen's reduced bundle exists and publishes alone (live subset)", async () => {
  const f = fixture(); try {
    await runCompatPublisher(f.prepare("100.0.0", ["qwen"]).input, f.api);
    const p = f.prepare("99.0.0", [], openRows(f));
    const result = await runCompatPublisher(p.input, f.api);
    expect(result.pullRequests.map(row => row.id)).toEqual(["qwen"]);
    const pull = f.api.pulls.find(row => row.head.ref === "compat/qwen-99.0.0")!;
    expect(pull.body).toContain("pi: newer-pr");
  } finally { f.cleanup(); }
});

test("a stale preparation whose live plan drops a member has no exact bundle: that one write is refused with its reason, before any git or PR write", async () => {
  const f = fixture(); try {
    await runCompatPublisher(f.prepare("100.0.0", ["qwen"]).input, f.api);
    const writes = f.api.writes.length, p = f.prepare("99.0.0");
    const dry = await runCompatPublisher({ ...p.input, dryRun: true }, f.api);
    expect(dry.refused).toEqual([{ ids: ["qwen"], version: "99.0.0", refusal: "bundle-plan" }]);
    const applied = await runCompatPublisher(p.input, f.api);
    expect(applied.refused).toEqual([{ ids: ["qwen"], version: "99.0.0", refusal: "bundle-plan" }]);
    expect(applied.pullRequests).toEqual([]);
    expect(f.api.writes.slice(writes).every(row => /\/issues/.test(row.route))).toBe(true);
  } finally { f.cleanup(); }
});

test("an unbundled live action whose branch holds a foreign ref is refused with its reason, not aborted by the branch checks", async () => {
  const f = fixture(); try {
    await runCompatPublisher(f.prepare("100.0.0", ["qwen"]).input, f.api);
    const writes = f.api.writes.length, p = f.prepare("99.0.0");
    // The live plan wants qwen alone, which preparation did not bundle; a stranger's ref already sits on that branch.
    f.api.refs.set("compat/qwen-99.0.0", f.api.refs.get("main")!);
    const applied = await runCompatPublisher(p.input, f.api);
    expect(applied.refused).toEqual([{ ids: ["qwen"], version: "99.0.0", refusal: "bundle-plan" }]);
    expect(applied.pullRequests).toEqual([]);
    expect(f.api.writes.slice(writes).every(row => /\/issues/.test(row.route))).toBe(true);
  } finally { f.cleanup(); }
});

// An old group PR (98.0.0) whose content no longer verifies, and a hand-edited open PR of pi at 99.0.0 that blocks the group replacement.
async function blockedReplacement(f: ReturnType<typeof fixture>) {
  const old = await runCompatPublisher(f.prepare("98.0.0").input, f.api);
  const single = await runCompatPublisher(f.prepare("99.0.0", ["qwen"]).input, f.api);
  const moved = f.api.token(); f.api.addCommit(moved, f.api.files(single.pullRequests[0]!.head), [single.pullRequests[0]!.head]);
  f.api.refs.set("compat/pi-99.0.0", moved); f.api.pulls.find(row => row.head.ref === "compat/pi-99.0.0")!.head.sha = moved;
  const head = old.pullRequests[0]!.head, row = f.api.commits.get(head)!, files = f.api.files(head);
  f.api.addCommit(head, { ...files, "compat.ts": `${files["compat.ts"]}\n// tampered` }, row.parents);
}

test("an old PR that no longer verifies does not abort the run when its replacement is blocked: it stays open and the run reaches the tracker step", async () => {
  const f = fixture(); try {
    await blockedReplacement(f);
    const before = open(f).map(row => row.head.ref).sort(), writes = f.api.writes.length;
    const result = await runCompatPublisher(f.prepare("99.0.0").input, f.api);
    expect(result.blocked?.map(row => row.refusal)).toEqual(["manual-head"]);
    expect(open(f).map(row => row.head.ref).sort()).toEqual(before);
    expect(result.pullRequests).toEqual([]);
    expect(f.api.writes.slice(writes).every(row => /\/issues/.test(row.route))).toBe(true); // the run reached the tracker step and wrote nothing else
  } finally { f.cleanup(); }
});

test("an old PR that no longer verifies still stops the run when its replacement can proceed", async () => {
  const f = fixture(); try {
    const old = await runCompatPublisher(f.prepare("98.0.0").input, f.api);
    const head = old.pullRequests[0]!.head, row = f.api.commits.get(head)!, files = f.api.files(head);
    f.api.addCommit(head, { ...files, "compat.ts": `${files["compat.ts"]}\n// tampered` }, row.parents);
    await expect(runCompatPublisher(f.prepare("99.0.0").input, f.api)).rejects.toThrow();
    expect(open(f).map(p => p.head.ref)).toEqual(["compat/pi+qwen-98.0.0"]);
  } finally { f.cleanup(); }
});

test("pi's hand-edited open PR also blocks qwen at the same upstream release, and nothing opens a second PR for it (disjoint winners, edited head)", async () => {
  const f = fixture(); try {
    const first = await runCompatPublisher(f.prepare("99.0.0", ["qwen"]).input, f.api);
    const moved = f.api.token(); f.api.addCommit(moved, f.api.files(first.pullRequests[0]!.head), [first.pullRequests[0]!.head]);
    f.api.refs.set("compat/pi-99.0.0", moved); f.api.pulls[0]!.head.sha = moved;
    const result = await runCompatPublisher(f.prepare("99.0.0", ["pi"]).input, f.api);
    // The refusal names the member that was not published (qwen) and, apart, the PR's own first member that holds it (pi).
    expect(result.blocked).toEqual([{ number: first.pullRequests[0]!.number, id: "qwen", version: "99.0.0", heldBy: { id: "pi", version: "99.0.0" }, refusal: "manual-head" }]);
    expect(result.pullRequests).toEqual([]);
    expect(f.api.refs.has("compat/qwen-99.0.0")).toBe(false);
    expect(open(f).map(p => p.head.ref)).toEqual(["compat/pi-99.0.0"]);
  } finally { f.cleanup(); }
});

test("a hand-edited open PR blocks every id and version of its members, whatever the branch of the replacement (manual head)", async () => {
  const f = fixture(); try {
    const first = await runCompatPublisher(f.prepare("99.0.0").input, f.api);
    const moved = f.api.token(); f.api.addCommit(moved, f.api.files(first.pullRequests[0]!.head), [first.pullRequests[0]!.head]);
    f.api.refs.set("compat/pi+qwen-99.0.0", moved); f.api.pulls[0]!.head.sha = moved;
    const writes = f.api.writes.length;
    const result = await runCompatPublisher(f.prepare("99.0.0", ["qwen"]).input, f.api);
    expect(result.blocked?.map(row => row.version)).toEqual(["99.0.0"]);
    expect(result.pullRequests).toEqual([]);
    expect(f.api.refs.has("compat/pi-99.0.0")).toBe(false);
    // Only the tracker row for the unpublished id may be written; no git object, ref or PR is.
    expect(f.api.writes.slice(writes).every(row => /\/issues/.test(row.route))).toBe(true);
  } finally { f.cleanup(); }
});

test("a stale group branch left by a hand-edited closed PR names the group branch, with its plus signs", async () => {
  const f = fixture(); try {
    const first = await runCompatPublisher(f.prepare("99.0.0").input, f.api);
    const moved = f.api.token(); f.api.addCommit(moved, f.api.files(first.pullRequests[0]!.head), [first.pullRequests[0]!.head]);
    f.api.refs.set("compat/pi+qwen-99.0.0", moved); f.api.pulls[0]!.state = "closed"; f.api.pulls[0]!.head.sha = moved;
    await expect(runCompatPublisher(f.prepare("99.0.0").input, f.api)).rejects.toThrow("branch compat/pi+qwen-99.0.0 still points at the closed bot PR");
  } finally { f.cleanup(); }
});

// The rows preparation plans against are what the watcher forwards (the publisher's own decision over the list), read the way preparation reads them.
async function watched(f: ReturnType<typeof fixture>): Promise<CompatPullRequest[]> {
  const { publisherState } = await import("../scripts/agent-compat-watch.ts"), { readOpenPulls } = await import("../scripts/compat-prepare.ts");
  const state = await publisherState(REPO, async (url: string) => ({ json: async () => /[?&]page=1\b/.test(url) ? f.api.pulls.filter(p => /state=open/.test(url) ? p.state === "open" : /state=all/.test(url) ? true : p.state !== "open") : [] }));
  return readOpenPulls({ openPulls: state.open }, f.manifest);
}

test("a merged newer PR of one member: preparation sees it merged, so the remaining member's bundle exists and publishes alone", async () => {
  const f = fixture(); try {
    const first = await runCompatPublisher(f.prepare("100.0.0", ["pi"]).input, f.api);
    Object.assign(f.api.pulls[0]!, { state: "closed", merged_at: "2026-12-01T00:00:00Z" });
    expect((await watched(f)).map(row => [row.branch, row.state])).toEqual([["compat/qwen-100.0.0", "merged"]]);
    const result = await runCompatPublisher(f.prepare("99.0.0", [], await watched(f)).input, f.api);
    expect(first.pullRequests.map(row => row.id)).toEqual(["qwen"]);
    expect(result.pullRequests.map(row => row.id)).toEqual(["pi"]);
    expect(open(f).map(p => p.head.ref)).toEqual(["compat/pi-99.0.0"]);
  } finally { f.cleanup(); }
});

test("a newer open PR whose head was changed by hand is not forwarded, so preparation and publication both still want the older release for its members", async () => {
  const f = fixture(); try {
    const first = await runCompatPublisher(f.prepare("100.0.0", ["pi"]).input, f.api);
    const moved = f.api.token(); f.api.addCommit(moved, f.api.files(first.pullRequests[0]!.head), [first.pullRequests[0]!.head]);
    f.api.refs.set("compat/qwen-100.0.0", moved); f.api.pulls[0]!.head.sha = moved;
    expect(await watched(f)).toEqual([]);
    const result = await runCompatPublisher(f.prepare("99.0.0", [], await watched(f)).input, f.api);
    expect(result.pullRequests.map(row => row.id)).toEqual(["pi", "qwen"]);
    expect(open(f).map(p => p.head.ref).sort()).toEqual(["compat/pi+qwen-99.0.0", "compat/qwen-100.0.0"]);
  } finally { f.cleanup(); }
});

test("a contributor's branch that parses as a group (compat/pi+qwen-experiment), open or closed, leaves publication working", async () => {
  const f = fixture(); try {
    const foreign = (number: number, state: string): Pull => ({ number, title: "experiment", body: "", state, merged_at: null, user: { login: "someone", type: "User" },
      head: { ref: "compat/pi+qwen-experiment", sha: "f".repeat(40), repo: { full_name: REPO } }, base: { ref: "main" } });
    f.api.pulls.push(foreign(7, "open"), foreign(8, "closed"));
    const result = await runCompatPublisher(f.prepare().input, f.api);
    expect(result.pullRequests.map(row => row.id)).toEqual(["pi", "qwen"]);
    expect(open(f).map(p => p.head.ref)).toEqual(["compat/pi+qwen-experiment", "compat/pi+qwen-99.0.0"]);
  } finally { f.cleanup(); }
});

test("a member already merged at a newer version counts as covered, so the old group PR closes once the rest is replaced", async () => {
  const f = fixture(); try {
    await runCompatPublisher(f.prepare("98.0.0").input, f.api);
    await runCompatPublisher(f.prepare("99.0.0", ["pi"]).input, f.api);
    expect(open(f).map(p => p.head.ref).sort()).toEqual(["compat/pi+qwen-98.0.0", "compat/qwen-99.0.0"]);
    Object.assign(f.api.pulls.find(p => p.head.ref === "compat/qwen-99.0.0")!, { state: "closed", merged_at: "2026-12-01T00:00:00Z" });
    await runCompatPublisher(f.prepare("99.0.0", [], await watched(f)).input, f.api);
    expect(open(f).map(p => p.head.ref)).toEqual(["compat/pi-99.0.0"]);
  } finally { f.cleanup(); }
});

test("a contributor's 201-byte compat ref does not abort the run: the author is checked before the bot ref length", async () => {
  const f = fixture(); try {
    f.api.pulls.push({ number: 9, title: "x", body: "", state: "open", merged_at: null, user: { login: "someone", type: "User" },
      head: { ref: `compat/${"a".repeat(194)}`, sha: "f".repeat(40), repo: { full_name: REPO } }, base: { ref: "main" } });
    expect(f.api.pulls[0]!.head.ref.length).toBe(201);
    const result = await runCompatPublisher(f.prepare().input, f.api);
    expect(result.pullRequests.map(row => row.id)).toEqual(["pi", "qwen"]);
  } finally { f.cleanup(); }
});
