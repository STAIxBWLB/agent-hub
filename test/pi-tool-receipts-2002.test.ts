import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PreEffectToolRefusal } from "../src/hub/tool-refusal.ts";
import { PiToolReceipts } from "../src/pi/tool-receipts.ts";

// #2002 S1: hub task 1380 committed Pi's worktree inside hub_task_done and then answered "tool outcome is uncertain" twice, with no line in
// the hub log naming the cause. The hub's own post-commit failures (Tasks.worktreeHandoff, src/hub/tasks.ts) are plain Errors, not
// PreEffectToolRefusal, so the ledger's catch replaced every one of them with one fixed string. The receipt must still never repeat an effect,
// but the class and the message now travel beside the refusal and are logged once.

const REFUSAL = "error: tool outcome is uncertain; stop and reconcile it, do not repeat the effect";
const UNDONE = "hub_task_done for task #1380: managed branch was pushed; PR outcome is unavailable; inspect GitHub before retrying hub_task_done";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "pi-receipts-2002-"));
  return { dir, file: join(dir, "hub.db") };
}

test("#2002 S1 a post-effect failure keeps its class and message and is logged once, and its receipt still never repeats", async () => {
  const f = fixture(), lines: string[] = [];
  let ledger = new PiToolReceipts(f.file, { warn: line => lines.push(line) });
  let effects = 0;
  try {
    const uncertain = await ledger.execute("session-1", "call-1", "hub_task_done", { id: 1380 }, async () => { effects++; throw new Error(UNDONE); });
    expect(effects).toBe(1);
    expect(uncertain).toBe(`${REFUSAL} (Error: ${UNDONE})`); // the fixed refusal leads, so the text can never read as a settled outcome
    expect(lines).toEqual([`pi tool hub_task_done stayed unsettled: ${uncertain}`]);
    // The same call id is the same effect: it stays refused without running again, and the row keeps no error text (#254), so the repeat
    // reads the plain refusal while the cause stays in the answer above and in the log.
    const repeat = await ledger.execute("session-1", "call-1", "hub_task_done", { id: 1380 }, async () => { effects++; return "ok"; });
    expect(repeat).toStartWith("error: previous tool outcome is uncertain");
    expect(repeat).not.toContain("managed branch was pushed");
    expect(effects).toBe(1);
    expect(ledger.unsettled).toBe(true);
    expect(lines).toHaveLength(1); // one line per failed call, never one per retry
    await ledger.close();
    // A restart keeps the refusal; the effect still never replays.
    ledger = new PiToolReceipts(f.file, { warn: line => lines.push(line) });
    expect(await ledger.execute("session-1", "call-1", "hub_task_done", { id: 1380 }, async () => { effects++; return "ok"; })).toStartWith("error: previous tool outcome is uncertain");
    expect(effects).toBe(1);
    expect(ledger.unsettled).toBe(true);
    expect(lines).toHaveLength(1);
  } finally { await ledger.close(); rmSync(f.dir, { recursive: true, force: true }); }
});

test("#2002 S1 the cause is one bounded screened line: credentials and URL userinfo never reach the log or a receipt", async () => {
  const f = fixture(), lines: string[] = [];
  const ledger = new PiToolReceipts(f.file, { warn: line => lines.push(line) });
  try {
    const leaky = await ledger.execute("s", "c", "bash", { command: "git push" }, async () => {
      const error = new Error(`push failed for https://x-access-token:ghp_abcdefghijklmnop@github.com/o/r.git with Authorization: Bearer abcdefghijkl and token=supersecretvalue\n\tat frame`);
      error.name = "HubGitError";
      throw error;
    });
    expect(leaky).toStartWith(`${REFUSAL} (HubGitError: `); // the class, never the generic "Error"
    for (const secret of ["ghp_abcdefghijklmnop", "supersecretvalue", "abcdefghijkl", "x-access-token"]) expect(leaky).not.toContain(secret);
    expect(leaky).toContain("redacted");
    expect(leaky).not.toContain("\n"); // one line: control characters are folded, so a log line stays one line
    expect(lines.at(-1)).toStartWith("pi tool bash stayed unsettled: ");
    expect(lines.at(-1)).not.toContain("ghp_abcdefghijklmnop");
    // A runaway message is bounded, and a throw with no message or an unusable name still labels itself.
    const long = await ledger.execute("s", "c2", "bash", {}, async () => { throw new Error("x".repeat(5_000)); });
    expect(long.length).toBeLessThan(400);
    expect(await ledger.execute("s", "c3", "bash", {}, async () => { throw {}; })).toBe(`${REFUSAL} (Object)`);
    expect(await ledger.execute("s", "c4", "bash", {}, async () => { throw Object.assign(new Error(""), { name: "bad name with spaces" }); })).toBe(`${REFUSAL} (Error)`);
    // An unusable tool name never reaches the log line unshaped.
    await ledger.execute("s", "c5", "bad tool name\nwith newline", {}, async () => { throw new Error("x"); });
    expect(lines.at(-1)).toStartWith("pi tool tool stayed unsettled: ");
  } finally { await ledger.close(); rmSync(f.dir, { recursive: true, force: true }); }
});

test("#2002 S1 a proven pre-effect refusal still settles its receipt with its exact error and writes no failure line", async () => {
  const f = fixture(), lines: string[] = [];
  const ledger = new PiToolReceipts(f.file, { warn: line => lines.push(line) });
  let effects = 0;
  try {
    const refused = await ledger.execute("s", "c", "hub_task_done", { id: 1 }, async () => { effects++; throw new PreEffectToolRefusal("task authority changed before the worktree commit"); });
    expect(refused).toBe("error: task authority changed before the worktree commit");
    expect(await ledger.execute("s", "c", "hub_task_done", { id: 1 }, async () => { effects++; return "ok"; })).toBe(refused);
    expect(effects).toBe(1);
    expect(ledger.unsettled).toBe(false); // a pre-effect refusal is settled, exactly as before
    expect(lines).toEqual([]); // and it is not a post-effect failure, so nothing is logged for it
  } finally { await ledger.close(); rmSync(f.dir, { recursive: true, force: true }); }
});

test("#2002 S1 a throwing log sink never changes a receipt", async () => {
  const f = fixture();
  const ledger = new PiToolReceipts(f.file, { warn: () => { throw new Error("the log is gone"); } });
  let effects = 0;
  try {
    const uncertain = await ledger.execute("s", "c", "hub_task_done", { id: 1 }, async () => { effects++; throw new Error("lost reply after the board write"); });
    expect(uncertain).toBe(`${REFUSAL} (Error: lost reply after the board write)`);
    expect(effects).toBe(1);
    expect(ledger.unsettled).toBe(true);
  } finally { await ledger.close(); rmSync(f.dir, { recursive: true, force: true }); }
});
