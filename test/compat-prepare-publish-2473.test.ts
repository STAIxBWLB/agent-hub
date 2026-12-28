import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { publisherState } from "../scripts/agent-compat-watch.ts";
import { prepareCompatArtifacts, type CompatBuildContext } from "../scripts/compat-prepare.ts";
import { CompatPublisherError, GithubApiError, publicationNotes, retainManagedReceiptRows, runCompatPublisher } from "../scripts/compat-publish-run.ts";
import type { PublishManifestEntry } from "../scripts/compat-publish.ts";
import { CompatFakeGithub as FakeGithub, FAKE_BASE as BASE, FAKE_PLUGIN as PLUGIN, FAKE_REPO as REPO, FAKE_SERVER as SERVER, FAKE_SOURCE as SOURCE } from "./helpers/compat-fake-github.ts";

// #2473 E1: the REAL output of the preparer (watch.json in, index.json and bundles out) goes into the publisher against an in-memory GitHub. Nothing is hand-built.
const TABLE = "plugins/agent-hub/compat.json";
const IDS = ["pi", "qwen"], UP = { pi: "npm:@vendor/cli", qwen: "npm:@vendor/cli" }, NOTICE = "plugins/agent-hub/ROLE-NOTICE.md", DATE = "2026-11-07";
const integrity = `sha512-${Buffer.alloc(64).toString("base64")}`;
function world(review = false, names = ["package/main.js"]) {
  const root = mkdtempSync(join(tmpdir(), "ahub-prep-pub-")); chmodSync(root, 0o700);
  const api = new FakeGithub(), source = readFileSync(new URL("../src/adapters/compat.ts", import.meta.url), "utf8");
  const entry: PublishManifestEntry = { receipt: "docs/verification/2026-11-07-fixture.md", runnerOS: ["macos"], nativePlatform: "macos-arm64", autoAdmit: true,
    install: { method: "npm-exact" }, legs: [{ id: "identity", category: "macos-runner", runnerOS: ["macos"], requiredForAdmission: true }] };
  const manifestText = JSON.stringify({ schemaVersion: 1, entries: { pi: entry, qwen: review ? { ...entry, legs: [...entry.legs, { id: "source-review", category: "linux-ci", runnerOS: ["macos"], requiredForAdmission: true }] } : entry } });
  const files: Record<string, string> = { [SOURCE]: source, [SERVER]: "// original bundle\n", [PLUGIN]: JSON.stringify({ name: "agent-hub", version: "0.34.1" }), [NOTICE]: "notice\n",
    "package.json": JSON.stringify({ version: "0.34.1" }), "scripts/compat-receipts/manifest.json": manifestText };
  if (review) files[TABLE] = readFileSync(new URL("../plugins/agent-hub/compat.json", import.meta.url), "utf8");
  api.addCommit(BASE, files); api.refs.set("main", BASE);
  const put = (file: string, text: string) => { mkdirSync(dirname(join(root, file)), { recursive: true }); writeFileSync(join(root, file), text, { mode: 0o644 }); };
  for (const [file, text] of Object.entries(files)) put(file, text);
  put(".bun-version", "1.4.2\n");
  const summary = (id: string, version: string, pass: boolean) => ({ schemaVersion: 1, id, version, procedureReceipt: entry.receipt, runnerOS: "macos", architecture: "arm64", generatedAt: `${DATE}T00:00:00.000Z`,
    bounds: { totalMs: 100, legMs: 50, cleanupMs: 10, outputMs: 10 }, elapsedMs: 1, ownedStopConfirmed: true, processCleanup: "unproven", processCleanupReason: "",
    containment: "disposable-runner-lifetime", autoAdmit: true, eligible: false, outcome: !pass ? "fail" : review && id === "qwen" ? "not-run" : "pass", artifact: { method: "npm-exact", integrity }, integrity,
    installation: { status: "pass", cause: "ok", reason: "", nextStep: "" }, legs: [{ id: "identity", category: "macos-runner", requiredForAdmission: true, status: pass ? "pass" : "fail", cause: pass ? "ok" : "proof-failed", reason: "", nextStep: "" },
      ...(review && id === "qwen" ? [{ id: "source-review", category: "linux-ci", requiredForAdmission: true, status: "not-run", cause: "source-review-required", reason: "UPSTREAM_MARKER <tag>", nextStep: "UPSTREAM_MARKER" }] : [])] });
  let round = 0;
  /** Prepares like the workflow does: the watcher's state for the live PRs, written to watch.json, then the real preparer; returns the prepared directory. */
  async function prepare(version: string, failing: string[] = [], extra: Record<string, unknown> = {}, useLiveState = true, pick = IDS, child = false, timeout = false) {
    round++; const dir = join(root, `round-${round}`), summaries = join(dir, "receipts"), out = join(dir, "prepared"), watchFile = join(dir, "watch.json");
    mkdirSync(summaries, { recursive: true });
    const ahead = pick.map(id => ({ id, version }));
    const state = useLiveState ? await publisherState(REPO, async (url: string) => ({ json: async () => /[?&]page=1\b/.test(url) ? api.pulls.filter(p => /state=open/.test(url) ? p.state === "open" : /state=all/.test(url) ? true : p.state !== "open") : [] })) : undefined;
    writeFileSync(watchFile, JSON.stringify({ schemaVersion: 1, code: 3, report: "Published agent CLI versions ahead of their verified set (`src/adapters/compat.ts`).\n", ahead, verified: [], matrix: { include: [] },
      ...(state?.open.length ? { openPulls: state.open } : {}), ...(state && !state.complete ? { openPullsUnknown: true } : {}), ...extra }));
    for (const id of pick) { const d = join(summaries, `compat-receipt-${id}-${version}`); mkdirSync(d); writeFileSync(join(d, "summary.json"), JSON.stringify(summary(id, version, !failing.includes(id)))); }
    const build = async (_: CompatBuildContext) => { if (review) writeFileSync(join(root, TABLE), "rebuilt"); writeFileSync(join(root, SERVER), "// fake build\n"); writeFileSync(join(root, PLUGIN), JSON.stringify({ name: "agent-hub", version: "0.34.1" })); writeFileSync(join(root, NOTICE), "generated\n"); };
    const prepared = await prepareCompatArtifacts({ root, out, watchFile, summariesDir: summaries, sourceBaseSha: BASE, date: DATE }, { head: () => BASE, build, upstreams: UP,
      compareSources: child ? undefined : (id, from, to) => {
        if (timeout) execFileSync(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { timeout: 100, stdio: "pipe" });
        return { id, from, to, before: "sha512-" + Buffer.alloc(64, 1).toString("base64"), after: integrity, files: names };
      } });
    return { prepared, input: { preparedDir: out, repository: REPO, sourceBaseSha: BASE, dryRun: false } };
  }
  const open = () => api.pulls.filter(p => p.state === "open").map(p => p.head.ref);
  return { root, api, prepare, open, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test("a full group: the real preparer output publishes one PR for both ids", async () => {
  const w = world(); try {
    const p = await w.prepare("99.0.0");
    expect(p.prepared.bundles.map(row => row.directory)).toEqual(["pi+qwen-99.0.0"]);
    const result = await runCompatPublisher(p.input, w.api);
    expect(result.pullRequests.map(row => row.id)).toEqual(["pi", "qwen"]);
    expect(publicationNotes(result)).toBe("");
    expect(w.open()).toEqual(["compat/pi+qwen-99.0.0"]);
  } finally { w.cleanup(); }
});

test("a reduced group: a live PR already covers pi, so preparation bundles qwen alone and the publisher uses it", async () => {
  const w = world(); try {
    await runCompatPublisher((await w.prepare("100.0.0", ["qwen"])).input, w.api);
    expect(w.open()).toEqual(["compat/pi-100.0.0"]);
    const p = await w.prepare("99.0.0");
    expect(p.prepared.bundles.map(row => row.directory)).toEqual(["qwen-99.0.0"]);
    const result = await runCompatPublisher(p.input, w.api);
    expect(result.pullRequests.map(row => row.id)).toEqual(["qwen"]);
    expect(result.refused).toBeUndefined();
    expect(w.open().sort()).toEqual(["compat/pi-100.0.0", "compat/qwen-99.0.0"]);
  } finally { w.cleanup(); }
});

test("an unknown pull inventory never reads the PR list: validate-only and apply both pass, no ref or PR is written, the drift rows and the reason reach the tracker", async () => {
  const w = world(); try {
    const p = await w.prepare("99.0.0", ["pi"], { openPullsUnknown: true }, false);
    expect(p.prepared.bundles).toEqual([]); expect(p.prepared.pullsUnknown).toBe(true);
    // The pull list is unavailable (past its bound or failing) while every other read works.
    let listReads = 0;
    w.api.pullPage = () => { listReads++; throw new GithubApiError(503); };
    const validated = await runCompatPublisher({ ...p.input, validateOnly: true }, w.api);
    expect(validated.withheld).toBe("pull-inventory-unknown");
    const result = await runCompatPublisher(p.input, w.api);
    expect(result.withheld).toBe("pull-inventory-unknown");
    expect(listReads).toBe(0);
    expect(result.pullRequests).toEqual([]); expect(w.open()).toEqual([]);
    expect(w.api.writes.some(row => /\/git\/|\/pulls/.test(row.route))).toBe(false);
    expect(w.api.issues.map(issue => issue.body).join("\n")).toContain("pi");
    expect(publicationNotes(result)).toContain("pull-inventory-unknown");
    expect(publicationNotes(result)).toContain("watch");
  } finally { w.cleanup(); }
});

test("a live plan that wants a member set preparation did not bundle refuses that one write with its reason and still updates the tracker", async () => {
  const w = world(); try {
    await runCompatPublisher((await w.prepare("100.0.0", ["qwen"])).input, w.api);
    // Preparation did not see the live PR (it planned the full group); the live plan wants qwen alone.
    const moved = await w.prepare("99.0.0", [], {}, false);
    expect(moved.prepared.bundles.map(row => row.directory)).toEqual(["pi+qwen-99.0.0"]);
    const live = await runCompatPublisher(moved.input, w.api);
    expect(live.refused).toEqual([{ ids: ["qwen"], version: "99.0.0", refusal: "bundle-plan" }]);
    expect(live.pullRequests).toEqual([]);
    expect(publicationNotes(live)).toContain("refused for qwen 99.0.0 (bundle-plan)");
    expect(w.open()).toEqual(["compat/pi-100.0.0"]);
    expect(w.api.issues.length).toBeGreaterThan(0);
  } finally { w.cleanup(); }
});

test("a health read that times out or reaches its page limit leaves the plan and the bundle unchanged, since the inventory is its own read", async () => {
  const w = world(); try {
    await runCompatPublisher((await w.prepare("100.0.0", ["qwen"])).input, w.api);
    const pulls = w.api.pulls.map(p => structuredClone(p));
    const noise = (n: number) => Array.from({ length: n }, (_, i) => ({ number: 5000 + i, user: { login: "someone" }, head: { ref: `feature/${i}` } }));
    // state=all serves both the health read (stops at a bot PR, 25 pages at most) and the inventory (to the end). Page 1 of the inventory carries the real rows after 2,600 other PRs.
    const all = (page: number) => page <= 26 ? noise(100) : page === 27 ? pulls : [];
    const fetchWith = (allPage: (page: number) => unknown) => async (url: string) => ({ json: async () => {
      const page = Number(/[?&]page=(\d+)/.exec(url)?.[1] ?? 1);
      if (/state=all/.test(url)) return allPage(page);
      return page === 1 ? pulls.filter(p => /state=open/.test(url) ? p.state === "open" : p.state !== "open") : [];
    } });
    const normal = await publisherState(REPO, fetchWith(page => page === 1 ? pulls : []));
    const limited = await publisherState(REPO, fetchWith(all));
    expect(normal.health.unknown).toBeUndefined();
    // The health read gave up at its 25-page limit without a bot PR; the inventory read to its own end and found the same rows.
    expect(limited.health.unknown).toBe(true); expect(limited.complete).toBe(true); expect(limited.open).toEqual(normal.open);
    // A health read that throws on its own request is unknown health only, whatever the inventory read does.
    let first = true;
    const timedOut = await publisherState(REPO, async (url: string) => { if (/state=all/.test(url) && first) { first = false; throw new Error("timeout"); } return fetchWith(page => page === 1 ? pulls : [])(url); });
    expect(timedOut.health.unknown).toBe(true); expect(timedOut.complete).toBe(true); expect(timedOut.open).toEqual(normal.open);
  } finally { w.cleanup(); }
});

test("#2473 a mixed release opens one source-review draft, updates it once and preserves a review commit", async () => {
  const w = world(true);
  try {
    const publish = async (version: string) => runCompatPublisher((await w.prepare(version)).input, w.api);
    await publish("99.0.0");
    const first = w.api.pulls[0]!, post = w.api.writes.find(op => op.route.endsWith("/pulls"))!;
    expect(post.body).toMatchObject({ draft: true });
    expect(w.open()).toEqual(["compat/pi+qwen-99.0.0"]);
    expect(first.body).toContain("source review pending");
    for (const id of IDS) expect(first.body).toContain("bun scripts/compat-source-diff.ts " + id + " ");
    expect(first.body).toContain("package/main.js");
    expect(first.body).toContain(integrity);
    expect(first.body).not.toContain("UPSTREAM_MARKER");
    const receipts = Object.entries(w.api.files(first.head.sha)).filter(([p]) => p.startsWith("docs/verification/"));
    expect(receipts).toHaveLength(2);
    for (const [, text] of receipts) { expect(text).toContain("Source review pending"); expect(text).not.toContain("UPSTREAM_MARKER"); }
    await publish("99.0.0");
    expect(first.body.split("## source review pending")).toHaveLength(2);
    const reviewed = w.api.token(), prior = first.head.sha;
    w.api.addCommit(reviewed, { ...w.api.files(prior), "docs/verification/source-review/pi+qwen-99.0.0.json": "{}" }, [prior]);
    first.head.sha = reviewed; w.api.refs.set(first.head.ref, reviewed);
    const n = w.api.writes.length;
    await publish("99.0.0");
    expect(w.api.writes.slice(n).every(op => op.route.includes("/issues"))).toBe(true);
    expect(w.api.issues[0]!.body).toContain("review-commit");
    expect(w.api.issues[0]!.body).not.toContain("UPSTREAM_MARKER");
    const newer = await publish("100.0.0");
    expect(publicationNotes(newer)).toContain("Source review PR #" + first.number);
    expect(first.head.sha).toBe(reviewed); expect(w.api.refs.get(first.head.ref)).toBe(reviewed);
    expect(w.open().sort()).toEqual(["compat/pi+qwen-100.0.0", "compat/pi+qwen-99.0.0"]);
    expect(w.api.comments).toHaveLength(0);
  } finally { w.cleanup(); }
});

test("#2473 unsafe filenames fail before any publisher write", async () => {
  for (const name of ["../outside", "pkg/`<tag>", "pkg/a\n# fake"]) {
    const w = world(true, [name]);
    try {
      await expect(w.prepare("99.0.0")).rejects.toThrow();
      expect(w.api.writes).toHaveLength(0);
    } finally { w.cleanup(); }
  }
});

test("#2473 restores the checkout and publishes only the exact generated table change", async () => {
  const w = world(true);
  try {
    const before = readFileSync(join(w.root, TABLE), "utf8");
    const p = await w.prepare("99.0.0");
    expect(readFileSync(join(w.root, TABLE), "utf8")).toBe(before);
    await runCompatPublisher(p.input, w.api);
    const pr = w.api.pulls[0]!, old = pr.head.sha, tree = w.api.commits.get(old)!.tree;
    const expected = JSON.parse(before);
    for (const id of IDS) expected.entries[id].verified.push("99.0.0");
    const files = w.api.files(old);
    expect(files[TABLE]).toBe(JSON.stringify(expected, null, 2) + "\n");
    const next = w.api.token();
    expected.entries.qwen.gate = "observe";
    w.api.addCommit(next, { ...files, [TABLE]: JSON.stringify(expected, null, 2) + "\n" }, [old]);
    pr.head.sha = next; w.api.refs.set(pr.head.ref, next);
    pr.body = pr.body.replaceAll(old, next).replaceAll(tree, w.api.commits.get(next)!.tree);
    const n = w.api.writes.length;
    await expect(runCompatPublisher((await w.prepare("99.0.0")).input, w.api)).rejects.toMatchObject({ causeClass: "manual-files" });
    expect(w.api.writes).toHaveLength(n);
  } finally { w.cleanup(); }
});

for (const pending of [false, true]) test("#2473 holding a sibling preserves " + (pending ? "pending source review" : "passed proof") + " in the tracker", async () => {
  const w = world(pending);
  try {
    await runCompatPublisher((await w.prepare("99.0.0")).input, w.api);
    const { prepared, input } = await w.prepare("99.0.0", [], {}, true, ["qwen"]);
    expect(prepared.bundles).toEqual([]);
    expect(prepared.rejectedBatch).toBe(false);
    const result = await runCompatPublisher(input, w.api);
    expect(result.actions).toEqual(prepared.plan.actions);
    expect(result.actions).toMatchObject([{ kind: "update-drift", id: "qwen", cause: "held-sibling" }]);
    expect(publicationNotes(result)).toContain("pi has no replacement");
    const body = w.api.issues[0]!.body;
    const retained = retainManagedReceiptRows("watch", body, [], IDS, ["qwen"]);
    expect(retained).toContain("Cause: held-sibling.");
    expect(retained).toContain("identity: pass (ok)");
    expect(retained).toContain("missing");
    expect(retained).not.toContain("Run each required leg");
    expect(retained.includes("source-review: not-run (source-review-required)")).toBe(pending);
    expect(w.api.comments).toHaveLength(0);
    expect(w.open()).toEqual(["compat/pi+qwen-99.0.0"]);
  } finally { w.cleanup(); }
});

test("#2473 an older not-run receipt row still round trips byte for byte", () => {
  const block = '<!-- agent-compat-receipt:start {"id":"qwen","version":"99.0.0","cause":"not-run","legs":[]} -->\n### qwen 99.0.0\n\nCause: not-run.\nNext step: Run each required leg on its supported runner; retain manual boundaries.\n\n<!-- agent-compat-receipt:end -->';
  expect(retainManagedReceiptRows("watch", block, [], IDS, ["qwen"])).toContain(block);
});

test("#2473 a page-two failure with prepared bundles withholds only writes to PRs and discards partial results", async () => {
  const w = world();
  try {
    const { input, prepared } = await w.prepare("99.0.0", ["pi"]);
    expect(prepared.bundles).toHaveLength(1);
    const pages: number[] = [];
    w.api.pullPage = page => {
      pages.push(page);
      if (page === 2) throw new GithubApiError(503);
      return Array.from({ length: 100 }, () => ({ user: { login: "person" }, head: { ref: "compat/qwen-99.0.0" }, state: "open" }));
    };
    await expect(runCompatPublisher({ ...input, dryRun: true }, w.api)).rejects.toMatchObject({ status: 503 });
    const validated = await runCompatPublisher({ ...input, validateOnly: true }, w.api);
    expect(validated.withheld).toBe("pull-inventory-unknown");
    expect(w.api.writes).toHaveLength(0);
    const applied = await runCompatPublisher(input, w.api);
    expect(pages).toEqual([1, 2, 1, 2, 1, 2]);
    expect(applied.withheld).toBe("pull-inventory-unknown");
    expect(publicationNotes(applied)).toContain("live");
    expect(applied.actions.map(a => a.kind)).toEqual(["update-drift"]);
    expect(w.api.issues[0]!.body).toContain("### pi 99.0.0");
    expect(w.api.writes.map(w => w.route)).toEqual(["/repos/" + REPO + "/issues"]);
    w.api.pullPage = undefined;
    expect((await runCompatPublisher(input, w.api)).pullRequests.map(p => p.id)).toEqual(["qwen"]);
  } finally { w.cleanup(); }
});

for (const fault of ["invalid page", "bot provenance", "bad bundle"]) test("#2473 live pull fallback never masks " + fault, async () => {
  const w = world();
  try {
    const { input } = await w.prepare("99.0.0", ["pi"]);
    if (fault === "bad bundle") {
      w.api.pullPage = () => { throw new GithubApiError(503); };
      const main = w.api.files(BASE);
      w.api.addCommit(BASE, { ...main, [SOURCE]: main[SOURCE] + "\n" });
    } else if (fault === "invalid page") {
      const send = w.api.request.bind(w.api);
      w.api.request = async (method, route, body) => route.includes("/pulls?") ? {} : send(method, route, body);
    } else {
      w.api.pullPage = () => [{ user: { login: "github-actions[bot]", type: "Bot" }, head: { repo: { full_name: REPO }, ref: "compat/qwen-99.0.0" }, title: "wrong" }];
    }
    const causeClass = fault === "invalid page" ? "inventory" : fault === "bad bundle" ? "source-patch" : "bot-provenance";
    for (const validateOnly of [true, false]) await expect(runCompatPublisher({ ...input, validateOnly }, w.api)).rejects.toMatchObject({ causeClass });
    expect(w.api.writes).toHaveLength(0);
  } finally { w.cleanup(); }
});

for (const failure of ["child exit", "invalid JSON", "invalid comparison", "timeout"]) test("#2473 preparation classifies " + failure + " without child output", async () => {
  const w = world(true, ["../PRIVATE_CHILD_MARKER"]);
  try {
    const child = failure === "child exit" || failure === "invalid JSON";
    if (child) writeFileSync(join(w.root, "scripts/compat-source-diff.ts"),
      'console.error("PRIVATE_CHILD_MARKER"); console.log("PRIVATE_CHILD_MARKER"); process.exit(' + (failure === "child exit" ? 1 : 0) + ');');
    let error: unknown;
    try { await w.prepare("99.0.0", [], {}, true, IDS, child, failure === "timeout"); } catch (e) { error = e; }
    expect(error).toMatchObject({ cause: failure === "timeout" ? "timeout" : "source-comparison" });
    expect(String(error)).not.toContain("PRIVATE_CHILD_MARKER");
    if (failure !== "timeout") expect(String(error)).toMatch(/artifacts.*digests.*archive limits/);
    expect(readdirSync(join(w.root, "round-1", "prepared"))).toEqual([]);
    expect(w.api.writes).toHaveLength(0);
  } finally { w.cleanup(); }
});

for (const fault of ["transport", "page limit", "bad JSON", "invalid first page"]) test("#2473 live inventory: " + fault, async () => {
  const w = world();
  try {
    const { input } = await w.prepare("99.0.0", ["pi"]);
    const pages: number[] = [];
    w.api.pullPage = page => {
      pages.push(page);
      if (fault === "transport") throw new CompatPublisherError("github-response");
      if (fault === "bad JSON") throw new CompatPublisherError("github-json");
      if (page === 2 && fault === "invalid first page") throw new GithubApiError(503);
      return Array.from({ length: 100 }, (_, i) => i === 0 && fault === "invalid first page"
        ? { user: { login: "github-actions[bot]", type: "Bot" }, head: { repo: { full_name: REPO }, ref: "compat/qwen-99.0.0" }, title: "wrong" }
        : { user: { login: "someone" }, head: { ref: "topic" } });
    };
    if (fault === "bad JSON" || fault === "invalid first page") {
      await expect(runCompatPublisher(input, w.api)).rejects.toMatchObject({ causeClass: fault === "bad JSON" ? "github-json" : "bot-provenance" });
      expect(pages).toEqual([1]);
      expect(w.api.writes).toHaveLength(0);
    } else {
      const result = await runCompatPublisher(input, w.api);
      expect(result.withheld).toBe("pull-inventory-unknown");
      expect(pages).toHaveLength(fault === "page limit" ? 100 : 1);
      expect(w.api.writes.map(call => call.route)).toEqual(["/repos/" + REPO + "/issues"]);
    }
  } finally { w.cleanup(); }
});
