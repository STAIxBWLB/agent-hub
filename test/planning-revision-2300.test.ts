import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../src/hub/board.ts";
import { ControlClient } from "../src/hub/control-client.ts";
import { DEFAULT_CONFIG, startDaemon } from "../src/hub/daemon.ts";

test("#2300 planner reads and uses each effective planning revision independently of board and flow counters", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "ahub-planning-revision-"));
  const stateDir = join(cwd, ".agenthub", "state");
  mkdirSync(stateDir, { recursive: true });
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined, planner: ControlClient | undefined;
  try {
    const board = new Board(join(stateDir, "hub.db"));
    const cases: { id: number; revision: number }[] = [];
    let privateId: number, boardRevision: number;
    try {
      for (const revision of [0, 1]) {
        const row = board.propose("user", { title: "public scope " + revision, class: "implement", refs: { repo: "fixture/repo", paths: ["src/shared.ts"] } });
        if (revision) board.plan(row.id, "user", { priority: 1 }, 0, "raise priority");
        board.update(row.id, "hub", "ready held", {}, "no owner");
        cases.push({ id: row.id, revision });
      }
      // Overlap findings name the earlier task. Give both cases a later sibling.
      board.propose("user", { title: "third scope", class: "implement", refs: { repo: "fixture/repo", paths: ["src/shared.ts"] } });
      privateId = board.propose("user", { title: "PRIVATE-MARKER", class: "implement", signals: ["pii"] }).id;
      boardRevision = board.statusRevision();
    } finally { board.close(); }
    daemon = await startDaemon({ cwd, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0, config: {
      ...DEFAULT_CONFIG, roles: { claude: ["planner"] }, batch_ms: 0,
      memory: { ...DEFAULT_CONFIG.memory, enabled: false }, inference: { ...DEFAULT_CONFIG.inference, enabled: false },
      snapshots: { ...DEFAULT_CONFIG.snapshots, enabled: false }, task_sweep: { ...DEFAULT_CONFIG.task_sweep, enabled: false },
    } });
    planner = await ControlClient.connect(stateDir, { role: "tools", peer: "claude" });
    const read = async (op: string, args: Record<string, unknown> = {}) => {
      const reply = await planner!.request({ t: "task", op, args });
      expect(reply.ok, reply.error).toBe(true);
      expect(reply.text).not.toContain("PRIVATE-MARKER");
      return JSON.parse(reply.text);
    };
    const groom = await read("hub_planner_groom");
    expect(groom.privateTasks).toBe("withheld");
    expect(groom.items.some((item: { task: number }) => item.task === privateId)).toBe(false);
    expect(await read("hub_task_show", { id: privateId })).toMatchObject({ title: "[pii]", history: [] });
    for (const { id, revision } of cases) {
      const show = await read("hub_task_show", { id });
      const byIds = (await read("hub_task_list", { ids: [id] })).tasks[0];
      const detail = (await read("hub_task_list", { detail: true })).tasks.find((row: { id: number }) => row.id === id);
      const items = groom.items.filter((item: { task: number }) => item.task === id);
      expect(items.length, JSON.stringify({ id, groom, refs: show.refs, state: show.state })).toBeGreaterThan(0);
      for (const row of [show, byIds, detail, ...items]) expect(row.planningRevision).toBe(revision);
      expect(boardRevision).toBeGreaterThan(revision);
      expect(byIds.flowRevision).toBeGreaterThan(revision);
      const review = { id, reason: "checked scope", review: { scope: "full", reviewers: 1 }, ci: "full" };
      for (const stale of [boardRevision, byIds.flowRevision]) {
        const refused = await planner.request({ t: "task", op: "hub_plan_review", args: { ...review, revision: stale } });
        expect(refused.ok).toBe(false);
        expect(refused.error).toContain("planning revision changed: current is " + revision);
      }
      const unchanged = await read("hub_task_show", { id });
      expect(unchanged.history).toEqual(show.history);
      expect(unchanged.sdlc?.planReview).toBeUndefined();
      const accepted = await read("hub_plan_review", { ...review, revision: items[0].planningRevision });
      expect(accepted.sdlc.planReview.planningRevision).toBe(revision);
    }
  } finally {
    planner?.close();
    await daemon?.stop();
    rmSync(cwd, { recursive: true, force: true });
  }
}, 20_000);
