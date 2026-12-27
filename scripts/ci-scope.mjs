// Observations only (#2624). No gate output, API requests or persisted proof.
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, statSync } from "node:fs";
import { pathToFileURL } from "node:url";

const limit = 1024 * 1024;
const zero = "0".repeat(40);
const oid = value => typeof value === "string" && /^[a-f0-9]{40}$/.test(value) && value !== zero;
const positive = value => Number.isSafeInteger(value) && value > 0;
const retained = ["package", "docs", "guards"];
// The consumer audit in docs/sdlc.md covers precisely this narrative plan.
const audited = new Map([["docs/plans/2026-12-18-daemon-loop-stalls-2287.md", retained]]);

// Git --raw -z --no-renames emits a header and path per record. A move always
// includes a deletion, even when its destination is an audited document.
export function classifyDiff(entries, consumers = audited) {
  const unknown = { files: 0, docs: "unknown" };
  if (typeof entries !== "string" || entries.length > limit || !entries.endsWith("\0")) return unknown;
  const fields = entries.split("\0");
  fields.pop();
  if (!fields.length || fields.length % 2) return unknown;
  const paths = new Set();
  let docs = "candidate";
  for (let i = 0; i < fields.length; i += 2) {
    const match = /^:(\d{6}) (\d{6}) ([0-9a-f]{40}) ([0-9a-f]{40}) ([AMD])$/.exec(fields[i]);
    const path = fields[i + 1];
    if (!match || !path || paths.has(path)) return unknown;
    paths.add(path);
    const [, from, to, oldId, newId, status] = match;
    const added = status === "A", deleted = status === "D";
    if (added !== (from === "000000") || added !== (oldId === zero)
      || deleted !== (to === "000000") || deleted !== (newId === zero)
      || (from === to && oldId === newId)) return unknown;
    if (to !== "100644" || (status !== "A" && from !== "100644")) docs = "unsafe-change";
    else if (docs === "candidate") {
      const readers = consumers.get(path);
      if (!Array.isArray(readers) || readers.length !== retained.length || !retained.every(r => readers.includes(r))) docs = "unmapped";
    }
  }
  return { files: paths.size, docs };
}

function git(...args) {
  return execFileSync("git", ["--no-replace-objects", "-c", "core.fsmonitor=false", ...args], {
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_TERMINAL_PROMPT: "0" },
    timeout: 1500, killSignal: "SIGKILL", maxBuffer: limit, stdio: ["ignore", "pipe", "ignore"], encoding: "utf8",
  });
}

function localDiff(base, head, checkout) {
  if (!oid(base) || !oid(head) || git("rev-parse", "--is-shallow-repository") !== "false\n") return;
  if (checkout && git("rev-parse", "HEAD") !== head + "\n") return;
  for (const ref of [base, head]) if (git("rev-parse", "--verify", ref + "^{commit}") !== ref + "\n") return;
  const ancestor = git("merge-base", "--all", base, head).trim();
  if (!oid(ancestor)) return;
  return git("diff", "--raw", "-z", "--no-abbrev", "--no-ext-diff", "--no-textconv", "--no-renames",
    "--ignore-submodules=none", ancestor, head, "--");
}

const shards = (count, name) => Array.from({ length: count }, (_, i) => name(i + 1));
const linux = [...shards(6, i => "check (ubuntu-latest) shard " + i + "/6"), ...shards(4, i => "seeded guards (" + i + "/4)")];
const full = [...linux, ...shards(5, i => "check (macos-latest) shard " + i + "/5")];

// Account for each executed job. A failure on the draft is expected only at the named deferral step.
function originalJobs(run) {
  const missing = new Set(["decision", "check (ubuntu-latest)", "seeded guards", "check (macos-latest)", ...(run.draft ? linux : full)]);
  if (!Array.isArray(run.jobs) || run.jobs.length !== missing.size) return false;
  for (const job of run.jobs) {
    if (job?.runId !== run.id || job.attempt !== run.attempt || job.copied !== false || !missing.delete(job.name)) return false;
    if (run.draft && job.name === "check (macos-latest)") {
      if (job.conclusion !== "failure" || !Array.isArray(job.failedSteps) || job.failedSteps.length !== 1
        || job.failedSteps[0] !== "macOS shards deferred for a draft PR") return false;
    } else if (job.conclusion !== "success") return false;
  }
  return missing.size === 0;
}

