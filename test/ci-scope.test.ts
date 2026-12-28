import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { hubGitSync } from "../src/hub/git.ts";
import { gitProject } from "./fakes/git-project.ts";

const script = join(import.meta.dir, "../scripts/ci-scope.mjs");
const { classifyDiff, comparePhases, replay } = await import(script);
const plan = "docs/plans/2026-12-18-daemon-loop-stalls-2287.md";
const head = "a".repeat(40), base = "b".repeat(40);
const modify = (path: string) => `:100644 100644 ${base} ${head} M\0${path}\0`;
const add = `:000000 100644 ${"0".repeat(40)} ${head} A\0${plan}\0`;
const remove = `:100644 000000 ${head} ${"0".repeat(40)} D\0src/old.ts\0`;

test("only exact audited documents with retained consumers are candidates", () => {
  expect(classifyDiff(add)).toEqual({ files: 1, docs: "candidate" });
  expect(classifyDiff(modify(plan)).docs).toBe("candidate");
  expect(classifyDiff(modify(plan), new Map()).docs).toBe("unmapped");
  expect(classifyDiff(add, new Map([[plan, ["docs"]]])).docs).toBe("unmapped");
  for (const path of ["docs/events.md", "docs/roadmap.md", "docs/verified.json", "docs/verification/check.md",
    "README.md", "AGENTS.md", "scripts/seeds.json", "bun.lock", ".github/workflows/check.yml", "src/a.ts", plan + "\nother"]) {
    expect(classifyDiff(modify(path)).docs).toBe("unmapped");
    expect(classifyDiff(add + modify(path))).toEqual({ files: 2, docs: "unmapped" });
  }
});

test("both sides of moves, mode changes, symlinks, submodules and incomplete records fail closed", () => {
  for (const diff of [remove, remove + add, add + remove, modify(plan).replace(" M", " R100") + "other\0",
    ...["100755", "120000", "160000"].map(mode => add.replace("100644", mode)),
    modify(plan).replace("100644", "100755"), "", add.slice(0, -1), add + ":", add + add, "bad\0" + plan + "\0",
    add.replace("0".repeat(40), base), add.replace(" A", " M"), add.replace(head, "0".repeat(40)),
    modify(plan).replace(head, base), "a".repeat(1024 * 1024) + add]) {
    expect(classifyDiff(diff).docs).not.toBe("candidate");
  }
});

function phase(draft: boolean) {
  const id = draft ? 11 : 12;
  const shards = (count: number, name: (i: number) => string) => Array.from({ length: count }, (_, i) =>
    ({ name: name(i + 1), runId: id, attempt: 1, copied: false, conclusion: "success" }));
  return {
    repoId: 10, pr: 1, event: "pull_request", action: draft ? "synchronize" : "ready_for_review", draft,
    head, tree: "c".repeat(40), base, seedBase: base, workflow: "d".repeat(40), toolchain: "e".repeat(40),
    dependencies: "f".repeat(40), tests: "1".repeat(40), id, previousRunId: id - 1, attempt: 1, latestAttempt: 1,
    status: "completed", conclusion: draft ? "failure" : "success", deferred: draft, historyComplete: true,
    createdAt: id * 100, completedAt: id * 100 + 10, jobsComplete: true,
    jobs: [...shards(6, i => `check (ubuntu-latest) shard ${i}/6`), ...shards(4, i => `seeded guards (${i}/4)`),
      ...(draft ? [] : shards(5, i => `check (macos-latest) shard ${i}/5`)),
      ...["decision", "check (ubuntu-latest)", "seeded guards", "check (macos-latest)"].map(name => ({
        name, runId: id, attempt: 1, copied: false, ...(draft && name === "check (macos-latest)"
          ? { conclusion: "failure", failedSteps: ["macOS shards deferred for a draft PR"] } : { conclusion: "success" }),
      }))],
  };
}

test("repeat and document observations are independent and overlap only once", () => {
  const draft = phase(true), ready = phase(false);
  expect(comparePhases(draft, ready)).toBe("candidate");
  expect(replay(add, draft, ready)).toEqual({ files: 1, docs: "candidate", phase: "candidate", overlap: "yes" });
  expect(replay(modify("a.ts"), draft, ready)).toMatchObject({ docs: "unmapped", phase: "candidate", overlap: "no" });
  expect(replay(add, undefined, ready)).toMatchObject({ docs: "candidate", phase: "unknown", overlap: "unknown" });
  expect(JSON.stringify(replay(add, draft, ready))).not.toContain(head);
});

