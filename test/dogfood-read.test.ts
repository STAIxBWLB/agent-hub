import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { dogfoodPiiInventory, dogfoodPrs, dogfoodTasks, readDogfood } from "../src/hub/dogfood-read.ts";
import { formatDogfood } from "../src/hub/dogfood.ts";
import { spawnMainCli } from "./helpers/cli-spawn.ts";
import type { SdlcGh } from "../src/hub/sdlc.ts";

// #1147: the scorecard read the newest 500 board rows with no window, so a board over 500 tasks never knew its PR flow.
const fixture = () => { const root = mkdtempSync(join(tmpdir(), "ahub-dogfood-read-")); return { root, close: () => rmSync(root, { recursive: true, force: true }) }; };
const at = (n: number) => new Date(n).toISOString();
type Row = { id: number; created: number; updated: number; signals?: string; sdlc?: string | null; history?: string };
function board(file: string, rows: Row[]) {
  const db = new Database(file);
  db.run("CREATE TABLE tasks(id INTEGER PRIMARY KEY, created INTEGER, updated INTEGER, signals TEXT NOT NULL DEFAULT '[]', sdlc TEXT, history TEXT NOT NULL DEFAULT '[]')");
  const insert = db.query("INSERT INTO tasks(id,created,updated,signals,sdlc,history) VALUES(?,?,?,?,?,?)");
  db.transaction(() => { for (const r of rows) insert.run(r.id, r.created, r.updated, r.signals ?? "[]", r.sdlc ?? null, r.history ?? "[]"); })();
  db.close();
}
/** 700 old tasks (outside the window), one PII task linked to merged PR 2 and one ordinary task linked to PR 3, both in the window. */
const bigBoard = (extra: Row[] = []): Row[] => [
  ...Array.from({ length: 700 }, (_, i) => ({ id: i + 1, created: 10, updated: 20 })),
  { id: 701, created: 5000, updated: 6000, signals: '["pii"]', sdlc: JSON.stringify({ repo: "o/r", pr: 2 }), history: '[{"at":5000,"by":"x","event":"proposed","note":"SECRET"}]' },
  { id: 702, created: 5000, updated: 6000, sdlc: JSON.stringify({ repo: "o/r", pr: 3 }), history: '[{"at":5000,"by":"x","event":"proposed"},{"at":5500,"by":"x","event":"approved"}]' },
  ...extra,
];
const ghWith = (calls: string[][]): SdlcGh => async args => {
  calls.push(args);
  if (args[0] === "repo") return { code: 0, stdout: '{"nameWithOwner":"o/r"}' };
  if (args[0] === "pr") return { code: 0, stdout: JSON.stringify([{ number: 2, mergedAt: at(7000), createdAt: at(5000) }, { number: 3, mergedAt: at(7000), createdAt: at(5000) }]) };
  if (String(args[1]).includes("actions/workflows")) return { code: 0, stdout: '{"total_count":0,"workflow_runs":[]}' };
  return { code: 1, stdout: "" };
};

test("a board over 500 tasks reads complete once windowed, and the old unwindowed read stays incomplete", () => {
  const f = fixture(); try {
    const file = join(f.root, "hub.db"); board(file, bigBoard());
    const whole = dogfoodTasks(file); expect(whole.complete).toBe(false); expect(whole.data).toHaveLength(500);
    const win = dogfoodTasks(file, { since: 1000, until: 10000 });
    expect(win).toMatchObject({ available: true, complete: true }); expect(win.data.map(t => t.id).sort()).toEqual([701, 702]);
    expect(JSON.stringify(win)).not.toContain("SECRET");
  } finally { f.close(); }
});

test("the window keeps tasks that overlap it and drops the rest", () => {
  const f = fixture(); try {
    const file = join(f.root, "hub.db");
    board(file, [{ id: 1, created: 100, updated: 900 }, { id: 2, created: 100, updated: 1000 }, { id: 3, created: 5000, updated: 6000 }, { id: 4, created: 10000, updated: 11000 }, { id: 5, created: 10001, updated: 11000 }]);
    expect(dogfoodTasks(file, { since: 1000, until: 10000 }).data.map(t => t.id).sort()).toEqual([2, 3, 4]);
  } finally { f.close(); }
});

