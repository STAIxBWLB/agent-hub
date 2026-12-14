import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Board } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import { queueMessage } from "../src/hub/control/delivery-messages.ts";
import type { ControlMessage, DaemonScope } from "../src/hub/control/scope.ts";
import { DeliveryJournal, type JournalDelivery } from "../src/hub/delivery-journal.ts";
import { newEnvelope, type Envelope } from "../src/hub/envelope.ts";
import { queueMetadata } from "../src/hub/queue-metadata.ts";

const close: (() => void)[] = [];
afterEach(() => { for (const cleanup of close.splice(0).reverse()) cleanup(); });

function fixture(terminalHistoryLimit = 2048) {
  const root = mkdtempSync(join(tmpdir(), "queue-metadata-"));
  close.push(() => rmSync(root, { recursive: true, force: true }));
  const journal = new DeliveryJournal({ file: join(root, "hub.db"), projectRoot: root, projectId: "project", instanceId: "test", terminalHistoryLimit: () => terminalHistoryLimit });
  close.push(() => journal.close());
  const put = (id: string, state: JournalDelivery["state"], originals: Envelope[], options: Partial<JournalDelivery> = {}) =>
    journal.createDelivery({ id, peer: "worker", state, createdAt: 30, updatedAt: 32, originals, out: originals, ...options });
  return { journal, put };
}

const env = (id: string, ts = 20): Envelope => ({ ...newEnvelope("user", "body-canary"), id, ts, priority: "status" });
function inspect(bus: Bus, msg: Record<string, unknown> = {}, role = "tools", denied = false) {
  const scope = {
    bus, peerIdPattern: /^[a-z]+$/, publicReadCurrent: () => () => { if (denied) throw new Error("denied"); },
    roomChat: { evidence: (peer: string, id: string) => peer === "away" && id === "a" ? { room: "room-evidence" } : {} },
    membershipAllowed: (peer: string) => peer !== "away",
  } as unknown as DaemonScope;
  let result: Record<string, unknown> | undefined;
  queueMessage(scope, { c: { role }, msg: { t: "queue", op: "list", ...msg }, reply: (body: Record<string, unknown>) => { result = body; } } as ControlMessage);
  if (!result) throw new Error("missing synchronous queue reply");
  return result;
}

test("#2200 list preserves exact public metadata, history, filtering and order without revealing either payload", () => {
  const { journal, put } = fixture();
  const priority = { ...env("urgent"), priority: "important" as const, private: true };
  const off = put("a", "failed", [env("first"), priority], { peer: "away", out: [env("digest")], reason: "reason-canary", failureCause: "timeout" });
  const completed = put("b", "completed", [env("auto")], { out: [priority] });
  const held = put("held", "needs_review", [env("held")]);
  const settled = journal.resolve(held.id, held.revision, "discard", "discard-canary");
  put("grouped", "queued", [env("part")], { reason: "grouped into delivery a" });
  const bus = new Bus({ journal });
  const a = { id: "a", peer: "away", state: "failed", revision: off.revision, failureCause: "timeout", room: "room-evidence",
    rostered: false, holdReason: "off roster", createdAt: 30, updatedAt: 32, envelopeIds: ["first", "urgent"], important: true };
  const b = { id: "b", peer: "worker", state: "completed", revision: completed.revision, createdAt: 30, updatedAt: 32, envelopeIds: ["auto"], important: false };
  const c = { id: "held", peer: "worker", state: "discarded", revision: settled.revision, createdAt: 30, updatedAt: settled.updatedAt, envelopeIds: ["held"], important: false };
  for (const role of ["tools", "console"]) {
    expect(inspect(bus, {}, role)).toEqual({ ok: true, deliveries: [a, b], hiddenSettled: 1 });
    expect(inspect(bus, { all: true }, role)).toEqual({ ok: true, deliveries: [a, b, c] });
    expect(inspect(bus, { peer: "worker" }, role)).toEqual({ ok: true, deliveries: [b], hiddenSettled: 1 });
    expect(inspect(bus, { peer: "away" }, role)).toEqual({ ok: true, deliveries: [a] });
  }
  expect(inspect(bus, {}, "tools", true)).toEqual({ ok: false, error: "public queue read unavailable for this caller" });
  expect(inspect(bus, { op: "show", id: "a" }, "console").delivery).toMatchObject({ ...a, messages: [{ id: "first" }, { id: "urgent" }] });
  expect(JSON.stringify(inspect(bus, { op: "show", id: "a" }, "console"))).not.toContain("canary");
  expect(bus.queueShow("grouped")?.originals[0]?.id).toBe("part");
  expect(bus.queueShow("missing")).toBeUndefined();
});

