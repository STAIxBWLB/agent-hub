import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PostEffectFailure, PreEffectToolRefusal } from "../src/hub/tool-refusal.ts";
import { PiToolReceipts } from "../src/pi/tool-receipts.ts";

// #2002 S1, hardened by #1409 finding 2: hub task 1380 committed Pi's worktree inside hub_task_done and then answered "tool outcome
// uncertain" twice with no line in the hub log naming the cause, because the ledger's catch replaced every non-PreEffectToolRefusal error with
// one fixed string. The receipt still never repeats an effect, and now it shows the class and, only for a failure the hub worded itself, its
// screened message; any other error's message is withheld, because a failed managed git push carries stderr that can hold a credential.

const REFUSAL = "error: tool outcome is uncertain; stop and reconcile it, do not repeat the effect";
const WITHHELD = "message withheld (a subprocess or storage failure, whose output may carry a credential)";
const UNDONE = "hub_task_done for task #1380: managed branch was pushed; PR outcome is unavailable; inspect GitHub before retrying hub_task_done";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "pi-receipts-2002-"));
  return { dir, file: join(dir, "hub.db") };
}

test("#2002 S1 a hub-worded post-effect failure keeps its class and message and is logged once, and its receipt still never repeats", async () => {
  const f = fixture(), lines: string[] = [];
  let ledger = new PiToolReceipts(f.file, { warn: line => lines.push(line) });
  let effects = 0;
  try {
    const uncertain = await ledger.execute("session-1", "call-1", "hub_task_done", { id: 1380 }, async () => { effects++; throw new PostEffectFailure(UNDONE); });
    expect(effects).toBe(1);
    expect(uncertain).toBe(`${REFUSAL} (PostEffectFailure: ${UNDONE})`); // the fixed refusal leads, so the text can never read as settled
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
    ledger = new PiToolReceipts(f.file, { warn: line => lines.push(line) });
    expect(await ledger.execute("session-1", "call-1", "hub_task_done", { id: 1380 }, async () => { effects++; return "ok"; })).toStartWith("error: previous tool outcome is uncertain");
    expect(effects).toBe(1);
    expect(ledger.unsettled).toBe(true);
    expect(lines).toHaveLength(1);
  } finally { await ledger.close(); rmSync(f.dir, { recursive: true, force: true }); }
});

test("#1409 round 7 a hint appended to the message after the throw never reaches the receipt or the hub log", async () => {
  const f = fixture(), lines: string[] = [];
  const ledger = new PiToolReceipts(f.file, { warn: line => lines.push(line) });
  try {
    const hint = "[agent-hub] a held delivery for pi is waiting: delivery d-9f3c (hub_inbox reads it)";
    const shown = await ledger.execute("s", "hinted", "hub_task_done", {}, async () => {
      const error = new PostEffectFailure("managed branch was pushed; the push failed (hub.log records its exit status and a fixed category); the commit is kept");
      // What the daemon does after a throw (daemon.ts:5098-5104): the hint is appended to the mutable message, not to the wording.
      error.message += `\n\n${hint}`;
      throw error;
    });
    expect(shown).toBe(`${REFUSAL} (PostEffectFailure: managed branch was pushed; the push failed (hub.log records its exit status and a fixed category); the commit is kept)`);
    expect(shown).not.toContain("d-9f3c");
    expect(shown).not.toContain("held delivery");
    expect(lines.at(-1)).toBe(`pi tool hub_task_done stayed unsettled: ${shown}`);
    expect(lines.at(-1)).not.toContain("d-9f3c");
  } finally { await ledger.close(); rmSync(f.dir, { recursive: true, force: true }); }
});

test("#1409 finding 2 an unmarked error's message is withheld from both the receipt and the log", async () => {
  const f = fixture(), lines: string[] = [];
  const ledger = new PiToolReceipts(f.file, { warn: line => lines.push(line) });
  try {
    // A failed managed git push throws with stderr in the message; a plain Error must never carry it to Pi or hub.log.
    const stderr = `error: failed to push some refs to 'https://x-access-token:ghp_abcdefghijklmnop@github.com/o/r.git' Authorization: Basic dXNlcjpwYXNzd29yZA== {"password": "s3cretValue"}`;
    const withheld = await ledger.execute("s", "c", "hub_task_done", {}, async () => { const error = new Error(stderr); error.name = "HubGitError"; throw error; });
    expect(withheld).toBe(`${REFUSAL} (HubGitError: ${WITHHELD})`);
    expect(withheld).not.toContain("ghp_");
    expect(withheld).not.toContain("s3cretValue");
    expect(withheld).not.toContain("dXNlcjpwYXNzd29yZA");
    expect(lines.at(-1)).toBe(`pi tool hub_task_done stayed unsettled: ${withheld}`);
    // #1409 round 4: no screening happens at this sink; the rule is that only the hub's own wording ever gets here (a subprocess's text
    // never does, because the worktree logs a fixed category). So a hub-worded failure is shown as written, folded to one line and capped.
    const marked = await ledger.execute("s", "c2", "hub_task_done", {}, async () => {
      throw new PostEffectFailure("push refused for task/7-pi: the remote branch moved or rejected it\n\tat frame");
    });
    expect(marked).toBe(`${REFUSAL} (PostEffectFailure: push refused for task/7-pi: the remote branch moved or rejected it at frame)`);
    expect(marked).not.toContain("\n"); // one line: control characters are folded, so a log line stays one line
    expect(lines.at(-1)).toBe(`pi tool hub_task_done stayed unsettled: ${marked}`);
    // A length beyond the cap is cut, and a credential shape is not special-cased any more: it can only arrive inside hub wording.
    const quoted = await ledger.execute("s", "c7", "hub_task_done", {}, async () => {
      throw new PostEffectFailure("x".repeat(2_000));
    });
    expect(quoted.length).toBeLessThan(400);
    // A runaway message is bounded, and a throw with no message or an unusable name still labels itself.
    const long = await ledger.execute("s", "c3", "hub_task_done", {}, async () => { throw new PostEffectFailure("x".repeat(5_000)); });
    expect(long.length).toBeLessThan(400);
    expect(await ledger.execute("s", "c4", "hub_task_done", {}, async () => { throw {}; })).toBe(`${REFUSAL} (Object: ${WITHHELD})`);
    expect(await ledger.execute("s", "c5", "hub_task_done", {}, async () => { throw Object.assign(new Error(""), { name: "bad name with spaces" }); })).toBe(`${REFUSAL} (Error: ${WITHHELD})`);
    // An unusable tool name never reaches the log line unshaped.
    await ledger.execute("s", "c6", "bad tool name\nwith newline", {}, async () => { throw new PostEffectFailure("x"); });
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
    const uncertain = await ledger.execute("s", "c", "hub_task_done", { id: 1 }, async () => { effects++; throw new PostEffectFailure("lost reply after the board write"); });
    expect(uncertain).toBe(`${REFUSAL} (PostEffectFailure: lost reply after the board write)`);
    expect(effects).toBe(1);
    expect(ledger.unsettled).toBe(true);
  } finally { await ledger.close(); rmSync(f.dir, { recursive: true, force: true }); }
});
