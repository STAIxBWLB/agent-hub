import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../src/hub/board.ts";
import { ControlClient } from "../src/hub/control-client.ts";
import { DEFAULT_CONFIG, startDaemon } from "../src/hub/daemon.ts";
import { renderSdlcStatus } from "../src/cli/sdlc-output.ts";

/** #1856 T1 AC3: more than 100 approved tasks must not hide the unsettled ones from a bare `ahub sdlc status`. */
async function withBoard(prepare: (board: Board) => { settled: number[]; open: number[]; train?: number[] }, body: (client: ControlClient, ids: ReturnType<typeof prepare>) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "ahub-sdlc-status-default-")), stateDir = join(dir, "state");
  mkdirSync(stateDir);
  const board = new Board(join(stateDir, "hub.db"));
  const ids = prepare(board);
  board.close();
  let client: ControlClient | undefined;
  const daemon = await startDaemon({ cwd: dir, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0,
    config: { ...DEFAULT_CONFIG, memory: { ...DEFAULT_CONFIG.memory, enabled: false, native: false }, inference: { ...DEFAULT_CONFIG.inference, enabled: false },
      mlx: { ...DEFAULT_CONFIG.mlx, enabled: false }, snapshots: { enabled: false, keep: 1 } } });
  try {
    client = await ControlClient.connect(stateDir, { role: "console" });
    await body(client, ids);
  } finally { client?.close(); await daemon.stop(); rmSync(dir, { recursive: true, force: true }); }
}

const receipt = { stage: "implement" } as const;
function seed(board: Board, approved: number, inProgress: number) {
  const settled: number[] = [], open: number[] = [];
  for (let index = 0; index < approved; index++) {
    const task = board.propose("user", { title: `settled ${index}`, class: "implement" });
    board.update(task.id, "user", "lifecycle", { sdlc: receipt });
    board.update(task.id, "user", "accepted", { state: "in_progress" });
    board.update(task.id, "user", "done", { state: "in_review" });
    board.update(task.id, "user", "approved", { state: "approved" });
    settled.push(task.id);
  }
  for (let index = 0; index < inProgress; index++) {
    const task = board.propose("user", { title: `open ${index}`, class: "implement" });
    board.update(task.id, "user", "lifecycle", { sdlc: receipt });
    board.update(task.id, "user", "accepted", { state: "in_progress" });
    open.push(task.id);
  }
  return { settled, open };
}

test("#1856 AC3 a bare status lists exactly the unsettled tasks past 100 approved ones and names the hidden count; --all keeps the historical slice", async () => {
  await withBoard(board => seed(board, 105, 3), async (client, ids) => {
    const bare = await client.request({ t: "sdlc", op: "status" }, 30_000);
    expect(bare.ok).toBe(true);
    expect(bare.rows.map((row: any) => row.id).sort((a: number, b: number) => a - b)).toEqual(ids.open);
    expect(bare.unsettledOnly).toBe(true);
    expect(bare.hiddenSettled).toBe(105);
    expect(bare.truncated).toBe(false);
    const text = renderSdlcStatus(bare, 120).map(line => line.map(span => span.text).join("")).join("\n");
    expect(text).toContain("105 settled tasks hidden");
    expect(text).toContain("--all");

    const all = await client.request({ t: "sdlc", op: "status", all: true }, 60_000);
    expect(all.ok).toBe(true);
    expect(all.rows.length).toBe(100);
    expect(all.rows.map((row: any) => row.id)).toEqual(Array.from({ length: 100 }, (_, index) => index + 1));
    expect(all.truncated).toBe(true);
    expect(all).not.toHaveProperty("unsettledOnly");
    expect(all).not.toHaveProperty("hiddenSettled");

    const one = await client.request({ t: "sdlc", op: "status", id: ids.settled[0] }, 30_000);
    expect(one.ok).toBe(true);
    expect(one.rows.map((row: any) => row.id)).toEqual([ids.settled[0]]);
    expect(one).not.toHaveProperty("unsettledOnly");
  });
}, 180_000);

test("#1856 AC3 a settled task of a release train that has not shipped stays listed; one of a shipped train does not", async () => {
  await withBoard(board => {
    const { settled, open } = seed(board, 2, 1);
    const live = board.newRelease("live", "goal", 1), shipped = board.newRelease("shipped", "goal", 2);
    const link = (id: number, release: number) => board.plan(id, "user", { release }, board.get(id)!.planningRevision ?? 0);
    link(settled[0]!, live.id); link(settled[1]!, shipped.id);
    board.updateRelease(shipped.id, { state: "active" }, shipped.revision);
    const active = board.release(shipped.id)!; board.updateRelease(shipped.id, { state: "frozen" }, active.revision);
    const frozen = board.release(shipped.id)!; board.updateRelease(shipped.id, { state: "shipped" }, frozen.revision);
    return { settled, open, train: [settled[0]!] };
  }, async (client, ids) => {
    const bare = await client.request({ t: "sdlc", op: "status" }, 30_000);
    expect(bare.ok).toBe(true);
    expect(bare.rows.map((row: any) => row.id).sort((a: number, b: number) => a - b)).toEqual([...ids.open, ...ids.train!].sort((a, b) => a - b));
    expect(bare.hiddenSettled).toBe(1);
  });
}, 120_000);

test("#1856 AC3 an empty unsettled view says so and still names the hidden settled tasks", () => {
  const text = renderSdlcStatus({ ok: true, mode: "advise", rows: [], unsettledOnly: true, hiddenSettled: 3 }, 120).map(line => line.map(span => span.text).join("")).join("\n");
  expect(text).toContain("no unsettled task has lifecycle state");
  expect(text).toContain("3 settled tasks hidden");
});

test("#1856 AC3 neither the bare default nor --all lists a backlog card that has sdlc state", async () => {
  await withBoard(board => {
    const ids = seed(board, 1, 1);
    const card = board.propose("user", { title: "staged backlog", class: "implement", backlog: true });
    board.update(card.id, "user", "lifecycle", { sdlc: receipt });
    return { ...ids, backlog: [card.id] } as typeof ids;
  }, async (client, ids) => {
    const backlogId = (ids as any).backlog[0] as number;
    const bare = await client.request({ t: "sdlc", op: "status" }, 30_000);
    expect(bare.ok).toBe(true);
    expect(bare.rows.map((row: any) => row.id)).toEqual(ids.open);
    const all = await client.request({ t: "sdlc", op: "status", all: true }, 30_000);
    expect(all.ok).toBe(true);
    expect(all.rows.map((row: any) => row.id)).not.toContain(backlogId);
    expect(all.rows.map((row: any) => row.id).sort((a: number, b: number) => a - b)).toEqual([...ids.settled, ...ids.open]);
  });
}, 60_000);
