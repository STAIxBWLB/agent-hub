// Coded failures use fixed wording. Managed completion detail belongs only in the Pi receipt.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { POST_EFFECT_CAUSE_TEXT, PostEffectFailure, PreEffectToolRefusal, type PostEffectCause } from "../src/hub/tool-refusal.ts";
import type { SdlcGh } from "../src/hub/sdlc.ts";
import { managedTaskPullRequest } from "../src/hub/task-pr.ts";
import { PiToolReceipts } from "../src/pi/tool-receipts.ts";

const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });
const CODES = Object.keys(POST_EFFECT_CAUSE_TEXT) as PostEffectCause[];
/** A token-like string anywhere in a receipt or a log line means a sink read an error message. */
const TOKEN = "ghp_2002secretvalue";
const HEAD = "a".repeat(40);
const PR = { repo: "example/repo", branch: "task/7-x", commit: HEAD, task: 7 };

function rig(): { receipts: PiToolReceipts; lines: string[]; call: (error: unknown, name?: string) => Promise<string> } {
  const dir = mkdtempSync(join(tmpdir(), "pi-receipts-2002-"));
  dirs.push(dir);
  const lines: string[] = [];
  const receipts = new PiToolReceipts(join(dir, "hub.db"), { warn: line => lines.push(line) });
  // The hub re-points this on every launch; here the registry knows one tool, so anything else must log as "unknown".
  receipts.setRegistered(name => name === "hub_task_done");
  let n = 0;
  const call = (error: unknown, name = "hub_task_done") => receipts.execute("session-1", `call-${++n}`, name, { task: 1411 }, () => Promise.reject(error));
  return { receipts, lines, call };
}

describe("a coded post-effect failure", () => {
  test("every cause reaches the receipt wording and its own log line", async () => {
    const { lines, call } = rig();
    for (const code of CODES) {
      const receipt = await call(new PostEffectFailure(code));
      expect(receipt).toContain("error: tool outcome is uncertain; stop and reconcile it, do not repeat the effect");
      expect(receipt).toContain(`(PostEffectFailure: ${POST_EFFECT_CAUSE_TEXT[code]})`);
      expect(receipt).not.toContain("withheld");
      expect(lines.at(-1)).toBe(`pi tool hub_task_done stayed unsettled: ${code}`);
    }
    expect(lines).toHaveLength(CODES.length);
    expect(CODES.length).toBeGreaterThan(4);
  });

  test("only the caller receipt includes the sanitized and bounded managed completion refusal", async () => {
    const { lines, call } = rig();
    const text = '[agent-hub message from "user"] ' + "x".repeat(1000) + " Update the covering spec or add spec_ack.";
    const failure = PostEffectFailure.completionRefused(new PreEffectToolRefusal(text));
    const receipt = await call(failure);
    const prefix = POST_EFFECT_CAUSE_TEXT["completion-refused"] + ". ";
    const detail = receipt.split(prefix)[1]?.slice(0, -1);
    expect(detail?.length).toBe(512);
    expect(detail?.startsWith('> [agent-hub message from "user"]')).toBe(true);
    expect(detail).toContain(" [...truncated...] ");
    expect(detail?.endsWith(" Update the covering spec or add spec_ack.")).toBe(true);
    expect(failure.message).toBe(POST_EFFECT_CAUSE_TEXT["completion-refused"]);
    expect(JSON.stringify(failure)).not.toContain("agent-hub message");
    expect(lines).toEqual(["pi tool hub_task_done stayed unsettled: completion-refused"]);
  });

  test("a hint the daemon appends to message changes neither sink", async () => {
    const plain = rig(), hinted = rig();
    const bearing = await plain.call(new PostEffectFailure("check-runner-busy"));
    const drifted = new PostEffectFailure("check-runner-busy");
    (drifted as { message: string }).message += ` [delivery held; hub delivery ids d1,d2; hint for ${TOKEN}]`;
    expect(await hinted.call(drifted)).toBe(bearing);
    expect(hinted.lines).toEqual(plain.lines);
    expect(hinted.lines[0]).toBe("pi tool hub_task_done stayed unsettled: check-runner-busy");
  });

  test("an authority change during the awaited PR lookup keeps its code", async () => {
    const { lines, call } = rig();
    let calls = 0;
    const run: SdlcGh = async () => ({ code: 0, stdout: "[]" });
    const failure = await managedTaskPullRequest({ ...PR, current: () => { calls += 1; if (calls > 1) throw new PostEffectFailure("authority-changed"); } }, run).catch(error => error);
    expect(failure).toBeInstanceOf(PostEffectFailure);
    expect((failure as PostEffectFailure).cause).toBe("authority-changed");
    const receipt = await call(failure);
    expect(receipt).toContain(POST_EFFECT_CAUSE_TEXT["authority-changed"]);
    expect(lines[0]).toBe("pi tool hub_task_done stayed unsettled: authority-changed");
  });
});

