import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import { USER, HUB } from "../src/hub/envelope.ts";
import { loadRouting } from "../src/hub/routing.ts";
import { sdlcConfig, type SdlcGh, type SdlcStatus } from "../src/hub/sdlc.ts";
import { approvalBinding } from "../src/hub/task-approval.ts";
import { Tasks } from "../src/hub/tasks.ts";

const HEAD = "a".repeat(40), OTHER = "b".repeat(40);
const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "ahub-adopt-merge-")), board = new Board(join(root, "hub.db")), bus = new Bus({ batchMs: 0, rostered: () => true });
  const working = new Set(["codex", "kimi"]);
  const calls: string[][] = [], notices: string[] = [], roles: Record<string, "conductor"[]> = { claude: ["conductor"] };
  const config = sdlcConfig({ mode: "enforce", required_checks: ["gate"], auto_merge: "on" });
  const world = { number: 7 as number | undefined, head: HEAD, state: "MERGED", mergeCommit: OTHER, checks: [{ name: "gate", status: "COMPLETED", conclusion: "SUCCESS" }] as Record<string, unknown>[], review: "APPROVED" as string | null, requests: [] as unknown[] | undefined, threads: [] as { isResolved: boolean }[] | undefined, threadsComplete: true, requestsComplete: true, checksComplete: true, commitHead: undefined as string | undefined, prCommits: undefined as string[] | undefined, prCommitsComplete: true, errors: undefined as unknown[] | undefined };
  const gh: SdlcGh = async args => {
    calls.push(args);
    expect(args[0] === "api" && args[1] === "graphql").toBe(true);
    expect(args.some(arg => arg.includes("mutation"))).toBe(false);
    return { code: 0, stdout: JSON.stringify({ errors: world.errors, data: { repository: { pullRequest: {
      number: world.number, headRefOid: world.head, state: world.state, reviewDecision: world.review, isDraft: false, mergeCommit: { oid: world.mergeCommit },
      ...(world.prCommits ? { costCommits: { nodes: world.prCommits.map(oid => ({ commit: { oid } })), pageInfo: { hasNextPage: !world.prCommitsComplete } } } : {}),
      commits: { nodes: [{ commit: { oid: world.commitHead ?? world.head, statusCheckRollup: { contexts: { nodes: world.checks, pageInfo: { hasNextPage: !world.checksComplete } } } } }] },
      reviewRequests: { nodes: world.requests, pageInfo: { hasNextPage: !world.requestsComplete } },
      reviewThreads: { nodes: world.threads, pageInfo: { hasNextPage: !world.threadsComplete } },
    } } } }) };
  };
  const tasks = new Tasks({ board, bus, roles, cwd: root, project: "fixture", repository: "owner/repo", routing: () => loadRouting(root), notify: line => notices.push(line),
    turnFree: () => false, capable: () => true, idle: peer => !working.has(peer),
    sdlc: { config: () => config, gh } });
  const task = board.propose(USER, { title: "PRIVATE_TITLE", class: "implement" });
  board.update(task.id, USER, "accepted", { state: "in_progress", owner: "codex", reviewer: "kimi", refs: { commit: HEAD }, sdlc: { repo: "owner/repo", pr: 7, stage: "build" } });
  cleanups.push(() => { bus.closeJournal(); board.close(); rmSync(root, { recursive: true, force: true }); });
  return { board, tasks, calls, world, notices, id: task.id };
}

async function refused(f: ReturnType<typeof fixture>, reason: string, by = USER, pr: unknown = 7) {
  const before = f.board.get(f.id)!;
  await expect(f.tasks.adoptMerge(by, f.id, pr)).rejects.toThrow(reason);
  expect(f.board.get(f.id)).toEqual(before);
  expect(f.notices).toHaveLength(0);
}

