import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import { loadRouting } from "../src/hub/routing.ts";
import { sdlcConfig, type SdlcStatus } from "../src/hub/sdlc.ts";
import { Tasks } from "../src/hub/tasks.ts";

test("#2310 external merge after reviewerless completion uses only the completed head", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "reviewerless-merge-"));
  const board = new Board(join(cwd, "board.db")), bus = new Bus({ batchMs: 0 });
  const head = "a".repeat(40), commit = "c".repeat(40), other = "b".repeat(40);
  const repo = "owner/repo", pr = 7;
  const config = sdlcConfig({ mode: "advise", auto_merge: "off" });
  let merged = false;
  try {
    const tasks = new Tasks({ board, bus, cwd, project: "fixture", repository: repo,
      routing: () => loadRouting(cwd), notify() {}, sdlc: { config: () => config, gh: async args => {
        const view = { headRefOid: head, state: merged ? "MERGED" : "OPEN", reviewDecision: "APPROVED",
          reviewRequests: [], files: [], changedFiles: 0, statusCheckRollup: [], ...(merged ? { mergeCommit: { oid: commit } } : {}) };
        if (args[0] === "pr") return { code: 0, stdout: JSON.stringify(view) };
        if (args.some(arg => arg.includes("reviewThreads"))) return { code: 0, stdout: JSON.stringify({
          data: { repository: { pullRequest: { headRefOid: head, reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } } } } } }) };
        return { code: 1, stdout: "" };
      } } });
    const { id } = board.propose("user", { class: "implement", title: "direct completion" });
    board.update(id, "user", "accepted", { owner: "codex", reviewer: null, state: "in_progress", sdlc: { repo, pr, head, stage: "build" } });
    const done = await tasks.done("codex", id, "completed", { commit: head });
    expect(done.state).toBe("approved");
    expect(done.history.findLast(h => h.event === "done")?.requestHead).toBe(head);
    expect(done.sdlc?.reviewedHead).toBeUndefined();
    expect((await tasks.lifecycleStatus(id, false)).display?.stage).not.toBe("merged");
    merged = true;
    expect(await tasks.captureExternalMerge(id)).toBe("merged");
    const row = board.get(id)!;
    expect(row.sdlc?.mergeReadback).toMatchObject({ repo, pr, head, state: "merged", mergeCommit: commit });
    const status = await tasks.lifecycleStatus(id, false);
    expect(status.display).toEqual({ stage: "merged", next: "none", blockers: [], mergeCommit: commit.slice(0, 12) });
    expect(tasks.publicView(row).lifecycle).toMatchObject({ display: status.display });
    expect(status.blockers).toContain("current PR evidence unknown");
    for (const invalid of [
      { ...row, refs: { commit: other } },
      { ...row, history: row.history.map(h => h.event === "done" ? { ...h, requestHead: other } : h) },
      { ...row, history: row.history.filter(h => h.event !== "done") },
      { ...row, reviewer: "user" },
      { ...row, sdlc: { ...row.sdlc!, mergeReadback: { ...row.sdlc!.mergeReadback!, head: other } } },
    ]) expect((tasks.publicView(invalid).lifecycle as SdlcStatus).display?.stage).not.toBe("merged");
  } finally {
    bus.closeJournal();
    board.close();
    rmSync(cwd, { recursive: true, force: true });
  }
});

for (const field of ["head", "localHead"] as const) {
  test(`#2310 reviewerless legacy done uses sdlc.${field} for the observed merge and display`, async () => {
    const cwd = mkdtempSync(join(tmpdir(), "legacy-completion-"));
    const board = new Board(join(cwd, "board.db")), bus = new Bus({ batchMs: 0 });
    const repo = "owner/repo", head = "e".repeat(40), other = "f".repeat(40);
    try {
      const tasks = new Tasks({ cwd, board, bus, project: "legacy", repository: repo,
        routing: () => loadRouting(cwd), notify() {}, sdlc: { config: () => sdlcConfig({ mode: "advise", auto_merge: "off" }),
          gh: async args => args[0] === "pr" ? { code: 0, stdout: JSON.stringify({
            headRefOid: head, state: "MERGED", reviewDecision: "APPROVED", mergeCommit: { oid: other },
            reviewRequests: [], files: [], changedFiles: 0, statusCheckRollup: [],
          }) } : { code: 1, stdout: "" } } });
      const { id } = board.propose("user", { class: "implement", title: "legacy direct completion" });
      board.update(id, "user", "accepted", { owner: "codex", state: "in_progress", reviewer: null });
      const done = board.update(id, "codex", "done", { state: "approved", sdlc: { repo, pr: 8, stage: "merge", [field]: head } });
      expect(done.history.at(-1)?.requestHead).toBeUndefined();
      expect(done.refs.commit).toBeUndefined();
      expect(await tasks.captureExternalMerge(id)).toBe("merged");
      const row = board.get(id)!;
      expect(row.sdlc?.mergeReadback?.head).toBe(head);
      const status = await tasks.lifecycleStatus(id, false);
      expect(status.display).toEqual({ stage: "merged", next: "none", blockers: [], mergeCommit: other.slice(0, 12) });
      expect(tasks.publicView(row).lifecycle).toMatchObject({ display: status.display });
      expect(status.blockers).toContain("current PR evidence unknown");
      for (const invalid of [
        { ...row, sdlc: { ...row.sdlc!, [field]: undefined } },
        { ...row, sdlc: { ...row.sdlc!, [field === "head" ? "localHead" : "head"]: other } },
        { ...row, reviewer: "user" },
        { ...row, history: row.history.filter(h => h.event !== "done") },
        { ...row, history: row.history.map(h => h.event === "done" ? { ...h, requestHead: other } : h) },
      ]) expect((tasks.publicView(invalid).lifecycle as SdlcStatus).display?.stage).not.toBe("merged");
    } finally {
      bus.closeJournal();
      board.close();
      rmSync(cwd, { recursive: true, force: true });
    }
  });
}
