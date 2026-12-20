// #2295: a hub guard that refuses the done path after the managed commit must reach the owner's receipt as a completion refusal with its own
// cause, while an arbitrary failure on the same path stays withheld. The cases live in their own file so the pre-existing receipt tests stay
// byte-identical (docs/sdlc.md "Test integrity (#481 S4)").
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HubGuardRefusal, POST_EFFECT_CAUSE_TEXT, PostEffectFailure } from "../src/hub/tool-refusal.ts";
import { PiToolReceipts } from "../src/pi/tool-receipts.ts";

const dirs: string[] = [];
const ledgers: PiToolReceipts[] = [];
// Each ledger closes before its directory goes: close() waits for the receipt writes still in flight.
afterEach(async () => { for (const ledger of ledgers.splice(0)) await ledger.close(); while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });
const TOKEN = "ghp_2295secretvalue";

function rig(): { lines: string[]; call: (error: unknown) => Promise<string> } {
  const dir = mkdtempSync(join(tmpdir(), "pi-receipt-guard-2295-"));
  dirs.push(dir);
  const lines: string[] = [];
  const receipts = new PiToolReceipts(join(dir, "hub.db"), { warn: line => lines.push(line) });
  ledgers.push(receipts);
  receipts.setRegistered(name => name === "hub_task_done");
  let n = 0;
  const call = (error: unknown) => receipts.execute("session-1", `call-${++n}`, "hub_task_done", { task: 1411 }, () => Promise.reject(error));
  return { lines, call };
}

describe("#2295 a hub guard that refused after the managed commit", () => {
  test("reaches the caller receipt with its own cause, and the log line carries the code only", async () => {
    const { lines, call } = rig();
    // The shape the premature-review guard throws on the done path: the owner needs the blocker, not "withheld".
    const guard = new HubGuardRefusal("premature review: required check check (ubuntu-latest): not successful on current head (task #1411)");
    const failure = PostEffectFailure.completionRefused(guard);
    const receipt = await call(failure);
    expect(receipt).toContain("error: tool outcome is uncertain; stop and reconcile it, do not repeat the effect");
    expect(receipt).toContain(`${POST_EFFECT_CAUSE_TEXT["completion-refused"]}. premature review: required check check (ubuntu-latest): not successful on current head (task #1411)`);
    expect(receipt).not.toContain("withheld");
    expect(lines).toEqual(["pi tool hub_task_done stayed unsettled: completion-refused"]);   // the code, never the guard text
    // The failure's own message stays the fixed wording, so an ordinary handler or JSON never reaches the detail.
    expect(failure.message).toBe(POST_EFFECT_CAUSE_TEXT["completion-refused"]);
    expect(JSON.stringify(failure)).not.toContain("premature review");
  });

  // The receipt's own rendering, guard by guard. That the production guards arrive here through Tasks.done is shown in
  // test/task-worktree-guard-2295.test.ts, which files a real managed handoff for each.
  test("the receipt renders any guard's text, bounds a long one, and keeps the detail from a handler that did not verify the owner", async () => {
    const { call } = rig();
    for (const text of ["task #1411: its check is still running; its result comes as a task message", "task #1411: review changed during re-file; retry on current work"]) {
      const receipt = await call(PostEffectFailure.completionRefused(new HubGuardRefusal(text)));
      expect(receipt).toContain(text);
      expect(receipt).not.toContain("withheld");
    }
    const long = "task #1411: " + "y".repeat(1200);
    const receipt = await call(PostEffectFailure.completionRefused(new HubGuardRefusal(long)));
    const detail = receipt.split(`${POST_EFFECT_CAUSE_TEXT["completion-refused"]}. `)[1]?.slice(0, -1);
    expect(detail?.length).toBe(512);
    expect(detail).toContain(" [...truncated...] ");
    // Only Tasks can say that the caller still owns a public task on a public turn; without that the detail is for the receipt alone.
    expect(PostEffectFailure.completionRefused(new HubGuardRefusal("task #1411: refused")).ownerDetail).toBeUndefined();
    expect(PostEffectFailure.completionRefused(new HubGuardRefusal("task #1411: refused"), true).ownerDetail).toBe("task #1411: refused");
  });

  test("an arbitrary failure on the same path stays withheld and names no cause", async () => {
    const { lines, call } = rig();
    // Not a hub guard: its message could be a subprocess output or a credential, so neither sink may show it.
    const receipt = await call(new Error(`fatal: could not read ${TOKEN}`));
    expect(receipt).toContain("(withheld: ");
    expect(receipt).not.toContain(TOKEN);
    expect(receipt).not.toContain("premature review");
    expect(lines).toEqual(["pi tool hub_task_done stayed unsettled: withheld"]);
  });
});

test("#2295 local rendering never reads the raw completion error or unverified detail", async () => {
  const { taskToolError } = await import("../src/adapters/local-worker.ts");
  const guard = new HubGuardRefusal("task #1411: pending checks");
  const unverified = PostEffectFailure.completionRefused(guard);
  const verified = PostEffectFailure.completionRefused(guard, true);
  for (const failure of [unverified, verified]) failure.message = TOKEN;
  const fixed = `error: ${POST_EFFECT_CAUSE_TEXT["completion-refused"]}`;
  expect(taskToolError(false)(guard)).toBe(fixed);
  expect(taskToolError(false)(unverified)).toBe(fixed);
  expect(taskToolError(true)(verified)).toBe(fixed);
  expect(taskToolError(false)(verified)).toBe(fixed + ". task #1411: pending checks");
});