test.each(["head", "localHead", "reviewedHead"] as const)("#2343: adoption binds the linked PR's squash-merged head recorded as %s", async field => {
  const f = fixture(), squash = "c".repeat(40);
  f.board.update(f.id, "codex", "done", { state: "in_review" });
  if (field === "head") {
    // The host's observed head is written internally and has no peer receipt field.
    const task = f.board.get(f.id)!;
    f.board.update(f.id, HUB, "lifecycle observation", { sdlc: { ...task.sdlc!, head: OTHER } });
  } else {
    await f.tasks.recordSdlc(field === "reviewedHead" ? "kimi" : "codex", f.id, { [field]: OTHER });
  }
  f.world.head = OTHER; f.world.mergeCommit = squash;
  const before = f.board.get(f.id)!;
  await f.tasks.adoptMerge(USER, f.id, 7);
  const row = f.board.get(f.id)!;
  expect(row.state).toBe("approved");
  expect(row.refs.commit).toBe(HEAD);
  expect(row.sdlc).toMatchObject({ head: OTHER, mergeReadback: { state: "merged", head: OTHER, adoptedFromHead: HEAD, mergeCommit: squash } });
  expect((await f.tasks.lifecycleStatus(f.id, false)).display).toEqual({ stage: "merged", next: "none", blockers: [], mergeCommit: squash.slice(0, 12) });
  const refiled = { ...row, refs: { ...row.refs, commit: OTHER } };
  expect((f.tasks.publicView(refiled).lifecycle as SdlcStatus).display?.stage).not.toBe("merged");
  expect(row.history.slice(0, -1)).toEqual(before.history);
  expect(approvalBinding(row)).toBeUndefined();
  expect(f.calls).toHaveLength(1);
});

test("#2343: a merged head without a matching task record still refuses", async () => {
  const f = fixture();
  await f.tasks.recordSdlc("codex", f.id, { localHead: "d".repeat(40), localResult: "passed" });
  f.world.head = OTHER;
  await refused(f, "last recorded full head");
});

test("#2343: a complete linked PR commit page proves the recorded head is an ancestor", async () => {
  const f = fixture();
  f.world.head = OTHER; f.world.prCommits = [HEAD, OTHER];
  await f.tasks.adoptMerge(USER, f.id, 7);
  expect(f.board.get(f.id)?.sdlc?.mergeReadback?.head).toBe(OTHER);
  expect(f.calls).toHaveLength(1);
});

test("#2343: incomplete, malformed and inconsistent PR commit pages cannot prove ancestry", async () => {
  for (const [commits, complete] of [
    [[HEAD, OTHER], false], [[HEAD, "bad", OTHER], true], [[HEAD], true],
  ] as const) {
    const f = fixture();
    f.world.head = OTHER; f.world.prCommits = [...commits]; f.world.prCommitsComplete = complete;
    await refused(f, "does not establish the same work");
  }
});

test("#2343: a replacement head needs an existing PR link and matching snapshot identity", async () => {
  const unlinked = fixture();
  unlinked.board.update(unlinked.id, USER, "unlinked PR", { sdlc: { repo: "owner/repo", stage: "build", localHead: OTHER } });
  unlinked.world.head = OTHER;
  await refused(unlinked, "last recorded full head");
  for (const [number, reason] of [[8, "PR evidence unavailable"], [undefined, "does not establish the same work"]] as const) {
    const f = fixture();
    await f.tasks.recordSdlc("codex", f.id, { localHead: OTHER });
    f.world.number = number; f.world.head = OTHER;
    await refused(f, reason);
  }
});

test("#2343: checks, review coverage, and Important findings are still gated at the replacement head", async () => {
  for (const mutate of [
    (f: ReturnType<typeof fixture>) => { f.world.commitHead = HEAD; },
    (f: ReturnType<typeof fixture>) => { f.world.checks = [{ name: "gate", status: "IN_PROGRESS" }]; },
    (f: ReturnType<typeof fixture>) => { f.world.threadsComplete = false; },
  ]) {
    const f = fixture();
    await f.tasks.recordSdlc("codex", f.id, { localHead: OTHER, localResult: "passed" });
    f.world.head = OTHER;
    mutate(f);
    await refused(f, "retry");
  }
  const f = fixture();
  await f.tasks.recordSdlc("codex", f.id, { localHead: OTHER });
  f.board.update(f.id, USER, "done", { state: "in_review" });
  f.board.update(f.id, USER, "changes_requested", { state: "changes_requested" }, undefined, {
    reviewFindings: { head: OTHER, items: [{ id: "safety", pass: "bugs", severity: "important", disposition: "open", rationale: "blocking" }] },
  });
  f.world.head = OTHER;
  await refused(f, "open Important finding");
});
