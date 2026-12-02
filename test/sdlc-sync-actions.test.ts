import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Board } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import { Tasks } from "../src/hub/tasks.ts";
import { BasePeer } from "../src/hub/peers.ts";
import { loadRouting } from "../src/hub/routing.ts";
import { sdlcConfig } from "../src/hub/sdlc.ts";
import { planSdlcSync } from "../src/hub/sdlc-sync.ts";

// #1856 T4: the opt-in sync actions. Closing needs roadmap apply authority, merged evidence, no unsettled card and no open checklist item.
const H = (c: string) => c.repeat(40);
const bodies: Record<number, { body: string; state: string }> = {
  10: { body: "all done", state: "OPEN" },
  11: { body: "slices\n- [x] a\n- [ ] b", state: "OPEN" },
  12: { body: "done", state: "OPEN" },
  13: { body: "done", state: "OPEN" },
  14: { body: "done", state: "CLOSED" },
};
const gh = (async (args: string[]) => {
  if (args[0] === "pr") return { code: 0, stdout: JSON.stringify([{ number: 100, headRefOid: H("a") }, { number: 101, headRefOid: H("b") }, { number: 102, headRefOid: H("c") }]) };
  if (args[0] === "issue") { const view = bodies[Number(args[2])]; return view ? { code: 0, stdout: JSON.stringify(view) } : { code: 1, stdout: "" }; }
  return { code: 1, stdout: "" };
}) as never;
const card = (id: number, state: string, issue: number, pr?: number, pii = false) => ({ id, state, pii, repo: "o/r", issue, ...(pr ? { pr } : {}) });
const plan = (cards: ReturnType<typeof card>[], over: Record<string, unknown> = {}) => planSdlcSync({ repository: "o/r", authority: "person", gh, tasks: [], closeSettled: { cards }, ...over });

test("an issue with an unchecked item is skipped and a fully merged, settled one is planned for closing", async () => {
  const result = await plan([card(1, "approved", 10, 100), card(2, "approved", 11, 101)]);
  expect(result.closes.map(close => close.issue)).toEqual([10]);
  expect(result.closeSkipped).toEqual([{ issue: 11, reason: expect.stringContaining("unchecked") }]);
});

test("an issue whose approved task has no confirmed merge is skipped, as is one with an unsettled or private linked card", async () => {
  const result = await plan([
    card(1, "approved", 12, 999), // approved, but its PR is not in the merged list
    card(2, "approved", 13, 102), card(3, "in_progress", 13), // a linked card is still unsettled
    card(4, "approved", 10, 100), card(5, "in_progress", 10, undefined, true), // a private card blocks without being named
    card(6, "approved", 14, 101), // already closed
  ]);
  expect(result.closes).toEqual([]);
  expect(result.closeSkipped.map(row => row.issue).sort()).toEqual([10, 13]);
  expect(JSON.stringify(result)).not.toContain('"5"');
});

test("closing is not planned unless asked for", async () => {
  const result = await planSdlcSync({ repository: "o/r", authority: "person", gh, tasks: [] });
  expect(result.closes).toEqual([]);
});

test("the roadmap refresh is planned only when the files are tracked, and its digest moves the fingerprint", async () => {
  const render = (text: string) => async () => ({ json: text, markdown: text });
  const base = { repository: "o/r", authority: "person", gh, tasks: [] };
  const untracked = await planSdlcSync({ ...base, roadmap: { tracked: false, render: render("a") } });
  expect(untracked.roadmap).toBeUndefined();
  expect(untracked.roadmapSkipped).toContain("not tracked");
  const tracked = await planSdlcSync({ ...base, roadmap: { tracked: true, render: render("a") } });
  expect(tracked.roadmap?.files).toEqual(["docs/roadmap.json", "docs/roadmap.md"]);
  expect((await planSdlcSync({ ...base, roadmap: { tracked: true, render: render("b") } })).fingerprint).not.toBe(tracked.fingerprint);
  const failing = await planSdlcSync({ ...base, roadmap: { tracked: true, render: async () => { throw new Error("x"); } } });
  expect(failing.roadmap).toBeUndefined();
  expect(failing.unavailable).toContain("roadmap");
});

const clean: (() => void)[] = [];
afterEach(() => { for (const close of clean.splice(0).reverse()) close(); });
class ActionsPeer extends BasePeer { async start() { this.setState("idle"); } async stop() { this.setState("offline"); } async deliver() {} }
async function fixture(githubWrite: "off" | "conductor") {
  const cwd = mkdtempSync(join(tmpdir(), "ahub-sync-actions-")), board = new Board(join(cwd, "hub.db")), bus = new Bus({ batchMs: 0 }), calls: string[][] = [];
  clean.push(() => { bus.closeJournal(); board.close(); rmSync(cwd, { recursive: true, force: true }); });
  for (const id of ["claude", "codex"]) { const peer = new ActionsPeer(id); bus.add(peer); await peer.start(); }
  const tasks = new Tasks({ cwd, project: "sync-actions", repository: "o/r", board, bus, roles: { claude: ["conductor"], codex: ["implementer"] }, notify: () => {}, routing: () => loadRouting(cwd),
    sdlc: { config: () => sdlcConfig({ mode: "advise", required_checks: [] }) }, roadmapOrigin: () => "o/r", roadmapConfig: () => ({ github_mirror: false, github_write: githubWrite }),
    roadmapGh: async args => { calls.push(args); return { code: 0, stdout: "" }; } });
  return { tasks, calls };
}

test("closing is refused without roadmap apply authority and the refusal names the person's command", async () => {
  const off = await fixture("off");
  expect(() => off.tasks.closeSettledGate("claude")).toThrow(/ahub sdlc sync --close-settled-issues/);
  await expect(off.tasks.closeSettledIssue("claude", "o/r", 10)).rejects.toThrow(/require the person or the configured conductor/);
  expect(off.calls).toEqual([]);
  expect(() => off.tasks.closeSettledGate("codex")).toThrow(/person runs/);
  const on = await fixture("conductor");
  expect(on.tasks.closeSettledGate("claude")).toBe("o/r");
  await on.tasks.closeSettledIssue("claude", "o/r", 10);
  expect(on.calls).toEqual([["issue", "close", "10", "--repo", "o/r", "--reason", "completed"]]);
  expect(() => on.tasks.closeSettledGate("codex")).toThrow(/person runs/);
  await expect(on.tasks.closeSettledIssue("user", "o/other", 10)).rejects.toThrow(/origin changed/);
});
