import { afterEach, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eventLog } from "../src/hub/events.ts";
import { exportEvents } from "../src/hub/events-export.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const fixture = () => { const dir = mkdtempSync(join(tmpdir(), "person-op-export-")); dirs.push(dir); return join(dir, "events.jsonl"); };

test("v1 collector pages public and private person_op rows, replays a cursor, and exports only its field allowlist", () => {
  const file = fixture(), append = eventLog(file);
  expect(append({ type: "person_op", op: "trust", actor: "user", target: "codex", count: 1 })).toBe(true);
  const first = exportEvents(file, { projectId: "synthetic", limit: 1 });
  expect(first.exit).toBe(0);
  expect(first.rows).toHaveLength(1);
  expect(first.rows[0]).toMatchObject({ kind: "person_op", pii: false, private: false });
  expect(Object.keys(first.rows[0]!).sort()).toEqual(["at", "epoch", "kind", "offset", "pii", "private", "projectId", "schema"]);

  expect(append({ type: "person_op", op: "queue-discard", actor: "conductor", target: "claude", count: 3, pii: true, private: true })).toBe(true);
  const next = exportEvents(file, { projectId: "synthetic", cursor: first.trailer.nextCursor!, limit: 1 });
  expect(next.exit).toBe(0);
  expect(next.rows).toHaveLength(1);
  expect(next.rows[0]).toMatchObject({ kind: "person_op", pii: true, private: true });
  expect(Object.keys(next.rows[0]!).sort()).toEqual(["at", "epoch", "kind", "offset", "pii", "private", "projectId", "schema"]);
  expect(exportEvents(file, { projectId: "synthetic", cursor: first.trailer.nextCursor!, limit: 1 }).rows).toEqual(next.rows);
  expect(exportEvents(file, { projectId: "synthetic", cursor: next.trailer.nextCursor!, limit: 1 }).rows).toEqual([]);
});

test("malformed person_op row is rejected and reported as an unparsed gap", () => {
  const file = fixture(), append = eventLog(file);
  append({ type: "person_op", op: "takeover", actor: "user" });
  appendFileSync(file, JSON.stringify({ v: 1, type: "person_op", at: new Date().toISOString(), op: "invented", actor: "user" }) + "\n");
  appendFileSync(file, JSON.stringify({ v: 1, type: "person_op", at: new Date().toISOString(), op: "takeover", actor: "user", pii: "false" }) + "\n");
  const page = exportEvents(file, { projectId: "synthetic", limit: 10 });
  expect(page.rows).toHaveLength(1);
  expect(page.trailer).toMatchObject({ complete: false, reason: "unparsed", unparsed: { count: 2 } });
});
