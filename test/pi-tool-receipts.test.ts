import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { PreEffectToolRefusal } from "../src/hub/tool-refusal.ts";
import { packPiShellResult, PiToolReceipts, PI_TOOL_RESULT_CAP } from "../src/pi/tool-receipts.ts";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("a person's oversized shell result stays within the cap and keeps its trusted exit code (#253)", () => {
  const small = packPiShellResult("human", 7);
  expect(JSON.parse(small)).toEqual({ kind: "user-bash-result", text: "human", exitCode: 7 });
  const packed = packPiShellResult("\0".repeat(300_000), 3);
  expect(packed.length).toBeLessThanOrEqual(PI_TOOL_RESULT_CAP);
  const parsed = JSON.parse(packed);
  expect(parsed.kind).toBe("user-bash-result");
  expect(parsed.exitCode).toBe(3); // the review's `head -c 30000 /dev/zero; exit 3` lost this
  expect(parsed.text.endsWith("\n[output truncated]")).toBe(true);
  const cancelled = packPiShellResult("x".repeat(200_000), null);
  expect(cancelled.length).toBeLessThanOrEqual(PI_TOOL_RESULT_CAP);
  expect(JSON.parse(cancelled).exitCode).toBeNull();
});

test("bounded shell status survives a persisted receipt replay (#253)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-shell-receipt-")), file = join(dir, "hub.db");
  let ledger = new PiToolReceipts(file), effects = 0;
  try {
    const output = await ledger.execute("shell-session", "nul-shell", "bash", { command: "head -c 30000 /dev/zero; exit 3" }, async () => {
      effects++; return packPiShellResult("\0".repeat(30_000), 3);
    });
    expect(output.length).toBeLessThanOrEqual(PI_TOOL_RESULT_CAP);
    expect(JSON.parse(output).exitCode).toBe(3);
    ledger.close(); ledger = new PiToolReceipts(file);
    const replay = await ledger.execute("shell-session", "nul-shell", "bash", { command: "head -c 30000 /dev/zero; exit 3" }, async () => { effects++; return "unexpected effect"; });
    expect(replay).toBe(output); expect(effects).toBe(1); expect(JSON.parse(replay).exitCode).toBe(3);
  } finally { ledger.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("Pi tool receipts dedupe concurrent effects and survive a daemon restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-receipts-")), file = join(dir, "hub.db");
  let ledger = new PiToolReceipts(file), calls = 0;
  try {
    const perform = async () => { calls++; await Bun.sleep(5); return "written"; };
    const a = ledger.execute("s", "c", "write", { path: "a" }, perform);
    const b = ledger.execute("s", "c", "write", { path: "a" }, perform);
    expect(await Promise.all([a,b])).toEqual(["written", "written"]);
    expect(calls).toBe(1);
    expect(await ledger.execute("s", "c", "write", { path: "b" }, perform)).toContain("different arguments");
    await ledger.close(); ledger = new PiToolReceipts(file);
    expect(await ledger.execute("s", "c", "write", { path: "a" }, perform)).toBe("written");
    expect(calls).toBe(1);
    expect(await ledger.execute("s", "uncertain", "bash", {}, async () => { calls++; throw new Error("lost reply"); })).toContain("uncertain");
    expect(await ledger.execute("s", "uncertain", "bash", {}, perform)).toContain("uncertain");
    expect(calls).toBe(2);
  } finally { await ledger.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("closing a Pi ledger fences new effects while its accepted effect settles", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-receipts-close-"));
  const ledger = new PiToolReceipts(join(dir, "hub.db"));
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => { release = resolve; });
  const effect = ledger.execute("s", "accepted", "write", {}, async () => { await barrier; return "done"; });
  const closing = ledger.close();
  let calls = 0;
  expect(await ledger.execute("s", "late", "write", {}, async () => { calls++; return "unexpected"; })).toContain("shutting down");
  release();
  expect(await effect).toBe("done");
  await closing;
  expect(calls).toBe(0);
  const reopened = new PiToolReceipts(join(dir, "hub.db"));
  expect(await reopened.execute("s", "accepted", "write", {}, async () => "unexpected")).toBe("done");
  await reopened.close(); rmSync(dir, { recursive: true, force: true });
});


