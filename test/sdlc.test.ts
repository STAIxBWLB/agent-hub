import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { realPath } from "../src/hub/project.ts";
import { entryHold } from "../src/hub/build-entry.ts";
import { Board } from "../src/hub/board.ts";
import { appendPacketEvent, buildPacket, gateReport, packetSettings, readLedger, recordReview } from "@staix/agent-review/core";
import { reviewGit, reviewScratch } from "./helpers/review-fixture.ts";
import { Bus } from "../src/hub/bus.ts";
import { buildReviewBrief, recordHubReviewFromBrief } from "../src/hub/review-brief.ts";
import { Tasks } from "../src/hub/tasks.ts";
import { USER } from "../src/hub/envelope.ts";
import { loadRouting } from "../src/hub/routing.ts";
import { parsePrEvidence, readSdlcPr, readSdlcPrHead, sdlcGh, sdlcConfig, sdlcReceipt, sdlcStatus, specState, planningIssueReceipt, type SdlcReceipt, touchingPrs, type SdlcGh, type SdlcMode } from "../src/hub/sdlc.ts";

const A = "a".repeat(40), B = "b".repeat(40), cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });
const config = (mode: SdlcMode) => sdlcConfig({ mode, required_checks: ["gate"] });
const raw = (head = A, conclusion = "SUCCESS") => ({ headRefOid: head, state: "OPEN", reviewDecision: "APPROVED", reviewRequests: [], statusCheckRollup: [{ name: "gate", conclusion }], files: [{ path: "src/file.ts", changeType: "MODIFIED" }], changedFiles: 1, unresolvedThreads: 0 });

test("SDLC defaults off and rejects unknown keys, stages, duplicate checks and unsafe artifact identities (#257)", () => {
  expect(sdlcConfig(undefined).mode).toBe("off");
  for (const value of [{ mode: "auto" }, { unknown: true }, { stages: ["release", "spec"] }, { required_checks: ["x", "x"] }, { required_checks: ["x\nspoof"] }]) expect(() => sdlcConfig(value)).toThrow();
  for (const value of [{ repo: "--repo=x" }, { pr: "1" }, { issue: 0 }, { head: A }, { reviewedHead: "abc" }, { localResult: "green" }]) expect(() => sdlcReceipt(value)).toThrow();
  const receipt = sdlcReceipt({ repo: "owner/repo", pr: 1, issue: 2, reviewedHead: A, localHead: A, localResult: "passed" });
  expect(sdlcReceipt({ pr: 3 }, receipt).reviewedHead).toBeUndefined();
  expect(sdlcReceipt({ pr: 3 }, receipt).localHead).toBeUndefined();
});

test("only exact-head successful required checks and a complete clean review are ready (#257)", () => {
  const receipt = sdlcReceipt({ repo: "owner/repo", pr: 1, issue: 2, reviewedHead: A, localHead: A, localResult: "passed" });
  expect(sdlcStatus(config("enforce"), receipt, parsePrEvidence(raw())).ready).toBe(true);
  for (const conclusion of ["NEUTRAL", "SKIPPED", "FAILURE", "TIMED_OUT", "CANCELLED", ""]) expect(sdlcStatus(config("enforce"), receipt, parsePrEvidence(raw(A, conclusion))).ready).toBe(false);
  expect(sdlcStatus(config("enforce"), receipt, parsePrEvidence(raw(B))).blockers).toContain("current head has not been reviewed");
  expect(sdlcStatus(config("enforce"), receipt).ready).toBe(false);
  expect(sdlcStatus(sdlcConfig({ mode: "enforce" }), receipt, parsePrEvidence(raw())).blockers).toContain("required check set unknown");
  for (const unresolvedThreads of [null, 1]) expect(sdlcStatus(config("enforce"), receipt, parsePrEvidence({ ...raw(), unresolvedThreads })).ready).toBe(false);
});

test("fake gh readback never fetches remote bodies; head races and incomplete review pages stay unknown (#257)", async () => {
  const calls: string[][] = [], receipt = sdlcReceipt({ repo: "owner/repo", pr: 1 });
  let threadHead = A, more = false;
  const gh: SdlcGh = async args => {
    calls.push(args);
    return { code: 0, stdout: JSON.stringify(args[0] === "pr" ? raw() : { data: { repository: { pullRequest: { headRefOid: threadHead, reviewThreads: { nodes: [{ isResolved: true }], pageInfo: { hasNextPage: more } } } } } }) };
  };
  expect((await readSdlcPr(receipt, gh))?.unresolved).toBe(0);
  expect(calls[0]).toContain("--repo"); expect(calls[0]?.join(" ")).not.toContain("body"); expect(calls[1]?.join(" ")).not.toContain("comments");
  more = true; expect((await readSdlcPr(receipt, gh))?.unresolved).toBeNull();
  threadHead = B; expect(await readSdlcPr(receipt, gh)).toBeUndefined();
  expect(await readSdlcPr(receipt, async () => ({ code: 1, stdout: "credential marker" }))).toBeUndefined();
});