const inputs = ["head", "tree", "base", "workflow", "toolchain", "dependencies", "tests"];
function complete(run) {
  return run?.event === "pull_request" && positive(run.id) && positive(run.repoId) && positive(run.pr)
    && run.historyComplete === true && run.jobsComplete === true && run.status === "completed"
    && positive(run.attempt) && positive(run.latestAttempt) && run.attempt <= run.latestAttempt && positive(run.createdAt) && positive(run.completedAt)
    && run.createdAt <= run.completedAt && run.seedBase === run.base
    && inputs.every(k => oid(run[k]));
}

export function comparePhases(draft, ready) {
  if (draft?.conclusion === "cancelled" || ready?.conclusion === "cancelled") return "cancelled";
  if (!complete(draft) || !complete(ready)) return "unknown";
  if (draft.draft !== true || !["opened", "synchronize", "reopened"].includes(draft.action)
    || ready.action !== "ready_for_review" || ready.draft !== false || ready.deferred !== false
    || draft.id >= ready.id || ready.previousRunId !== draft.id || draft.completedAt >= ready.createdAt) return "unknown";
  if (["repoId", "pr", ...inputs].some(key => draft[key] !== ready[key])) return "different";
  if (draft.conclusion !== "failure" || draft.deferred !== true || !originalJobs(draft)) return "unknown";
  if (ready.conclusion === "failure") return "unresolved";
  if (draft.latestAttempt !== 1 || ready.latestAttempt !== 1 || ready.conclusion !== "success" || !originalJobs(ready)) return "unknown";
  return "candidate";
}

export function replay(entries, draft, ready) {
  const diff = classifyDiff(entries);
  const phase = comparePhases(draft, ready);
  let overlap = "no";
  if (diff.docs === "candidate" && phase === "candidate") overlap = "yes";
  if (diff.docs === "unknown" || (diff.docs === "candidate" && phase === "unknown")) overlap = "unknown";
  return { ...diff, phase, overlap };
}

function readInput(path) {
  const stat = statSync(path);
  if (!stat.isFile() || stat.size > limit) throw Error("input");
  return JSON.parse(readFileSync(path, "utf8"));
}

export function replayPair({ draft, ready }) {
  try {
    const entries = localDiff(ready?.base, ready?.head, false);
    if (entries && git("rev-parse", ready.head + "^{tree}") === ready.tree + "\n") return replay(entries, draft, ready);
  } catch { /* A missing Git object prevents comparison, but cannot undo a cancellation. */ }
  return replay(undefined, { conclusion: draft?.conclusion }, { conclusion: ready?.conclusion });
}

function observe() {
  if (process.env.GITHUB_EVENT_NAME !== "pull_request") return replay();
  const { action, pull_request: pr } = readInput(process.env.GITHUB_EVENT_PATH);
  const stage = pr?.draft === true ? "draft" : pr?.draft === false && action === "ready_for_review" ? "ready" : "other";
  let entries;
  try { entries = localDiff(pr?.base?.sha, pr?.head?.sha, true); } catch { /* The event still establishes the stage. */ }
  return { ...replay(entries), stage };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const start = Date.now();
  const offline = process.argv[2] === "--replay";
  let result;
  try { result = offline ? replayPair(readInput(process.argv[3])) : observe(); } catch { result = replay(); }
  const id = Number(process.env.GITHUB_RUN_ID), attempt = Number(process.env.GITHUB_RUN_ATTEMPT);
  const line = JSON.stringify({ ...result, run: !offline && positive(id) ? id : undefined,
    attempt: !offline && positive(attempt) ? attempt : undefined, ms: Date.now() - start });
  if (offline) console.log(line);
  else if (process.env.GITHUB_STEP_SUMMARY) {
    try { appendFileSync(process.env.GITHUB_STEP_SUMMARY, "    " + line + "\n"); }
    catch { console.log("CI scope summary unavailable. Could not append the summary. Check the runner's step-summary file permissions."); }
  }
}
