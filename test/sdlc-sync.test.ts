import { expect, test } from "bun:test";
import { planSdlcSync } from "../src/hub/sdlc-sync.ts";

type SyncTask = Parameters<typeof planSdlcSync>[0]["tasks"][number];

const H = (c: string) => c.repeat(40);
const open = [
  { number: 11, headRefName: "feat/a", headRefOid: H("b"), isDraft: true, url: "u" },
  { number: 12, headRefName: "feat/dup", headRefOid: H("c"), isDraft: true, url: "u" },
  { number: 13, headRefName: "feat/dup", headRefOid: H("d"), isDraft: true, url: "u" },
  { number: 14, headRefName: "feat/r", headRefOid: H("e"), isDraft: false, url: "u" },
];
let calls = 0;
const gh = (async (args: string[]) => {
  calls++;
  if (args[0] === "api") return { code: 0, stdout: JSON.stringify({ data: { repository: { pullRequests: { nodes: open } } } }) };
  if (args[0] === "pr") return { code: 0, stdout: JSON.stringify([{ number: 20, headRefOid: H("f") }]) };
  return { code: 1, stdout: "" };
}) as never;
const task = (over: Partial<SyncTask> & { id: number }): SyncTask => ({ state: "in_progress", title: "t", pii: false, branches: [], historyLength: 3, ...over });
const plan = (tasks: SyncTask[], over: Record<string, unknown> = {}) => planSdlcSync({ repository: "o/r", authority: "person", gh, tasks, ...over });

test("title issue link is made for one unqualified #N, despite a cross-repo mention elsewhere, and several stay ambiguous", async () => {
  const qualified = await plan([task({ id: 5, title: "feat: #1856 T3 and o/x#9 and hub #-1" })]);
  expect(qualified.operations.map(op => (op as { issue?: number }).issue)).toEqual([1856]);
  const result = await plan([task({ id: 1, title: "feat(sdlc): #1856 T3", refsRepo: "o/r" }), task({ id: 2, title: "fix #5 and #6" }), task({ id: 3, title: "x #7", sdlc: { issue: 7 } }), task({ id: 4, title: "y #8", refsRepo: "other/repo" })]);
  expect(result.operations.filter(op => op.kind === "link")).toEqual([{ kind: "link", task: 1, repo: "o/r", issue: 1856, reason: expect.any(String) }]);
  expect(result.ambiguous.map(row => row.task)).toEqual([2]);
});

test("an unambiguous branch match binds the PR and head; a recorded older head moves for in_progress only", async () => {
  const result = await plan([
    task({ id: 1, branches: ["feat/a"] }),
    task({ id: 2, sdlc: { pr: 14, localHead: H("1") } }),
    task({ id: 3, state: "in_review", sdlc: { pr: 14, localHead: H("1"), reviewedHead: H("1") } }),
  ]);
  const binds = result.operations.filter(op => op.kind === "bind");
  expect(binds.map(op => [op.task, (op as { pr: number }).pr])).toEqual([[1, 11], [2, 14]]);
  expect(result.headMoved).toEqual([{ task: 3, pr: 14, head: H("e"), recorded: H("1") }]);
  expect(result.operations.some(op => op.task === 3)).toBe(false);
});

test("two open PRs on one branch, or two tasks on one PR, are ambiguous and never bound", async () => {
  const result = await plan([task({ id: 1, branches: ["feat/dup"] }), task({ id: 2, branches: ["feat/a"] }), task({ id: 3, branches: ["feat/a"] })]);
  expect(result.operations.filter(op => op.kind === "bind")).toEqual([]);
  expect(result.ambiguous.map(row => row.task)).toEqual([1, 2, 3]);
});

test("a merged PR at the recorded head is planned for adoption; a different head is not", async () => {
  const result = await plan([task({ id: 1, state: "in_review", sdlc: { pr: 20, localHead: H("f"), reviewedHead: H("f") } }), task({ id: 2, state: "in_review", sdlc: { pr: 20, localHead: H("9") } })]);
  expect(result.operations.filter(op => op.kind === "adopt").map(op => op.task)).toEqual([1]);
});

test("the fingerprint is deterministic, 64-hex, and changes with the board, the origin and the authority", async () => {
  const tasks = [task({ id: 1, title: "x #1" })];
  const first = await plan(tasks), again = await plan(tasks);
  expect(first.fingerprint).toMatch(/^[a-f0-9]{64}$/);
  expect(again.fingerprint).toBe(first.fingerprint);
  expect((await plan([task({ id: 1, title: "x #1", historyLength: 4 })])).fingerprint).not.toBe(first.fingerprint);
  expect((await plan(tasks, { repository: "o/other" })).fingerprint).not.toBe(first.fingerprint);
  expect((await plan(tasks, { authority: "conductor:claude" })).fingerprint).not.toBe(first.fingerprint);
});

test("private tasks are counted only and a failed read plans nothing from it", async () => {
  const result = await plan([task({ id: 1, pii: true, title: "SECRET #3", branches: ["feat/a"] }), task({ id: 2, title: "ok #4" })]);
  expect(result.withheld).toBe(1);
  expect(JSON.stringify(result)).not.toContain("SECRET");
  const failing = await plan([task({ id: 2, branches: ["feat/a"] })], { gh: (async () => ({ code: 1, stdout: "" })) as never });
  expect(failing.unavailable).toContain("open pull requests");
  expect(failing.operations).toEqual([]);
  calls = 0; await plan([task({ id: 9, state: "approved" as never, title: "none" })], { repository: undefined });
  expect(calls).toBe(0);
});
