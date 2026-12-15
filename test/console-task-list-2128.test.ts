import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board, taskHasStarted, type TaskState } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import type { DaemonScope } from "../src/hub/control/scope.ts";
import { taskOpPart1 } from "../src/hub/control/task-ops.ts";
import { USER } from "../src/hub/envelope.ts";
import { loadRouting } from "../src/hub/routing.ts";
import { Tasks } from "../src/hub/tasks.ts";

test("unpaged console task lists match the original bare array byte for byte (#2128)", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "ahub-console-list-"));
  const board = new Board(join(cwd, "hub.db"));
  try {
    const tasks = new Tasks({ board, bus: new Bus({ batchMs: 0 }), cwd, project: "fixture", routing: () => loadRouting(cwd), notify() {} });
    const scope = { board, tasks } as unknown as DaemonScope;
    const list = (args: Record<string, unknown>) => taskOpPart1(scope, USER, "hub_task_list", args, false, false, undefined, false);
    expect(await list({})).toBe("[]");
    const release = board.newRelease("first", "fixture", 0);
    const backlog = board.propose(USER, { class: "implement", title: "backlog", backlog: true, draft: true });
    board.plan(backlog.id, USER, { release: release.id }, 0);
    const secret = "PRIVATE_LIST_MARKER";
    board.propose(USER, { class: "implement", signals: ["pii"], title: secret, detail: secret, refs: { paths: [secret] }, plan: { paths: [secret] } });
    const active = board.propose(USER, { class: "implement", title: '한글 "quote"', detail: "first\nsecond", planner: "claude", plannerReason: "named" });
    board.update(active.id, USER, "accepted", { state: "in_progress", owner: "codex" });
    for (let i = 0; i < 12; i++) board.update(active.id, "codex", "note", {}, "HISTORY_MARKER".repeat(128));
    board.propose(USER, { class: "implement", title: "blocked", deps: [active.id] });
    for (let i = 0; i < 205; i++) board.propose(USER, { class: "implement", title: "ready " + i });

    // Use the original full Board.list read and public projection as the byte oracle, including field order.
    const cases: { state?: TaskState; ready?: boolean; release?: string; columnMetadata?: boolean }[] = [
      {}, { columnMetadata: true }, { state: "backlog" }, { state: "approved" }, { ready: true },
      { release: release.name }, { release: "#" + release.id, columnMetadata: true },
    ];
    for (const args of cases) {
      const project = tasks.publicListView();
      const rows = board.list(args.ready ? "proposed" : args.state)
        .filter(t => (!args.release || t.release === release.id) && (!args.ready || !tasks.waitsFor(t).length));
      const expected = JSON.stringify(rows.map(t => {
        const { history: _history, ...rest } = project(t);
        return { ...rest, flowRevision: t.history.length, ...(args.columnMetadata ? { started: taskHasStarted(t) } : {}) };
      }));
      const text = await list(args);
      expect(text).toBe(expected);
      expect(text).not.toContain(secret);
      expect(text).not.toContain("HISTORY_MARKER");
    }
    const fullList = spyOn(board, "list");
    try {
      const all = JSON.parse(await list({ columnMetadata: true }));
      expect(fullList).not.toHaveBeenCalled();
      expect(all).toHaveLength(209);
      expect(all[0]).toMatchObject({ state: "backlog", started: false });
      expect(all[1]).toMatchObject({ title: "[pii]", detail: "[pii]", refs: {}, plan: {} });
      expect(all[2]).toMatchObject({ flowRevision: 14, started: true, plannerReason: "named" });
    } finally { fullList.mockRestore(); }
  } finally {
    board.close();
    rmSync(cwd, { recursive: true, force: true });
  }
});
