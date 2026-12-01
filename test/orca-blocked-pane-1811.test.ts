import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OrcaPaneWatch, orcaAgentRunner } from "../src/hub/orca-state.ts";
import { needs } from "../src/ui/needs.ts";
import { attentionCommand } from "../src/cli/attention.ts";

type OrcaAgentRunner = ConstructorParameters<typeof OrcaPaneWatch>[0]["run"];
const PANE_UNACCEPTED_MS = 120_000; // the two minutes of AC3, as the spec states them, not read from the module
const pane = { handle: "term_abc", paneKey: "tab-1:leaf-1", worktreeId: "repo::/tmp/wt" };
/** Orca 1.4.283's `agent list --json` shape: result.agents[] with paneKey and state. */
const answer = (...rows: Record<string, unknown>[]) => JSON.stringify({ id: "x", ok: true, result: { agents: rows, hostScope: "local", truncated: false } });
const row = (state: string, paneKey = pane.paneKey) => ({ kind: "terminal", agent: "claude", state, paneKey, worktreeId: pane.worktreeId });

function fixture(reply: () => Promise<{ status: number; stdout: string }>) {
  const clock = { now: 1_800_000_000_000 };
  const calls: string[][] = [];
  const run: OrcaAgentRunner = async (argv) => { calls.push([...argv]); return reply(); };
  const watch = new OrcaPaneWatch({ run, now: () => clock.now });
  return { clock, calls, watch };
}

test("#1811 AC3 an unaccepted delivery in a pane Orca reports blocked raises one item, and it clears when the state changes", async () => {
  let state = "blocked";
  const f = fixture(async () => ({ status: 0, stdout: answer(row(state), row("working", "tab-2:leaf-2")) }));
  const queued = f.clock.now;
  await f.watch.check("codex", queued, pane);
  expect(f.calls).toEqual([]); // not yet two minutes
  f.clock.now += PANE_UNACCEPTED_MS;
  await f.watch.check("codex", queued, pane);
  expect(f.calls).toEqual([["agent", "list", "--json", "--worktree", `id:${pane.worktreeId}`]]);
  expect(f.watch.blocked()).toEqual([{ peer: "codex", handle: "term_abc", state: "blocked", since: f.clock.now }]);
  const items = needs({ panes: f.watch.blocked().map((b) => ({ peer: b.peer, handle: b.handle, since: b.since })) }, f.clock.now).items;
  expect(items).toEqual([{ kind: "pane", level: "act", peer: "codex", id: "term_abc", since: f.clock.now }]);
  expect(attentionCommand(items[0]!)).toBe("codex waits for you in Orca: orca terminal switch --terminal term_abc");
  state = "working";
  f.clock.now += 60_000;
  await f.watch.check("codex", queued, pane);
  expect(f.watch.blocked()).toEqual([]);
});

test("#1811 AC3 waiting counts too, and the delivery being accepted clears the item without a read", async () => {
  const f = fixture(async () => ({ status: 0, stdout: answer(row("waiting")) }));
  const queued = f.clock.now;
  f.clock.now += PANE_UNACCEPTED_MS;
  await f.watch.check("codex", queued, pane);
  expect(f.watch.blocked()).toHaveLength(1);
  const reads = f.calls.length;
  await f.watch.check("codex", undefined, pane);
  expect(f.watch.blocked()).toEqual([]);
  expect(f.calls.length).toBe(reads);
});

test("#1811 AC3 an error, a timeout, a bad shape, a missing row or another state raises nothing", async () => {
  const replies: (() => Promise<{ status: number; stdout: string }>)[] = [
    async () => { throw new Error("timed out"); },
    async () => ({ status: 1, stdout: answer(row("blocked")) }),
    async () => ({ status: 0, stdout: "not json" }),
    async () => ({ status: 0, stdout: JSON.stringify({ result: {} }) }),
    async () => ({ status: 0, stdout: answer(row("blocked", "tab-9:leaf-9")) }),
    async () => ({ status: 0, stdout: answer(row("blocked"), row("blocked")) }),
    async () => ({ status: 0, stdout: answer(row("done")) }),
  ];
  for (const reply of replies) {
    const f = fixture(reply);
    const queued = f.clock.now;
    f.clock.now += PANE_UNACCEPTED_MS;
    await f.watch.check("codex", queued, pane);
    expect(f.calls).toHaveLength(1);
    expect(f.watch.blocked()).toEqual([]);
  }
});

test("#1811 AC4 at most one read a minute per peer, and none for a peer without a recorded pane", async () => {
  const f = fixture(async () => ({ status: 0, stdout: answer(row("working")) }));
  const queued = f.clock.now;
  f.clock.now += PANE_UNACCEPTED_MS;
  for (let i = 0; i < 5; i++) { await f.watch.check("codex", queued, pane); f.clock.now += 10_000; }
  expect(f.calls).toHaveLength(1); // 50 s of checks, one read
  f.clock.now += 10_000;
  await f.watch.check("codex", queued, pane);
  expect(f.calls).toHaveLength(2); // the minute has passed
  await f.watch.check("claude", queued, pane); // another peer has its own gap
  expect(f.calls).toHaveLength(3);
  await f.watch.check("kimi", queued, undefined);
  await f.watch.check("kimi", undefined, pane);
  expect(f.calls).toHaveLength(3);
});

test("#1811 AC1 the default runner reads nothing when the executable is not on the path, and kills one that outlives the bound", async () => {
  await expect(orcaAgentRunner(() => "/nonexistent/orca-1811")(["agent", "list"], 1000)).rejects.toThrow("not on the path");
  const dir = mkdtempSync(join(tmpdir(), "ahub-orca-1811-"));
  const slow = join(dir, "orca"), fast = join(dir, "orca-fast");
  writeFileSync(slow, "#!/bin/sh\nsleep 30\n"); chmodSync(slow, 0o755);
  writeFileSync(fast, `#!/bin/sh\necho '${answer(row("blocked"))}'\n`); chmodSync(fast, 0o755);
  const started = Date.now();
  await expect(orcaAgentRunner(() => slow)(["agent", "list"], 300)).rejects.toThrow("timed out");
  expect(Date.now() - started).toBeLessThan(5000);
  const ok = await orcaAgentRunner(() => fast)(["agent", "list"], 5000);
  expect(ok.status).toBe(0);
  expect(JSON.parse(ok.stdout).result.agents[0].state).toBe("blocked");
});

test("#1811 due() is false before two minutes and for no delivery, true after", () => {
  const f = fixture(async () => ({ status: 0, stdout: answer() }));
  expect(f.watch.due(undefined)).toBe(false);
  expect(f.watch.due(f.clock.now)).toBe(false);
  expect(f.watch.due(f.clock.now - PANE_UNACCEPTED_MS)).toBe(true);
});