function rig(mode: SdlcMode, pii = false, delayMs = 0) {
  const dir = mkdtempSync(join(tmpdir(), "ahub-sdlc-")), board = new Board(join(dir, "hub.db")), bus = new Bus({ batchMs: 0 }), notices: string[] = [];
  cleanups.push(() => { board.close(); rmSync(dir, { recursive: true, force: true }); });
  let head = A, conclusion = "SUCCESS", calls = 0;
  const gh: SdlcGh = async args => {
    calls++; if (delayMs) await Bun.sleep(delayMs);
    const issueArg = args.find(arg => arg.startsWith("issue="));
    return { code: 0, stdout: JSON.stringify(args[0] === "pr" ? raw(head, conclusion) : { data: { repository: {
      pullRequest: { headRefOid: head, reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } } },
      ...(issueArg ? { issue: { number: Number(issueArg.split("=")[1]), labels: { nodes: [], pageInfo: { hasNextPage: false } } } } : {}),
    } } }) };
  };
  const tasks = new Tasks({ board, bus, cwd: dir, project: "test", repository: "owner/repo", routing: () => loadRouting(dir), notify: message => notices.push(message), sdlc: { config: () => config(mode), gh } });
  const proposed = board.propose(USER, { title: pii ? "patient 900101-1234567 marker" : "work", class: "implement", plan: { paths: ["src/file.ts"] }, ...(pii ? { signals: ["pii"] } : {}) });
  board.update(proposed.id, USER, "accepted", { owner: "codex", reviewer: USER, state: "in_progress" });
  tasks.recordLifecycle(USER, proposed.id, { repo: "owner/repo", issue: 2, pr: 1, localHead: A, localResult: "passed", stage: "implement" });
  return { dir, board, tasks, id: proposed.id, notices, calls: () => calls, head: (value: string) => { head = value; }, check: (value: string) => { conclusion = value; } };
}

test("enforce refuses stale review and failed CI before approval, then persists the exact reviewed head (#257)", async () => {
  const r = rig("enforce");
  await r.tasks.done("codex", r.id, "done and checked");
  r.check("FAILURE");
  await expect(r.tasks.review(USER, r.id, "approved", undefined, undefined, A)).rejects.toThrow("required check");
  expect(r.board.get(r.id)?.state).toBe("in_review");
  r.check("SUCCESS"); r.head(B);
  await expect(r.tasks.review(USER, r.id, "approved", undefined, undefined, A)).rejects.toThrow("current head");
  r.tasks.recordLifecycle("codex", r.id, { localHead: B, localResult: "passed" });
  const approved = await r.tasks.review(USER, r.id, "approved", undefined, undefined, B);
  expect(approved.state).toBe("approved"); expect(approved.sdlc?.reviewedHead).toBe(B);
  r.head(A); expect((await r.tasks.lifecycleStatus(r.id)).ready).toBe(false);
});

test("off makes no gh calls and advise never blocks a failed external gate (#257)", async () => {
  for (const mode of ["off", "advise"] as const) {
    const r = rig(mode); r.check("FAILURE");
    await r.tasks.done("codex", r.id, "done");
    expect((await r.tasks.review(USER, r.id, "approved")).state).toBe("approved");
    if (mode === "off") expect(r.calls()).toBe(0);
    else expect(r.notices.join(" ")).toContain("SDLC approval advice");
  }
});

test("lifecycle evidence cannot be recorded by an unrelated peer or leaked from a PII task (#257)", async () => {
  const r = rig("enforce", true);
  expect(() => r.tasks.recordLifecycle("other", r.id, { pr: 3 })).toThrow("owner, reviewer or console");
  expect(() => r.tasks.recordLifecycle("codex", r.id, { reviewedHead: A })).toThrow("only its reviewer");
  expect((await r.tasks.lifecycleStatus(r.id)).ready).toBe(false); expect(r.calls()).toBe(0);
  const view = r.tasks.publicView(r.board.get(r.id)!);
  // #481 S0: recorded as implement, stored under its playbook id.
  expect(view.sdlc).toEqual({ stage: "build" }); expect(JSON.stringify(view)).not.toContain("owner/repo"); expect(JSON.stringify(view)).not.toContain("900101");
});

test("merge conflict projection uses exact paths and does not choose a landing action (#257)", () => {
  expect(touchingPrs([{ pr: 1, paths: ["src/a.ts"] }, { pr: 2, paths: ["src/a.ts", "src/b.ts"] }, { pr: 3, paths: ["src/a.tsx"] }])).toEqual([{ before: 1, after: 2, paths: ["src/a.ts"] }]);
});


test("pending or unavailable GitHub review requests never satisfy the review gate (#257)", async () => {
  const receipt = sdlcReceipt({ repo: "owner/repo", pr: 1, issue: 2, reviewedHead: A, localHead: A, localResult: "passed" });
  for (const reviewRequests of [undefined, null, [{ login: "reviewer" }]]) {
    expect(sdlcStatus(config("enforce"), receipt, parsePrEvidence({ ...raw(), reviewRequests })).blockers).toContain("review requests pending or unknown");
  }
});

