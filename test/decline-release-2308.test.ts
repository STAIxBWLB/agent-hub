import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { untilExpectDeadlineTimeoutSleep10AsyncP1 as until } from "./helpers/until.ts";
import { Board } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import { USER } from "../src/hub/envelope.ts";
import { BasePeer } from "../src/hub/peers.ts";
import { loadRouting } from "../src/hub/routing.ts";
import { Tasks } from "../src/hub/tasks.ts";

class CapacityReleasePeer extends BasePeer {
  async start() { this.setState("idle"); }
  async deliver() {}
  async stop() { this.setState("offline"); }
}
const cleanup: (() => void)[] = [];
afterEach(() => { for (const fn of cleanup.splice(0)) fn(); });

async function capacityReleaseFixture() {
  const cwd = mkdtempSync(join(tmpdir(), "decline-departures-")), file = join(cwd, "hub.db");
  const bus = new Bus({ batchMs: 0 }), notices: string[] = [];
  const owner = new CapacityReleasePeer("codex");
  let automatic = false;
  for (const peer of [owner, new CapacityReleasePeer("claude")]) {
    bus.add(peer);
    await peer.start();
  }
  let board = new Board(file);
  const make = () => new Tasks({ cwd, board, bus, project: "capacity", roles: { codex: ["implementer"], claude: ["planner"] },
    autoPull: () => automatic, routing: () => loadRouting(cwd), wipLimit: () => 4, notify: message => notices.push(message) });
  let tasks = make();
  const offer = (title: string, owner = "codex") => {
    const row = board.propose(USER, { title, class: "implement" });
    return board.update(row.id, USER, "assigned", { owner });
  };
  cleanup.push(() => { bus.closeJournal(); board.close(); rmSync(cwd, { recursive: true, force: true }); });
  return { get board() { return board; }, get tasks() { return tasks; }, notices, offer,
    async trigger() { automatic = true; await owner.stop(); await owner.start(); await until(() => tasks.autoPullsPending() === 0, "idle pull settled"); await tasks.releaseReady(); },
    restart() { board.close(); board = new Board(file); tasks = make(); } };
}

test("#2308 an empty accepted snapshot survives restart and clears when later accepted work leaves", async () => {
  const f = await capacityReleaseFixture();
  const candidate = f.offer("decline without other accepted work");
  const pending = f.offer("outstanding offer");
  const declined = await f.tasks.decline("codex", candidate.id, "busy", undefined, "capacity");
  expect(declined.history.findLast(h => h.event === "declined")?.decline?.accepted).toEqual([]);
  const held = () => f.tasks.plannerRefusal(f.board.get(candidate.id)!).includes("codex declined temporarily");
  expect(held()).toBe(true);
  f.restart();
  expect(held()).toBe(true);
  const other = f.offer("another peer", "claude");
  f.board.update(other.id, "claude", "accepted", { state: "in_progress" });
  f.board.update(other.id, USER, "approved", { state: "approved" });
  expect(held()).toBe(true);
  f.board.update(pending.id, "codex", "accepted", { state: "in_progress" });
  expect(held()).toBe(true);
  f.board.update(pending.id, USER, "approved", { state: "approved" });
  f.restart();
  expect(held()).toBe(false);
  expect(f.board.get(candidate.id)!.history).toEqual(declined.history);
});

test("#2308 the declining task leaving accepted work cannot clear its own hold", async () => {
  const f = await capacityReleaseFixture();
  const row = f.offer("accepted then declined");
  f.board.update(row.id, "codex", "accepted", { state: "in_progress" });
  const back = await f.tasks.decline("codex", row.id, "busy", undefined, "capacity");
  expect(f.tasks.plannerRefusal(back)).toContain("codex declined temporarily");
  expect(f.notices.some(line => line.includes("declined (capacity only)"))).toBe(true);
});

test("#2308 plain refusals stay lasting without inventing a capability label", async () => {
  const f = await capacityReleaseFixture(), row = f.offer("plain");
  const back = await f.tasks.decline("codex", row.id, "no reason class");
  expect(back.history.findLast(h => h.event === "declined")?.decline).toBeUndefined();
  expect(f.tasks.plannerRefusal(back)).toContain("for good");
});

test("#2308 the reservation diagnostic for an order hold describes the temporary condition", async () => {
  const f = await capacityReleaseFixture(), row = f.offer("wait for prerequisite"), other = f.offer("prerequisite");
  const back = await f.tasks.decline("codex", row.id, "first", false, "order", [other.id]);
  const result = await f.tasks.returnUntouchedToBacklog(USER, { id: row.id, revision: back.planningRevision ?? 0,
    fields: { reserved: "codex" }, reason: "leave the reservation" }).then(() => "", (e: Error) => e.message);
  expect(result).toContain("order");
  expect(result).not.toContain("for good");
});

test("#2308 a reserved empty-snapshot decline waits without churn then auto-pulls once", async () => {
  const f = await capacityReleaseFixture();
  const row = await f.tasks.propose(USER, { title: "reserved", class: "implement", backlog: true });
  const planned = await f.tasks.planBacklog("claude", { id: row.id, revision: 0, reason: "reserve", fields: { reserved: "codex" } });
  await f.tasks.pullPlanned("claude", { id: row.id, revision: planned.planningRevision!, reason: "ready" });
  await f.tasks.releaseReady();
  const back = await f.tasks.decline("codex", row.id, "busy", undefined, "capacity");
  expect(back).toMatchObject({ state: "backlog", reserved: "codex", owner: null });
  await f.trigger();
  expect(f.board.get(row.id)!.history).toEqual(back.history);
  const next = f.offer("new work");
  f.board.update(next.id, "codex", "accepted", { state: "in_progress" });
  await f.trigger();
  expect(f.board.get(row.id)!.history).toEqual(back.history);
  f.board.update(next.id, USER, "approved", { state: "approved" });
  await f.trigger();
  expect(f.board.get(row.id)?.owner).toBe("codex");
  expect(f.board.get(row.id)!.history.slice(back.history.length).filter(h => h.event === "backlog pulled")).toHaveLength(1);
});
