import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { carrierChecks, firstUnmetCarrier } from "../scripts/compat-publish-checks.ts";
import { publisherState } from "../scripts/agent-compat-watch.ts";
import { prepareCompatArtifacts, type CompatBuildContext } from "../scripts/compat-prepare.ts";
import { GithubApiError, publicationNotes, runCompatPublisher } from "../scripts/compat-publish-run.ts";
import type { PublishManifestEntry } from "../scripts/compat-publish.ts";
import { CompatFakeGithub as FakeGithub, FAKE_BASE as BASE, FAKE_PLUGIN as PLUGIN, FAKE_REPO as REPO, FAKE_SERVER as SERVER, FAKE_SOURCE as SOURCE } from "./helpers/compat-fake-github.ts";

// #2473 E1 (#1832): an old PR is replaced only by replacements this run really published and still sees, and only when every omitted member is accounted for.
// The REAL output of the preparer (watch.json in, index.json and bundles out) goes into the publisher against an in-memory GitHub. Nothing is hand-built.
import {readCompatVerified} from "../scripts/compat-publish-files.ts";
import {upstreamIdentities} from "../scripts/compat-publish.ts";
import {SOURCES} from "../scripts/compat-sources.ts";
const IDS=["qwen","qwen-capabilities","qwen-dual"], UP=upstreamIdentities(SOURCES), NOTICE = "plugins/agent-hub/ROLE-NOTICE.md", DATE = "2026-11-07";
const integrity = `sha512-${Buffer.alloc(64).toString("base64")}`;
function world(deny: string[] = []) {
  const root = mkdtempSync(join(tmpdir(), "ahub-prep-pub-")); chmodSync(root, 0o700);
  const api = new FakeGithub(), source = readFileSync(new URL("../src/adapters/compat.ts", import.meta.url), "utf8");
  const entry: PublishManifestEntry = { receipt: "docs/verification/2026-11-07-fixture.md", runnerOS: ["macos"], nativePlatform: "macos-arm64", autoAdmit: true,
    install: { method: "npm-exact" }, legs: [{ id: "identity", category: "macos-runner", runnerOS: ["macos"], requiredForAdmission: true }] };
  const manifestText = JSON.stringify({ schemaVersion: 1, entries: Object.fromEntries([...IDS,"pi"].map(id=>[id,{...entry,autoAdmit:!deny.includes(id)}])) });
  const files: Record<string, string> = { [SOURCE]: source, [SERVER]: "// original bundle\n", [PLUGIN]: JSON.stringify({ name: "agent-hub", version: "0.34.1" }), [NOTICE]: "notice\n",
    "package.json": JSON.stringify({ version: "0.34.1" }), "scripts/compat-receipts/manifest.json": manifestText };
  api.addCommit(BASE, files); api.refs.set("main", BASE);
  const put = (file: string, text: string) => { mkdirSync(dirname(join(root, file)), { recursive: true }); writeFileSync(join(root, file), text, { mode: 0o644 }); };
  for (const [file, text] of Object.entries(files)) put(file, text);
  put(".bun-version", "1.4.2\n");
  const summary = (id: string, version: string, pass: boolean) => ({ schemaVersion: 1, id, version, procedureReceipt: entry.receipt, runnerOS: "macos", architecture: "arm64", generatedAt: `${DATE}T00:00:00.000Z`,
    bounds: { totalMs: 100, legMs: 50, cleanupMs: 10, outputMs: 10 }, elapsedMs: 1, ownedStopConfirmed: true, processCleanup: "unproven", processCleanupReason: "",
    containment: "disposable-runner-lifetime", autoAdmit: true, eligible: false, outcome: pass ? "pass" : "fail", artifact: { method: "npm-exact", integrity }, integrity,
    installation: { status: "pass", cause: "ok", reason: "", nextStep: "" }, legs: [{ id: "identity", category: "macos-runner", requiredForAdmission: true, status: pass ? "pass" : "fail", cause: pass ? "ok" : "proof-failed", reason: "", nextStep: "" }] });
  let round = 0;
  /** Prepares like the workflow does: the watcher's state for the live PRs, written to watch.json, then the real preparer; returns the prepared directory. */
  async function prepare(version: string, failing: string[] = [], extra: Record<string, unknown> = {}, useLiveState = true, pick=IDS, missing: string[]=[], versions: Record<string,string>={}) {
    round++; const dir = join(root, `round-${round}`), summaries = join(dir, "receipts"), out = join(dir, "prepared"), watchFile = join(dir, "watch.json");
    mkdirSync(summaries, { recursive: true });
    const ahead = pick.map(id => ({ id, version:versions[id] ?? version }));
    const state = useLiveState ? await publisherState(REPO, async (url: string) => ({ json: async () => /[?&]page=1\b/.test(url) ? api.pulls.filter(p => /state=open/.test(url) ? p.state === "open" : /state=all/.test(url) ? true : p.state !== "open") : [] })) : undefined;
    writeFileSync(watchFile, JSON.stringify({ schemaVersion: 1, code: 3, report: "Published agent CLI versions ahead of their verified set (`src/adapters/compat.ts`).\n", ahead, verified: [], matrix: { include: [] },
      ...(state?.open.length ? { openPulls: state.open } : {}), ...(state && !state.complete ? { openPullsUnknown: true } : {}), ...extra }));
    for (const {id,version} of ahead) { if (missing.includes(id)) continue; const d = join(summaries, `compat-receipt-${id}-${version}`); mkdirSync(d); writeFileSync(join(d, "summary.json"), JSON.stringify(summary(id, version, !failing.includes(id)))); }
    const build = async (_: CompatBuildContext) => { writeFileSync(join(root, SERVER), "// fake build\n"); writeFileSync(join(root, PLUGIN), JSON.stringify({ name: "agent-hub", version: "0.34.1" })); writeFileSync(join(root, NOTICE), "generated\n"); };
    const prepared = await prepareCompatArtifacts({ root, out, watchFile, summariesDir: summaries, sourceBaseSha: BASE, date: DATE }, { head: () => BASE, build, upstreams: UP });
    return { prepared, input: { preparedDir: out, repository: REPO, sourceBaseSha: BASE, dryRun: false } };
  }
  const open = () => api.pulls.filter(p => p.state === "open").map(p => p.head.ref);
  return { api, prepare, open, source, manifestText, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}


type W=ReturnType<typeof world>;
const manifestPath="scripts/compat-receipts/manifest.json";
const oldBranch="compat/qwen-98.0.0", pairBranch="compat/qwen+qwen-capabilities-99.0.0", groupBranch="compat/"+IDS.join("+")+"-99.0.0";
async function publish(w:W,vs="99.0.0",ids=IDS,fail:string[]=[],missing:string[]=[],vers={}) {
  return runCompatPublisher((await w.prepare(vs,fail,{},true,ids,missing,vers)).input,w.api);
}
async function legacy(w:W) {
  await publish(w,"98.0.0",["qwen"]);
  expect(w.open()).toEqual([oldBranch]);
  expect(w.api.pulls[0]!.body).toContain("agent-compat-publisher:v1");
}
function edit(w:W,ref:string) {
  const pr=w.api.pulls.find(p=>p.head.ref===ref && p.state==="open")!;
  const moved=w.api.token();
  w.api.addCommit(moved,{...w.api.files(pr.head.sha), [SOURCE]:w.source},[pr.head.sha]);
  w.api.refs.set(ref,moved); pr.head.sha=moved;
}
function check(w:W,ref:string,winners:string[]) {
  const p=w.api.pulls.filter(row=>row.state==="open" && row.head.ref===ref);
  expect(p.length).toBe(1);
  const files=w.api.files(p[0]!.head.sha);
  expect(files[manifestPath]).toBe(w.manifestText);
  expect(Object.keys(files).filter(k=>k.startsWith("docs/verification/")).sort()).toEqual(winners.map(id=>"docs/verification/2026-11-07-compat-"+id+"-99.0.0.md").sort());
  for (const id of [...IDS,"pi"]) {
    const versions=readCompatVerified(w.source,id);
    expect(readCompatVerified(files[SOURCE]!,id)).toEqual(winners.includes(id)?[...versions,"99.0.0"]:versions);
  }
}

test("a replacement closed after its dispatch keeps the old PR open with no note, reports it and still updates the tracker", async () => {
  const w = world(); try {
    await legacy(w);
    const send = w.api.request.bind(w.api);
    w.api.request = async (m, r, b) => { const reply = await send(m, r, b); if (m === "POST" && r.endsWith("/dispatches")) w.api.pulls.find(p => p.head.ref === pairBranch)!.state = "closed"; return reply; };
    const result = await publish(w, "99.0.0", IDS, ["qwen-dual"]);
    expect(w.api.pulls.find(p => p.head.ref === oldBranch)!.state).toBe("open");
    expect(w.api.comments).toHaveLength(0);
    expect(result.kept).toEqual([{ number: w.api.pulls[0]!.number, replacement: pairBranch, reason: "replacement-changed" }]);
    expect(publicationNotes(result)).toContain("kept open, no note added (replacement-changed)");
    expect(w.api.issues.map(issue => issue.body).join("\n")).toContain("qwen-dual");
  } finally { w.cleanup(); }
});

test("a replacement whose head changed after its dispatch keeps the old PR open with no note and still updates the tracker", async () => {
  const w = world(); try {
    await legacy(w);
    const send = w.api.request.bind(w.api);
    w.api.request = async (m, r, b) => { const reply = await send(m, r, b); if (m === "POST" && r.endsWith("/dispatches")) edit(w, pairBranch); return reply; };
    const result = await publish(w, "99.0.0", IDS, ["qwen-dual"]);
    expect(w.api.pulls.find(p => p.head.ref === oldBranch)!.state).toBe("open");
    expect(w.api.comments).toHaveLength(0);
    expect(result.kept?.map(row => row.reason)).toEqual(["replacement-changed"]);
    expect(w.api.issues.map(issue => issue.body).join("\n")).toContain("qwen-dual");
  } finally { w.cleanup(); }
});

test("a member absent from the next watch keeps the old group open and opens no smaller same-release PR", async () => {
  const w = world(); try {
    await publish(w, "99.0.0", ["qwen", "qwen-capabilities"]);
    const group = "compat/qwen+qwen-capabilities-99.0.0", writes = w.api.writes.length;
    const result = await publish(w, "99.0.0", ["qwen"]);
    expect(w.open()).toEqual([group]);
    expect(w.api.comments).toHaveLength(0);
    expect(result.held).toEqual([{ number: w.api.pulls[0]!.number, version: "99.0.0", branch: group, members: ["qwen-capabilities"] }]);
    expect(result.pullRequests).toEqual([]);
    expect(w.api.writes.slice(writes).every(row => /\/issues/.test(row.route))).toBe(true);
    expect(publicationNotes(result)).toContain("qwen-capabilities has no replacement");
  } finally { w.cleanup(); }
});

test("a member whose newer PR is blocked by a manual head keeps the old group open and opens no smaller same-release PR", async () => {
  const w = world(); try {
    const ids = ["qwen", "qwen-capabilities"], group = "compat/qwen+qwen-capabilities-99.0.0";
    await publish(w, "99.0.0", ids);
    await publish(w, "100.0.0", ["qwen-capabilities"]);
    edit(w, "compat/qwen-capabilities-100.0.0");
    const result = await publish(w, "99.0.0", ids, [], [], { "qwen-capabilities": "100.0.0" });
    expect(result.blocked?.map(row => row.refusal)).toEqual(["manual-head"]);
    expect(w.open()).toContain(group);
    expect(w.open()).not.toContain("compat/qwen-99.0.0");
    expect(w.api.comments).toHaveLength(0);
    expect(result.pullRequests).toEqual([]);
  } finally { w.cleanup(); }
});

test("control: a member that explicitly failed at the same release still lets the smaller PR replace the old group", async () => {
  const w = world(); try {
    const ids = ["qwen", "qwen-capabilities"];
    await publish(w, "99.0.0", ids);
    const result = await publish(w, "99.0.0", ids, ["qwen-capabilities"]);
    expect(result.held).toBeUndefined();
    expect(w.api.pulls[0]!.state).toBe("closed");
    expect(w.open()).toEqual(["compat/qwen-99.0.0"]);
    expect(result.pullRequests.map(row => row.id)).toEqual(["qwen"]);
  } finally { w.cleanup(); }
});

test("a cause row for a member at a different release does not account for it: the old group stays open and the member is held", async () => {
  const w = world(); try {
    const ids = ["qwen", "qwen-capabilities"], group = "compat/qwen+qwen-capabilities-99.0.0";
    await publish(w, "99.0.0", ids);
    const result = await publish(w, "99.0.0", ids, ["qwen-capabilities"], [], { "qwen-capabilities": "100.0.0" });
    expect(w.api.pulls[0]!.state).toBe("open");
    expect(w.open()).toEqual([group]);
    expect(w.open()).not.toContain("compat/qwen-99.0.0");
    expect(result.held?.map(row => row.members)).toEqual([["qwen-capabilities"]]);
  } finally { w.cleanup(); }
});

test("a newer PR whose checks were never dispatched does not carry an omitted member: the old group stays open without notes until a dispatch succeeded", async () => {
  const w = world(); try {
    const ids = ["qwen", "qwen-capabilities"], group = "compat/qwen+qwen-capabilities-99.0.0", newer = "compat/qwen-capabilities-100.0.0";
    await publish(w, "99.0.0", ids);
    w.api.dispatchFails = true;
    await expect(publish(w, "100.0.0", ["qwen-capabilities"])).rejects.toThrow();
    w.api.dispatchFails = false;
    expect(w.open()).toEqual([group, newer]);
    const held = await publish(w, "99.0.0", ids);
    expect(w.open()).toEqual([group, newer]);
    expect(w.api.comments).toHaveLength(0);
    expect(w.api.pulls[0]!.state).toBe("open");
    expect(publicationNotes(held)).toContain("kept open");
    await w.api.request("POST", `/repos/${REPO}/actions/workflows/check.yml/dispatches`, { ref: newer });
    await publish(w, "99.0.0", ids);
    expect(w.api.pulls[0]!.state).toBe("closed");
    expect(w.open().sort()).toEqual(["compat/qwen-99.0.0", newer].sort());
    expect(w.api.comments).toHaveLength(1);
  } finally { w.cleanup(); }
});

// A workflow_dispatch run counts as a normal check run only when its own jobs show a decision job that was not skipped (prepare_bundle and timing_runs=20 skip it).
const normal = [{ name: "decision", status: "completed", conclusion: "success" }], skipped = [{ name: "decision", status: "completed", conclusion: "skipped" }];
const modes: [string, ({ name: string; status?: string; conclusion: string | null }[] | "error")[], boolean][] = [
  ["bundle-only run (decision skipped)", [skipped], false], ["timing-only run (decision skipped)", [skipped], false], ["run whose jobs are not listed yet", [[]], false],
  ["unreadable jobs answer", ["error"], false], ["decision cancelled", [[{ name: "decision", status: "completed", conclusion: "cancelled" }]], false],
  ["normal run", [normal], true], ["normal run still running", [[{ name: "decision", status: "in_progress", conclusion: null }]], true], ["decision job with no state", [[{ name: "decision", conclusion: null }]], false], ["mixed: bundle-only and normal", [skipped, normal], true], ["mixed: bundle-only and unreadable", [skipped, "error"], false],
];
for (const [name, jobs, closes] of modes) test("#2473 carrier check run: " + name + (closes ? " lets the old group close" : " keeps the old group open, un-noted"), async () => {
  const w = world(); try {
    const ids = ["qwen", "qwen-capabilities"], group = "compat/qwen+qwen-capabilities-99.0.0", newer = "compat/qwen-capabilities-100.0.0";
    await publish(w, "99.0.0", ids);
    w.api.dispatchFails = true;
    await expect(publish(w, "100.0.0", ["qwen-capabilities"])).rejects.toThrow();
    w.api.dispatchFails = false;
    for (const row of jobs) w.api.runs.push({ head_sha: w.api.refs.get(newer)!, event: "workflow_dispatch", jobs: row });
    const dry = await runCompatPublisher({ ...(await w.prepare("99.0.0", [], {}, true, ids)).input, dryRun: true }, w.api);
    expect(dry.kept?.length ?? 0).toBe(closes ? 0 : 1);
    if (!closes) expect(dry.kept![0]!.replacement).toBe(newer);
    const result = await publish(w, "99.0.0", ids);
    expect(w.api.pulls[0]!.state).toBe(closes ? "closed" : "open");
    expect(w.api.comments).toHaveLength(closes ? 1 : 0);
    if (!closes) { expect(w.open()).toContain(group); expect(result.kept?.[0]?.replacement).toBe(newer); }
  } finally { w.cleanup(); }
});

test("#2473 a failed read of the carrying PR keeps the old group and the run goes on", async () => {
  const w = world(); try {
    const ids = ["qwen", "qwen-capabilities"], newer = "compat/qwen-capabilities-100.0.0";
    await publish(w, "99.0.0", ids); await publish(w, "100.0.0", ["qwen-capabilities"]);
    const number = w.api.pulls.find(p => p.head.ref === newer)!.number, send = w.api.request.bind(w.api);
    w.api.request = async (m: "POST" | "GET" | "PATCH", r: string, v?: unknown) => { if (m === "GET" && r.endsWith("/pulls/" + number)) throw new GithubApiError(503); return send(m, r, v); };
    const result = await publish(w, "99.0.0", ids);
    expect(w.api.pulls[0]!.state).toBe("open"); expect(w.api.comments).toHaveLength(0);
    expect(result.kept?.[0]?.replacement).toBe(newer);
  } finally { w.cleanup(); }
});

test("#2473 a dry run with an unmet carrier writes nothing and lists the PR it would keep", async () => {
  const w = world(); try {
    const ids = ["qwen", "qwen-capabilities"], newer = "compat/qwen-capabilities-100.0.0";
    await publish(w, "99.0.0", ids);
    w.api.dispatchFails = true; await expect(publish(w, "100.0.0", ["qwen-capabilities"])).rejects.toThrow(); w.api.dispatchFails = false;
    const before = JSON.stringify([w.api.pulls, w.api.comments, w.api.issues, [...w.api.refs]]);
    const dry = await runCompatPublisher({ ...(await w.prepare("99.0.0", [], {}, true, ids)).input, dryRun: true }, w.api);
    expect(dry.kept?.[0]?.replacement).toBe(newer);
    expect(JSON.stringify([w.api.pulls, w.api.comments, w.api.issues, [...w.api.refs]])).toBe(before);
  } finally { w.cleanup(); }
});

test("#2473 a leftover ref of the smaller same-release branch does not hide the blocked newer member's refusal or stop the tracker", async () => {
  const w = world(); try {
    const ids = ["qwen", "qwen-capabilities"], group = "compat/qwen+qwen-capabilities-99.0.0";
    await publish(w, "99.0.0", ids);
    await publish(w, "100.0.0", ["qwen-capabilities"]);
    edit(w, "compat/qwen-capabilities-100.0.0");
    w.api.refs.set("compat/qwen-99.0.0", w.api.refs.get("main")!);
    const result = await publish(w, "99.0.0", ids, [], [], { "qwen-capabilities": "100.0.0" });
    expect(result.blocked?.map(row => row.refusal)).toEqual(["manual-head"]);
    expect(w.open()).toContain(group); expect(w.open()).not.toContain("compat/qwen-99.0.0");
    expect(w.api.comments).toHaveLength(0);
  } finally { w.cleanup(); }
  const alone = world(); try {
    // A leftover ref on a branch that stays in the run is still refused.
    alone.api.refs.set("compat/qwen-99.0.0", alone.api.refs.get("main")!);
    await expect(publish(alone, "99.0.0", ["qwen"])).rejects.toThrow();
  } finally { alone.cleanup(); }
});

// A withheld branch gets no ref read and no commit read of the PR it would replace, in every mode (blocked-replacement-aborts-tracker).
for (const cause of ["unmet-carrier", "manual-head", "missing-bundle"]) for (const mode of ["validate", "dry-run", "apply"]) test(`#2473 ${cause} withholds before any ref or ownership read in ${mode}: unrelated work and the tracker still run`, async () => {
  const w = world(); try {
    const group = "compat/qwen+qwen-capabilities-99.0.0", newer = "compat/qwen-capabilities-100.0.0", smaller = "compat/qwen-99.0.0";
    await publish(w, "99.0.0", ["qwen", "qwen-capabilities"]);
    if (cause === "manual-head") { await publish(w, "100.0.0", ["qwen-capabilities"]); edit(w, newer); }
    else { w.api.dispatchFails = true; await expect(publish(w, "100.0.0", ["qwen-capabilities"])).rejects.toThrow(); w.api.dispatchFails = false; }
    const groupHead = w.api.pulls.find(p => p.head.ref === group)!.head.sha;
    const versions: Record<string, string> = cause === "manual-head" ? { "qwen-capabilities": "100.0.0" } : {};
    const prepared = await w.prepare("99.0.0", ["qwen-dual"], {}, true, ["qwen", "qwen-capabilities", "qwen-dual", "pi"], [], versions);
    if (cause === "missing-bundle") {
      const file = join(prepared.input.preparedDir, "index.json"), index = JSON.parse(readFileSync(file, "utf8"));
      index.bundles = index.bundles.filter((row: { directory: string }) => row.directory !== "qwen-99.0.0"); writeFileSync(file, JSON.stringify(index));
      rmSync(join(prepared.input.preparedDir, "qwen-99.0.0"), { recursive: true, force: true });
    }
    const asked: string[] = [], send = w.api.request.bind(w.api);
    w.api.request = async (m: "POST" | "GET" | "PATCH", r: string, v?: unknown) => {
      if (m === "GET" && (r.endsWith("/git/ref/heads/" + smaller) || r.endsWith("/git/commits/" + groupHead))) { asked.push(r); throw new GithubApiError(503); }
      return send(m, r, v);
    };
    const input = { ...prepared.input, ...(mode === "dry-run" ? { dryRun: true } : mode === "validate" ? { validateOnly: true } : {}) };
    const result = await runCompatPublisher(input, w.api);
    expect(asked).toEqual([]);
    expect(w.open()).toContain(group); expect(w.open()).not.toContain(smaller); expect(w.api.comments).toHaveLength(0);
    if (mode === "apply") {
      expect(w.open()).toContain("compat/pi-99.0.0");
      expect(w.api.issues[0]!.body).toContain("qwen-dual");
      expect(result.pullRequests.map(row => row.id)).toContain("pi");
    }
  } finally { w.cleanup(); }
});

// #2473 E1 (arev bugs:verify-existing-carriers): a carrying PR counts only when the publisher's own ownership verification passes on the LIVE pull request.
// The branch and the marker are edited together so their head and tree agree: only reading the tree, the source and the receipts can tell.
function tamper(w: W, ref: string, change: (files: Record<string, string>) => Record<string, string>, marker = true) {
  const pr = w.api.pulls.find(p => p.head.ref === ref && p.state === "open")!, oldHead = pr.head.sha, oldTree = w.api.commits.get(oldHead)!.tree, moved = w.api.token();
  w.api.addCommit(moved, change(w.api.files(oldHead)), [oldHead]);
  w.api.refs.set(ref, moved); pr.head.sha = moved;
  w.api.runs.push({ head_sha: moved, event: "workflow_dispatch", jobs: normal }); // the moved head has its own normal check run, so only verification can tell
  if (marker) pr.body = pr.body.split(oldHead).join(moved).split(oldTree).join(w.api.commits.get(moved)!.tree);
}
async function carrierWorld() {
  const w = world(), ids = ["qwen", "qwen-capabilities"], newer = "compat/qwen-capabilities-100.0.0", group = "compat/qwen+qwen-capabilities-99.0.0";
  await publish(w, "99.0.0", ids); await publish(w, "100.0.0", ["qwen-capabilities"]);
  return { w, ids, newer, group };
}
const receiptFile = "docs/verification/2026-11-07-compat-qwen-capabilities-100.0.0.md";
const tampers: [string, (files: Record<string, string>) => Record<string, string>][] = [
  ["an extra changed file", files => ({ ...files, "docs/extra.md": "x\n" })],
  ["a changed receipt", files => ({ ...files, [receiptFile]: (files[receiptFile] ?? "") + "\nedited\n" })],
  ["a changed COMPAT source", files => ({ ...files, [SOURCE]: files[SOURCE] + "\n// edited\n" })],
];
for (const [name, change] of tampers) {
  test("#2473 carrier with " + name + " and a matching marker keeps the old group open with no note and still writes the tracker", async () => {
    const { w, ids, newer, group } = await carrierWorld(); try {
      tamper(w, newer, change);
      const before = JSON.stringify([w.api.pulls, w.api.comments, w.api.issues, [...w.api.refs]]);
      const dry = await runCompatPublisher({ ...(await w.prepare("99.0.0", [], {}, true, ids)).input, dryRun: true }, w.api);
      expect(dry.kept?.[0]?.replacement).toBe(newer);
      expect(JSON.stringify([w.api.pulls, w.api.comments, w.api.issues, [...w.api.refs]])).toBe(before);
      const result = await publish(w, "99.0.0", ids);
      expect(w.open()).toContain(group); expect(w.open()).not.toContain("compat/qwen-99.0.0");
      expect(w.api.comments).toHaveLength(0); expect(w.api.pulls.find(p => p.head.ref === group)!.state).toBe("open");
      expect(result.kept?.[0]).toMatchObject({ replacement: newer, reason: "replacement-changed" });
      expect(w.api.issues.length).toBeGreaterThan(0);
    } finally { w.cleanup(); }
  });
}

test("#2473 a carrier whose marker alone is edited just before the close keeps the old PR open with no note", async () => {
  const { w, ids, newer, group } = await carrierWorld(); try {
    const pr = w.api.pulls.find(p => p.head.ref === newer)!, good = pr.body;
    let fired = false;
    w.api.beforeWrite = () => { if (!fired && w.api.calls.at(-1)?.route.endsWith("/dispatches")) { fired = true; pr.body = good.replace(/[0-9a-f]{64}/, m => (m[0] === "0" ? "1" : "0") + m.slice(1)); } };
    const result = await publish(w, "99.0.0", ids);
    expect(fired).toBe(true);
    expect(w.api.pulls.find(p => p.head.ref === group)!.state).toBe("open"); expect(w.api.comments).toHaveLength(0);
    expect(result.kept?.[0]?.replacement).toBe(newer);
  } finally { w.cleanup(); }
});

test("#2473 main moving while a verified carrier is bound still ends the run as main-moved", async () => {
  const { w, ids } = await carrierWorld(); try {
    const input = (await w.prepare("99.0.0", [], {}, true, ids)).input; let fired = false;
    w.api.beforeWrite = () => { if (!fired && w.api.calls.at(-1)?.route.endsWith("/dispatches")) { fired = true; w.api.refs.set("main", w.api.token()); } };
    await expect(runCompatPublisher(input, w.api)).rejects.toMatchObject({ causeClass: "main-moved" });
    expect(w.api.comments).toHaveLength(0);
  } finally { w.cleanup(); }
});

test("#2473 control: an untouched carrier still lets the old group close", async () => {
  const { w, ids, group } = await carrierWorld(); try {
    await publish(w, "99.0.0", ids);
    expect(w.api.pulls.find(p => p.head.ref === group)!.state).toBe("closed"); expect(w.api.comments).toHaveLength(1);
  } finally { w.cleanup(); }
});

test("#2473 carrierOwned propagates a fatal verification exception", async () => {
  const moved = new Error("main-moved");
  const { unchanged, carrierOwned } = carrierChecks({
    read: async () => ({ head: { ref: "branch", sha: "head" } }),
    parse: () => ({ state: "open", branch: "branch", owner: { head: "head" } }),
    verify: async () => { throw moved; },
    fatal: error => error === moved,
  });
  expect(await unchanged(1, "branch", "head")).toBe(true);
  await expect(carrierOwned(1, "branch", "head")).rejects.toBe(moved);
});

test("#2473 a carrier digest changed at the same head during the jobs read prevents the smaller PR", async () => {
  const { w, ids, newer, group } = await carrierWorld();
  try {
    const carrier = w.api.pulls.find(p => p.head.ref === newer)!;
    const original = carrier.body, send = w.api.request.bind(w.api);
    let checks = 0;
    w.api.request = async (method, route, body) => {
      const reply = await send(method, route, body);
      // Preflight succeeded. The last check before opening must use a fresh marker.
      if (route.includes("/jobs?") && ++checks === 2)
        carrier.body = original.replace(/[0-9a-f]{64}/, hash => (hash[0] === "0" ? "1" : "0") + hash.slice(1));
      return reply;
    };
    const result = await publish(w, "99.0.0", ids);
    expect(carrier.body).not.toBe(original);
    expect(w.open()).toEqual([group, newer]);
    expect(w.api.comments).toHaveLength(0);
    expect(result.kept?.[0]?.replacement).toBe(newer);
    expect(w.api.issues).toHaveLength(1);
  } finally { w.cleanup(); }
});

for (const outcome of ["checked", "first failed ownership", "unchecked", "changed before close"]) test("#2473 redundant newer PR: second carrier " + outcome, async () => {
  const { w, ids, newer, group } = await carrierWorld();
  try {
    // A partial publication left two newer PRs open for the same member.
    const first = w.api.pulls.find(p => p.head.ref === newer)!;
    first.state = "closed";
    await publish(w, "101.0.0", ["qwen-capabilities"]);
    first.state = "open";
    const second = w.api.pulls.at(-1)!;
    if (outcome === "first failed ownership") tamper(w, first.head.ref, files => ({ ...files, "extra.txt": "changed" }));
    else w.api.runs = w.api.runs.filter(run => run.head_sha !== first.head.sha && (outcome !== "unchecked" || run.head_sha !== second.head.sha));
    let fired = false;
    if (outcome === "changed before close") w.api.beforeWrite = () => {
      if (w.api.calls.at(-1)?.route.endsWith("/dispatches")) { fired = true; second.state = "closed"; }
    };
    const result = await publish(w, "99.0.0", ids);
    expect(fired).toBe(outcome === "changed before close");
    const closes = outcome === "checked" || outcome === "first failed ownership";
    expect(w.open().includes(group)).toBe(!closes);
    expect(w.api.comments).toHaveLength(closes ? 1 : 0);
    if (outcome === "unchecked") expect([newer, second.head.ref]).toContain(result.kept![0]!.replacement);
    if (outcome === "changed before close") expect(result.kept?.[0]?.replacement).toBe(second.head.ref);
  } finally { w.cleanup(); }
});

test("#2473 a checked carrier for one omitted member cannot cover a different member", async () => {
  const w = world();
  try {
    await publish(w);
    await publish(w, "100.0.0", ["qwen-capabilities"]);
    await publish(w, "101.0.0", ["qwen-dual"]);
    const other = w.api.pulls.at(-1)!;
    w.api.runs = w.api.runs.filter(run => run.head_sha !== other.head.sha);
    const result = await publish(w);
    expect(w.open()).toContain(groupBranch);
    expect(result.kept?.[0]?.replacement).toBe(other.head.ref);
    expect(w.api.comments).toHaveLength(0);
  } finally { w.cleanup(); }
});

for (const mode of ["validate", "dry", "apply"]) test("#2473 " + mode + " names the manually edited PR behind a blocked split and its members", async () => {
  const w = world();
  try {
    await publish(w);
    const members = ["qwen-capabilities", "qwen-dual"];
    await publish(w, "100.0.0", members);
    const blocker = w.api.pulls.at(-1)!;
    edit(w, blocker.head.ref);
    const { input } = await w.prepare("99.0.0", [], {}, true, IDS, [], Object.fromEntries(members.map(id => [id, "100.0.0"])));
    const count = w.api.writes.length;
    const result = await runCompatPublisher({ ...input, validateOnly: mode === "validate", dryRun: mode === "dry" }, w.api);
    expect(result.blocked).toMatchObject([{ number: blocker.number, ids: members }]);
    expect(result.kept).toMatchObject([{ number: w.api.pulls[0]!.number, replacement: blocker.head.ref, blockedBy: blocker.number }]);
    const notes = publicationNotes(result);
    expect(notes).toContain("PR #" + blocker.number);
    expect(notes).toContain(members.join("+"));
    expect(notes).toContain(IDS.join("+"));
    expect(notes).not.toContain("compat/qwen-99.0.0");
    expect(w.api.comments).toHaveLength(0);
    expect(w.open()).toContain(groupBranch);
    if (mode !== "apply") expect(w.api.writes).toHaveLength(count);
  } finally { w.cleanup(); }
});

test("#2473 validation and dry run report the same kept PR for an unchecked carrier", async () => {
  const { w, ids, newer } = await carrierWorld();
  try {
    w.api.runs = [];
    const { input } = await w.prepare("99.0.0", [], {}, true, ids);
    const count = w.api.writes.length;
    const validation = await runCompatPublisher({ ...input, validateOnly: true }, w.api);
    const dry = await runCompatPublisher({ ...input, dryRun: true }, w.api);
    expect(dry.kept?.[0]?.replacement).toBe(newer);
    expect(validation.kept).toEqual(dry.kept);
    expect(w.api.writes).toHaveLength(count);
  } finally { w.cleanup(); }
});

test("#2473 a fatal error while checking one carrier cannot be hidden by another carrier", async () => {
  const moved = new Error("main-moved");
  const choices = [{ number: 1, branch: "one" }, { number: 2, branch: "two" }];
  const checked: number[] = [];
  const { unchanged, carrierOwned } = carrierChecks({
    read: async number => ({ head: { ref: choices[number - 1]!.branch, sha: "head" }, number }),
    parse: raw => ({ state: "open", branch: choices[Number(raw.number) - 1]!.branch, owner: { head: "head" }, number: Number(raw.number) }),
    verify: async pull => { checked.push(pull.number); if (pull.number === 1) throw moved; },
    fatal: error => error === moved,
  });
  await expect(firstUnmetCarrier([{ id: "qwen", choices }], () => "head", unchanged, async () => true, carrierOwned, new Map())).rejects.toBe(moved);
  expect(checked).toEqual([1]);
});