test("advise: overlapping dones record one done after a single readback and one advice notice (#382)", async () => {
  const single = rig("advise"); single.tasks.recordLifecycle("codex", single.id, { localHead: A, localResult: "failed" });
  const before = single.calls();
  await single.tasks.done("codex", single.id, "done");
  expect(single.calls() - before).toBe(2); // one PR readback: the view and the review threads
  expect(single.notices.filter(n => n.includes("SDLC review advice")).length).toBe(1);
  for (const reviewed of [true, false]) {
    const r = rig("advise", false, 20);
    if (!reviewed) r.board.update(r.id, USER, "reviewer cleared", { reviewer: null });
    const results = await Promise.allSettled([r.tasks.done("codex", r.id, "first"), r.tasks.done("codex", r.id, "second")]);
    expect(results.filter(x => x.status === "fulfilled").length).toBe(1);
    expect(r.board.get(r.id)!.history.filter(h => h.event === "done").length).toBe(1);
  }
});

const edit = { lastEditedAt: null, updatedAt: "2026-12-21T00:00:00Z" };

test("#2411 the owner can record a case-only repo change after acceptance and enter build", () => {
  const { tasks, id } = rig("enforce");
  tasks.recordLifecycle(USER, id, { stage: "plan" });
  const accepted = tasks.acceptSpec(USER, id, { repo: "owner/repo", issue: 2, edit });
  const recorded = tasks.recordLifecycle("codex", id, { repo: "OWNER/Repo", pr: 1, localHead: A, stage: "build" });
  expect(recorded.sdlc?.repo).toBe("owner/repo");
  expect(recorded.sdlc?.acceptance).toEqual(accepted.sdlc!.acceptance);
  expect(specState(recorded.sdlc, edit)).toBe("current");
  expect(entryHold(recorded, false)).toBeUndefined();
  for (const repo of ["other/repo", "owner/other"]) {
    expect(() => tasks.recordLifecycle("codex", id, { repo })).toThrow("only the person may relink");
    expect(sdlcReceipt({ repo }, recorded.sdlc).acceptance).toBeUndefined();
  }
});

test("#2411 mixed-case stored acceptance and all same-artifact evidence survive case changes", () => {
  const repo = "Owner/Repo";
  const receipt: SdlcReceipt = {
    stage: "build", repo, issue: 2, pr: 1, head: A, reviewedHead: A, localHead: A, localResult: "passed", observed: 1,
    acceptance: { repo: "owner/repo", issue: 2, ...edit, acceptedAt: 1 },
    merge: { repo, pr: 1, head: A, at: 1, state: "merged", exit: 0, cleanup: "deleted", ownerNotice: "sent" },
    mergeReadback: { repo, pr: 1, head: A, at: 1, state: "merged" },
    redFirst: { red: { source: "local", head: B, check: "test", result: "failed" }, green: { source: "local", head: A, check: "test", result: "passed" } },
  };
  expect(specState(receipt, edit)).toBe("current");
  expect(entryHold({ id: 1, sdlc: receipt }, false)).toBeUndefined();
  expect(sdlcReceipt({ repo: "OWNER/REPO" }, receipt)).toEqual(receipt);
  const cleared = planningIssueReceipt({ repo: "OWNER/REPO", issue: null }, receipt, config("enforce"));
  expect(cleared.repo).toBe(repo);
  expect(cleared.acceptance).toBeUndefined();
  expect(cleared.merge).toEqual(receipt.merge);
  expect(specState({ ...receipt, repo: "other/repo" }, edit)).toBe("missing");
  expect(entryHold({ id: 1, sdlc: { ...receipt, issue: 3 } }, false)?.code).toBe("spec-unaccepted");
});

test("the owner relinks a PR after a reviewed head was recorded; only the reviewer records a head (#382)", async () => {
  const r = rig("advise");
  await r.tasks.done("codex", r.id, "done");
  r.tasks.recordLifecycle(USER, r.id, { reviewedHead: A });
  expect(r.board.get(r.id)?.sdlc?.reviewedHead).toBe(A);
  expect(() => r.tasks.recordLifecycle("codex", r.id, { pr: 2 })).not.toThrow();
  expect(r.board.get(r.id)?.sdlc?.pr).toBe(2); expect(r.board.get(r.id)?.sdlc?.reviewedHead).toBeUndefined();
  expect(() => r.tasks.recordLifecycle("codex", r.id, { reviewedHead: B })).toThrow();
  const carried = rig("advise");
  carried.tasks.recordLifecycle(USER, carried.id, { reviewedHead: A });
  expect(() => carried.tasks.recordLifecycle("codex", carried.id, { pr: 2, reviewedHead: A })).toThrow("reviewer");
  expect(carried.board.get(carried.id)?.sdlc?.pr).toBe(1);
});