test("a windowed read of a legacy board without created/updated columns falls back to the newest rows", () => {
  const f = fixture(); try {
    const file = join(f.root, "hub.db"), db = new Database(file); db.run("CREATE TABLE tasks(id INTEGER,sdlc TEXT,signals TEXT,history TEXT)"); db.query("INSERT INTO tasks VALUES(1,NULL,'[]','[]')").run(); db.close();
    expect(dogfoodTasks(file, { since: 1000, until: 10000 })).toMatchObject({ available: true, complete: true });
  } finally { f.close(); }
});

test("the PII inventory is read completely from outside the window and holds only ids and PR refs", () => {
  const f = fixture(); try {
    const file = join(f.root, "hub.db"); board(file, [...bigBoard(), { id: 703, created: 5, updated: 6, signals: '["pii_path"]', sdlc: JSON.stringify({ repo: "o/r", pr: 9 }), history: '[{"at":5,"by":"x","event":"proposed","note":"SECRET"}]' }]);
    const inv = dogfoodPiiInventory(file);
    expect(inv).toMatchObject({ available: true, complete: true });
    expect(inv.data).toEqual([{ id: 703, repo: "o/r", pr: 9 }, { id: 701, repo: "o/r", pr: 2 }]);
    expect(JSON.stringify(inv)).not.toContain("SECRET");
  } finally { f.close(); }
});

test("a row whose signals cannot be read, or a PII receipt that cannot be parsed, makes the inventory incomplete", () => {
  for (const bad of [{ signals: "not json" }, { signals: '{"pii":true}' }, { signals: "x".repeat(65537) }, { signals: '["pii"]', sdlc: "not json" }, { signals: '["pii"]', sdlc: JSON.stringify({ pr: 2, pad: "x".repeat(65536) }) }]) {
    const f = fixture(); try {
      const file = join(f.root, "hub.db"); board(file, [{ id: 1, created: 1, updated: 1, ...bad }]);
      expect(dogfoodPiiInventory(file).complete, JSON.stringify(bad).slice(0, 40)).toBe(false);
    } finally { f.close(); }
  }
  expect(dogfoodPiiInventory("/nonexistent/hub.db").available).toBe(false);
});

test("a PII inventory over its cap stays incomplete and forbids every per-PR read", async () => {
  const f = fixture(); try {
    const file = join(f.root, "hub.db");
    board(file, Array.from({ length: 2001 }, (_, i) => ({ id: i + 1, created: 5000, updated: 6000, signals: '["pii"]', sdlc: JSON.stringify({ repo: "o/r", pr: i + 100 }) })));
    const inv = dogfoodPiiInventory(file); expect(inv.complete).toBe(false); expect(inv.data).toHaveLength(2000);
    const calls: string[][] = [];
    const prs = await dogfoodPrs("o/r", dogfoodTasks(file, { since: 1000, until: 10000 }), 1000, 10000, ghWith(calls), inv);
    expect(prs.available).toBe(false); expect(calls).toHaveLength(0);
  } finally { f.close(); }
});

test("readDogfood on a board over 500 tasks reads the PRs, excludes the PII PR and never reads its number", async () => {
  const f = fixture(); try {
    board(join(f.root, "hub.db"), bigBoard());
    const calls: string[][] = [];
    const card = await readDogfood(f.root, f.root, 1000, 10000, ghWith(calls));
    expect(card.sources.tasks).toMatchObject({ available: true, complete: true });
    expect(card.sources.prs).toMatchObject({ available: true });
    expect(card.flow.prs.map(p => p.pr)).toEqual([3]);
    expect(card.piiTasks).toBe(1);
    expect(JSON.stringify(calls)).not.toMatch(/number=2\b/);
    expect(JSON.stringify(card)).not.toContain("SECRET");
  } finally { f.close(); }
});

test("without a PII inventory dogfoodPrs still treats an incomplete task list as an unknown privacy inventory", async () => {
  const f = fixture(); try {
    const file = join(f.root, "hub.db"); board(file, bigBoard());
    const calls: string[][] = [];
    const prs = await dogfoodPrs("o/r", dogfoodTasks(file), 1000, 10000, ghWith(calls));
    expect(prs.available).toBe(false); expect(calls).toHaveLength(0);
  } finally { f.close(); }
});

