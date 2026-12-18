import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnMainCli } from "./helpers/cli-spawn.ts";
import { readPersonSteps } from "../src/hub/person-steps-read.ts";
import { personSteps } from "../src/hub/person-steps.ts";
import frozen from "./fixtures/person-steps-2304.json";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "ahub-measure-"));
  const db = new Database(join(root,"hub.db"));
  db.run("CREATE TABLE tasks(id INTEGER PRIMARY KEY, created INTEGER, signals TEXT, history TEXT)");
  db.run("CREATE TABLE releases(id INTEGER PRIMARY KEY, train TEXT)");
  const insert = db.query("INSERT INTO tasks VALUES (?,?,?,?)");
  const env = { HOME: root, AGENTHUB_HOME: join(root,"home"), AGENTHUB_STATE_DIR: root, AGENTHUB_PROJECT_DIR: root, PATH: root, TERM: "dumb" };
  const close = () => { db.close(); rmSync(root, { recursive: true, force: true }); };
  return { root, db, insert, env, close };
}

test("#2304 full frozen cohort reaches the CLI through a read-only projection without private text", async () => {
  const f = fixture();
  try {
    for (const t of frozen.tasks) f.insert.run(t.id,t.created,"[]",JSON.stringify(t.history));
    f.insert.run(77777, frozen.from, '["pii_path"]', JSON.stringify([{ event: "cancelled", by: "user", at: frozen.from, note: "NEVER_EXPOSE" }]));
    const log = Array.from({ length: 754 + 395 }, (_,i) => JSON.stringify({ v: 1, at: new Date(frozen.to).toISOString(), type: "task", id: 1540,
      event: i < 754 ? "assigned" : "declined", by: "hub", owner: null, reviewer: null, pii: false, class: "implement", state: "proposed" }));
    writeFileSync(join(f.root,"events.jsonl"),log.join("\n") + "\n");
    const result = await spawnMainCli(["report","--person-steps","--since",new Date(frozen.from).toISOString(),"--json"], { cwd: f.root, env: f.env }, 5000);
    expect(result.code, result.stderr).toBe(0);
    const section = JSON.parse(result.stdout).personSteps;
    expect(section.byKind).toMatchObject({ "spec-accept": { person: 38, conductor: 7, repeats: 12 }, cancel: { person: 9 },
      "departure-accept": { person: 5 }, assign: { person: 4 }, "plan-review": { person: 2 }, record: { person: 1 } });
    expect(section.waits["spec-accept"]).toMatchObject({ n: 10, open: 2, holds: 22, tasks: 12 });
    expect(section.assignments).toMatchObject({ assigned: 754, declined: 395, declinesPer100: 52.39 });
    expect(result.stdout).not.toMatch(/NEVER_EXPOSE|77777|body last edited|instructionReceipt|history|title|message text/);
    expect(f.db.query("SELECT COUNT(*) n FROM tasks").get()).toEqual({ n: 94 });
  } finally { f.close(); }
});

test("#2304 unreadable or incomplete inputs stay unknown, including unsafe signal rows", () => {
  const f = fixture();
  try {
    f.insert.run(1,1,"{}",'[]');
    const r = personSteps(readPersonSteps(f.root,0,100));
    expect(r.byKind).toBeNull();
    expect(r.offBoard).toBeNull();
    expect(r.unknown.length).toBeGreaterThan(0);
    f.db.run("DELETE FROM tasks");
    f.insert.run(2,1,"[]",JSON.stringify([{ at: 10, by: "worker", event: "approved" }]));
    const p = personSteps(readPersonSteps(f.root,0,100));
    expect(p.perApprovedTask?.zeroStepShare).toBeNull();
    expect(p.unknown).toContain("approval history incomplete");
  } finally { f.close(); }
});

test("#2304 text mode lists only decisions and covers operations after a reporting-capable start", async () => {
  const f = fixture();
  try {
    f.insert.run(1, 10, "[]", JSON.stringify([{ at: 10, event: "proposed", by: "worker" }, { at: 150, event: "spec accepted", by: "user", note: "issue #7, body last edited never" }]));
    writeFileSync(join(f.root, "events.jsonl"), JSON.stringify({ at: new Date(50).toISOString(), v: 1, type: "hub_start", instance: "fixture", personOperations: true }) + "\n");
    expect(personSteps(readPersonSteps(f.root, 100, 200)).offBoard?.trust).toEqual({ person: 0, conductor: 0 });
    const r = await spawnMainCli(["report", "--person-steps", "--by", "task", "--ascii"], { cwd: f.root, env: f.env }, 5000);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/Person steps[\s\S]*Waits \(ms\)[\s\S]*Approved tasks[\s\S]*task #1\s+spec-accept\s+person\s+150\s+first/);
    expect(r.stdout).not.toContain("body last edited");
  } finally { f.close(); }
});

test("#2304 a retained segment covers a recent interval but not one that begins before retained evidence", () => {
  const f = fixture();
  try {
    const start = { at: new Date(80).toISOString(), v: 1, type: "hub_start", instance: "fixture", personOperations: true };
    const op = { at: new Date(120).toISOString(), v: 1, type: "person_op", op: "queue-resolve", actor: "conductor" };
    writeFileSync(join(f.root, "events.jsonl.4096"), JSON.stringify(start) + "\n");
    writeFileSync(join(f.root, "events.jsonl"), JSON.stringify(op) + "\n");
    expect(personSteps(readPersonSteps(f.root, 100, 150)).offBoard?.["queue-resolve"]).toEqual({ person: 0, conductor: 1 });
    expect(personSteps(readPersonSteps(f.root, 50, 150)).offBoard).toBeNull();
  } finally { f.close(); }
});

test("#2304 first byte-zero reporting start establishes operation coverage from its timestamp only", () => {
  const f = fixture();
  try {
    const rows = [
      { at: new Date(120).toISOString(), v: 1, type: "hub_start", instance: "first", personOperations: true },
      { at: new Date(130).toISOString(), v: 1, type: "person_op", op: "trust", actor: "user" },
    ];
    writeFileSync(join(f.root, "events.jsonl"), rows.map(row => JSON.stringify(row)).join("\n") + "\n");
    const input = readPersonSteps(f.root, 100, 200);
    expect(input.operationCoverage).toBe(true);
    expect(personSteps(input).offBoard?.trust).toEqual({ person: 1, conductor: 0 });
  } finally { f.close(); }
});

test("#2304 an in-window reporting start cannot claim coverage over older or truncated history", () => {
  const f = fixture();
  try {
    const firstRow = { at: new Date(90).toISOString(), v: 1, type: "state", peer: "codex", state: "offline" };
    const start = { at: new Date(120).toISOString(), v: 1, type: "hub_start", instance: "later", personOperations: true };
    const op = { at: new Date(130).toISOString(), v: 1, type: "person_op", op: "trust", actor: "user" };
    writeFileSync(join(f.root, "events.jsonl"), [firstRow, start, op].map(row => JSON.stringify(row)).join("\n") + "\n");
    let input = readPersonSteps(f.root, 100, 200);
    expect(input.operationCoverage).toBe(false);
    expect(personSteps(input).unknown).toContain("off-board operation coverage incomplete");

    writeFileSync(join(f.root, "events.jsonl.4096"), JSON.stringify(start) + "\n");
    writeFileSync(join(f.root, "events.jsonl"), JSON.stringify(op) + "\n");
    input = readPersonSteps(f.root, 100, 200);
    expect(input.operationCoverage).toBeUndefined();
    expect(personSteps(input).unknown).toContain("events unavailable");
  } finally { f.close(); }
});