test("#2200 synthetic ids follow the live queue, current revision, grouped rows and open-row dedupe", () => {
  const { journal, put } = fixture();
  const pending = env("pending:1"), part = env("part", 10);
  journal.persistBus({ ...new Bus().snapshot(false), queues: { worker: [pending, part], away: [pending] } }, []);
  put("group", "queued", [part], { reason: "grouped into delivery other" });
  put("recorded", "accepted", [pending]);
  put("old", "completed", [pending], { peer: "away" });
  const bus = new Bus({ journal });
  const ids = () => (inspect(bus).deliveries as { id: string }[]).map(row => row.id);
  expect(ids()).toEqual(["q:worker:part", "q:away:pending:1", "old", "recorded"]);
  expect(bus.queueShow("q:worker:pending:1")).toBeUndefined();
  expect(bus.queueShow("q:worker:part")).toEqual({ id: "q:worker:part", state: "queued", peer: "worker", revision: journal.revision(),
    originals: [part], out: [part], createdAt: 10, updatedAt: 10 });
  expect(bus.queueShow("q:away:pending:1")?.originals).toEqual([pending]);
  expect(bus.queueShow("q:away:unknown")).toBeUndefined();
  journal.transition("recorded", "completed");
  expect(bus.queueShow("q:worker:pending:1")?.revision).toBe(journal.revision());
  expect(ids()).toContain("q:worker:pending:1");
  const stored = put("q:worker:part", "completed", [env("stored")]);
  expect(bus.queueShow(stored.id)).toEqual(stored);
  const volatile = new Bus();
  volatile.restore({ ...volatile.snapshot(false), queues: { worker: [pending, part] } });
  expect(volatile.queueShow(pending.id)?.revision).toBe(0);
  expect(volatile.queueShow("q:worker:pending:1")).toBeUndefined();
  expect((inspect(volatile).deliveries as {id: string}[]).map(row => row.id)).toEqual([pending.id, part.id]);
});

test("#2200 list still rejects malformed retained envelopes and legacy metadata, scoped to the requested peer", () => {
  const { journal, put } = fixture();
  put("legacy", "completed", [env("old")]);
  const bus = new Bus({ journal });
  const writer = new Database(journal.file);
  try {
    const [original] = inspect(bus).deliveries as { revision: number }[];
    for (const [field, invalid] of [["originals", "{"], ["out_json", JSON.stringify([{ ...env("out"), hop: 5 }])],
      ["originals", JSON.stringify([{ ...env("x"), refs: { paths: [42] } }])], ["failure_cause", "bogus"], ["attempt", 101]] as const) {
      const row = writer.query("SELECT * FROM deliveries WHERE id='legacy'").get() as Record<string, string | number | null>;
      const update = writer.query("UPDATE deliveries SET " + field + "=?, revision=revision+1 WHERE id='legacy'");
      update.run(invalid);
      expect(inspect(bus, { peer: "other" })).toEqual({ ok: true, deliveries: [] });
      expect(() => inspect(bus)).toThrow();
      expect(() => new Bus({ journal })).toThrow();
      update.run(row[field]!);
      expect(inspect(bus)).toEqual({ ok: true, deliveries: [{ ...original, revision: Number(row.revision) + 2 }] });
    }
  } finally { writer.close(); }
});

test("#2200 retained bodies stay out of warm lists and misses, including pending lookups", () => {
  const { journal, put } = fixture();
  const pending = env("live");
  journal.persistBus({ ...new Bus().snapshot(false), queues: { worker: [pending] } }, []);
  const payload = "x".repeat(4096);
  journal.transaction(() => {
    for (let i = 0; i < 128; i++) put("large-" + i, "completed", [{ ...env("id-" + i), body: payload }]);
  });
  const bus = new Bus({ journal });
  const reads = { list: 0, unresolved: 0, lookup: 0, hydrated: 0 };
  const list = journal.list.bind(journal), get = journal.get.bind(journal), unresolved = journal.unresolved.bind(journal);
  journal.list = peer => { reads.list++; const rows = list(peer); reads.hydrated += rows.length; return rows; };
  journal.get = id => { reads.lookup++; const row = get(id); if (row) reads.hydrated++; return row; };
  journal.unresolved = peer => { reads.unresolved++; const rows = unresolved(peer); reads.hydrated += rows.length; return rows; };
  for (const query of [{}, { peer: "worker" }, { all: true }]) {
    const rows = inspect(bus, query).deliveries as { envelopeIds: string[] }[];
    expect(rows).toHaveLength(129);
    expect(rows[1]!.envelopeIds).toEqual(["id-0"]);
    rows[1]!.envelopeIds[0] = "caller-mutation";
  }
  expect(reads).toEqual({ list: 0, unresolved: 0, lookup: 0, hydrated: 0 });
  expect(bus.queueShow("missing")).toBeUndefined();
  expect(bus.queueShow("q:worker:missing")).toBeUndefined();
  expect(reads).toEqual({ list: 0, unresolved: 0, lookup: 2, hydrated: 0 });
  expect(bus.queueShow("q:worker:live")?.revision).toBe(journal.revision());
  expect(reads.hydrated).toBe(0);
  expect(bus.queueShow("large-10")?.originals[0]?.body).toBe(payload);
  expect(reads.hydrated).toBe(1);
  put("one-more", "completed", [env("new")]);
  expect(inspect(bus).deliveries).toHaveLength(130);
  expect(reads.list).toBe(0);
  expect(reads.hydrated).toBe(2);
});