// #1147 review (connector P2): a PR merged in the window keeps every linked task, even one last updated before `since`.
const siblingGh = (mergedAt: number): SdlcGh => async args => {
  if (args[0] === "repo") return { code: 0, stdout: '{"nameWithOwner":"o/r"}' };
  if (args[0] === "pr") return { code: 0, stdout: JSON.stringify([{ number: 12, mergedAt: at(mergedAt), createdAt: at(100) }]) };
  return { code: 1, stdout: "" };
};
const link = JSON.stringify({ repo: "o/r", pr: 12 });
const siblings = (): Row[] => [
  // proposed at 100, rejected once at 500, approved at 900: last updated before the window (since = 1000)
  { id: 1, created: 100, updated: 900, sdlc: link, history: '[{"at":100,"by":"x","event":"proposed"},{"at":500,"by":"x","event":"changes_requested"},{"at":900,"by":"x","event":"approved"}]' },
  // proposed at 2000, approved at 4000: inside the window
  { id: 2, created: 2000, updated: 4000, sdlc: link, history: '[{"at":2000,"by":"x","event":"proposed"},{"at":4000,"by":"x","event":"approved"}]' },
];

test("a PR merged in the window keeps its out-of-window sibling task, so lead time and first-pass approval are not computed from a partial set", async () => {
  const f = fixture(); try {
    board(join(f.root, "hub.db"), siblings());
    const card = await readDogfood(f.root, f.root, 1000, 10000, siblingGh(5000));
    const row = card.flow.prs.find(p => p.pr === 12)!;
    expect(row.tasks).toEqual([1, 2]);
    expect(row.proposeToApproveMs).toBe(3900); // approval 4000 minus the earliest proposal 100, not 4000 - 2000
    expect(row.firstPassApproval).toBe(0);     // the dropped task's earlier rejection still counts
    expect(card.sources.tasks).toMatchObject({ available: true, complete: true });
  } finally { f.close(); }
});

test("when the PR's linked tasks overflow their bound the PR evidence is unknown, never a value from a partial set", async () => {
  const f = fixture(); try {
    const many = Array.from({ length: 501 }, (_, i) => ({ id: i + 1, created: 100, updated: 200, sdlc: link, history: '[{"at":100,"by":"x","event":"proposed"},{"at":150,"by":"x","event":"approved"}]' }));
    board(join(f.root, "hub.db"), [...many, { id: 600, created: 2000, updated: 4000, sdlc: link, history: '[{"at":2000,"by":"x","event":"proposed"},{"at":4000,"by":"x","event":"approved"}]' }]);
    const card = await readDogfood(f.root, f.root, 1000, 10000, siblingGh(5000));
    const row = card.flow.prs.find(p => p.pr === 12)!;
    expect(card.sources.tasks!.complete).toBe(false);
    expect([row.proposeToApproveMs, row.firstPassApproval, row.reviewRounds, row.importantFindings]).toEqual([null, null, null, null]);
  } finally { f.close(); }
});

test("a task linked to the same PR number in another repository is read but never joins this repository's PR", async () => {
  const f = fixture(); try {
    board(join(f.root, "hub.db"), [...siblings(), { id: 3, created: 100, updated: 200, sdlc: JSON.stringify({ repo: "other/repo", pr: 12 }), history: '[{"at":100,"by":"x","event":"proposed"},{"at":150,"by":"x","event":"changes_requested"}]' }]);
    const row = (await readDogfood(f.root, f.root, 1000, 10000, siblingGh(5000))).flow.prs.find(p => p.pr === 12)!;
    expect(row.tasks).toEqual([1, 2]);
    expect(row.proposeToApproveMs).toBe(3900);
  } finally { f.close(); }
});

test("a malformed receipt on an out-of-window row cannot break the linked-task read", () => {
  const f = fixture(); try {
    const file = join(f.root, "hub.db");
    board(file, [...siblings(), { id: 4, created: 100, updated: 200, sdlc: "not json" }]);
    const r = dogfoodTasks(file, { since: 1000, until: 10000 }, [12]);
    expect(r.available).toBe(true); expect(r.data.map(t => t.id).sort()).toEqual([1, 2]);
  } finally { f.close(); }
});
const offline: SdlcGh = async () => ({ code: 1, stdout: "" });