test("#449 SDLC gh refuses project PATH shims and external symlinks into the project before execution", async () => {
  const project = mkdtempSync(join(tmpdir(), "ahub-sdlc-shim-")), outside = mkdtempSync(join(tmpdir(), "ahub-sdlc-link-"));
  cleanups.push(() => { rmSync(project, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); });
  const marker = join(project, "executed"), binary = join(project, "gh"), path = process.env.PATH;
  writeFileSync(binary, `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(marker)}, 'executed'); process.stdout.write('untrusted');`); chmodSync(binary, 0o755);
  symlinkSync(binary, join(outside, "gh"));
  try {
    for (const entry of [project, outside]) {
      process.env.PATH = `${entry}:${path ?? ""}`;
      expect(await sdlcGh(["pr", "view", "1", "--repo", "owner/repo"], 1000, project)).toEqual({ code: 1, stdout: "" });
      expect(existsSync(marker)).toBe(false);
    }
  } finally { if (path === undefined) delete process.env.PATH; else process.env.PATH = path; }
});

test("#449 SDLC gh preserves trusted host argv, cwd and stdout while ignoring stderr", async () => {
  const project = mkdtempSync(join(tmpdir(), "ahub-sdlc-project-")), host = mkdtempSync(join(tmpdir(), "ahub-sdlc-host-"));
  cleanups.push(() => { rmSync(project, { recursive: true, force: true }); rmSync(host, { recursive: true, force: true }); });
  const record = join(host, "record.json"), binary = join(host, "gh"), path = process.env.PATH;
  writeFileSync(binary, `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(record)},JSON.stringify({argv:process.argv.slice(2),cwd:process.cwd()})); process.stdout.write('trusted result'); process.stderr.write('private diagnostic');`); chmodSync(binary, 0o755);
  const argv = ["pr", "view", "1", "--repo", "owner/repo", "--json", "headRefOid"];
  try {
    process.env.PATH = `${host}:${path ?? ""}`;
    expect(await sdlcGh(argv, 1000, project)).toEqual({ code: 0, stdout: "trusted result" });
    expect(JSON.parse(readFileSync(record, "utf8"))).toEqual({ argv, cwd: realPath(project) });
  } finally { if (path === undefined) delete process.env.PATH; else process.env.PATH = path; }
});

test("#449 SDLC gh missing executable remains a neutral unavailable readback", async () => {
  const project = mkdtempSync(join(tmpdir(), "ahub-sdlc-missing-")), path = process.env.PATH;
  cleanups.push(() => rmSync(project, { recursive: true, force: true }));
  try {
    process.env.PATH = project;
    expect(await sdlcGh(["pr", "view", "1"], 1000, project)).toEqual({ code: 1, stdout: "" });
  } finally { if (path === undefined) delete process.env.PATH; else process.env.PATH = path; }
});

test("S3 max_nits validates a bounded integer while omitted config keeps exact default shape", () => {
  expect(sdlcConfig(undefined)).toEqual({ mode: "off", requiredChecks: [], stages: ["spec", "plan", "implement", "review", "verify", "merge", "release"] });
  expect(sdlcConfig({ mode: "off" })).not.toHaveProperty("maxNits");
  expect(sdlcConfig({ max_nits: 0 }).maxNits).toBe(0);
  expect(sdlcConfig({ max_nits: 64 }).maxNits).toBe(64);
  for (const max_nits of [-1, 65, 1.5, true, "5", null, Number.NaN]) expect(() => sdlcConfig({ max_nits })).toThrow("max_nits");
});

test("S3 lifecycle findings carry Important across live heads and block only enforce", () => {
  const receipt = sdlcReceipt({ repo: "owner/repo", issue: 1, pr: 1, stage: "review", reviewedHead: A, localHead: A, localResult: "passed" });
  const sets = [{ head: A, items: [{ id: "private:identity", pass: "security" as const, severity: "important" as const, disposition: "open" as const, path: "PRIVATE_PATH", rationale: "PRIVATE_RATIONALE" }] }];
  for (const mode of ["off", "advise", "enforce"] as const) {
    const status = sdlcStatus(config(mode), receipt, parsePrEvidence(raw()), undefined, undefined, sets);
    expect(status.findings).toEqual({ important: 1, nit: 0, openImportant: 1, openNit: 0, fixed: 0, falsePositive: 0, accepted: 0 });
    expect(status.blockers.some(blocker => blocker.includes("open important review findings"))).toBe(mode === "enforce");
    expect(JSON.stringify(status)).not.toContain("PRIVATE_");
    expect(JSON.stringify(status)).not.toContain("private:identity");
  }
  expect(sdlcStatus(config("enforce"), receipt, parsePrEvidence(raw(B)), undefined, undefined, sets).findings?.openImportant).toBe(1);
  expect(sdlcStatus(config("enforce"), receipt, undefined, undefined, undefined, sets).findings?.openImportant).toBe(1);
  const fixed = [...sets, { head: A, items: [{ ...sets[0]!.items[0]!, disposition: "fixed" as const }] }];
  expect(sdlcStatus(config("enforce"), receipt, parsePrEvidence(raw()), undefined, undefined, fixed).blockers.some(blocker => blocker.includes("open important review findings"))).toBe(false);
});