test("only a proven pre-effect refusal settles a Pi receipt with its exact error, including after restart (#254)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-refusal-")), file = join(dir, "hub.db");
  let ledger = new PiToolReceipts(file), calls = 0;
  const db = new Database(file);
  try {
    const refused = async () => { calls++; throw new PreEffectToolRefusal("only its owner can do that"); };
    expect(await ledger.execute("s", "refused", "hub_task_done", { id: 1 }, refused)).toBe("error: only its owner can do that");
    expect(db.query("SELECT state,result FROM pi_tool_receipts WHERE call_id='refused'").get()).toEqual({ state: "done", result: "error: only its owner can do that" });
    await ledger.close(); ledger = new PiToolReceipts(file);
    expect(await ledger.execute("s", "refused", "hub_task_done", { id: 1 }, refused)).toBe("error: only its owner can do that");
    expect(calls).toBe(1);
    const forged = Object.assign(new Error("only its owner can do that"), { name: "PreEffectToolRefusal" });
    expect(await ledger.execute("s", "generic", "hub_task_done", { id: 1 }, async () => { throw forged; })).toContain("uncertain");
    expect(db.query("SELECT state FROM pi_tool_receipts WHERE call_id='generic'").get()).toEqual({ state: "pending" });
  } finally { await ledger.close(); db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("a post-effect failure and an unproven legacy pending receipt stay uncertain across restart (#254)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-post-effect-")), file = join(dir, "hub.db"), effect = join(dir, "effect.txt");
  let ledger = new PiToolReceipts(file), calls = 0;
  const db = new Database(file);
  try {
    const perform = async () => { calls++; writeFileSync(effect, "written"); throw new Error("lost reply after board write"); };
    expect(await ledger.execute("s", "legacy", "hub_task_accept", { id: 1 }, perform)).toContain("uncertain");
    expect(readFileSync(effect, "utf8")).toBe("written");
    expect(db.query("SELECT state,result FROM pi_tool_receipts WHERE call_id='legacy'").get()).toEqual({ state: "pending", result: null });
    await ledger.close(); ledger = new PiToolReceipts(file);
    expect(await ledger.execute("s", "legacy", "hub_task_accept", { id: 1 }, perform)).toContain("uncertain");
    expect(calls).toBe(1);
    expect(db.query("SELECT state,result FROM pi_tool_receipts WHERE call_id='legacy'").get()).toEqual({ state: "pending", result: null });
  } finally { await ledger.close(); db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("a refused Pi call whose settlement write fails stays pending and cannot repeat (#254)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-refusal-storage-")), file = join(dir, "hub.db");
  const ledger = new PiToolReceipts(file), db = new Database(file);
  let calls = 0;
  try {
    db.run("CREATE TRIGGER no_settlement BEFORE UPDATE ON pi_tool_receipts BEGIN SELECT RAISE(ABORT, 'storage failure'); END");
    const refused = async () => { calls++; throw new PreEffectToolRefusal("this operation requires the explicit conductor role"); };
    expect(await ledger.execute("s", "refused", "hub_task_assign", { id: 1 }, refused)).toContain("uncertain");
    expect(db.query("SELECT state,result FROM pi_tool_receipts WHERE call_id='refused'").get()).toEqual({ state: "pending", result: null });
    db.run("DROP TRIGGER no_settlement");
    expect(await ledger.execute("s", "refused", "hub_task_assign", { id: 1 }, refused)).toContain("uncertain");
    expect(calls).toBe(1);
  } finally { await ledger.close(); db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("#2247 migrated pending calls require exact confirmation, atomic audit and never replay", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-abandon-")), file = join(dir, "hub.db");
  const db = new Database(file), lines: string[] = [];
  db.run("CREATE TABLE pi_tool_receipts(session TEXT NOT NULL,call_id TEXT NOT NULL,fingerprint TEXT NOT NULL,state TEXT NOT NULL,result TEXT,PRIMARY KEY(session,call_id))");
  db.run("INSERT INTO pi_tool_receipts VALUES ('old','secret-call','legacy','pending',NULL),('old','done','fp','done','secret-result')");
  const open = () => new PiToolReceipts(file, { warn: line => lines.push(line) });
  let ledger = open(), calls = 0;
  try {
    ledger.setRegistered(name => name === "hub_task_done");
    const run = async () => { calls++; throw new Error("secret-failure"); };
    await ledger.execute("current", "c1", "hub_task_done", { task: "secret-argument" }, run);
    await ledger.execute("current", "c2", "secret-unregistered", {}, run);
    await ledger.close(); ledger = open();
    expect(ledger.unsettledCount).toBe(3);
    const list = ledger.previewAbandonment();
    expect(list.sessions).toEqual([{ session: "current", count: 2, tools: ["hub_task_done", "unknown"] }, { session: "old", count: 1, tools: ["unknown"] }]);
    expect(list.count).toBe(3);
    expect(list.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(ledger.previewAbandonment()).toEqual(list);
    db.run("UPDATE pi_tool_receipts SET call_id='changed' WHERE call_id='secret-call'");
    expect(() => ledger.abandon(list.fingerprint!, "user", 101)).toThrow();
    const confirm = ledger.previewAbandonment().fingerprint!;
    expect(confirm).not.toBe(list.fingerprint);
    db.run("CREATE TRIGGER fail_audit BEFORE INSERT ON pi_receipt_abandonments WHEN NEW.session='old' BEGIN SELECT RAISE(ABORT,'failed'); END");
    expect(() => ledger.abandon(confirm, "user", 102)).toThrow();
    expect(ledger.unsettledCount).toBe(3);
    expect(db.query("SELECT * FROM pi_receipt_abandonments").all()).toEqual([]);
    expect(lines.join(" ")).not.toContain("abandoned");
    db.run("DROP TRIGGER fail_audit");
    expect(ledger.abandon(confirm, "user", 103)).toEqual(list.sessions);
    expect(ledger.unsettled).toBe(false);
    expect(ledger.previewAbandonment()).toEqual({ count: 0, sessions: [] });
    expect(() => ledger.abandon(confirm, "user", 104)).toThrow();
    const audit = db.query("SELECT * FROM pi_receipt_abandonments ORDER BY session").all();
    expect(audit).toEqual([{ actor: "user", at: 103, session: "current", count: 2 }, { actor: "user", at: 103, session: "old", count: 1 }]);
    expect(JSON.stringify([list, audit, lines])).not.toContain("secret-");
    expect(lines.filter(line => line.includes("abandoned"))).toHaveLength(2);
    expect(db.query("SELECT state, result FROM pi_tool_receipts WHERE call_id='done'").get()).toEqual({ state: "done", result: "secret-result" });
    await ledger.close(); ledger = open();
    expect(ledger.unsettled).toBe(false);
    for (const task of ["secret-argument", "different"]) {
      expect(await ledger.execute("current", "c1", "hub_task_done", { task }, run)).toBe("error: Pi tool call abandoned by the person");
    }
    expect(calls).toBe(2);
  } finally { await ledger.close(); db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("#2247 in-flight tools and unfamiliar receipt states prevent abandonment", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-abandon-busy-")), file = join(dir, "hub.db");
  const ledger = new PiToolReceipts(file), db = new Database(file);
  const barrier = Promise.withResolvers<string>();
  try {
    await ledger.execute("s", "older", "write", {}, async () => { throw new Error(); });
    const confirm = ledger.previewAbandonment().fingerprint!;
    const work = ledger.execute("s", "busy", "write", {}, () => barrier.promise);
    expect(() => ledger.previewAbandonment()).toThrow();
    expect(() => ledger.abandon(confirm, "user", 1)).toThrow();
    barrier.resolve("settled"); await work;
    db.run("UPDATE pi_tool_receipts SET state='unknown' WHERE call_id='older'");
    expect(ledger.unsettled).toBe(true);
    expect(() => ledger.previewAbandonment()).toThrow();
    expect(() => ledger.abandon(confirm, "user", 2)).toThrow();
  } finally { barrier.resolve("settled"); await ledger.close(); db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("only the exact in-flight bridge call can be excluded from unsettled Pi receipts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-inspection-"));
  const ledger = new PiToolReceipts(join(dir, "hub.db"));
  try {
    expect(ledger.otherUnsettled("s", "call")).toBe(true);
    await ledger.execute("s", "call", "hub_checkpoint", {}, async () => {
      expect(ledger.otherUnsettled("s", "call")).toBe(false);
      expect(ledger.otherUnsettled("other", "call")).toBe(true);
      expect(ledger.otherUnsettled("s", "other")).toBe(true);
      return ledger.execute("s", "other", "hub_status", {}, async () => {
        expect(ledger.otherUnsettled("s", "call")).toBe(true);
        return "ok";
      });
    });
    expect(ledger.otherUnsettled("s", "call")).toBe(true);
  } finally { await ledger.close(); rmSync(dir, { recursive: true, force: true }); }
});
