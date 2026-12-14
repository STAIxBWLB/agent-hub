import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TriageAdec } from "../src/hub/adec-triage.ts";
import { Board } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import { USER } from "../src/hub/envelope.ts";
import { loadRouting } from "../src/hub/routing.ts";
import { sdlcConfig } from "../src/hub/sdlc.ts";
import { Tasks } from "../src/hub/tasks.ts";
import { until5000MsAt10Ms as eventually } from "./helpers/until.ts";

// #2187: every approval path posts the settled class once, not only a reviewer's verdict.
const HEAD = "a".repeat(40), NEXT = "b".repeat(40);
const endpoint = "http://127.0.0.1:8740/v1/systemone";
const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

function rig(mode: "off" | "shadow" | "enforce", named: string | null, answer: Promise<unknown> = Promise.resolve(), label: "saved" | "lost" | "refused" = "saved") {
  const root = mkdtempSync(join(tmpdir(), "ahub-2187-")), board = new Board(join(root, "hub.db")), bus = new Bus({ batchMs: 0 });
  const logs: string[] = [], labels: unknown[] = [], verdicts: unknown[] = [];
  let asked = 0, merged = true;
  const adec = new TriageAdec({ mode: () => mode, endpoint: () => endpoint, log: line => logs.push(line), fetch: (async (url, init) => {
    if (url !== endpoint) {
      labels.push(JSON.parse(String(init?.body)));
      if (label === "lost") throw new DOMException("the reply never came", "TimeoutError");
      return Response.json({ ok: label === "saved" }, { status: label === "refused" ? 400 : 200 });
    }
    const id = `dec-${++asked}`;
    await answer;
    return Response.json({ answers: { decision: { choice: named } }, adec: { id, abstain: named === null } });
  }) as typeof fetch });
  const tasks = new Tasks({ board, bus, cwd: root, project: "fixture", repository: "owner/repo", routing: () => loadRouting(root), notify: () => {}, capable: () => true,
    triage: { classify: async title => title === "unclear" ? undefined : "summarize", onCampus: async () => true, adec },
    taskModelSettled: (task, outcome) => { verdicts.push({ task, ...outcome }); },
    sdlc: { config: () => sdlcConfig({ mode: "advise", required_checks: ["gate"] }), gh: async () => ({ code: 0, stdout: JSON.stringify({ data: { repository: { pullRequest: {
      headRefOid: HEAD, state: merged ? "MERGED" : "OPEN", reviewDecision: null, isDraft: false, mergeCommit: { oid: NEXT },
      commits: { nodes: [{ commit: { oid: HEAD, statusCheckRollup: { contexts: { nodes: [{ name: "gate", status: "COMPLETED", conclusion: "SUCCESS" }], pageInfo: { hasNextPage: false } } } } }] },
      reviewRequests: { nodes: [], pageInfo: { hasNextPage: false } }, reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } },
    } } } }) }) } });
  cleanups.push(() => { tasks.stopCiWatchers(); tasks.stopQueuePressureRechecks(); bus.closeJournal(); board.close(); rmSync(root, { recursive: true, force: true }); });
  /** An in-progress task adec was asked about. */
  const asking = async (over: Record<string, unknown> = {}) => {
    const before = asked, task = await tasks.propose(USER, { title: "summarize the log" });
    board.update(task.id, USER, "accepted", { state: "in_progress", owner: "codex", ...over });
    await eventually(() => asked === before + 1);
    await Bun.sleep(0);
    return task.id;
  };
  return { board, tasks, adec, logs, labels, verdicts, asking, merged: (value: boolean) => { merged = value; }, turn: (value: typeof mode) => { mode = value; } };
}
const settled = () => Bun.sleep(20);

test("a task approved without a reviewer posts its final class once", async () => {
  const f = rig("shadow", "plan"), id = await f.asking();
  expect((await f.tasks.done("codex", id, "done")).state).toBe("approved");
  await settled();
  expect(f.labels).toEqual([{ id: "dec-1", label: "summarize" }]);
  expect(f.verdicts).toEqual([{ task: id, accepted: true, rejections: 0 }]);
});