for (const changeType of ["RENAMED", "COPIED"]) test(`#197 R1 ${changeType} metadata cannot certify a complete source-path inventory`, () => {
  const parsed = parsePrEvidence({ ...raw(), files: [{ path: "src/destination.ts", changeType }] });
  // Changed-files counts cover destinations, but metadata does not reveal the old/source path.
  expect(parsed.paths).toEqual(["src/destination.ts"]);
  expect(parsed.pathsComplete).toBe(true);
  expect(parsed.typesComplete).toBe(false);
});

test("#197 R1 PR file completeness consumes changeType from actual gh view file metadata", async () => {
  const receipt = sdlcReceipt({ repo: "owner/repo", pr: 1 });
  for (const changeType of ["MODIFIED", "ADDED", "DELETED", "CHANGED", "RENAMED", "COPIED", undefined, "UNRECOGNIZED", "modified"]) {
    const calls: string[][] = [];
    const gh: SdlcGh = async args => {
      calls.push(args);
      return { code: 0, stdout: JSON.stringify(args[0] === "pr"
        ? { ...raw(), files: [{ path: "src/view-path.ts", ...(changeType === undefined ? {} : { changeType }) }] }
        : { data: { repository: { pullRequest: { headRefOid: A,
          reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } },
        } } } }) };
    };
    const parsed = await readSdlcPr(receipt, gh);
    expect(parsed?.paths).toEqual(["src/view-path.ts"]);
    expect(parsed?.pathsComplete).toBe(true);
    expect(parsed?.typesComplete).toBe(["MODIFIED", "ADDED", "DELETED", "CHANGED"].includes(changeType ?? ""));
    expect(calls).toHaveLength(2);
    expect(calls[0]?.join(" ")).toContain("files");
    expect(calls.flat().join(" ")).not.toMatch(/\bbody\b|\bpatch\b/);
  }
});

test("#197 R1 typed view file metadata remains bound to the existing thread head fence", async () => {
  const receipt = sdlcReceipt({ repo: "owner/repo", pr: 1 });
  const gh: SdlcGh = async args => ({ code: 0, stdout: JSON.stringify(args[0] === "pr"
    ? { ...raw(), files: [{ path: "src/file.ts", changeType: "MODIFIED" }] }
    : { data: { repository: { pullRequest: { headRefOid: B, reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } } } } } }) });
  expect(await readSdlcPr(receipt, gh)).toBeUndefined();
});


test("PR head-only read is bounded and independent of CI and file inventory", async () => {
  const receipt = sdlcReceipt({ repo: "owner/repo", pr: 7 });
  const calls: string[][] = [];
  const gh: SdlcGh = async (args, timeout, _cwd, cap) => {
    calls.push(args);
    expect(timeout).toBeGreaterThan(0); expect(timeout).toBeLessThanOrEqual(20_000);
    expect(cap).toBeGreaterThan(0); expect(cap).toBeLessThanOrEqual(16 * 1024);
    return { code: 0, stdout: JSON.stringify({ headRefOid: B }) };
  };
  expect(await readSdlcPrHead(receipt, gh)).toBe(B);
  expect(calls).toEqual([["pr", "view", "7", "--repo", "owner/repo", "--json", "headRefOid"]]);
});

test("PR head-only read treats invalid, unavailable and oversized replies as unknown", async () => {
  const receipt = sdlcReceipt({ repo: "owner/repo", pr: 7 });
  for (const stdout of ["not JSON", "{}", JSON.stringify({ headRefOid: "short" }), JSON.stringify({ headRefOid: 1 }), " ".repeat(1024 * 1024) + JSON.stringify({ headRefOid: B })]) {
    expect(await readSdlcPrHead(receipt, async () => ({ code: 0, stdout }))).toBeUndefined();
  }
  expect(await readSdlcPrHead(receipt, async () => ({ code: 1, stdout: "" }))).toBeUndefined();
  expect(await readSdlcPrHead(receipt, async () => { throw new Error("fixture unavailable"); })).toBeUndefined();
  let calls = 0;
  const read: SdlcGh = async () => { calls++; return { code: 0, stdout: JSON.stringify({ headRefOid: B }) }; };
  expect(await readSdlcPrHead({ ...receipt, repo: "--bad/repo" }, read)).toBeUndefined();
  expect(await readSdlcPrHead({ ...receipt, pr: 0 }, read)).toBeUndefined();
  expect(calls).toBe(0);
});
test("#2260 github_review is a closed opt-in and not a receipt field", () => {
  for (const key of ["required", "arev"]) expect(sdlcConfig({ github_review: key })).toHaveProperty("githubReview", key);
  for (const key of ["", "AREV", "off", true, null, 1]) expect(() => sdlcConfig({ github_review: key })).toThrow("github_review");
  expect(() => sdlcReceipt({ github_review: "arev" })).toThrow();
});

