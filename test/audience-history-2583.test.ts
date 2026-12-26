import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as compat from "../src/adapters/compat.ts";
import { Board } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import { createDaemonDriftRuntime } from "../src/hub/daemon-drift-runtime.ts";
import type { Database } from "../src/hub/db-schema.ts";
import { DeliveryJournal } from "../src/hub/delivery-journal.ts";
import * as validation from "../src/hub/delivery-journal-validation.ts";
import { newEnvelope } from "../src/hub/envelope.ts";
import { BacklogReadyPeer } from "./helpers/backlog-ready.ts";

const cleanup: (() => void)[] = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "ahub-audience-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "hub.db");
  const journal = new DeliveryJournal({ file, projectRoot: dir, projectId: "p", instanceId: "i" });
  cleanup.push(() => journal.close());
  const db = (journal as unknown as { db: Database }).db;
  const bus = new Bus({ journal, rostered: id => id !== "removed" });
  const env = newEnvelope("user", "previous delivery");
  const complete = (peer: string) => journal.createDelivery({
    id: peer, peer, state: "completed", createdAt: env.ts, originals: [env], out: [env],
  });
  complete("history");
  const audience = (to?: string[]) => bus.audience(newEnvelope("sender", "test", { to }));
  return { file, journal, db, bus, complete, audience };
}

test("#2583 named and broadcast audiences preserve membership, order and multiplicity", () => {
  const { bus, db, complete, audience } = fixture();
  complete("elsewhere");
  db.run("UPDATE deliveries SET project_id='other' WHERE peer='elsewhere'");
  bus.ensureKnownRecipientQueue("waiting");
  for (const id of ["first", "sender", "removed", "pi@room", "last"]) bus.add(new BacklogReadyPeer(id));
  bus.peers.delete("first");
  expect(audience(["first"])).toEqual(["first"]);
  bus.add(new BacklogReadyPeer("first"));
  expect(audience()).toEqual(["last", "first"]);
  expect(audience(["history", "waiting", "first", "sender", "pi@room", "history", "elsewhere", "unknown"]))
    .toEqual(["history", "waiting", "first", "pi@room", "history"]);
  expect(audience(["removed"])).toEqual(["removed"]);
});

test("#2583 only unresolved names probe the project peer index, once per name per call", () => {
  const { bus, db, complete, audience } = fixture();
  bus.add(new BacklogReadyPeer("here"));
  bus.ensureKnownRecipientQueue("queued");
  const query = spyOn(db, "query");
  cleanup.push(() => query.mockRestore());
  expect(audience()).toEqual(["here"]);
  expect(audience(["sender", "removed", "here", "queued"])).toEqual(["removed", "here", "queued"]);
  expect(query).not.toHaveBeenCalled();
  expect(audience(["history", "missing", "missing", "history"])).toEqual(["history", "history"]);
  expect(query).toHaveBeenCalledTimes(2);
  const sql = query.mock.calls[0]![0];
  expect(query.mock.calls[1]![0]).toBe(sql);
  const plan = db.query("EXPLAIN QUERY PLAN " + sql).all("p", "history") as { detail: string }[];
  expect(plan.map(row => row.detail).join(" ")).toMatch(/SEARCH deliveries USING COVERING INDEX deliveries_peer .*project_id=.*peer=/i);
  expect(JSON.stringify(plan)).not.toMatch(/TEMP B-TREE/i);
  complete("missing");
  expect(audience(["missing"])).toEqual(["missing"]);
  db.run("DELETE FROM deliveries WHERE peer='history'");
  expect(audience(["history"])).toEqual([]);
});

test("#2583 corrupt delivery payloads do not affect other peers or erase the matching peer's identity", () => {
  const { db, complete, journal, audience } = fixture();
  complete("broken");
  db.run("UPDATE deliveries SET originals='{' WHERE peer='broken'");
  expect(() => journal.get("broken")).toThrow();
  expect(audience(["history", "unknown"])).toEqual(["history"]);
  expect(audience(["broken"])).toEqual(["broken"]);
});

function drift(file: string, bus: Bus) {
  const board = new Board(file);
  const trust = spyOn(compat, "readTrust").mockReturnValue([]);
  const publish = spyOn(bus, "publish").mockImplementation(env => env.to ?? []);
  cleanup.push(() => { publish.mockRestore(); trust.mockRestore(); board.close(); });
  const runtime = createDaemonDriftRuntime({
    board, bus, opts: {}, startupCleanup: [], plannerPeers: () => ["history", "late"],
  } as unknown as Parameters<typeof createDaemonDriftRuntime>[0]);
  cleanup.push(runtime.stopMergeReadbackSchedule);
  runtime.agentDrift = [{ id: "jcode", state: "in-line", version: "9.9.9", receipt: "fixture" }];
  return { tick: runtime.offerAgentDrift, publish, board };
}

test("#2583 repeated audience calls and drift ticks never list or parse completed deliveries", () => {
  const { db, file, journal, bus, audience } = fixture();
  db.run(`WITH RECURSIVE ids(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM ids WHERE i<2047)
    INSERT INTO deliveries(id,project_id,peer,state,revision,created_at,updated_at,originals,out_json)
    SELECT 'past-'||i,project_id,peer,state,revision,created_at,updated_at,originals,out_json
    FROM deliveries, ids WHERE id='history'`);
  const { tick } = drift(file, bus);
  const list = spyOn(journal, "list"), parse = spyOn(validation, "parseDelivery");
  cleanup.push(() => { list.mockRestore(); parse.mockRestore(); });
  expect(journal.list()).toHaveLength(2048);
  expect(parse).toHaveBeenCalledTimes(2048);
  list.mockClear();
  parse.mockClear();
  for (let i = 0; i < 3; i++) {
    expect(audience(["history", "late"])).toEqual(["history"]);
    expect(audience()).toEqual([]);
    expect(tick()).toBe(i === 0 ? 1 : 0);
  }
  expect([list.mock.calls.length, parse.mock.calls.length]).toEqual([0, 0]);
});

test("#2583 sent drift notices skip reachability, unreachable and unqueued notices retry", () => {
  const { file, bus } = fixture();
  const { tick, publish, board } = drift(file, bus);
  const reachable = spyOn(bus, "audience"), record = spyOn(board, "recordAgentDriftNotice");
  cleanup.push(() => { reachable.mockRestore(); record.mockRestore(); });
  expect(tick()).toBe(1);
  expect(record.mock.calls).toEqual([["jcode:9.9.9@history"]]);
  bus.ensureKnownRecipientQueue("late");
  publish.mockReturnValueOnce([]);
  expect(tick()).toBe(0);
  expect(tick()).toBe(1);
  expect(publish.mock.calls.map(([env]) => env.to)).toEqual([["history"], ["late"], ["late"]]);
  reachable.mockClear();
  expect(tick()).toBe(0);
  expect(tick()).toBe(0);
  expect(reachable).not.toHaveBeenCalled();
});