test("a direct approval before adec answers still labels the late decision", async () => {
  const reply = Promise.withResolvers<void>();
  const f = rig("shadow", "plan", reply.promise), id = await f.asking();
  await f.tasks.done("codex", id, "done");
  expect(f.labels).toEqual([]);
  reply.resolve();
  await eventually(() => f.labels.length === 1);
  expect(f.labels).toEqual([{ id: "dec-1", label: "summarize" }]);
});

test("an adopted merge posts its final class once and reports no verdict", async () => {
  const f = rig("shadow", "plan"), id = await f.asking({ refs: { commit: HEAD }, sdlc: { repo: "owner/repo", pr: 7, stage: "build" } });
  expect((await f.tasks.adoptMerge(USER, id, 7)).state).toBe("approved");
  await settled();
  expect(f.labels).toEqual([{ id: "dec-1", label: "summarize" }]);
  expect(f.verdicts).toEqual([]);
});

test("under enforce no path posts the class adec named, a re-approval included", async () => {
  const direct = rig("enforce", "summarize"), a = await direct.asking();
  expect((await direct.tasks.done("codex", a, "done")).state).toBe("approved");
  const adopted = rig("enforce", "summarize"), b = await adopted.asking({ refs: { commit: HEAD }, sdlc: { repo: "owner/repo", pr: 7, stage: "build" } });
  await adopted.tasks.adoptMerge(USER, b, 7);
  const again = rig("enforce", "summarize"), c = await again.asking();
  await again.tasks.done("codex", c, "done", { commit: HEAD });
  again.merged(false);
  expect((await again.tasks.done("codex", c, "revised", { commit: NEXT })).state).toBe("in_review");
  expect((await again.tasks.review(USER, c, "approved")).state).toBe("approved");
  await settled();
  expect([direct.labels, adopted.labels, again.labels]).toEqual([[], [], []]);
});

test("a re-filed approval does not post a second label", async () => {
  const f = rig("shadow", "plan"), id = await f.asking();
  await f.tasks.done("codex", id, "done", { commit: HEAD });
  await settled();
  f.merged(false);
  expect((await f.tasks.done("codex", id, "revised", { commit: NEXT })).state).toBe("in_review");
  expect((await f.tasks.review(USER, id, "approved")).state).toBe("approved");
  await settled();
  expect(f.labels).toEqual([{ id: "dec-1", label: "summarize" }]);
});

test("a lost label reply is not posted again on a re-approval", async () => {
  const f = rig("shadow", "plan", undefined, "lost"), id = await f.asking();
  await f.tasks.done("codex", id, "done", { commit: HEAD });
  await settled();
  f.merged(false);
  await f.tasks.done("codex", id, "revised", { commit: NEXT });
  expect((await f.tasks.review(USER, id, "approved")).state).toBe("approved");
  await settled();
  expect(f.labels).toEqual([{ id: "dec-1", label: "summarize" }]);
  expect(f.logs).toEqual([expect.stringContaining("not confirmed: TimeoutError")]);
});

test("a refused label is logged as refused and not posted again on a re-approval", async () => {
  const f = rig("shadow", "plan", undefined, "refused"), id = await f.asking();
  await f.tasks.done("codex", id, "done", { commit: HEAD });
  await settled();
  f.merged(false);
  await f.tasks.done("codex", id, "revised", { commit: NEXT });
  expect((await f.tasks.review(USER, id, "approved")).state).toBe("approved");
  await settled();
  expect(f.labels).toEqual([{ id: "dec-1", label: "summarize" }]);
  expect(f.logs).toEqual([expect.stringMatching(/refused: HTTP 400; .*ADEC_HOME/)]);
});

test("a reviewer's first approval before adec answers labels the late decision once", async () => {
  const reply = Promise.withResolvers<void>();
  const f = rig("shadow", "plan", reply.promise), id = await f.asking();
  f.board.update(id, "codex", "filed", { state: "in_review", reviewer: USER });
  expect((await f.tasks.review(USER, id, "approved")).state).toBe("approved");
  expect(f.labels).toEqual([]);
  reply.resolve();
  await eventually(() => f.labels.length === 1);
  await settled();
  expect(f.labels).toEqual([{ id: "dec-1", label: "summarize" }]);
});