async function approvalFixture(ledger = false, mode: "enforce" | "off" = "enforce") {
  const notices: string[] = [];
  const scratch = reviewScratch(cleanups), saved = process.env.AGENTHUB_HOME;
  cleanups.push(() => { if (saved === undefined) delete process.env.AGENTHUB_HOME; else process.env.AGENTHUB_HOME = saved; });
  process.env.AGENTHUB_HOME = scratch("ahub-sdlc-ledger-");
  const dir = scratch("ahub-sdlc-owner-"), git = reviewGit(dir, "throw");
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", "https://github.com/owner/repo.git");
  writeFileSync(join(dir, "REVIEW.md"), "# Review\nRules\n");
  git("add", "."); git("commit", "-qm", "base");
  git("update-ref", "refs/remotes/origin/main", "main");
  writeFileSync(join(dir, "shared.ts"), "export const shared = true;\n");
  git("add", "."); git("commit", "-qm", "shared with the alternate target");
  writeFileSync(join(dir, "code.ts"), "export const a = 2;\n");
  git("add", "."); git("commit", "-qm", "change");
  const head = git("rev-parse", "HEAD");
  const record = (pr: number, kind: "approved" | "changes_requested" | "skipped", base = "origin/main", baseRef?: string) => {
    const bundle = buildPacket(dir, { kind: "range", base, head, pr, baseRef });
    appendPacketEvent(dir, bundle, packetSettings(dir, bundle));
    const units = bundle.packet.units.map(u => u.path);
    expect(units).toContain("code.ts");
    recordReview(dir, {
      v: 1, packet: { id: bundle.packet.id, subject: { head, pr } },
      reviewer: { id: "kimi", modelFamily: "kimi", model: "fixture", started: "self", sameFamilyFallback: false, implementer: "codex" },
      coverage: kind === "skipped" ? { reviewed: [], skipped: units.map(path => ({ path, reason: "not read" })) } : { reviewed: units, skipped: [] },
      verdict: kind === "changes_requested" ? kind : "approved", call: { ok: true },
      findings: kind === "changes_requested" ? [{ id: "bugs:existing", term: "bugs", severity: "blocking", path: "code.ts", text: "Prior defect", disposition: "open", origin: "pre_existing" }] : [],
    }, { label: "arev run", implementer: "codex" });
    expect(gateReport(dir, { head, pr }).ok).toBe(kind !== "skipped");
  };
  const root = scratch("ahub-sdlc-host-"), board = new Board(join(root, "hub.db")), bus = new Bus({ batchMs: 0 });
  const state = {
    policy: undefined as string | undefined, decision: null as string | null | undefined, requests: [] as unknown[] | undefined,
    baseRefOid: git("rev-parse", "origin/main") as string | undefined, baseRefName: "main",
    thread: false, check: "SUCCESS", head, root: dir as string | undefined, graphDecision: undefined as string | null | undefined,
  };
  const gh: SdlcGh = async args => ({ code: 0, stdout: JSON.stringify(args[0] === "pr"
    ? { ...raw(state.head, state.check), baseRefOid: state.baseRefOid, baseRefName: state.baseRefName, reviewDecision: state.decision, reviewRequests: state.requests, isDraft: false }
    : { data: { repository: { pullRequest: { headRefOid: state.head, reviewDecision: state.graphDecision,
      reviewThreads: { nodes: state.thread ? [{ isResolved: false }] : [], pageInfo: { hasNextPage: false } } },
      issue: { number: 2, labels: { nodes: [], pageInfo: { hasNextPage: false } } } } } }) });
  const tasks = new Tasks({ board, bus, cwd: root, project: "fixture", repository: "owner/repo",
    executionRoot: peer => peer === "codex" ? state.root : undefined, routing: () => loadRouting(root), notify: line => notices.push(line),
    reviewLedger: ledger ? (_, input) => recordHubReviewFromBrief(dir, input, { privatePath: () => false, nameable: () => true }) : undefined,
    sdlc: { gh, config: () => sdlcConfig({ mode, required_checks: ["gate"], github_review: state.policy }) } });
  cleanups.push(() => { tasks.stopCiWatchers(); bus.closeJournal(); board.close(); });
  const { id } = board.propose(USER, { title: "work", class: "implement", plan: { paths: ["src/file.ts"] }, refs: { commit: head } });
  board.update(id, USER, "accepted", { owner: "codex", reviewer: USER, state: "in_progress" });
  tasks.recordLifecycle(USER, id, { repo: "owner/repo", issue: 2, pr: 1, localHead: head, localResult: "passed", stage: "implement" });
  await tasks.done("codex", id, "checked");
  return { state, head, dir, git, record, notices, tasks, approve: () => tasks.review(USER, id, "approved", undefined, undefined, head),
    refile: () => board.update(id, "codex", "done", { state: "in_review", reviewer: USER }, "checked again"),
    status: () => tasks.lifecycleStatus(id), task: () => board.get(id)! };
}