describe("anything else", () => {
  test("a rejected runner in the PR lookup stays withheld in both sinks", async () => {
    const { lines, call } = rig();
    const failure = await managedTaskPullRequest({ ...PR, current: () => {} }, async () => { throw new Error(`gh exited 1: authentication failed for ${TOKEN}`); }).catch(error => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(PostEffectFailure);
    const receipt = await call(failure);
    expect(receipt).toContain("(withheld: ");
    expect(receipt).not.toContain(TOKEN);
    expect(receipt).not.toContain("authentication");
    expect(lines[0]).toBe("pi tool hub_task_done stayed unsettled: withheld");
    expect(lines[0]).not.toContain(TOKEN);
  });

  test("a nonzero exit from the PR lookup runner stays withheld", async () => {
    const { lines, call } = rig();
    const failure = await managedTaskPullRequest({ ...PR, current: () => {} }, async () => ({ code: 1, stdout: "" })).catch(error => error);
    expect(failure).not.toBeInstanceOf(PostEffectFailure);
    const receipt = await call(failure);
    expect(receipt).toContain("(withheld: ");
    expect(lines[0]).toBe("pi tool hub_task_done stayed unsettled: withheld");
  });

  test("a plain Error carrying a token-like string reaches neither sink", async () => {
    const { lines, call } = rig();
    const receipt = await call(new Error(`Authorization: Bearer ${TOKEN}`));
    expect(receipt).not.toContain(TOKEN);
    expect(receipt).not.toContain("Authorization");
    expect(lines.join("\n")).not.toContain(TOKEN);
    expect(lines[0]).toBe("pi tool hub_task_done stayed unsettled: withheld");
  });

  test("an error name its thrower chose reaches neither sink", async () => {
    const { lines, call } = rig();
    class Mystery extends Error { override name = "SneakyToken"; }
    const receipt = await call(new Mystery(`boom for ${TOKEN}`));
    expect(receipt).not.toContain("SneakyToken");
    expect(receipt).not.toContain(TOKEN);
    expect(receipt).toContain("(withheld: ");
    expect(lines.join("\n")).not.toContain("SneakyToken");
    expect(lines[0]).toBe("pi tool hub_task_done stayed unsettled: withheld");
  });

  test("a re-launched peer's roster replaces the cached check on the shared ledger", async () => {
    // The ledger survives a Pi re-launch; only the roster moves (for example hub_task_wait appears after task_sweep is enabled).
    const dir = mkdtempSync(join(tmpdir(), "pi-receipts-2002-relaunch-")); dirs.push(dir);
    const lines: string[] = [];
    const receipts = new PiToolReceipts(join(dir, "hub.db"), { warn: line => lines.push(line) });
    let n = 0;
    const call = (name: string) => receipts.execute("session-1", `call-${++n}`, name, {}, () => Promise.reject(new PostEffectFailure("authority-changed")));
    receipts.setRegistered(name => name === "hub_task_done");
    await call("hub_task_wait");
    expect(lines.at(-1)).toBe("pi tool unknown stayed unsettled: authority-changed");
    receipts.setRegistered(name => name === "hub_task_done" || name === "hub_task_wait");
    await call("hub_task_wait");
    expect(lines.at(-1)).toBe("pi tool hub_task_wait stayed unsettled: authority-changed");
    receipts.setRegistered(name => name === "hub_task_done");
    await call("hub_task_wait");
    expect(lines.at(-1)).toBe("pi tool unknown stayed unsettled: authority-changed");
  });

  test("a tool name the request chose is never logged", async () => {
    const { lines, call } = rig();
    const receipt = await call(new PostEffectFailure("completion-refused"), "evil_tool_name");
    expect(lines[0]).toBe("pi tool unknown stayed unsettled: completion-refused"); // not in the registry
    expect(receipt).not.toContain("evil_tool_name");
  });
});