test("under enforce two reviewer approvals never post the class adec named", async () => {
  const f = rig("enforce", "plan"), id = await f.asking({ refs: { commit: HEAD } });
  f.merged(false);
  f.board.update(id, "codex", "filed", { state: "in_review", reviewer: USER });
  expect((await f.tasks.review(USER, id, "approved")).state).toBe("approved");
  expect((await f.tasks.done("codex", id, "revised", { commit: NEXT })).state).toBe("in_review");
  expect((await f.tasks.review(USER, id, "approved")).state).toBe("approved");
  await settled();
  expect(f.labels).toEqual([]);
});

test("a task with the same text never labels another task's enforce decision", async () => {
  const f = rig("enforce", null), asked = await f.asking();
  const twin = await f.tasks.propose(USER, { title: "summarize the log", class: "test" });
  f.board.update(twin.id, USER, "accepted", { state: "in_progress", owner: "codex" });
  expect((await f.tasks.done("codex", twin.id, "done")).state).toBe("approved");
  await settled();
  expect(f.labels).toEqual([]);
  await f.tasks.done("codex", asked, "done");
  await settled();
  expect(f.labels).toEqual([{ id: "dec-1", label: "summarize" }]);
});

test("refused proposals never push out a waiting task's enforce decision", async () => {
  const f = rig("enforce", null), id = await f.asking();
  // Each is asked about, abstained on and then refused for want of a class.
  for (let i = 0; i < 256; i++) await expect(f.tasks.propose(USER, { title: "unclear" })).rejects.toThrow("class is required");
  await f.tasks.done("codex", id, "done");
  await settled();
  expect(f.labels).toEqual([{ id: "dec-1", label: "summarize" }]);
});

test("a waiting decision is kept however many other tasks wait", async () => {
  const f = rig("shadow", "plan"), id = await f.asking();
  for (let other = id + 1; other <= id + 300; other++) await f.adec.ask({ title: "another task", detail: "", current: "summarize", pii: false }, other);
  await f.tasks.done("codex", id, "done");
  await settled();
  expect(f.labels).toEqual([{ id: "dec-1", label: "summarize" }]);
});

test("a cancelled task's decision is dropped, also when adec answers after the cancellation", async () => {
  for (const mode of ["shadow", "enforce"] as const) {
    const f = rig(mode, null), id = await f.asking();
    await f.tasks.cancel(id, USER, { reason: "not needed" });
    await f.adec.settled("", "", "summarize", id);
    expect(f.labels).toEqual([]);
  }
  const reply = Promise.withResolvers<void>();
  const late = rig("shadow", "plan", reply.promise), id = await late.asking();
  await late.tasks.cancel(id, USER, { reason: "not needed" });
  reply.resolve();
  await settled();
  await late.adec.settled("", "", "summarize", id);
  expect(late.labels).toEqual([]);
});

test("an approval while adec is off drops the decision without a label", async () => {
  const f = rig("shadow", "plan"), id = await f.asking();
  f.turn("off");
  await f.tasks.done("codex", id, "done");
  f.turn("shadow");
  await f.adec.settled("", "", "summarize", id);
  expect(f.labels).toEqual([]);

  const reply = Promise.withResolvers<void>();
  const late = rig("shadow", "plan", reply.promise), waiting = await late.asking();
  late.turn("off");
  await late.tasks.done("codex", waiting, "done");
  late.turn("shadow");
  reply.resolve();
  await settled();
  expect(late.labels).toEqual([]);
});

test("a cancellation after an approval does not take the late label back", async () => {
  const reply = Promise.withResolvers<void>();
  const f = rig("shadow", "plan", reply.promise), id = await f.asking({ reviewer: "claude" });
  await f.tasks.done("codex", id, "done", { commit: HEAD });
  expect((await f.tasks.review("claude", id, "approved")).state).toBe("approved");
  f.merged(false);
  await f.tasks.done("codex", id, "revised", { commit: NEXT });
  await f.tasks.cancel(id, USER, { reason: "not needed" });
  reply.resolve();
  await eventually(() => f.labels.length === 1);
  await settled();
  expect(f.labels).toEqual([{ id: "dec-1", label: "summarize" }]);
  expect(f.board.get(id)?.state).toBe("cancelled");
});