test("ten newly created Pi cards retain distinct review and exit credit independently of PRs", async () => {
  const f = fixture(), file = join(f.root, "hub.db");
  try {
    const accept = { event: "accepted", by: "pi" }, done = { event: "done", by: "pi" };
    const approve = { event: "approved", by: "reviewer" }, changes = { event: "changes_requested", by: "reviewer" };
    const manual = { event: "reassigned", by: "user", owner: "other", reason: "manual" };
    const idle = { event: "reassigned", by: "hub", owner: "other", reason: "idle" };
    const escalate = { event: "escalated", by: "hub", from: "pi", owner: "other", reason: "rejections" };
    const cancel = { event: "cancelled", by: "user", supersededBy: "PRIVATE_REFERENCE" };
    const redo = [accept, done, changes, { event: "reopened", by: "hub" }, done, approve];
    const histories = [
      [accept, ...redo], redo, redo, redo, [accept, done, approve],
      [accept, done, manual, { event: "accepted", by: "other" }, { event: "done", by: "other" }, approve],
      [accept, manual], [accept, done, changes, accept, done, changes, escalate],
      [accept, { event: "idle sweep", by: "hub" }, idle], [accept, cancel],
    ];
    const row = (id: number, entries: object[], created = 1000): Row => ({
      id, created, updated: 1500, sdlc: JSON.stringify({ repo: "org/repo", pr: 121212 }),
      history: JSON.stringify(entries.map((entry, i) => ({ at: 1001 + i, note: "PRIVATE_NOTE", ...entry }))),
    });
    board(file, [...histories.map((h, i) => row(i + 1, h)),
      row(11, [accept, done, approve], 999), // active in the window but created before it
      { ...row(12, [{ event: "accepted", by: "hidden" }]), signals: '["pii_path"]' },
      row(13, []), { ...row(14, [accept, done, { ...approve, at: 2001 }]), created: 2001 },
    ]);
    const db = new Database(file);
    db.run("ALTER TABLE tasks ADD COLUMN class TEXT DEFAULT 'implement'");
    db.run("ALTER TABLE tasks ADD COLUMN owner TEXT DEFAULT 'pi'");
    db.run("ALTER TABLE tasks ADD COLUMN state TEXT DEFAULT 'approved'");
    db.run("UPDATE tasks SET class='plan' WHERE id=5");
    db.run("UPDATE tasks SET owner='other' WHERE id BETWEEN 6 AND 9");
    db.run("UPDATE tasks SET state='proposed' WHERE id BETWEEN 7 AND 9");
    db.run("UPDATE tasks SET state='cancelled' WHERE id=10");
    db.close();
    const report = await readDogfood(f.root, f.root, 1000, 2000, offline);
    // Independent totals for the ten listed cases. Only cards 1-5 remain approved for Pi.
    const expected = {
      pi: { accepted: 10, submitted: 7, approvedStillOwned: 5,
        firstVerdict: { approved: 1, changesRequested: 5, unknown: 1 },
        approvedImplementations: 4, approvedImplementationsFirstChangesRequested: 4,
        exits: { reassigned: 2, escalated: 1, idleSweep: 1, cancelledSuperseded: 1, cancelled: 0, unknown: 0 } },
      other: { accepted: 1, submitted: 1, approvedStillOwned: 1,
        firstVerdict: { approved: 1, changesRequested: 0, unknown: 0 },
        approvedImplementations: 1, approvedImplementationsFirstChangesRequested: 0,
        exits: { reassigned: 0, escalated: 0, idleSweep: 0, cancelledSuperseded: 0, cancelled: 0, unknown: 0 } },
    };
    expect(report.outcomes?.ownership).toMatchObject({ cards: 11, unknownHistory: 1, complete: true });
    expect(report.outcomes?.ownership.byPeer).toEqual(expected);
    for (const text of [JSON.stringify(report), formatDogfood(report).join("\n")]) {
      expect(text).not.toMatch(/PRIVATE_|121212|hidden|org\/repo/);
      expect(JSON.parse(text).outcomes.ownership.byPeer).toEqual(expected);
    }
  } finally { f.close(); }
});

