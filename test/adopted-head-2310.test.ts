import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import { loadRouting } from "../src/hub/routing.ts";
import { sdlcConfig, type SdlcStatus } from "../src/hub/sdlc.ts";
import { approvalBinding } from "../src/hub/task-approval.ts";
import { Tasks } from "../src/hub/tasks.ts";

test("#2310 adoption settles at the observed head despite an earlier local run and review", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "adopted-observation-"));
  const board = new Board(join(cwd, "board.db")), bus = new Bus({ batchMs: 0 });
  const head = "a".repeat(40), historical = "b".repeat(40), commit = "d".repeat(40);
  const empty = { nodes: [], pageInfo: { hasNextPage: false } };
  const contexts = { ...empty, nodes: [{ name: "gate", __typename: "CheckRun", conclusion: "SUCCESS", status: "COMPLETED" }] };
  const pullRequest = { headRefOid: head, state: "MERGED", reviewDecision: "APPROVED", isDraft: false, mergeCommit: { oid: commit },
    commits: { nodes: [{ commit: { oid: head, statusCheckRollup: { contexts } } }] }, reviewRequests: empty, reviewThreads: empty };
  try {
    const tasks = new Tasks({ board, bus, cwd, project: "fixture", repository: "owner/repo", routing: () => loadRouting(cwd), notify() {},
      sdlc: { config: () => sdlcConfig({ mode: "enforce", required_checks: ["gate"] }),
        gh: async () => ({ code: 0, stdout: JSON.stringify({ data: { repository: { pullRequest } } }) }) } });
    const { id } = board.propose("user", { class: "implement", title: "adopt outside merge", refs: { commit: head } });
    board.update(id, "user", "accepted", { state: "in_progress", sdlc: { repo: "owner/repo", pr: 7, stage: "build",
      head: historical, reviewedHead: historical, localHead: historical, localResult: "passed" } });
    await tasks.adoptMerge("user", id, 7);
    const row = board.get(id)!;
    expect(row.sdlc).toMatchObject({ head, localHead: historical, reviewedHead: historical, mergeReadback: { state: "merged", head } });
    expect(approvalBinding(row)).toBeUndefined();
    const status = await tasks.lifecycleStatus(id, false);
    expect(status.ready).toBe(false);
    expect(status.display).toEqual({ stage: "merged", next: "none", blockers: [], mergeCommit: commit.slice(0, 12) });
    expect(tasks.publicView(row).lifecycle).toMatchObject({ display: status.display });

    // A reviewer approval still requires the local head to match. An inconsistent readback never settles either path.
    const approved = { at: Date.now(), by: "user", event: "approved", reviewedHead: head };
    for (const invalid of [
      { ...row, history: [...row.history, approved], sdlc: { ...row.sdlc!, reviewedHead: head } },
      { ...row, sdlc: { ...row.sdlc!, mergeReadback: { ...row.sdlc!.mergeReadback!, head: historical } } },
      { ...row, sdlc: { ...row.sdlc!, mergeReadback: { ...row.sdlc!.mergeReadback!, pr: 8 } } },
    ]) expect((tasks.publicView(invalid).lifecycle as SdlcStatus).display?.stage).not.toBe("merged");
  } finally {
    bus.closeJournal();
    board.close();
    rmSync(cwd, { recursive: true, force: true });
  }
});
