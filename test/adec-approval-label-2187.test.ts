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

// #2187: every approval path posts the settled class once, not only a reviewer's verdict.
const HEAD = "a".repeat(40), NEXT = "b".repeat(40);
const endpoint = "http://127.0.0.1:8740/v1/systemone";
const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

function rig(mode: "shadow" | "enforce", named: string, answer: Promise<unknown> = Promise.resolve()) {
  const root = mkdtempSync(join(tmpdir(), "ahub-2187-")), board = new Board(join(root, "hub.db")), bus = new Bus({ batchMs: 0 });
  const labels: unknown[] = [], verdicts: unknown[] = [];
  let asked = 0, merged = true;
  const adec = new TriageAdec({ mode: () => mode, endpoint: () => endpoint, log: () => {}, fetch: (async (url, init) => {
    if (url !== endpoint) { labels.push(JSON.parse(String(init?.body))); return Response.json({ ok: true }); }
    asked++;
    await answer;
    return Response.json({ answers: { decision: { choice: named } }, adec: { id: "dec-1" } });
  }) as typeof fetch });
  const tasks = new Tasks({ board, bus, cwd: root, project: "fixture", repository: "owner/repo", routing: () => loadRouting(root), notify: () => {}, capable: () => true,
    triage: { classify: async () => "summarize", onCampus: async () => true, adec },
    taskModelSettled: (task, outcome) => { verdicts.push({ task, ...outcome }); },
    sdlc: { config: () => sdlcConfig({ mode: "advise", required_checks: ["gate"] }), gh: async () => ({ code: 0, stdout: JSON.stringify({ data: { repository: { pullRequest: {
      headRefOid: HEAD, state: merged ? "MERGED" : "OPEN", reviewDecision: null, isDraft: false, mergeCommit: { oid: NEXT },
      commits: { nodes: [{ commit: { oid: HEAD, statusCheckRollup: { contexts: { nodes: [{ name: "gate", status: "COMPLETED", conclusion: "SUCCESS" }], pageInfo: { hasNextPage: false } } } } }] },
      reviewRequests: { nodes: [], pageInfo: { hasNextPage: false } }, reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } },
    } } } }) }) } });
  cleanups.push(() => { tasks.stopCiWatchers(); tasks.stopQueuePressureRechecks(); bus.closeJournal(); board.close(); rmSync(root, { recursive: true, force: true }); });
  /** An in-progress task adec was asked about. */
  const asking = async (over: Record<string, unknown> = {}) => {
    const task = await tasks.propose(USER, { title: "summarize the log" });
    board.update(task.id, USER, "accepted", { state: "in_progress", owner: "codex", ...over });
    await eventually(() => asked === 1);
    await Bun.sleep(0);
    return task.id;
  };
  return { board, tasks, labels, verdicts, asking, merged: (value: boolean) => { merged = value; } };
}
const settled = () => Bun.sleep(20);
async function eventually(done: () => boolean) { for (let i = 0; i < 500 && !done(); i++) await Bun.sleep(1); expect(done()).toBe(true); }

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
