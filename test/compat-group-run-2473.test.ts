import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { GithubApiError, runCompatPublisher, type GithubAPI } from "../scripts/compat-publish-run.ts";
import { planCompatPublish, type PublishManifestEntry } from "../scripts/compat-publish.ts";
import { patchCompatSource, renderPublishedReceipt } from "../scripts/compat-publish-files.ts";
import { AGENT_COMPAT_ISSUE_TITLE } from "../scripts/agent-compat-issue.ts";

const SOURCE = "src/adapters/compat.ts", SERVER = "plugins/agent-hub/server.js", PLUGIN = "plugins/agent-hub/.claude-plugin/plugin.json";
const BASE = "a".repeat(40), REPO = "example/agent-hub", PREFIX = `/repos/${REPO}`;
const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const gitHash = (value: Buffer) => createHash("sha1").update(`blob ${value.length}\0`).update(value).digest("hex");
type Leaf = { path: string; sha: string; type: string; mode: string };
type Pull = { number: number; title: string; body: string; state: string; merged_at: null; user: { login: string; type: string }; head: { ref: string; sha: string; repo: { full_name: string } }; base: { ref: string } };
class FakeGithub implements GithubAPI {
  calls: { method: string; route: string; body: unknown }[] = [];
  blobs = new Map<string, Buffer>(); trees = new Map<string, Map<string, Leaf>>(); commits = new Map<string, { tree: string; parents: string[] }>(); refs = new Map<string, string>();
  pulls: Pull[] = []; issues: { number: number; title: string; body: string; state: string }[] = []; comments: { number: number; body: string }[] = [];
  next = 100; dispatchFails = false; closeFails = false; closeThenFails = false; pullPage?: (page: number) => unknown[]; beforeWrite?: () => void;
  token(): string { return createHash("sha1").update(String(this.next++)).digest("hex"); }
  store(value: string | Buffer): string { const bytes = Buffer.from(value); const sha = gitHash(bytes); this.blobs.set(sha, bytes); return sha; }
  addCommit(sha: string, files: Record<string, string>, parents: string[] = []): void {
    const tree = this.token(); this.trees.set(tree, new Map(Object.entries(files).map(([path, bytes]) => [path, { path, mode: "100644", type: "blob", sha: this.store(bytes) }]))); this.commits.set(sha, { tree, parents });
  }
  files(sha: string): Record<string, string> { return Object.fromEntries([...this.trees.get(this.commits.get(sha)!.tree)!].map(([path, row]) => [path, this.blobs.get(row.sha)!.toString("utf8")])); }
  get writes() { return this.calls.filter(row => row.method !== "GET"); }
  async request(method: "GET" | "POST" | "PATCH", route: string, value?: unknown): Promise<unknown> {
    this.calls.push({ method, route, body: value });
    if (method !== "GET") this.beforeWrite?.();
    if (!route.startsWith(PREFIX)) throw Error("unexpected repository");
    const url = route.slice(PREFIX.length), body = value as Record<string, any>;
    if (method === "GET") {
      if (!url) return { full_name: REPO, default_branch: "main" };
      if (url.startsWith("/git/ref/heads/")) { const sha = this.refs.get(url.slice(15)); if (!sha) throw new GithubApiError(404); return { object: { sha } }; }
      if (url.startsWith("/git/commits/")) { const sha = url.slice(13), row = this.commits.get(sha); if (!row) throw new GithubApiError(404); return { sha, tree: { sha: row.tree }, parents: row.parents.map(sha => ({ sha })) }; }
      if (url.startsWith("/git/trees/")) { const sha = url.slice(11).split("?")[0]!, tree = this.trees.get(sha); if (!tree) throw new GithubApiError(404); return { sha, truncated: false, tree: [...tree.values()] }; }
      if (url.startsWith("/git/blobs/")) { const sha = url.slice(11), bytes = this.blobs.get(sha); if (!bytes) throw new GithubApiError(404); return { sha, encoding: "base64", size: bytes.length, content: bytes.toString("base64") }; }
      if (url.startsWith("/pulls?") && this.pullPage) return this.pullPage(Number(/[?&]page=(\d+)/.exec(url)?.[1] ?? 1));
      if (url.startsWith("/pulls?")) return this.pulls.map(p => structuredClone(p));
      if (url.startsWith("/issues?")) return this.issues.filter(i => i.state === "open").map(i => structuredClone(i));
      if (/^\/pulls\/\d+$/.test(url)) { const row = this.pulls.find(p => p.number === Number(url.split("/")[2])); if (!row) throw new GithubApiError(404); return structuredClone(row); }
      if (/^\/issues\/\d+\/comments\?/.test(url)) return this.comments.filter(row => row.number === Number(url.split("/")[2]));
      if (/^\/issues\/\d+$/.test(url)) { const row = this.issues.find(p => p.number === Number(url.split("/")[2])); if (!row) throw new GithubApiError(404); return structuredClone(row); }
    } else {
      if (method === "POST" && url === "/git/blobs") return { sha: this.store(Buffer.from(body.content, "base64")) };
      if (method === "POST" && url === "/git/trees") {
        const tree = new Map(this.trees.get(body.base_tree)!);
        for (const row of body.tree as Leaf[]) { if (row.sha === null) tree.delete(row.path); else tree.set(row.path, row); }
        const sha = this.token(); this.trees.set(sha, tree); return { sha };
      }
      if (method === "POST" && url === "/git/commits") { const sha = this.token(); this.commits.set(sha, { tree: body.tree, parents: body.parents }); return { sha }; }
      if (method === "POST" && url === "/git/refs") { const branch = body.ref.slice("refs/heads/".length); if (this.refs.has(branch)) throw new GithubApiError(422); this.refs.set(branch, body.sha); return {}; }
      if (method === "PATCH" && url.startsWith("/git/refs/heads/")) {
        expect(body.force).toBe(false); const branch = url.slice(16), previous = this.refs.get(branch);
        if (!this.commits.get(body.sha)?.parents.includes(previous!)) throw new GithubApiError(422);
        this.refs.set(branch, body.sha); for (const pull of this.pulls) if (pull.head.ref === branch) pull.head.sha = body.sha; return {};
      }
      if (method === "POST" && url === "/pulls") {
        const pull: Pull = { number: this.next++, title: body.title, body: body.body, state: "open", merged_at: null, user: { login: "github-actions[bot]", type: "Bot" }, head: { ref: body.head, sha: this.refs.get(body.head)!, repo: { full_name: REPO } }, base: { ref: body.base } };
        this.pulls.push(pull); return structuredClone(pull);
      }
      if (method === "PATCH" && /^\/pulls\/\d+$/.test(url)) {
        if (body.state === "closed" && this.closeFails) throw new GithubApiError(422);
        const pull = this.pulls.find(p => p.number === Number(url.split("/")[2]))!; Object.assign(pull, body);
        if (body.state === "closed" && this.closeThenFails) throw new GithubApiError(502); // the write landed, the reply did not
        return structuredClone(pull);
      }
      if (method === "POST" && url === "/actions/workflows/check.yml/dispatches") { if (this.dispatchFails) throw new GithubApiError(403); return; }
      if (method === "POST" && /^\/issues\/\d+\/comments$/.test(url)) { this.comments.push({ number: Number(url.split("/")[2]), body: String(body.body) }); return {}; }
      if (method === "PATCH" && /^\/issues\/\d+$/.test(url)) { const row = this.issues.find(p => p.number === Number(url.split("/")[2]))!; Object.assign(row, body); return structuredClone(row); }
      if (method === "POST" && url === "/issues") { const issue = { number: this.next++, title: body.title, body: body.body, state: "open" }; this.issues.push(issue); return structuredClone(issue); }
    }
    throw Error(`unhandled fake REST ${method} ${url}`);
  }
}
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
  function prepare(version = "99.0.0", failing: string[] = []) {
    const directory = join(root, `prepared-${api.next++}`); mkdirSync(directory, { mode: 0o700 });
    const candidates = IDS.map(id => ({ id, version })), raw = IDS.map(id => summary(id, version, !failing.includes(id)));
    const plan = planCompatPublish({ manifest, candidates, artifacts: raw, existingPullRequests: [], dryRun: false, upstreams: UP });
    const bundles: unknown[] = [];
    for (const action of plan.actions) if (action.kind === "create-group-pr") {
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
  return { api, source, prepare, cleanup: () => rmSync(root, { recursive: true, force: true }) };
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

test("a group where one id fails opens a single-id PR for the passing id and leaves the other row unchanged (AC2)", async () => {
  const f = fixture(); try {
    const p = f.prepare("99.0.0", ["qwen"]);
    expect(p.plan.actions.some(action => action.kind === "create-group-pr")).toBe(false);
    expect(p.plan.actions.find(action => action.kind === "create-pr")).toMatchObject({ id: "pi", branch: "compat/pi-99.0.0" });
    expect(p.plan.actions.find(action => action.kind === "update-drift")).toMatchObject({ id: "qwen", cause: "proof-failed" });
  } finally { f.cleanup(); }
});