test("#2200 metadata follows pruning, transition, resolution and rollback without retaining payloads", () => {
  const { journal, put } = fixture(2);
  const oldest = put("oldest", "completed", [env("a")], { updatedAt: 1, reason: "reason-canary" });
  put("later", "completed", [env("b")]);
  const bus = new Bus({ journal });
  expect(JSON.stringify(queueMetadata(oldest))).not.toContain("canary");
  expect(JSON.stringify(journal.listMetadata())).not.toContain("canary");
  expect(() => journal.transaction(() => {
    put("transient", "completed", [env("c")]);
    expect(JSON.stringify(inspect(bus))).toContain("transient");
    throw new Error("rollback");
  })).toThrow("rollback");
  expect(JSON.stringify(inspect(bus))).toContain("oldest");
  expect(JSON.stringify(inspect(bus))).not.toContain("transient");
  put("kept", "completed", [env("d")]);
  expect(JSON.stringify(inspect(bus))).not.toContain("oldest");
  put("moving", "queued", [env("e")]);
  const changed = journal.transition("moving", "needs_review", "reason-canary", undefined, "timeout");
  expect(inspect(bus).deliveries).toContainEqual({ id: "moving", state: "needs_review", peer: "worker", revision: changed.revision,
    failureCause: "timeout", envelopeIds: ["e"], important: false, createdAt: 30, updatedAt: changed.updatedAt });
  journal.resolve("moving", changed.revision, "discard", "reason-canary");
  expect(inspect(bus).hiddenSettled).toBe(1);
  expect(JSON.stringify(inspect(bus, { all: true }))).not.toContain("canary");
});

function trackDecodes(journal: DeliveryJournal) {
  const list = journal.list.bind(journal), get = journal.get.bind(journal);
  const decoded: string[] = [];
  journal.list = peer => { const rows = list(peer); decoded.push(...rows.map(row => row.id)); return rows; };
  journal.get = id => { const row = get(id); if (row) decoded.push(id); return row; };
  return decoded;
}

test("#2200 Board commits on another connection never decode unchanged deliveries", () => {
  const { journal, put } = fixture();
  const board = new Board(journal.file);
  close.push(() => board.close());
  put("one", "completed", [{ ...env("one"), body: "x".repeat(4096) }]);
  put("two", "completed", [env("two")], { peer: "away" });
  const bus = new Bus({ journal });
  const original = inspect(bus);
  const decoded = trackDecodes(journal);
  for (const query of [{}, { peer: "worker" }, { all: true }]) {
    const before = inspect(bus, query);
    board.propose("user", { title: "unrelated fixture", class: "implement" });
    expect(inspect(bus, query)).toEqual(before);
  }
  expect(inspect(bus)).toEqual(original);
  expect(decoded).toEqual([]);
});

test("#2200 the first disposition after interruption can reuse the recovered row's revision", () => {
  const { journal, put } = fixture();
  put("retained", "completed", [env("retained")]);
  put("interrupted", "accepted", [env("active")]);
  journal.close();
  const recovered = new DeliveryJournal({ file: journal.file, projectRoot: journal.projectRoot, projectId: journal.projectId, instanceId: "recovered" });
  close.push(() => recovered.close());
  const bus = new Bus({ journal: recovered });
  const held = recovered.get("interrupted")!;
  expect(held.state).toBe("needs_review");
  expect(inspect(bus).deliveries).toContainEqual(expect.objectContaining({ id: held.id, state: held.state }));
  const settled = recovered.resolve(held.id, held.revision, "discard", "fixture");
  expect(settled.revision).toBe(held.revision);
  const decoded = trackDecodes(recovered);
  expect(inspect(bus, { all: true }).deliveries).toContainEqual(expect.objectContaining({
    id: held.id, state: "discarded", revision: settled.revision, updatedAt: settled.updatedAt,
  }));
  expect(decoded).toEqual([held.id]);
});

test("#2200 peer-scoped refresh keeps the other peers' validated rows and rechecks changed history", () => {
  const { journal, put } = fixture();
  put("one", "completed", [env("one")]);
  put("two", "completed", [env("two")], { peer: "away" });
  const bus = new Bus({ journal });
  const decoded = trackDecodes(journal);
  put("three", "completed", [env("three")]);
  expect(inspect(bus, { peer: "away" }).deliveries).toHaveLength(1);
  expect(decoded).toEqual([]);
  expect(inspect(bus).deliveries).toHaveLength(3);
  expect(decoded).toEqual(["three"]);
  const writer = new Database(journal.file);
  try {
    writer.query("UPDATE deliveries SET originals=?, revision=revision+1 WHERE id='one'").run(JSON.stringify([{ ...env("updated"), priority: "important" }]));
    expect(inspect(bus, { peer: "worker" }).deliveries).toContainEqual(expect.objectContaining({ id: "one", envelopeIds: ["updated"], important: true }));
    expect(decoded).toEqual(["three", "one"]);
    const count = decoded.length;
    expect(inspect(bus, { peer: "worker" }).deliveries).toHaveLength(2);
    expect(decoded).toHaveLength(count);
  } finally { writer.close(); }
});