test("retained refusals match each original only to a later completion on the same peer", async () => {
  const f = fixture(), file = join(f.root, "hub.db");
  try {
    const db = new Database(file);
    db.run(`CREATE TABLE deliveries (id TEXT, peer TEXT, state TEXT, created_at INTEGER, updated_at INTEGER,
      failure_cause TEXT, originals TEXT, out_json TEXT, reason TEXT)`);
    const insert = db.query("INSERT INTO deliveries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
    const add = (at: number, ids: string[], state = "completed", peer = "pi", updated = at, hidden = false) =>
      insert.run("DELIVERY_" + at, peer, state, at, updated, state === "completed" ? null : "adapter refused",
        JSON.stringify(ids.map(id => ({ id: "ORIGINAL_" + id, body: "PRIVATE_BODY", private: hidden }))),
        '[{"from":"digest","body":"PRIVATE_OUTPUT"}]', "PRIVATE_REASON");
    add(10, ["early"]);
    add(20, ["a", "b", "a"], "discarded");
    add(21, ["a", "early", "foreign", "late", "tie"], "failed");
    add(21, ["tie"]);
    add(22, ["a", "b", "another"]);
    add(23, ["foreign"], "completed", "other");
    add(24, ["late"], "completed", "pi", 101);
    add(25, ["unmatched"], "failed", "other");
    add(26, ["unmatched"], "completed", "other");
    add(27, ["hidden"], "failed", "secretpeer", 27, true);
    db.close();
    const read = () => readDogfood(f.root, f.root, 1, 100, offline);
    const report = await read();
    const expected = {
      pi: { refusedAttempts: 2, fullyMatchedAttempts: 1, refusedOriginals: 7, matchedOriginals: 3, unmatchedOriginals: 4 },
      other: { refusedAttempts: 1, fullyMatchedAttempts: 1, refusedOriginals: 1, matchedOriginals: 1, unmatchedOriginals: 0 },
    };
    expect(report.outcomes?.retries).toMatchObject({ scope: "retained_journal", mayBePruned: true, complete: true, byPeer: expected });
    expect(report.delivery.digests.value).toBe(10);
    for (const text of [JSON.stringify(report), formatDogfood(report).join("\n")]) {
      expect(text).not.toMatch(/PRIVATE_|DELIVERY_|ORIGINAL_|secretpeer|lost/i);
      expect(JSON.parse(text).outcomes.retries.byPeer).toEqual(expected);
    }
    const prune = new Database(file);
    prune.run("DELETE FROM deliveries WHERE created_at=22");
    prune.close();
    expect((await read()).outcomes?.retries).toMatchObject({ mayBePruned: true, byPeer: { pi: {
      fullyMatchedAttempts: 0, unmatchedOriginals: 7,
    } } });
    const cap = new Database(file);
    cap.run(`WITH RECURSIVE nums(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM nums WHERE n<10001)
      INSERT INTO deliveries SELECT 'cap', 'pi', 'completed', 40, 40, NULL, '[{"id":"ORIGINAL_CAP"}]', '[]', NULL FROM nums`);
    cap.close();
    expect((await read()).outcomes?.retries).toMatchObject({ available: true, complete: false, byPeer: null });
  } finally { f.close(); }
});
test("the CLI emits only the public peer summary in JSON and text when journal metadata is unavailable", async () => {
  const f = fixture(), file = join(f.root, "hub.db"), now = Date.now() - 1000;
  try {
    board(file, [{ id: 881122, created: now, updated: now, history: JSON.stringify([
      { at: now, by: "worker", event: "accepted", note: "PRIVATE_COMMENT" },
      { at: now, by: "worker", event: "done", requestHead: "f".repeat(40) },
    ]) }]);
    const db = new Database(file);
    db.run("ALTER TABLE tasks ADD COLUMN owner TEXT DEFAULT 'worker'");
    db.run("ALTER TABLE tasks ADD COLUMN state TEXT DEFAULT 'approved'");
    db.run("ALTER TABLE tasks ADD COLUMN class TEXT DEFAULT 'plan'");
    db.close();
    const env = { HOME: f.root, AGENTHUB_HOME: join(f.root, "hub"), AGENTHUB_PROJECT_DIR: f.root,
      AGENTHUB_STATE_DIR: f.root, PATH: f.root, TERM: "dumb" };
    for (const json of [true, false]) {
      const result = await spawnMainCli(["report", "--dogfood", "--since", "7d", ...(json ? ["--json"] : [])],
        { cwd: f.root, env }, 5000);
      expect(result.code, result.stderr).toBe(0);
      const outcomes = JSON.parse(result.stdout).outcomes;
      expect(outcomes.ownership.byPeer.worker).toMatchObject({
        accepted: 1, submitted: 1, approvedStillOwned: 1, firstVerdict: { unknown: 1 },
      });
      expect(outcomes.retries.byPeer).toBe(json ? null : "unknown");
      expect(JSON.stringify(outcomes)).not.toMatch(/881122|PRIVATE_|f{40}/);
    }
  } finally { f.close(); }
});
test("a grouped refusal can match several completions, but none that preceded the refusal", async () => {
  const f = fixture(), file = join(f.root, "hub.db");
  try {
    const db = new Database(file);
    // Deliberately no output, body or reason columns. Use only retained metadata.
    db.run(`CREATE TABLE deliveries (peer TEXT, state TEXT, created_at INTEGER, updated_at INTEGER,
      failure_cause TEXT, originals TEXT)`);
    db.run(`INSERT INTO deliveries VALUES
      ('pi', 'failed', 1, 10, 'adapter refused', '[{"id":"a"},{"id":"b"}]'),
      ('pi', 'completed', 2, 3, NULL, '[{"id":"a"}]'),
      ('pi', 'completed', 11, 12, NULL, '[{"id":"b"}]'),
      ('pi', 'failed', 13, 13, 'peer offline', '[{"id":"ignored"}]')`);
    const read = async () => (await readDogfood(f.root, f.root, 1, 25, offline)).outcomes!.retries;
    try {
      expect((await read()).byPeer?.pi).toMatchObject({ refusedAttempts: 1, fullyMatchedAttempts: 0, unmatchedOriginals: 1 });
      db.run(`INSERT INTO deliveries VALUES ('pi', 'completed', 14, 15, NULL, '[{"id":"a"}]')`);
      expect((await read()).byPeer?.pi).toMatchObject({ refusedAttempts: 1, fullyMatchedAttempts: 1, unmatchedOriginals: 0 });
      db.run(`UPDATE deliveries SET originals='[{"id":null}]' WHERE created_at=14`);
      expect(await read()).toMatchObject({ complete: false, byPeer: null });
    } finally { db.close(); }
  } finally { f.close(); }
});

for (const overlap of [true, false]) test("#2304 isolated PR siblings on a 501-task board, window overflow " + overlap, async () => {
  const f = fixture();
  try {
    const noise = Array.from({ length: 499 }, (_, i) => ({
      id: i + 3, created: 100, updated: overlap ? 3000 : 300,
      sdlc: JSON.stringify({ repo: "other/repo", pr: 12 }), history: "[]",
    }));
    const rows = siblings();
    const older = JSON.parse(rows[0]!.history!);
    older.splice(1, 0, { at: 400, event: "done", by: "x" });
    rows[0]!.history = JSON.stringify(older);
    if (overlap) rows[0]!.updated = 3000;
    rows[0]!.sdlc = JSON.stringify({ repo: "O/R", pr: 12 });
    const file = join(f.root, "hub.db");
    board(file, [...rows, ...noise]);
    const card = await readDogfood(f.root, f.root, 1000, 10000, siblingGh(5000));
    const row = card.flow.prs.find(p => p.pr === 12)!;
    expect(row.tasks).toEqual([1, 2]);
    expect(row.proposeToApproveMs).toBe(3900);
    expect(row.firstPassApproval).toBe(0);
    expect(row.reviewRounds).toBeGreaterThan(0);
    expect(row.importantFindings).toBe(0);
    const db = new Database(file);
    db.run("UPDATE tasks SET history='[]' WHERE id=1");
    db.close();
    const missing = await readDogfood(f.root, f.root, 1000, 10000, siblingGh(5000));
    expect(missing.flow.prs.find(p => p.pr === 12)?.reviewRounds).toBeNull();
    expect(dogfoodTasks(file, {since: 1000, until: 10000}, [], {repo:"o/r",pr:12}, {remaining: 1}).complete).toBe(false);
  } finally { f.close(); }
});