test("a draft needs evidence that the macOS deferral was the only failure", () => {
  const draft = phase(true), ready = phase(false);
  const without = (name: string) => draft.jobs.filter(job => job.name !== name);
  for (const name of ["check (ubuntu-latest)", "seeded guards", "check (macos-latest)", "decision"]) {
    expect(comparePhases({ ...draft, jobs: without(name) }, ready), name).toBe("unknown");
    for (const invalid of [{ conclusion: "failure", failedSteps: ["other"] }, { copied: true }, { attempt: 2 }, { runId: ready.id }]) {
      const jobs = draft.jobs.map(job => job.name === name ? { ...job, ...invalid } : job);
      expect(comparePhases({ ...draft, jobs }, ready), name).toBe("unknown");
    }
  }
  expect(comparePhases({ ...draft, jobs: draft.jobs.filter(job => job.name.includes("/")) }, ready)).toBe("unknown");
  for (const failedSteps of [undefined, [], ["macOS shards deferred for a draft PR", "other"]]) {
    const jobs = draft.jobs.map(job => job.name === "check (macos-latest)" ? { ...job, failedSteps } : job);
    expect(comparePhases({ ...draft, jobs }, ready)).toBe("unknown");
  }
  expect(comparePhases(draft, { ...ready, jobs: ready.jobs.filter(job => job.name !== "check (macos-latest) shard 5/5") })).toBe("unknown");
  expect(comparePhases(draft, ready)).toBe("candidate");
});

test("a matching ready failure remains unresolved across attempts and a passing retry cannot qualify", () => {
  const draft = phase(true), ready = phase(false);
  for (const attempt of [1, 2]) {
    const retried = { ...ready, attempt, latestAttempt: 2, jobs: ready.jobs.map(job => ({ ...job, attempt })) };
    expect(comparePhases(draft, { ...retried, conclusion: "failure" })).toBe("unresolved");
    expect(comparePhases(draft, retried)).toBe("unknown");
    expect(comparePhases(draft, { ...retried, pr: 2, conclusion: "failure" })).toBe("different");
  }
});

test("a SHA, an older attempt or incomplete identity cannot prove equivalent runs", () => {
  const a = phase(true), b = phase(false);
  for (const key of ["repoId", "pr", "head", "tree", "base", "seedBase", "workflow", "toolchain", "dependencies", "tests"]) {
    expect(comparePhases(a, { ...b, [key]: "9".repeat(40) })).not.toBe("candidate");
    expect(comparePhases({ ...a, [key]: undefined }, { ...b, [key]: undefined })).toBe("unknown");
  }
  for (const changed of [{ historyComplete: false }, { id: b.id }, { latestAttempt: 2 }, { attempt: 2 }, { status: "queued" },
    { completedAt: b.createdAt + 1 }, { event: "push" }, { deferred: false }, { draft: false }, { action: "ready_for_review" },
    { jobsComplete: false }, { jobs: a.jobs.slice(1) }, { jobs: [...a.jobs.slice(1), a.jobs[1]] }]) {
    expect(comparePhases({ ...a, ...changed }, b)).not.toBe("candidate");
  }
  for (const changed of [{ previousRunId: 8 }, { action: "opened" }, { draft: true }, { jobs: b.jobs.slice(0, -1) },
    { latestAttempt: 2 }, { historyComplete: false }, { conclusion: "cancelled" }]) {
    expect(comparePhases(a, { ...b, ...changed })).not.toBe("candidate");
  }
  for (const changed of [{ copied: true }, { copied: undefined }, { runId: 9 }, { attempt: 2 }, { conclusion: "cancelled" },
    { conclusion: "failure" }, { name: "other" }]) {
    expect(comparePhases({ ...a, jobs: [{ ...a.jobs[0], ...changed }, ...a.jobs.slice(1)] }, b)).not.toBe("candidate");
  }
  expect(comparePhases(a, { ...b, conclusion: "cancelled" })).toBe("cancelled");
  expect(comparePhases(a, { ...b, conclusion: "failure" })).toBe("unresolved");
  expect(comparePhases(a, { ...b, base: head, seedBase: head })).toBe("different");
  expect(comparePhases(a, { ...b, repoId: 12 })).toBe("different");
  expect(comparePhases(a, { ...b, pr: 2 })).toBe("different");
});

