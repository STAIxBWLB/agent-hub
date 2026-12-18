import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drainCliAudits, recordPersonOpAudit } from "../src/cli/identity-audit.ts";
import { createDaemonAuditRuntime } from "../src/hub/daemon-audit-runtime.ts";
import { EVENTS_SCHEMA } from "../src/hub/events.ts";
import { projectEventRow } from "../src/hub/events-export-row.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture() { const root = mkdtempSync(join(tmpdir(), "person-op-")); roots.push(root); return root; }

test("person operation outbox retains only explicit actor and bounded target once", () => {
  const root = fixture();
  recordPersonOpAudit(root, "trust", "user", "codex");
  expect(drainCliAudits(root)).toMatchObject([{ outcome: "run", personOp: { op: "trust", actor: "user", target: "codex" } }]);
  expect(drainCliAudits(root)).toEqual([]);
});

test("restart person operation outbox does not infer actor from a peer name", () => {
  const root = fixture();
  recordPersonOpAudit(root, "restart", "conductor");
  expect(drainCliAudits(root)).toMatchObject([{ personOp: { op: "restart", actor: "conductor" } }]);
});

test("v1 event export accepts person_op while withholding its identity fields", () => {
  const row = projectEventRow(JSON.stringify({ v: EVENTS_SCHEMA, type: "person_op", at: "2026-12-18T00:00:00.000Z", op: "takeover", actor: "user", target: "codex", task: 42, turn: "forged" }));
  expect(projectEventRow(JSON.stringify({ v: EVENTS_SCHEMA, type: "person_op", at: "2026-12-18T00:00:00.000Z", op: ["takeover"], actor: "user" }))).toBeUndefined();
  for (const privacy of [{ pii: "false" }, { private: 1 }, { pii: null }, { private: {} }]) {
    expect(projectEventRow(JSON.stringify({ v: EVENTS_SCHEMA, type: "person_op", at: "2026-12-18T00:00:00.000Z", op: "takeover", actor: "user", ...privacy }))).toBeUndefined();
  }
  expect(projectEventRow(JSON.stringify({ v: EVENTS_SCHEMA, type: "person_op", at: "2026-12-18T00:00:00.000Z", op: "takeover", actor: "user" }))).toMatchObject({ pii: false, private: false });
  expect(projectEventRow(JSON.stringify({ v: EVENTS_SCHEMA, type: "person_op", at: "2026-12-18T00:00:00.000Z", op: "takeover", actor: "user", pii: true, private: false }))).toMatchObject({ pii: true, private: false });
  expect(row).toMatchObject({ kind: "person_op", pii: false, private: false });
  expect(Object.keys(row ?? {}).sort()).toEqual(["at", "kind", "pii", "private"]);
});

test("a replayed operation is emitted once and never acknowledges a delegated CLI audit", () => {
  const stateDir = fixture(), dir = join(stateDir, "cli-audit");
  recordPersonOpAudit(stateDir, "trust", "user", "codex");
  const name = readdirSync(dir).find(entry => entry.endsWith(".json"))!;
  const file = join(dir, name), original = readFileSync(file, "utf8");
  const observed: unknown[] = [];
  const runtime = createDaemonAuditRuntime({
    event: e => { observed.push(e); return true; },
    notify: () => {}, openTurn: () => undefined, taskAttribution: () => ({ attribution: "unattributed" }),
    opts: { stateDir } as import("../src/hub/daemon.ts").DaemonOptions,
  });
  runtime.drainCliAuditsNow();
  writeFileSync(file, original);
  runtime.drainCliAuditsNow();
  expect(observed).toEqual([{ at: new Date(JSON.parse(original).at).toISOString(), type: "person_op", op: "trust", target: "codex", actor: "user" }]);
  expect(runtime.retainedCliAudits.size).toBe(0);
});
