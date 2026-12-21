import { expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { hubGitSync } from "../src/hub/git.ts";

test("CI reuse reader requires exact tree, eligible event and both platform gates plus seeded guards", async () => {
  const runs = [1, 2, 3, 4].map(id => ({ id, head_sha: String(id), conclusion: "success", event: id === 1 ? "workflow_dispatch" : "pull_request" }));
  const queried: string[] = [];
  const api = async (path: string) => {
    queried.push(path);
    if (path.includes("status=success")) return { total_count: runs.length, workflow_runs: runs };
    if (path.includes("status=in_progress")) return { total_count: 0, workflow_runs: [] };
    if (path.startsWith("git/commits/")) return { tree: { sha: path.endsWith("2") ? "different" : "expected" } };
    return { total_count: 3, jobs: ["check (ubuntu-latest)", "check (macos-latest)", "seeded guards"].map(name => ({ name, conclusion: path.includes("/3/") && name === "seeded guards" ? "skipped" : "success" })) };
  };
  expect(await gates.readFullGateAdmission(api, "expected")).toMatchObject({ kind: "reuse", run: { id: 4 } });
  expect(queried).not.toContain("git/commits/1");
  expect(queried).not.toContain("actions/runs/2/jobs?per_page=100");
});

import * as gates from "../scripts/ci-gates.mjs";
import * as remote from "../scripts/remote-check.mjs";
const fullJobs = () => ["check (ubuntu-latest)", "check (macos-latest)", "seeded guards"].map(name => ({ name, conclusion: "success" }));
const gateRun = (id: number, tree = "expected", status = "in_progress", scope = "full") => ({ id, tree, status, scope, event: "pull_request", conclusion: status === "completed" ? "success" : null, jobs: fullJobs(), jobsComplete: true });
const admission = (runs: unknown[], complete = true, currentRunId = 99) => {
  const fn = (gates as Record<string, unknown>).fullGateAdmission;
  expect(typeof fn).toBe("function");
  return (fn as Function)("expected", runs, { complete, currentRunId });
};

test("full gate admission reuses exact complete proof before considering running duplicates", () => {
  expect(admission([gateRun(1), gateRun(2, "expected", "completed")])).toMatchObject({ kind: "reuse", run: { id: 2 } });
  expect(admission([gateRun(2, "expected", "completed")], false)).toMatchObject({ kind: "reuse", run: { id: 2 } });
  expect(admission([gateRun(99, "expected", "completed")])).toEqual({ kind: "run" });
});

test("full gate admission refuses running and queued identical trees but ignores current or unrelated work", () => {
  for (const status of ["in_progress", "queued"]) expect(admission([gateRun(1, "expected", status)])).toMatchObject({ kind: "duplicate", run: { id: 1 } });
  expect(admission([gateRun(99), gateRun(1, "different")])).toEqual({ kind: "run" });
  expect(admission([{ ...gateRun(1), event: "workflow_dispatch", scope: "other" }])).toEqual({ kind: "run" });
});

test("full gate admission never reuses skipped or incomplete gates and preserves unknown active evidence", () => {
  const incomplete = gateRun(1, "expected", "completed");
  incomplete.jobs = fullJobs().filter(job => job.name !== "seeded guards");
  expect(admission([incomplete])).toEqual({ kind: "run" });
  const skipped = gateRun(2, "expected", "completed"); skipped.jobs[2]!.conclusion = "skipped";
  expect(admission([skipped])).toEqual({ kind: "run" });
  expect(admission([{ ...gateRun(3), tree: undefined }])).toMatchObject({ kind: "unknown" });
  expect(admission([{ ...gateRun(3), scope: "unknown" }])).toMatchObject({ kind: "unknown" });
  expect(admission([], false)).toMatchObject({ kind: "unknown" });
});

test("full gate API admission is fail closed on API failure and scopes timing or bundle dispatch separately", async () => {
  const fn = (gates as Record<string, unknown>).readFullGateAdmission;
  expect(typeof fn).toBe("function");
  expect(await (fn as Function)(async () => { throw new Error("API unavailable secret diagnostic"); }, "expected", { currentRunId: 99 })).toMatchObject({ kind: "unknown" });
  const calls: string[] = [];
  const api = async (path: string) => {
    calls.push(path);
    if (path.startsWith("actions/workflows/")) return { total_count: path.includes("status=in_progress") ? 2 : 0, workflow_runs: path.includes("status=in_progress") ? [
      { id: 1, head_sha: "one", status: "in_progress", conclusion: null, event: "workflow_dispatch" },
      { id: 2, head_sha: "two", status: "in_progress", conclusion: null, event: "workflow_dispatch" },
    ] : [] };
    if (path.startsWith("git/commits/")) return { tree: { sha: "expected" } };
    return { total_count: 1, jobs: [{ name: path.includes("/1/") ? "macos-timing" : "prepare-bundle", status: "in_progress", conclusion: null }] };
  };
  expect(await (fn as Function)(api, "expected", { currentRunId: 99 })).toEqual({ kind: "run" });
  expect(calls.length).toBeLessThan(20);
});

test("API admission distinguishes launched gate jobs from serialized pending controllers and decision-only work", async () => {
  const fn = (gates as Record<string, unknown>).readFullGateAdmission as Function;
  for (const kind of ["gate", "queued-gate", "decision", "pending", "different", "current"]) {
    const calls: string[] = [];
    const api = async (path: string) => {
      calls.push(path);
      if (path.startsWith("actions/workflows/")) {
        const visible = path.includes(kind === "pending" ? "status=queued" : "status=in_progress");
        return { total_count: visible ? 1 : 0, workflow_runs: visible ? [{ id: kind === "current" ? 99 : 1, head_sha: "one", event: "pull_request", status: kind === "pending" ? "queued" : "in_progress" }] : [] };
      }
      if (kind === "pending" || kind === "current") throw new Error("a pending/self controller should not be read as another gate");
      if (path.startsWith("git/")) return { tree: { sha: kind === "different" ? "different" : "expected" } };
      const jobs = kind === "decision" ? [{ name: "decision", status: "in_progress", conclusion: null }]
        : [{ name: "decision", status: "completed", conclusion: "success" }, { name: "check (ubuntu-latest)", status: kind === "queued-gate" ? "queued" : "in_progress", conclusion: null }];
      return { total_count: jobs.length, jobs };
    };
    expect(await fn(api, "expected", { currentRunId: 99 })).toMatchObject({ kind: ["gate", "queued-gate"].includes(kind) ? "duplicate" : "run" });
    if (kind === "pending" || kind === "current") expect(calls.some(path => path.startsWith("git/") || path.startsWith("actions/runs/"))).toBe(false);
  }
});

// #548: either OS can be the last gate still running. Its shard names must count as launched full-gate work
// even when the other OS and seeded guards are done and the required aggregator is only queued.
for (const os of ["macos", "ubuntu"]) test(`API admission treats running ${os} shards as a launched full gate, in every mid-run window (#548)`, async () => {
  const fn = (gates as Record<string, unknown>).readFullGateAdmission as Function;
  const done = (name: string) => ({ name, status: "completed", conclusion: "success" });
  const windows: Record<string, { name: string; status: string; conclusion: string | null }[]> = {
    "other OS and seeded done, shards running": [done("decision"), done(`check (${os === "macos" ? "ubuntu" : "macos"}-latest)`), ...[1, 2, 3, 4].map(i => done(`seeded-shard (${i})`)), done("seeded guards"),
      ...[1, 2, 3, 4].map(i => ({ name: `check (${os}-latest) shard ${i}/4`, status: "in_progress", conclusion: null })), { name: `check (${os}-latest)`, status: "queued", conclusion: null }],
    "everything done but one shard still running": [done("decision"), done(`check (${os === "macos" ? "ubuntu" : "macos"}-latest)`), ...[1, 2, 3, 4].map(i => done(`seeded-shard (${i})`)), done("seeded guards"),
      ...[1, 2, 3].map(i => done(`check (${os}-latest) shard ${i}/4`)), { name: `check (${os}-latest) shard 4/4`, status: "in_progress", conclusion: null }, { name: `check (${os}-latest)`, status: "queued", conclusion: null }],
    "only queued shards after the decision": [done("decision"), done(`check (${os === "macos" ? "ubuntu" : "macos"}-latest)`), ...[1, 2, 3, 4].map(i => ({ name: `check (${os}-latest) shard ${i}/4`, status: "queued", conclusion: null }))],
    "a wider shard count is still a gate job": [done("decision"), done(`check (${os === "macos" ? "ubuntu" : "macos"}-latest)`), { name: `check (${os}-latest) shard 11/12`, status: "in_progress", conclusion: null }],
  };
  for (const [window, jobs] of Object.entries(windows)) for (const tree of ["expected", "different"]) {
    const api = async (path: string) => {
      if (path.startsWith("actions/workflows/")) {
        const visible = path.includes("status=in_progress");
        return { total_count: visible ? 1 : 0, workflow_runs: visible ? [{ id: 1, head_sha: "one", event: "pull_request", status: "in_progress" }] : [] };
      }
      if (path.startsWith("git/")) return { tree: { sha: tree } };
      return { total_count: jobs.length, jobs };
    };
    // the same tree is a duplicate of a launched full gate; another tree is not our business and may run. Never "unknown".
    expect(await fn(api, "expected", { currentRunId: 99 }), `${window} (${tree} tree)`).toMatchObject({ kind: tree === "expected" ? "duplicate" : "run" });
  }
  // a name that only looks like a shard is not a gate job: with nothing else launched it admits nothing yet, as before
  for (const name of [`check (${os}-latest) shard x/4`, `check (${os}-latest) shard 1/4 extra`, `prefix check (${os}-latest) shard 1/4`, "check (windows-latest) shard 1/4", `check (${os}-latest) shard 0/4`, `check (${os}-latest) shard 1/`, `check (${os}-latest) shard 123/4`]) {
    const lookalike = async (path: string) => {
      if (path.startsWith("actions/workflows/")) return { total_count: path.includes("status=in_progress") ? 1 : 0, workflow_runs: path.includes("status=in_progress") ? [{ id: 1, head_sha: "one", event: "pull_request", status: "in_progress" }] : [] };
      if (path.startsWith("git/")) return { tree: { sha: "expected" } };
      return { total_count: 2, jobs: [done("decision"), { name, status: "in_progress", conclusion: null }] };
    };
    expect(await fn(lookalike, "expected", { currentRunId: 99 }), name).toMatchObject({ kind: "unknown" });
  }
});

test("API admission reuses full success without querying running work and refuses truncated active coverage", async () => {
  const fn = (gates as Record<string, unknown>).readFullGateAdmission as Function;
  const api = async (path: string) => {
    if (path.startsWith("actions/workflows/")) {
      if (!path.includes("status=success")) throw new Error("reuse should win first");
      return { total_count: 1, workflow_runs: [{ id: 1, head_sha: "one", event: "push", conclusion: "success" }] };
    }
    return path.startsWith("git/") ? { tree: { sha: "expected" } } : { total_count: 3, jobs: fullJobs() };
  };
  expect(await fn(api, "expected", { currentRunId: 99 })).toMatchObject({ kind: "reuse", run: { id: 1 } });
  const truncated = async (path: string) => ({ total_count: path.includes("status=in_progress") ? 101 : 0, workflow_runs: [] });
  expect(await fn(truncated, "expected", { currentRunId: 99 })).toMatchObject({ kind: "unknown" });
});

test("successful reused required checks cannot become a fresh full-gate proof", async () => {
  const marker = "Reuse verified identical-tree full gate";
  const reused = fullJobs().map(job => ({ ...job, steps: [{ name: marker, conclusion: "success" }] }));
  const genuine = fullJobs().map(job => ({ ...job, steps: [{ name: marker, conclusion: "skipped" }] }));
  expect(admission([{ ...gateRun(1, "expected", "completed"), jobs: reused }])).toEqual({ kind: "run" });
  expect(admission([{ ...gateRun(2, "expected", "completed"), jobs: genuine }])).toMatchObject({ kind: "reuse", run: { id: 2 } });
  const api = async (path: string) => {
    if (path.startsWith("actions/workflows/")) return { workflow_runs: [1, 2].map(id => ({ id, head_sha: String(id), conclusion: "success", event: "pull_request" })) };
    if (path.startsWith("git/")) return { tree: { sha: "expected" } };
    return { jobs: path.includes("/1/") ? reused : genuine };
  };
  const read = gates.readFullGateAdmission;
  const boundedApi = async (path: string) => {
    const value = await api(path);
    return "workflow_runs" in value ? { ...value, total_count: value.workflow_runs!.length } : "jobs" in value ? { ...value, total_count: value.jobs!.length } : value;
  };
  expect(await read(boundedApi, "expected", { currentRunId: 99 })).toMatchObject({ kind: "reuse", run: { id: 2 } });
});

test("#609, #1490 PR checks run in a group per PR where a newer head cancels the older run, pending or in progress; main and dispatch keep queue max and are never cancelled", async () => {
  const workflow = await Bun.file(new URL("../.github/workflows/check.yml", import.meta.url)).text();
  expect(workflow).toContain("github.event_name == 'pull_request' && format('check-pr-{0}', github.event.pull_request.number) || 'check-main'");
  // AC4: only a pull request run is cancelled when a newer head arrives; a push to main or a dispatch is not (GitHub also refuses queue max with cancel-in-progress true)
  expect(workflow).toContain("cancel-in-progress: ${{ github.event_name == 'pull_request' }}");
  expect(workflow).not.toContain("cancel-in-progress: false");
  expect(workflow).toContain("queue: ${{ github.event_name == 'pull_request' && 'single' || 'max' }}");
  const cancel = (event: string) => event === "pull_request";
  expect([cancel("pull_request"), cancel("push"), cancel("workflow_dispatch")]).toEqual([true, false, false]);
  expect(workflow).toContain("inputs.timing_runs == '20' && 'macos-timing'");
  for (const job of ["ubuntu:", "ubuntu-shard:", "macos:", "macos-shard:", "seeded:", "decision:"]) expect(workflow).toContain(`\n  ${job}`);
});

// #1490 AC3: a run that was cancelled, or whose macOS aggregate failed on purpose for a draft PR, is never an identical-tree full proof. The proof reads job conclusions, not run status.
test("#1490 AC3 a cancelled run, a draft-deferred run and a run with a skipped or cancelled required job are never reused as a full proof", () => {
  const finished = (id: number, conclusions: Record<string, string>, runConclusion = "success") => {
    const run = gateRun(id, "expected", "completed");
    run.conclusion = runConclusion;
    run.jobs = fullJobs().map(job => ({ ...job, conclusion: conclusions[job.name] ?? job.conclusion }));
    return run;
  };
  const MAC = "check (macos-latest)";
  expect(admission([finished(1, {})])).toMatchObject({ kind: "reuse", run: { id: 1 } }); // control: a real full proof is reused
  // the draft run: the macOS aggregate failed on purpose, so the run is not successful and its macOS job is not either
  expect(admission([finished(2, { [MAC]: "failure" }, "failure")])).toEqual({ kind: "run" });
  expect(admission([finished(3, { [MAC]: "failure" })])).toEqual({ kind: "run" }); // even a run row that claims success
  // a superseded run GitHub cancelled
  expect(admission([finished(4, { "check (ubuntu-latest)": "cancelled", [MAC]: "cancelled", "seeded guards": "cancelled" }, "cancelled")])).toEqual({ kind: "run" });
  expect(admission([finished(5, { "seeded guards": "cancelled" })])).toEqual({ kind: "run" });
  expect(admission([finished(6, { [MAC]: "skipped" })])).toEqual({ kind: "run" });
  expect(admission([finished(7, { [MAC]: "failure" }), finished(8, {})])).toMatchObject({ kind: "reuse", run: { id: 8 } }); // only the real proof counts
});

test("#1490 AC3 over the API: a draft-deferred and a cancelled run for the same tree are skipped, a later full proof is reused", async () => {
  const fn = (gates as Record<string, unknown>).readFullGateAdmission as Function;
  const jobsOf = (conclusions: Record<string, string>) => ["check (ubuntu-latest)", "check (macos-latest)", "seeded guards"].map(name => ({ name, status: "completed", conclusion: conclusions[name] ?? "success" }));
  const byRun: Record<number, ReturnType<typeof jobsOf>> = {
    1: jobsOf({ "check (macos-latest)": "failure" }), // draft deferral
    2: jobsOf({ "check (ubuntu-latest)": "cancelled", "check (macos-latest)": "cancelled", "seeded guards": "cancelled" }), // superseded
    3: jobsOf({}),
  };
  const api = async (path: string) => {
    if (path.includes("status=success")) return { total_count: 3, workflow_runs: [1, 2, 3].map(id => ({ id, head_sha: String(id), conclusion: "success", event: "pull_request" })) };
    if (path.includes("status=in_progress")) return { total_count: 0, workflow_runs: [] };
    if (path.startsWith("git/commits/")) return { tree: { sha: "expected" } };
    const id = Number(/actions\/runs\/(\d+)\/jobs/.exec(path)![1]);
    return { total_count: 3, jobs: byRun[id] };
  };
  expect(await fn(api, "expected", { currentRunId: 99 })).toMatchObject({ kind: "reuse", run: { id: 3 } });
  delete byRun[3];
  byRun[3] = jobsOf({ "check (macos-latest)": "failure" });
  expect(await fn(api, "expected", { currentRunId: 99 })).toEqual({ kind: "run" }); // no real proof: a fresh gate runs
});

type ProofLoss = "404" | "timeout" | "malformed" | "missing" | "invalid-json";
const proofLosses: ProofLoss[] = ["404", "timeout", "malformed", "missing", "invalid-json"];
function lostProof(kind: ProofLoss): unknown {
  if (kind === "404") throw Object.assign(new Error("fixture unavailable"), { status: 404 });
  if (kind === "timeout") throw Object.assign(new Error("fixture request elapsed"), { name: "TimeoutError" });
  if (kind === "invalid-json") throw new SyntaxError("fixture unreadable JSON");
  return kind === "missing" ? undefined : { unexpected: true };
}
const successRow = (id: number) => ({ id, head_sha: "success-" + id, status: "completed", conclusion: "success", event: "push" });
const successPage = (rows: unknown[]) => ({ total_count: rows.length, workflow_runs: rows });
const emptyRuns = () => successPage([]);
const verifiedJobs = () => ({ total_count: 3, jobs: fullJobs() });

for (const phase of ["commit", "jobs"] as const) for (const loss of proofLosses) test("F1a lost " + phase + " proof (" + loss + ") does not hide a later verified reusable run", async () => {
  const calls: string[] = [];
  const api = async (path: string) => {
    calls.push(path);
    if (path.includes("status=success")) return successPage([successRow(1), successRow(2)]);
    if (path.includes("status=in_progress")) throw new Error("later verified proof should avoid active scan");
    if (phase === "commit" && path === "git/commits/success-1" || phase === "jobs" && path.includes("actions/runs/1/")) return lostProof(loss);
    return path.startsWith("git/") ? { tree: { sha: "expected" } } : verifiedJobs();
  };
  expect(await gates.readFullGateAdmission(api, "expected")).toMatchObject({ kind: "reuse", run: { id: 2 } });
  expect(calls).toContain("actions/runs/2/jobs?per_page=100");
  expect(calls.some(path => path.includes("status=in_progress"))).toBe(false);
});

for (const loss of proofLosses) test("F1b lost success list (" + loss + ") still reads active coverage and requests a fresh gate", async () => {
  const calls: string[] = [];
  const api = async (path: string) => {
    calls.push(path);
    if (path.includes("status=success")) return lostProof(loss);
    if (path.includes("status=in_progress")) return emptyRuns();
    throw new Error("lost success list must not invent a candidate");
  };
  expect(await gates.readFullGateAdmission(api, "expected")).toEqual({ kind: "run" });
  expect(calls).toContain("actions/workflows/check.yml/runs?status=in_progress&per_page=100");
});

for (const phase of ["commit", "jobs"] as const) for (const loss of proofLosses) test("F1b only lost " + phase + " proof (" + loss + ") plus empty active coverage requests a fresh gate", async () => {
  const calls: string[] = [];
  const api = async (path: string) => {
    calls.push(path);
    if (path.includes("status=success")) return successPage([successRow(1)]);
    if (path.includes("status=in_progress")) return emptyRuns();
    if (phase === "commit" && path.startsWith("git/") || phase === "jobs" && path.startsWith("actions/runs/")) return lostProof(loss);
    return { tree: { sha: "expected" } };
  };
  expect(await gates.readFullGateAdmission(api, "expected")).toEqual({ kind: "run" });
  expect(calls.some(path => path.includes("status=in_progress"))).toBe(true);
});

test("F1a malformed successful rows are dropped individually rather than hiding later proof", async () => {
  const api = async (path: string) => path.includes("status=success")
    ? successPage([null, { ...successRow(1), id: "not-a-run-id" }, successRow(2)])
    : path.startsWith("git/") ? { tree: { sha: "expected" } } : verifiedJobs();
  expect(await gates.readFullGateAdmission(api, "expected")).toMatchObject({ kind: "reuse", run: { id: 2 } });
});

for (const phase of ["inventory", "jobs", "commit"] as const) for (const loss of ["404", "timeout", "malformed", "missing"] as const) test("F1c unreadable active " + phase + " (" + loss + ") stays unknown after lost success proof", async () => {
  const calls: string[] = [];
  const api = async (path: string) => {
    calls.push(path);
    if (path.includes("status=success")) return lostProof("404");
    if (path.includes("status=in_progress")) return phase === "inventory" ? lostProof(loss) : successPage([{ id: 10, head_sha: "active", status: "in_progress" }]);
    if (path.startsWith("actions/runs/")) return phase === "jobs" ? lostProof(loss) : { total_count: 1, jobs: [{ name: "check (ubuntu-latest)", status: "in_progress" }] };
    return lostProof(loss);
  };
  expect(await gates.readFullGateAdmission(api, "expected")).toEqual({ kind: "unknown", reason: `GitHub full-gate evidence unavailable or incomplete (${loss === "404" ? "read 404" : loss === "timeout" ? "read timeout" : "malformed"})` });
  expect(calls.some(path => path.includes("status=in_progress"))).toBe(true);
});

for (const kind of ["truncated", "unidentifiable"] as const) test("F1c " + kind + " active inventory stays unknown after a lost success list", async () => {
  const api = async (path: string) => {
    if (path.includes("status=success")) return lostProof("404");
    if (path.includes("status=in_progress")) return kind === "truncated"
      ? { total_count: 101, workflow_runs: [] }
      : successPage([{ head_sha: "active", status: "in_progress" }]);
    throw new Error("active inventory cannot be identified");
  };
  expect(await gates.readFullGateAdmission(api, "expected")).toEqual({ kind: "unknown", reason: `GitHub full-gate evidence unavailable or incomplete (${kind === "truncated" ? "active inventory incomplete" : "malformed"})` });
});

test("F1d global request budget remains unknown even when every unsuccessful proof read is lost", async () => {
  const calls: string[] = [];
  const api = async (path: string) => {
    calls.push(path);
    if (path.includes("status=success")) return successPage(Array.from({ length: 100 }, (_, index) => successRow(index + 1)));
    if (path.includes("status=in_progress")) return successPage(Array.from({ length: 25 }, (_, index) => ({ id: 1000 + index, head_sha: "active-" + index, status: "in_progress" })));
    if (path.startsWith("git/")) return { tree: { sha: path.includes("success-") ? "expected" : "different" } };
    if (/actions\/runs\/[1-9][0-9]?\//.test(path) || path.includes("/100/")) return lostProof("404");
    return { total_count: 1, jobs: [{ name: "check (ubuntu-latest)", status: "in_progress" }] };
  };
  expect(await gates.readFullGateAdmission(api, "expected")).toEqual({ kind: "unknown", reason: `GitHub full-gate evidence unavailable or incomplete (${"request budget"})` });
  expect(calls).toHaveLength(240);
});

for (const outcome of ["reject", "valid-proof"] as const) test("F1d shared deadline wins when an in-flight proof read ends at the global deadline: " + outcome, async () => {
  let now = 0;
  const calls: string[] = [];
  const api = async (path: string) => {
    calls.push(path);
    if (path.includes("status=success")) return successPage([successRow(1)]);
    if (path.startsWith("git/")) return { tree: { sha: "expected" } };
    if (path.startsWith("actions/runs/")) { now = 100; return outcome === "reject" ? lostProof("timeout") : verifiedJobs(); }
    return emptyRuns();
  };
  // Host-only clock/deadline ports make the global 60-second ceiling deterministic; no wall-clock sleep.
  expect(await gates.readFullGateAdmission(api, "expected", { deadline: 100, now: () => now })).toEqual({ kind: "unknown", reason: `GitHub full-gate evidence unavailable or incomplete (${"deadline"})` });
  expect(calls.some(path => path.includes("status=in_progress"))).toBe(false);
});

test("F1c truncated active jobs remain unknown after lost proof", async () => {
  const api = async (path: string) => {
    if (path.includes("status=success")) return lostProof("404");
    if (path.includes("status=in_progress")) return successPage([{ id: 10, head_sha: "active", status: "in_progress" }]);
    if (path.startsWith("git/")) return { tree: { sha: "expected" } };
    return { total_count: 101, jobs: [{ name: "check (ubuntu-latest)", status: "in_progress" }] };
  };
  expect(await gates.readFullGateAdmission(api, "expected")).toEqual({ kind: "unknown", reason: `GitHub full-gate evidence unavailable or incomplete (${"active jobs incomplete"})` });
});

test("F1d already-exhausted shared deadline grants no API reads", async () => {
  let reads = 0;
  const api = async () => { reads++; return emptyRuns(); };
  expect(await gates.readFullGateAdmission(api, "expected", { deadline: 0, now: () => 1 })).toMatchObject({ kind: "unknown" });
  expect(reads).toBe(0);
});

// #872: GitHub's runs API answers 502 on about half of all calls for stretches of time. A transient 5xx or 429 is retried inside the shared deadline and the 240-request budget; every other
// failure stays exactly as fail-closed as before. The sleep and the clock are injected, so no test waits.
const httpError = (status: number) => Object.assign(new Error(`GitHub read failed (${status})`), { status });
const noWait = () => { const waits: number[] = []; return { waits, sleep: async (ms: number) => { waits.push(ms); } }; };

test("#872 a 502 on the success page followed by a 200 gives the normal decision", async () => {
  const calls: string[] = [];
  let failures = 1;
  const api = async (path: string) => {
    calls.push(path);
    if (path.includes("status=success")) { if (failures-- > 0) throw httpError(502); return successPage([successRow(1)]); }
    return path.startsWith("git/") ? { tree: { sha: "expected" } } : verifiedJobs();
  };
  const { waits, sleep } = noWait();
  expect(await gates.readFullGateAdmission(api, "expected", { sleep })).toMatchObject({ kind: "reuse", run: { id: 1 } });
  expect(calls.filter(path => path.includes("status=success"))).toHaveLength(2);
  expect(waits).toHaveLength(1);
}, 15_000);

test("#872 three 502s on the same read still give unknown, after exactly three attempts", async () => {
  const calls: string[] = [];
  const api = async (path: string) => { calls.push(path); throw httpError(502); };
  const { waits, sleep } = noWait();
  expect(await gates.readFullGateAdmission(api, "expected", { sleep })).toMatchObject({ kind: "unknown" });
  expect(calls).toHaveLength(3);
  expect(waits).toHaveLength(2);
}, 15_000);

test("#872 a 404 is lost proof as before and is not retried", async () => {
  const calls: string[] = [];
  const api = async (path: string) => { calls.push(path); if (path.includes("status=success")) throw httpError(404); return emptyRuns(); };
  const { waits, sleep } = noWait();
  expect(await gates.readFullGateAdmission(api, "expected", { sleep })).toEqual({ kind: "run" });
  expect(calls.filter(path => path.includes("status=success"))).toHaveLength(1);
  expect(waits).toEqual([]);
}, 15_000);

for (const status of [400, 401, 403, 409, 422]) test(`#872 a ${status} is not retried and stays unknown`, async () => {
  const calls: string[] = [];
  const api = async (path: string) => { calls.push(path); throw httpError(status); };
  const { waits, sleep } = noWait();
  expect(await gates.readFullGateAdmission(api, "expected", { sleep })).toMatchObject({ kind: "unknown" });
  expect(calls).toHaveLength(1);
  expect(waits).toEqual([]);
}, 15_000);

for (const status of [429, 500, 503, 504]) test(`#872 a ${status} is retried`, async () => {
  let failures = 1;
  const api = async (path: string) => { if (path.includes("status=success") && failures-- > 0) throw httpError(status); return emptyRuns(); };
  const { sleep } = noWait();
  expect(await gates.readFullGateAdmission(api, "expected", { sleep })).toEqual({ kind: "run" });
}, 15_000);

test("#872 a retry is not an escape from fail-closed: a 5xx that clears on the ACTIVE read, with the inventory then incomplete, is still unknown", async () => {
  let failures = 2;
  const api = async (path: string) => {
    if (path.includes("status=success")) return emptyRuns();
    if (failures-- > 0) throw httpError(502);
    return { total_count: 5, workflow_runs: [] };   // 5 runs counted, none returned: truncated coverage
  };
  const { sleep } = noWait();
  expect(await gates.readFullGateAdmission(api, "expected", { sleep })).toMatchObject({ kind: "unknown" });
}, 15_000);

test("#872 a retry counts against the 240-request budget", async () => {
  let reads = 0;
  const api = async () => { reads++; throw httpError(502); };
  const { sleep } = noWait();
  // Every read is a 502 that is retried: the budget, not the attempts, ends it, and never past 240 requests.
  expect(await gates.readFullGateAdmission(api, "expected", { sleep })).toMatchObject({ kind: "unknown" });
  expect(reads).toBeLessThanOrEqual(240);
  const sequential = async (path: string) => {
    reads++;
    if (path.includes("status=success")) return successPage(Array.from({ length: 100 }, (_, index) => successRow(index + 1)));
    throw httpError(503);
  };
  reads = 0;
  expect(await gates.readFullGateAdmission(sequential, "expected", { sleep })).toMatchObject({ kind: "unknown" });
  expect(reads).toBeLessThanOrEqual(240);
}, 15_000);

test("#872 no retry once the deadline leaves no room for the backoff", async () => {
  let now = 0, reads = 0;
  const api = async () => { reads++; now = 90; throw httpError(502); };   // the first attempt ends 10 ms before the deadline
  const waits: number[] = [];
  const sleep = async (ms: number) => { waits.push(ms); now += ms; };
  expect(await gates.readFullGateAdmission(api, "expected", { deadline: 100, now: () => now, sleep })).toMatchObject({ kind: "unknown" });
  expect(reads).toBe(1);
  expect(waits).toEqual([]);
}, 15_000);

test("#872 the backoff is short and bounded, and a shared deadline that passes during it ends the read", async () => {
  let now = 0;
  const api = async () => { throw httpError(502); };
  const waits: number[] = [];
  const sleep = async (ms: number) => { waits.push(ms); now += ms; };
  expect(await gates.readFullGateAdmission(api, "expected", { deadline: 60_000, now: () => now, sleep })).toMatchObject({ kind: "unknown" });
  expect(waits.length).toBe(2);
  expect(Math.max(...waits)).toBeLessThanOrEqual(2000);
  expect(waits.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(3000);
}, 15_000);

test("F1e --require still refuses release when lost proof allows only a fresh admission", () => {
  const root = mkdtempSync(join(tmpdir(), "ahub-ci-require-"));
  try {
    expect(hubGitSync(["init", "-q", root], { encoding: "utf8" }).status).toBe(0);
    expect(hubGitSync(["-C", root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "fixture"], { encoding: "utf8" }).status).toBe(0);
    const preload = join(root, "github-fixture.mjs"), output = join(root, "github-output");
    writeFileSync(preload, [
      "globalThis.fetch = async (url) => {",
      '  const value = String(url);',
      '  if (value.includes("status=success")) return Response.json({total_count:1,workflow_runs:[{id:1,head_sha:"lost-proof",conclusion:"success",event:"push"}]});',
      '  if (value.includes("git/commits/")) return new Response("fixture gone", {status:404});',
      '  if (value.includes("status=in_progress")) return Response.json({total_count:0,workflow_runs:[]});',
      '  throw new Error("unexpected fixture GitHub request");',
      "};",
    ].join("\n"));
    const result = spawnSync(process.execPath, ["--preload", preload, join(import.meta.dir, "../scripts/ci-reuse.mjs"), "--require"], {
      cwd: root, encoding: "utf8", timeout: 10_000,
      env: { PATH: process.env.PATH, HOME: root, GITHUB_REPOSITORY: "fixture/repo", GITHUB_TOKEN: "fixture-token", GITHUB_RUN_ID: "99", GITHUB_OUTPUT: output },
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("No successful full CI gate for this exact tree; release refused");
    expect(readFileSync(output, "utf8")).toBe("run_gate=false\nverified_run=\nadmission=run\n");
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 20_000);

const unknownProofFailures: [string, () => never][] = [
  ...[403, 429, 500, 503].map(status => [String(status), () => { throw Object.assign(new Error("fixture HTTP failure"), { status }); }] as [string, () => never]),
  ["response-size", () => { throw Object.assign(new Error("CI admission response exceeded bound"), { code: "CI_RESPONSE_SIZE" }); }],
  ["authentication", () => { throw new Error("CI admission requires repository and scoped Actions read access"); }],
  ["other", () => { throw new Error("fixture transport failure: https://example.invalid/?token=private-canary"); }],
  ["type-error", () => { throw new TypeError("fixture transport implementation failed"); }],
  ["limit-looking-error", () => { throw new Error("gate read budget exhausted"); }],
];
for (const phase of ["success-list", "commit", "jobs"] as const) for (const [failure, fail] of unknownProofFailures) test("bounded proof taxonomy keeps " + phase + " " + failure + " unknown even with later valid proof", async () => {
  const calls: string[] = [];
  const api = async (path: string) => {
    calls.push(path);
    if (path.includes("status=success")) return phase === "success-list" ? fail() : successPage([successRow(1), successRow(2)]);
    if (path.includes("status=in_progress")) return emptyRuns();
    if (phase === "commit" && path === "git/commits/success-1" || phase === "jobs" && path.includes("actions/runs/1/")) return fail();
    return path.startsWith("git/") ? { tree: { sha: "expected" } } : verifiedJobs();
  };
  // A 429 or 5xx is retried twice (#872) before it is given up, so the failing read is attempted three times; every other failure is attempted once. Either way the answer is unknown.
  const attempts = ["429", "500", "503"].includes(failure) ? 3 : 1;
  expect(await gates.readFullGateAdmission(api, "expected", { sleep: async () => {} })).toEqual({ kind: "unknown", reason: `GitHub full-gate evidence unavailable or incomplete (${Number.isInteger(Number(failure)) ? "read " + failure : failure === "response-size" ? "response exceeds size limit" : "read failed"})` });
  expect(calls).toHaveLength(phase === "success-list" ? attempts : phase === "commit" ? 1 + attempts : 2 + attempts);
});

test("CLI HTTP failures retain their status: 503 proof failure refuses fresh admission", () => {
  const root = mkdtempSync(join(tmpdir(), "ahub-ci-status-"));
  try {
    expect(hubGitSync(["init", "-q", root], { encoding: "utf8" }).status).toBe(0);
    expect(hubGitSync(["-C", root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "fixture"], { encoding: "utf8" }).status).toBe(0);
    const preload = join(root, "github-fixture.mjs"), output = join(root, "github-output");
    writeFileSync(preload, [
      "globalThis.fetch = async (url) => {",
      '  const value = String(url);',
      '  if (value.includes("status=success")) return Response.json({total_count:1,workflow_runs:[{id:1,head_sha:"lost-proof",conclusion:"success",event:"push"}]});',
      '  if (value.includes("git/commits/")) return new Response("fixture unavailable", {status:503});',
      '  if (value.includes("status=in_progress")) return Response.json({total_count:0,workflow_runs:[]});',
      '  throw new Error("unexpected fixture request");',
      "};",
    ].join("\n"));
    const result = spawnSync(process.execPath, ["--preload", preload, join(import.meta.dir, "../scripts/ci-reuse.mjs")], {
      cwd: root, encoding: "utf8", timeout: 10_000,
      env: { PATH: process.env.PATH, HOME: root, GITHUB_REPOSITORY: "fixture/repo", GITHUB_TOKEN: "fixture-token", GITHUB_RUN_ID: "99", GITHUB_OUTPUT: output },
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("CI admission refused: GitHub full-gate evidence unavailable or incomplete (read 503)");
    expect(readFileSync(output, "utf8")).toBe("run_gate=false\nverified_run=\nadmission=unknown\n");
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 20_000);

// #2401: scripts/remote-check.mjs coordinates callers of one verification. Every fixture below is a real git repository
// with a linked worktree of the same tree, so the git-common-dir coordination and the runner's own surfaces are
// exercised, while the runner is a shell script that counts how often it was actually asked to verify.
const ROOT = join(import.meta.dir, "..");

const RUNNER_STATUS = { host: "dgx-fixture", runtime: "docker", image: "yjlee-rdev:latest", image_created: "2026-12-21T00:00:00Z", load: { cpus: 16 } };
const OK_GATE = "#!/bin/bash\nset -eu\necho 'check: OK (changed)'\nexit 0\n";
const SLOW_GATE = "#!/bin/bash\nset -eu\nsleep 3\necho 'check: OK (changed)'\nexit 0\n";
const FAIL_GATE = "#!/bin/bash\nset -eu\necho \"check: FAILED step 'fixture' (exit 3)\" >&2\nexit 3\n";
const FAKE_RUNNER = `#!/bin/bash
set -eu
if [ "\${1:-}" = "remote" ] && [ "\${2:-}" = "status" ]; then cat '__BASE__/status.json'; exit 0; fi
printf 'verify\\n' >> '__BASE__/invocations'
shift 3
if [ "\${1:-}" = "--dirty" ]; then shift; fi
if [ "\${1:-}" = "--wait" ]; then shift 2; fi
if [ "\${1:-}" = "--" ]; then shift; fi
exec bash "$@"
`;

/** The runner's environment without any inherited gate setting: a setting the caller passes is the only one recorded. */
function runnerEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined && !key.startsWith("AHUB_CHECK_")) env[key] = value;
  return { ...env, ...extra };
}

function fixtureGit(cwd: string, ...args: string[]): string {
  const run = hubGitSync(["-C", cwd, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], { encoding: "utf8" });
  expect(run.status).toBe(0);
  return String(run.stdout ?? "").trim();
}

type Fixture = {
  base: string;
  repo: string;
  worktree: string;
  runner: string;
  invocations: () => number;
  setStatus: (status: Record<string, unknown>) => void;
  receipts: () => string[];
  start: (dir: string, args?: string[], env?: Record<string, string>) => Run;
};

type Run = { child: { kill: (signal: NodeJS.Signals) => boolean }; exit: Promise<number>; output: () => { out: string; err: string } };

/**
 * One repository with two worktrees of the same tree: `repo` at the second commit, `worktree` at the first. Both trees
 * are byte-identical (`--allow-empty` second commit), so only the commit tells them apart.
 */
function fixture(gate = OK_GATE): Fixture {
  const base = mkdtempSync(join(tmpdir(), "ahub-remote-check-"));
  const runner = join(base, "runner");
  const statusFile = join(base, "status.json");
  const invocationFile = join(base, "invocations");
  writeFileSync(statusFile, JSON.stringify(RUNNER_STATUS));
  writeFileSync(invocationFile, "");
  writeFileSync(runner, FAKE_RUNNER.replaceAll("__BASE__", base));
  chmodSync(runner, 0o755);
  const repo = join(base, "repo");
  mkdirSync(join(repo, "scripts"), { recursive: true });
  mkdirSync(join(repo, "test"), { recursive: true });
  writeFileSync(join(repo, "README.md"), "fixture\n");
  // The real selection resolver walks test/, so the fixture carries one tracked test file for it to find.
  writeFileSync(join(repo, "test", "fixture.test.ts"), "// fixture\n");
  writeFileSync(join(repo, "scripts", "check.sh"), gate);
  copyFileSync(join(ROOT, "scripts", "changed-tests.mjs"), join(repo, "scripts", "changed-tests.mjs"));
  copyFileSync(join(ROOT, "scripts", "remote-check.mjs"), join(repo, "scripts", "remote-check.mjs"));
  expect(hubGitSync(["init", "-q", repo], { encoding: "utf8" }).status).toBe(0);
  fixtureGit(repo, "add", "-A");
  fixtureGit(repo, "commit", "-qm", "first");
  const first = fixtureGit(repo, "rev-parse", "HEAD");
  fixtureGit(repo, "update-ref", "refs/remotes/origin/main", first);
  fixtureGit(repo, "commit", "--allow-empty", "-qm", "second");
  const worktree = join(base, "worktree");
  fixtureGit(repo, "worktree", "add", "-q", "--detach", worktree, first);
  const invocations = () => readFileSync(invocationFile, "utf8").split("\n").filter(Boolean).length;
  const receipts = () => {
    const dir = join(repo, ".git", "ahub-remote");
    if (!existsSync(dir)) return [];
    return readdirSync(dir).flatMap(entry => {
      const file = join(dir, entry, "result.json");
      return existsSync(file) ? [readFileSync(file, "utf8")] : [];
    });
  };
  const start = (dir: string, args: string[] = [], env: Record<string, string> = {}): Run => {
    const child = spawn(process.execPath, [join(dir, "scripts", "remote-check.mjs"), "--runner", runner, ...args, "--", "scripts/check.sh", "--changed"], { cwd: dir, env: runnerEnv(env), stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk: Buffer) => { err += chunk.toString("utf8"); });
    const exit = new Promise<number>(resolve => child.on("close", (code, signal) => resolve(signal ? 143 : code ?? 1)));
    return { child, exit, output: () => ({ out, err }) };
  };
  return { base, repo, worktree, runner, invocations, setStatus: status => writeFileSync(statusFile, JSON.stringify(status)), receipts, start };
}

async function until(predicate: () => boolean, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for the fixture runner");
    await Bun.sleep(50);
  }
}

test("#2401 verification identity separates every input that can change a gate's outcome", async () => {
  const f = fixture();
  try {
    const command = ["scripts/check.sh", "--changed"];
    const sharable = { command, historySensitive: false };
    const read = (dir: string, invocation: { command: string[]; historySensitive?: boolean }, env: Record<string, string> = runnerEnv()) => remote.readVerificationIdentity(dir, invocation, { env, runner: f.runner });
    const one = await read(f.repo, sharable);
    const two = await read(f.worktree, sharable);
    expect(one.uncertain).toBeUndefined();
    expect(one.digest).toBe(two.digest!);
    expect(one.identity).not.toHaveProperty("commit");
    expect(one.identity).toMatchObject({ kind: "remote-verification/1", selection: { kind: "none" }, platform: { host: "dgx-fixture", cpus: 16 }, image: { name: "yjlee-rdev:latest" } });
    // A check that reads commit identity is not equivalent to another commit, even at an identical tree.
    const sensitive = await read(f.repo, { command });
    const sensitivePeer = await read(f.worktree, { command });
    expect(sensitive.identity).toHaveProperty("commit");
    expect(sensitive.digest).not.toBe(sensitivePeer.digest!);
    // A gate setting changes what runs.
    expect((await read(f.repo, sharable, runnerEnv({ AHUB_CHECK_SHARDS: "2" }))).digest).not.toBe(one.digest!);
    // A rebuilt image changes the platform the result speaks for.
    f.setStatus({ ...RUNNER_STATUS, image_created: "2026-12-22T00:00:00Z" });
    expect((await read(f.repo, sharable)).digest).not.toBe(one.digest!);
    f.setStatus(RUNNER_STATUS);
    // A moved base changes the selected test set.
    fixtureGit(f.repo, "update-ref", "refs/remotes/origin/main", "HEAD");
    expect((await read(f.worktree, sharable)).identity).toMatchObject({ base: fixtureGit(f.repo, "rev-parse", "HEAD~1") });
    expect((await read(f.repo, sharable)).identity).toMatchObject({ base: fixtureGit(f.repo, "rev-parse", "HEAD") });
    // A working tree nobody declared dirty has no shared identity.
    writeFileSync(join(f.repo, "README.md"), "edited\n");
    expect((await read(f.repo, sharable)).uncertain).toContain("not clean");
  } finally { rmSync(f.base, { recursive: true, force: true }); }
}, 20_000);

test("#2401 two worktrees of one repository share one remote run and both read its provenance", async () => {
  const f = fixture();
  try {
    const one = f.start(f.repo, ["--history-sensitive=false"]);
    const two = f.start(f.worktree, ["--history-sensitive=false"]);
    expect(await one.exit).toBe(0);
    expect(await two.exit).toBe(0);
    expect(f.invocations()).toBe(1);
    const text = `${one.output().err}${two.output().err}`;
    expect(text).toContain("reused passed (exit 0)");
    expect(text).toContain("dgx-fixture");
    expect(text).toContain("yjlee-rdev:latest");
    expect(f.receipts().length).toBe(1);
  } finally { rmSync(f.base, { recursive: true, force: true }); }
}, 20_000);

test("#2401 a different commit, setting or image never receives another caller's pass", async () => {
  const f = fixture();
  try {
    expect(await f.start(f.repo).exit).toBe(0);
    // The default is history-sensitive: the other worktree is another commit at the same tree, so it runs too.
    expect(await f.start(f.worktree).exit).toBe(0);
    expect(f.invocations()).toBe(2);
    // The same caller at the same commit replays the receipt instead of asking the runner again.
    const again = f.start(f.worktree);
    expect(await again.exit).toBe(0);
    expect(again.output().err).toContain("reused passed");
    expect(f.invocations()).toBe(2);
    // A different gate setting is a different verification.
    expect(await f.start(f.worktree, [], { AHUB_CHECK_SHARDS: "2" }).exit).toBe(0);
    expect(f.invocations()).toBe(3);
    // A rebuilt image is a different platform.
    f.setStatus({ ...RUNNER_STATUS, image_created: "2026-12-22T00:00:00Z" });
    expect(await f.start(f.worktree).exit).toBe(0);
    expect(f.invocations()).toBe(4);
  } finally { rmSync(f.base, { recursive: true, force: true }); }
}, 20_000);

test("#2401 a dirty working tree stands alone instead of sharing a receipt", async () => {
  const f = fixture();
  try {
    writeFileSync(join(f.repo, "README.md"), "edited\n");
    const run = f.start(f.repo, ["--history-sensitive=false"]);
    expect(await run.exit).toBe(0);
    expect(run.output().err).toContain("no shared identity");
    expect(f.invocations()).toBe(1);
    expect(f.receipts().length).toBe(0);
    // Declaring the tree dirty is what makes it shippable: the digest then covers the uncommitted bytes.
    const declared = f.start(f.repo, ["--history-sensitive=false", "--dirty"]);
    expect(await declared.exit).toBe(0);
    expect(declared.output().err).not.toContain("no shared identity");
  } finally { rmSync(f.base, { recursive: true, force: true }); }
}, 20_000);

test("#2401 a follower that runs out of wait defers with 75 and never ends the producer", async () => {
  const f = fixture(SLOW_GATE);
  try {
    const producer = f.start(f.repo, ["--history-sensitive=false"]);
    await until(() => f.invocations() >= 1);
    const follower = f.start(f.worktree, ["--history-sensitive=false", "--wait", "1s"]);
    expect(await follower.exit).toBe(75);
    expect(follower.output().err).toContain("deferring (exit 75)");
    expect(await producer.exit).toBe(0);
    expect(f.invocations()).toBe(1);
    expect(f.receipts().length).toBe(1);
  } finally { rmSync(f.base, { recursive: true, force: true }); }
}, 20_000);

test("#2401 a cancelled follower leaves the producer running to publish its receipt", async () => {
  const f = fixture(SLOW_GATE);
  try {
    const producer = f.start(f.repo, ["--history-sensitive=false"]);
    await until(() => f.invocations() >= 1);
    const follower = f.start(f.worktree, ["--history-sensitive=false"]);
    await Bun.sleep(600);
    follower.child.kill("SIGTERM");
    expect(await follower.exit).toBe(143);
    expect(await producer.exit).toBe(0);
    expect(f.invocations()).toBe(1);
    expect(f.receipts().length).toBe(1);
  } finally { rmSync(f.base, { recursive: true, force: true }); }
}, 20_000);

test("#2401 a killed producer leaves no receipt and the next caller becomes the producer", async () => {
  const f = fixture(SLOW_GATE);
  try {
    const first = f.start(f.repo, ["--history-sensitive=false"]);
    await until(() => f.invocations() >= 1);
    first.child.kill("SIGKILL");
    expect(await first.exit).toBe(143);
    expect(f.receipts().length).toBe(0);
    // No lock to reap: the dead request is not a holder, so the next caller verifies and publishes.
    const recovery = f.start(f.worktree, ["--history-sensitive=false"]);
    expect(await recovery.exit).toBe(0);
    expect(f.invocations()).toBe(2);
    expect(f.receipts().length).toBe(1);
    const replay = f.start(f.worktree, ["--history-sensitive=false"]);
    expect(await replay.exit).toBe(0);
    expect(replay.output().err).toContain("reused passed");
    expect(f.invocations()).toBe(2);
  } finally { rmSync(f.base, { recursive: true, force: true }); }
}, 20_000);

test("#2401 a failed producer's receipt replays its exit and never reads as a pass", async () => {
  const f = fixture(FAIL_GATE);
  try {
    const one = f.start(f.repo, ["--history-sensitive=false"]);
    const two = f.start(f.worktree, ["--history-sensitive=false"]);
    expect(await one.exit).toBe(3);
    expect(await two.exit).toBe(3);
    expect(f.invocations()).toBe(1);
    const text = `${one.output().err}${two.output().err}`;
    expect(text).toContain("reused failed (exit 3)");
    expect(text).toContain("check: FAILED step 'fixture' (exit 3)");
    expect(text).not.toContain("check: OK");
    expect(f.receipts()[0]).toContain("\"verdict\": \"failed\"");
  } finally { rmSync(f.base, { recursive: true, force: true }); }
}, 20_000);

test("#2401 an expired receipt is never adopted and a fresh one is", async () => {
  const f = fixture();
  try {
    const read = await remote.readVerificationIdentity(f.repo, { command: ["scripts/check.sh", "--changed"], historySensitive: false }, { env: runnerEnv(), runner: f.runner });
    let launches = 0;
    const launch = async () => { launches++; return { exit: 0, summary: ["check: OK (changed)"] }; };
    const started = Date.now();
    const options = { digest: read.digest, settleMs: 0, waitMs: 1000, resultTtlMs: 60 * 60 * 1000 };
    const produced = await remote.coordinateVerification(read.identity!, launch, { ...options, now: () => started });
    expect(produced.reused).toBe(false);
    // A caller inside the hour replays the receipt instead of asking the runner again.
    const reused = await remote.coordinateVerification(read.identity!, launch, { ...options, now: () => started + 60_000 });
    expect(reused).toMatchObject({ reused: true, exit: 0, result: { verdict: "passed" } });
    expect(launches).toBe(1);
    // Past the bound the receipt answers nothing, so this caller verifies and replaces it once.
    const stale = await remote.coordinateVerification(read.identity!, launch, { ...options, now: () => started + 2 * 60 * 60 * 1000 });
    expect(stale.reused).toBe(false);
    expect(launches).toBe(2);
    expect(f.receipts().length).toBe(1);
    expect(JSON.parse(f.receipts()[0]!)).toMatchObject({ verdict: "passed", finishedAt: started + 2 * 60 * 60 * 1000 });
  } finally { rmSync(f.base, { recursive: true, force: true }); }
}, 20_000);