test("local PR summary binds the checkout and unique merge base and never writes gate outputs", () => {
  const cwd = mkdtempSync(join(tmpdir(), "scope-"));
  try {
    gitProject(cwd);
    const git = (...args: string[]) => {
      const result = hubGitSync(["-C", cwd, "-c", "user.name=fixture", "-c", "user.email=fixture@localhost", ...args], { encoding: "utf8" });
      if (result.status !== 0) throw Error(String(result.stderr));
      return result.stdout.trim();
    };
    const event = join(cwd, "event"), summary = join(cwd, "summary"), output = join(cwd, "output");
    const observe = (base: string, head: string) => {
      writeFileSync(event, JSON.stringify({ action: "opened", pull_request: { draft: true, base: { sha: base }, head: { sha: head } } }));
      writeFileSync(summary, "");
      writeFileSync(output, "gate");
      const child = spawnSync("node", [script], { cwd, encoding: "utf8", env: {
        PATH: process.env.PATH, GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: event, GITHUB_RUN_ID: "123",
        GITHUB_STEP_SUMMARY: summary, GITHUB_OUTPUT: output,
      } });
      expect(child.status).toBe(0);
      expect(child.stderr + child.stdout).toBe("");
      expect(readFileSync(output, "utf8")).toBe("gate");
      const text = readFileSync(summary, "utf8");
      expect(text).not.toContain(plan);
      expect(text).not.toContain(head);
      return text;
    };
    const initial = git("rev-parse", "HEAD");
    mkdirSync(join(cwd, "docs/plans"), { recursive: true });
    writeFileSync(join(cwd, plan), "fixture");
    git("add", plan);
    git("-c", "commit.gpgsign=false", "commit", "-qm", "plan");
    const doc = git("rev-parse", "HEAD"), tree = git("rev-parse", "HEAD^{tree}");
    const commit = (...parents: string[]) => git("commit-tree", tree, ...parents.flatMap(p => ["-p", p]), "-m", "fixture");
    const other = commit(initial);
    // A direct two-dot diff would miss this change between identical trees.
    expect(JSON.parse(observe(other, doc))).toMatchObject({ docs: "candidate", phase: "unknown", stage: "draft", run: 123 });
    expect(observe(initial, other)).toContain('"docs":"unknown"');
    expect(observe("-h", doc)).toContain('"docs":"unknown"');
    expect(JSON.parse(observe(base, doc))).toMatchObject({ docs: "unknown", stage: "draft" });
    const left = commit(doc, other), right = commit(other, doc);
    git("checkout", "--detach", "-q", left);
    expect(observe(right, left)).toContain('"docs":"unknown"');
    const offline = (tree: string, commit = doc, conclusion = "success") => {
      const identity = { base: initial, seedBase: initial, head: commit, tree };
      writeFileSync(event, JSON.stringify({ draft: { ...phase(true), ...identity }, ready: { ...phase(false), ...identity, conclusion } }));
      const child = spawnSync("node", [script, "--replay", event], { cwd, encoding: "utf8", env: { PATH: process.env.PATH } });
      expect(child.status).toBe(0);
      return JSON.parse(child.stdout);
    };
    expect(offline(tree)).toMatchObject({ docs: "candidate", phase: "candidate", overlap: "yes" });
    expect(offline(head)).toMatchObject({ docs: "unknown", phase: "unknown", overlap: "unknown" });
    git("tag", "--no-sign", "-a", "annotated", "-m", "fixture", doc);
    expect(offline(tree, git("rev-parse", "refs/tags/annotated"))).toMatchObject({ docs: "unknown", phase: "unknown", overlap: "unknown" });
    expect(offline(tree, base, "cancelled")).toMatchObject({ docs: "unknown", phase: "cancelled", overlap: "unknown" });
    writeFileSync(event, "{");
    const broken = spawnSync("node", [script], { cwd, encoding: "utf8", env: {
      PATH: process.env.PATH, GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: event, GITHUB_STEP_SUMMARY: cwd, GITHUB_OUTPUT: output,
    } });
    expect(broken.status).toBe(0);
    expect(broken.stdout.trim()).toBe("CI scope summary unavailable. Could not append the summary. Check the runner's step-summary file permissions.");
    expect(broken.stdout).not.toContain(cwd);
    expect(broken.stderr).toBe("");
    expect(readFileSync(output, "utf8")).toBe("gate");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 20_000);

// Hub task 1838 (follow-up of #2624): one case per guard that no earlier test pinned. Each was proved by removing the guard and watching its case fail.
function scratch(body: (ctx: { cwd: string; git: (...args: string[]) => string; observe: (base: string, head: string, dir?: string) => { files: number; docs: string } }) => void) {
  const cwd = mkdtempSync(join(tmpdir(), "scope-guard-"));
  try {
    gitProject(cwd);
    const git = (...args: string[]) => {
      const result = hubGitSync(["-C", cwd, "-c", "user.name=fixture", "-c", "user.email=fixture@localhost", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" });
      if (result.status !== 0) throw Error(String(result.stderr));
      return result.stdout.trim();
    };
    const observe = (base: string, head: string, dir = cwd) => {
      const event = join(cwd, ".event"), summary = join(cwd, ".summary");
      writeFileSync(event, JSON.stringify({ action: "opened", pull_request: { draft: true, base: { sha: base }, head: { sha: head } } }));
      writeFileSync(summary, "");
      const child = spawnSync("node", [script], { cwd: dir, encoding: "utf8", env: { PATH: process.env.PATH, GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: event, GITHUB_STEP_SUMMARY: summary } });
      expect(child.status).toBe(0);
      return JSON.parse(readFileSync(summary, "utf8"));
    };
    body({ cwd, git, observe });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

test("a move into the audited document is read without rename detection: both sides, never a candidate", () => scratch(({ cwd, git, observe }) => {
  mkdirSync(join(cwd, "docs/plans"), { recursive: true });
  writeFileSync(join(cwd, "docs/plans/other.md"), Array.from({ length: 40 }, (_, i) => "line " + i).join("\n") + "\n");
  git("add", "docs/plans/other.md");
  git("commit", "-qm", "other");
  const before = git("rev-parse", "HEAD");
  git("mv", "docs/plans/other.md", plan);
  git("commit", "-qm", "move");
  // With rename detection git prints one three-field record and the document reads unknown (0 files); without it the deletion and the addition are both seen.
  expect(observe(before, git("rev-parse", "HEAD"))).toMatchObject({ files: 2, docs: "unsafe-change" });
}), 20_000);

test("a shallow checkout never gives a candidate even when both commits are present", () => scratch(({ cwd, git, observe }) => {
  const initial = git("rev-parse", "HEAD");
  mkdirSync(join(cwd, "docs/plans"), { recursive: true });
  writeFileSync(join(cwd, plan), "fixture");
  git("add", plan);
  git("commit", "-qm", "plan");
  const doc = git("rev-parse", "HEAD"), shallowRoot = mkdtempSync(join(tmpdir(), "scope-shallow-")), shallow = join(shallowRoot, "clone");
  try {
    git("clone", "-q", "--depth", "2", pathToFileURL(cwd).href, shallow);
    expect(hubGitSync(["-C", shallow, "rev-parse", "--is-shallow-repository"], { encoding: "utf8" }).stdout.trim()).toBe("true");
    expect(observe(initial, doc)).toMatchObject({ files: 1, docs: "candidate" });
    expect(observe(initial, doc, shallow)).toMatchObject({ files: 0, docs: "unknown" });
  } finally {
    rmSync(shallowRoot, { recursive: true, force: true });
  }
}), 20_000);

test("a history with two merge bases is refused although either base alone gives a candidate", () => scratch(({ cwd, git, observe }) => {
  const initial = git("rev-parse", "HEAD"), emptyTree = git("rev-parse", initial + "^{tree}");
  mkdirSync(join(cwd, "docs/plans"), { recursive: true });
  writeFileSync(join(cwd, plan), "one");
  git("add", plan);
  git("commit", "-qm", "plan");
  const doc = git("rev-parse", "HEAD"), docTree = git("rev-parse", "HEAD^{tree}");
  const other = git("commit-tree", emptyTree, "-p", initial, "-m", "other");
  writeFileSync(join(cwd, plan), "two");
  git("add", plan);
  const changed = git("write-tree");
  // Criss-cross: each merge has both commits as parents, so doc and other are both best common ancestors.
  const head = git("commit-tree", changed, "-p", doc, "-p", other, "-m", "head"), base = git("commit-tree", docTree, "-p", other, "-p", doc, "-m", "base");
  expect(git("merge-base", "--all", base, head).split("\n").sort()).toEqual([doc, other].sort());
  git("checkout", "--detach", "-q", head);
  expect(observe(base, head)).toMatchObject({ files: 0, docs: "unknown" });
}), 20_000);

test("a record set over the size limit is unknown even when every record is valid and mapped", () => {
  const retained = ["package", "docs", "guards"], paths = Array.from({ length: 4000 }, (_, i) => `docs/plans/${String(i).padStart(4, "0")}-${"x".repeat(250)}.md`);
  const consumers = new Map(paths.map(path => [path, retained]));
  const entries = paths.map(modify).join("");
  expect(entries.length).toBeGreaterThan(1024 * 1024);
  expect(classifyDiff(paths.slice(0, 10).map(modify).join(""), consumers)).toEqual({ files: 10, docs: "candidate" });
  expect(classifyDiff(entries, consumers)).toEqual({ files: 0, docs: "unknown" });
});

test("a run whose attempt is above the latest attempt is unknown, not unresolved or a candidate", () => {
  const draft = phase(true), ready = phase(false);
  // Every job row sits at attempt 2 and the run says latest 1: only the attempt <= latestAttempt rule rejects it, the first-attempt rule is satisfied.
  const odd = { ...ready, attempt: 2, latestAttempt: 1, jobs: ready.jobs.map(job => ({ ...job, attempt: 2 })) };
  expect(comparePhases(draft, odd)).toBe("unknown");
  expect(comparePhases(draft, { ...odd, conclusion: "failure" })).toBe("unknown");
  expect(comparePhases({ ...draft, attempt: 2, latestAttempt: 1, jobs: draft.jobs.map(job => ({ ...job, attempt: 2 })) }, ready)).toBe("unknown");
});