for (const decision of [null, "REVIEW_REQUIRED"]) test("#2260 exact-head approval is opt-in for " + decision, async () => {
  const f = await approvalFixture();
  f.state.decision = decision;
  f.record(1, "approved");
  for (const policy of [undefined, "required"]) {
    f.state.policy = policy;
    await expect(f.approve()).rejects.toThrow("non-author");
  }
  f.state.policy = "arev";
  expect((await f.approve()).state).toBe("approved");
  expect((await f.status()).ready).toBe(true);
});

for (const route of ["status", "approval"]) test(`#2394 ${route} rejects an old AREV diff after retargeting the same head`, async () => {
  const f = await approvalFixture();
  f.state.policy = "arev";
  f.record(1, "approved");
  f.state.baseRefOid = f.git("rev-parse", "HEAD^");
  if (route === "status") {
    expect((await f.status()).blockers.some(b => b.startsWith("GitHub review approval missing"))).toBe(true);
    expect((await f.status()).blockers.join(" ")).toContain("request a new AREV review of the current range");
  } else {
    await expect(f.approve()).rejects.toThrow("AREV");
    expect(f.task().state).toBe("in_review");
  }
});

test("#2394 missing or unfetched target blocks approval, a fetched advance with the same merge base preserves it", async () => {
  const f = await approvalFixture();
  f.state.policy = "arev";
  f.record(1, "approved");
  const blocked = async () => (await f.status()).blockers.some(b => b.startsWith("GitHub review approval missing"));
  for (const base of [undefined, "d".repeat(40)]) {
    f.state.baseRefOid = base;
    expect(await blocked()).toBe(true);
    expect((await f.status()).blockers.join(" ")).toContain("fetch the target branch");
    await expect(f.approve()).rejects.toThrow("AREV");
  }
  f.state.baseRefOid = f.git("commit-tree", "origin/main^{tree}", "-p", "origin/main", "-m", "advance");
  expect(await blocked()).toBe(false);
  expect((await f.approve()).state).toBe("approved");
});

test("#2391 status shows the AREV substitution before a hub verdict and keeps the unreviewed-head blocker", async () => {
  const f = await approvalFixture();
  f.state.policy = "arev";
  const missing = (blockers: readonly string[]) => blockers.some(blocker => blocker.startsWith("GitHub review approval missing"));
  expect(f.task().sdlc?.reviewedHead).not.toBe(f.head);
  expect(missing((await f.status()).blockers)).toBe(true);
  f.record(1, "approved");
  const status = await f.status();
  expect(missing(status.blockers)).toBe(false);
  expect(status.blockers).toContain("current head has not been reviewed");
  const recorded = f.state.head;
  f.state.head = "c".repeat(40);
  expect(missing((await f.status()).blockers)).toBe(true);
  f.state.head = recorded;
  f.state.policy = "required";
  expect(missing((await f.status()).blockers)).toBe(true);
});

test("#2260 real approval and a passing gate are both required in the same repository and PR", async () => {
  const f = await approvalFixture();
  f.state.policy = "arev";
  f.record(2, "approved");
  await expect(f.approve()).rejects.toThrow("AREV");
  f.record(1, "approved");
  f.state.root = undefined;
  await expect(f.approve()).rejects.toThrow("AREV");
  f.state.root = f.dir;
  f.git("remote", "set-url", "origin", "https://github.com/owner/other.git");
  await expect(f.approve()).rejects.toThrow("AREV");
  f.git("remote", "set-url", "origin", "https://github.com/owner/repo.git");
  f.record(1, "changes_requested");
  await expect(f.approve()).rejects.toThrow("AREV");
  expect(f.task().state).toBe("in_review");
});

test("#2260 skipped coverage refuses the AREV substitute but ordinary GitHub approval works", async () => {
  const f = await approvalFixture();
  f.state.policy = "arev";
  f.record(1, "skipped");
  await expect(f.approve()).rejects.toThrow("passing gate");
  f.state.decision = "APPROVED";
  expect((await f.approve()).state).toBe("approved");
});

test("#2260 both policies keep all independent blockers and refuse uncertain review evidence", async () => {
  const f = await approvalFixture();
  f.record(1, "approved");
  for (const policy of ["required", "arev"]) {
    f.state.policy = policy;
    f.state.decision = "CHANGES_REQUESTED";
    await expect(f.approve()).rejects.toThrow("CHANGES_REQUESTED");
    for (const decision of [undefined, "UNRECOGNIZED", ""]) {
      f.state.decision = decision;
      await expect(f.approve()).rejects.toThrow("GitHub review");
    }
    f.state.decision = null;
    f.state.graphDecision = "CHANGES_REQUESTED";
    await expect(f.approve()).rejects.toThrow("CHANGES_REQUESTED");
    f.state.graphDecision = undefined;
    for (const requests of [undefined, [{ login: "someone" }]]) {
      f.state.requests = requests;
      await expect(f.approve()).rejects.toThrow("review requests");
    }
    f.state.requests = [];
    f.state.thread = true;
    await expect(f.approve()).rejects.toThrow("review threads");
    f.state.thread = false;
    f.state.check = "FAILURE";
    await expect(f.approve()).rejects.toThrow("required check");
    f.state.check = "SUCCESS";
    f.state.head = B;
    await expect(f.approve()).rejects.toThrow("current head");
    f.state.head = f.head;
  }
  expect(f.task().state).toBe("in_review");
  // gh pr view can return an empty string. Only a matching explicit GraphQL null can confirm it.
  f.state.decision = "";
  f.state.graphDecision = null;
  expect((await f.approve()).state).toBe("approved");
});

