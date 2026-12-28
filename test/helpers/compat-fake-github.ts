import { expect } from "bun:test";
import { createHash } from "node:crypto";
import { GithubApiError, type GithubAPI } from "../../scripts/compat-publish-run.ts";

// #2473 E1: an in-memory GitHub for the compat publisher tests (git objects, refs, pull requests, issues). Shared by the group, planned-PR and prepare-to-publish tests.

const SOURCE = "src/adapters/compat.ts", SERVER = "plugins/agent-hub/server.js", PLUGIN = "plugins/agent-hub/.claude-plugin/plugin.json";
const BASE = "a".repeat(40), REPO = "example/agent-hub", PREFIX = `/repos/${REPO}`;
const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const gitHash = (value: Buffer) => createHash("sha1").update(`blob ${value.length}\0`).update(value).digest("hex");
export type FakeLeaf = { path: string; sha: string; type: string; mode: string };
export type FakePull = { number: number; title: string; body: string; state: string; merged_at: string | null; user: { login: string; type: string }; head: { ref: string; sha: string; repo: { full_name: string } }; base: { ref: string } };
export class CompatFakeGithub implements GithubAPI {
  calls: { method: string; route: string; body: unknown }[] = [];
  blobs = new Map<string, Buffer>(); trees = new Map<string, Map<string, FakeLeaf>>(); commits = new Map<string, { tree: string; parents: string[] }>(); refs = new Map<string, string>();
  pulls: FakePull[] = []; issues: { number: number; title: string; body: string; state: string }[] = []; comments: { number: number; body: string }[] = [];
  runs: { head_sha: string; event: string; jobs?: { name: string; status?: string; conclusion?: string | null }[] | "error" }[] = []; next = 100; dispatchFails = false; closeFails = false; closeThenFails = false; pullPage?: (page: number) => unknown[]; beforeWrite?: () => void;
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
      if (url.startsWith("/actions/workflows/check.yml/runs?")) { const head = /[?&]head_sha=([^&]+)/.exec(url)?.[1], rows = this.runs.map((row, index) => ({ id: index + 1, head_sha: row.head_sha, event: row.event })).filter(row => row.head_sha === head); return { total_count: rows.length, workflow_runs: rows }; }
      if (/^\/actions\/runs\/\d+\/jobs\?/.test(url)) { const row = this.runs[Number(url.split("/")[3]) - 1]; if (!row || row.jobs === "error") throw new GithubApiError(503); const jobs = row.jobs ?? [{ name: "decision", status: "completed", conclusion: "success" }]; return { total_count: jobs.length, jobs }; }
      if (/^\/pulls\/\d+$/.test(url)) { const row = this.pulls.find(p => p.number === Number(url.split("/")[2])); if (!row) throw new GithubApiError(404); return structuredClone(row); }
      if (/^\/issues\/\d+\/comments\?/.test(url)) return this.comments.filter(row => row.number === Number(url.split("/")[2]));
      if (/^\/issues\/\d+$/.test(url)) { const row = this.issues.find(p => p.number === Number(url.split("/")[2])); if (!row) throw new GithubApiError(404); return structuredClone(row); }
    } else {
      if (method === "POST" && url === "/git/blobs") return { sha: this.store(Buffer.from(body.content, "base64")) };
      if (method === "POST" && url === "/git/trees") {
        const tree = new Map(this.trees.get(body.base_tree)!);
        for (const row of body.tree as FakeLeaf[]) { if (row.sha === null) tree.delete(row.path); else tree.set(row.path, row); }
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
        const pull: FakePull = { number: this.next++, title: body.title, body: body.body, state: "open", merged_at: null, user: { login: "github-actions[bot]", type: "Bot" }, head: { ref: body.head, sha: this.refs.get(body.head)!, repo: { full_name: REPO } }, base: { ref: body.base } };
        this.pulls.push(pull); return structuredClone(pull);
      }
      if (method === "PATCH" && /^\/pulls\/\d+$/.test(url)) {
        if (body.state === "closed" && this.closeFails) throw new GithubApiError(422);
        const pull = this.pulls.find(p => p.number === Number(url.split("/")[2]))!; Object.assign(pull, body);
        if (body.state === "closed" && this.closeThenFails) throw new GithubApiError(502); // the write landed, the reply did not
        return structuredClone(pull);
      }
      if (method === "POST" && url === "/actions/workflows/check.yml/dispatches") { if (this.dispatchFails) throw new GithubApiError(403); this.runs.push({ head_sha: this.refs.get(body.ref)!, event: "workflow_dispatch" }); return {}; }
      if (method === "POST" && /^\/issues\/\d+\/comments$/.test(url)) { this.comments.push({ number: Number(url.split("/")[2]), body: String(body.body) }); return {}; }
      if (method === "PATCH" && /^\/issues\/\d+$/.test(url)) { const row = this.issues.find(p => p.number === Number(url.split("/")[2]))!; Object.assign(row, body); return structuredClone(row); }
      if (method === "POST" && url === "/issues") { const issue = { number: this.next++, title: body.title, body: body.body, state: "open" }; this.issues.push(issue); return structuredClone(issue); }
    }
    throw Error(`unhandled fake REST ${method} ${url}`);
  }
}
export { SOURCE as FAKE_SOURCE, SERVER as FAKE_SERVER, PLUGIN as FAKE_PLUGIN, BASE as FAKE_BASE, REPO as FAKE_REPO, PREFIX as FAKE_PREFIX, hash as fakeHash };
