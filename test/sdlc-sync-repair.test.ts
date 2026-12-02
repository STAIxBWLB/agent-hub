import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Board } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import { Tasks } from "../src/hub/tasks.ts";
import { BasePeer } from "../src/hub/peers.ts";
import { loadRouting } from "../src/hub/routing.ts";
import { sdlcConfig } from "../src/hub/sdlc.ts";

// #1856 T3: the sync repair is written under the real actor and never relinks.
const clean: (() => void)[] = [];
afterEach(() => { for (const close of clean.splice(0).reverse()) close(); });
class RepairPeer extends BasePeer { async start() { this.setState("idle"); } async stop() { this.setState("offline"); } async deliver() {} }
async function fixture() {
  const cwd = mkdtempSync(join(tmpdir(), "ahub-sync-repair-")), board = new Board(join(cwd, "hub.db")), bus = new Bus({ batchMs: 0 });
  clean.push(() => { bus.closeJournal(); board.close(); rmSync(cwd, { recursive: true, force: true }); });
  for (const id of ["claude", "codex", "kimi"]) { const peer = new RepairPeer(id); bus.add(peer); await peer.start(); }
  const roles = { claude: ["conductor"], codex: ["implementer"], kimi: ["planner"] };
  const tasks = new Tasks({ cwd, project: "sync-fixture", repository: "o/r", board, bus, roles, notify: () => {}, routing: () => loadRouting(cwd), sdlc: { config: () => sdlcConfig({ mode: "advise", required_checks: [] }) } });
  const make = (title: string, sdlc?: Record<string, unknown>) => { const task = board.propose("user", { title, class: "implement" }); board.update(task.id, "user", "accepted", { owner: "codex", reviewer: "kimi", state: "in_progress", ...(sdlc ? { sdlc: sdlc as never } : {}) }); return task.id; };
  return { tasks, board, make };
}

test("the conductor's repair names the conductor in history and the person's names the person", async () => {
  const { tasks, board, make } = await fixture();
  const first = make("a"), second = make("b");
  tasks.recordSyncRepair("claude", first, { repo: "o/r", issue: 7 });
  tasks.recordSyncRepair("user", second, { repo: "o/r", issue: 8 });
  expect(board.get(first)!.sdlc?.issue).toBe(7);
  expect(board.get(first)!.history.at(-1)!.by).toBe("claude");
  expect(board.get(second)!.history.at(-1)!.by).toBe("user");
});

test("a sync repair never relinks an established issue, repo or PR, and admits only a link or a bind", async () => {
  const { tasks, make } = await fixture();
  const linked = make("c", { stage: "build", repo: "o/r", issue: 7 }), bound = make("d", { stage: "build", repo: "o/r", issue: 1, pr: 5, localHead: "a".repeat(40) });
  expect(() => tasks.recordSyncRepair("claude", linked, { repo: "o/r", issue: 9 })).toThrow(/never relinks/);
  expect(() => tasks.recordSyncRepair("user", linked, { repo: "o/other", issue: 7 })).toThrow(/never relinks/);
  expect(() => tasks.recordSyncRepair("claude", bound, { repo: "o/r", pr: 6, localHead: "b".repeat(40) })).toThrow(/never replaces/);
  expect(() => tasks.recordSyncRepair("claude", bound, { repo: "o/r", pr: 5, localHead: "b".repeat(40), reviewedHead: "c".repeat(40) } as never)).toThrow(/link .* or a bind/);
  tasks.recordSyncRepair("claude", bound, { repo: "o/r", pr: 5, localHead: "b".repeat(40) });
});

test("only the person or the one configured conductor may apply a repair", async () => {
  const { tasks, make } = await fixture();
  const id = make("e");
  expect(() => tasks.recordSyncRepair("codex", id, { repo: "o/r", issue: 3 })).toThrow(/person or the current configured conductor/);
  expect(() => tasks.recordSyncRepair("kimi", id, { repo: "o/r", issue: 3 })).toThrow(/person or the current configured conductor/);
});