test("#2461 lifecycle off keeps the default branch brief for a linked PR", async () => {
  const f = await approvalFixture(true, "off");
  const task = f.task();
  const brief = buildReviewBrief(f.dir, f.head, { privatePath: () => false, nameable: () => true },
    { pr: task.sdlc!.pr, target: f.tasks.reviewTarget(task) });
  expect(brief).toMatchObject({ head: f.head, mergeBase: f.git("rev-parse", "origin/main") });
});

test("#2461 lifecycle off records the linked verdict against the default branch", async () => {
  const f = await approvalFixture(true, "off");
  expect((await f.approve()).state).toBe("approved");
  const event = readLedger(f.dir).find(e => e.type === "record");
  expect(event?.type === "record" && event.record.packet.subject).toMatchObject({
    head: f.head, pr: 1, mergeBase: f.git("rev-parse", "origin/main"),
  });
});

test("#2461 a matching default commit cannot replace a missing PR branch name", async () => {
  const f = await approvalFixture(true);
  f.state.decision = "APPROVED";
  f.state.baseRefName = "";
  await f.status();
  const task = f.task();
  const brief = buildReviewBrief(f.dir, f.head, { privatePath: () => false, nameable: () => true },
    { pr: task.sdlc!.pr, target: f.tasks.reviewTarget(task) });
  expect((await f.approve()).state).toBe("approved");
  expect(readLedger(f.dir).some(event => event.type === "record")).toBe(false);
  expect(brief).toMatchObject({ unavailable: expect.stringContaining("PR target is unknown") });
  expect(f.notices.join(" ")).toContain("PR target is unknown");
});

test("#2478 a missing branch name skips once and leaves no frozen verdict to retry", async () => {
  const f = await approvalFixture(true);
  f.state.baseRefName = "";
  await f.status();
  const id = f.task().id;
  await f.tasks.review(USER, id, "changes_requested", "Check again", undefined, f.head);
  expect(readLedger(f.dir).some(event => event.type === "record")).toBe(false);
  f.refile();
  f.state.baseRefName = "main";
  f.state.decision = "APPROVED";
  expect((await f.approve()).state).toBe("approved");
  expect(readLedger(f.dir).filter(event => event.type === "record")).toHaveLength(1);
  expect(f.notices.filter(line => line.includes("PR target is unknown"))).toHaveLength(1);
  expect(f.notices.join(" ")).not.toContain("was not written");
  expect(f.tasks["ledgerPending"].has(id)).toBe(false);
});

test("#2461 a hub verdict preserves AREV approval for a stacked PR", async () => {
  const f = await approvalFixture(true);
  f.state.policy = "arev";
  f.state.baseRefOid = f.git("rev-parse", "HEAD^");
  f.state.baseRefName = "stack";
  f.git("update-ref", "refs/remotes/origin/stack", f.state.baseRefOid);
  f.record(1, "approved", f.state.baseRefOid, "stack");
  const missing = async () => (await f.status()).blockers.some(b => b.startsWith("GitHub review approval missing"));
  expect(await missing()).toBe(false);
  expect((await f.approve()).state).toBe("approved");
  expect(f.notices.join(" ")).not.toContain("was not written");
  expect(await missing()).toBe(false);
  expect(gateReport(f.dir, { head: f.head, pr: 1 }).ok).toBe(true);
});

for (const base of [undefined, "d".repeat(40)]) test("#2461 no default record for " + (base ? "unfetched" : "unknown") + " PR target", async () => {
  const f = await approvalFixture(true);
  f.state.decision = "APPROVED";
  f.state.baseRefOid = base;
  expect((await f.approve()).state).toBe("approved");
  expect(readLedger(f.dir).some(event => event.type === "record")).toBe(false);
  expect(f.notices.join(" ")).toContain(base ? "not in this checkout" : "PR target is unknown");
  f.state.decision = null;
  f.state.policy = "arev";
  f.state.baseRefOid = f.git("rev-parse", "origin/main");
  expect((await f.status()).blockers.join(" ")).toContain("GitHub review approval missing");
});

test("#2461 retarget recovery creates a new head even when rebase is a no-op", async () => {
  const f = await approvalFixture();
  f.state.policy = "arev";
  f.record(1, "approved");
  f.state.baseRefOid = f.git("rev-parse", "HEAD^");
  expect((await f.status()).blockers.join(" ")).toContain("push an additional commit");
});
