import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectTerminals, recordTerminalLaunch, shellQuote, type CommandResult } from "../src/cli/terminal-recovery.ts";
import { terminalOpener } from "../src/hub/terminal-open.ts";

const root = "/tmp/project-1811";
const worktreeId = "repo::/tmp/project-1811";
const session = "session-1811";
const PANE_ENV = ["ORCA_TERMINAL_HANDLE", "ORCA_WORKTREE_ID", "ORCA_PANE_KEY", "ORCA_TAB_ID", "ORCA_WORKSPACE_ID", "AGENTHUB_LAUNCH_ID", "AGENTHUB_INSTANCE_ID"] as const;

const terminal = (overrides: Record<string, unknown> = {}) => ({ handle: "term-old", incarnationId: "inc-old", worktreeId, worktreePath: root, connected: true, orphaned: false, ...overrides });

function fake(commands: (argv: readonly string[]) => CommandResult) {
  const calls: string[][] = [];
  return { calls, runner: async (argv: readonly string[]) => { calls.push([...argv]); return commands(argv); } };
}

async function withEnv<T>(env: Partial<Record<(typeof PANE_ENV)[number], string>>, body: () => Promise<T>): Promise<T> {
  const saved = Object.fromEntries(PANE_ENV.map((name) => [name, process.env[name]]));
  for (const name of PANE_ENV) delete process.env[name];
  Object.assign(process.env, env);
  try { return await body(); }
  finally { for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value; }
}

const identity = (pid: number) => pid === process.pid ? "launcher-live" : undefined;

async function launched(paneEnv: Record<string, string>) {
  const stateDir = mkdtempSync(join(tmpdir(), "ahub-pane-1811-"));
  const original = terminal();
  const { runner } = fake(() => ({ result: { terminal: original } }));
  const row = await withEnv({ ORCA_TERMINAL_HANDLE: original.handle, ORCA_WORKTREE_ID: worktreeId, ...paneEnv }, () =>
    recordTerminalLaunch("codex", root, stateDir, "instance-1811", { runner, processIdentity: identity }, () => true));
  return { stateDir, row: row!, file: join(stateDir, "terminal-recovery.json") };
}

/**
 * Orca after the handle changed, in the shape live Orca 1.4.283 answers: the list row carries tabId and leafId (the pane key
 * is `tabId:leafId`, no paneKey or workspaceId field), and `show` carries neither.
 */
const reassigned = (listExtra: Record<string, unknown>, showExtra: Record<string, unknown> = { agentIdentity: "codex" }) => {
  const next = terminal({ handle: "term-new", incarnationId: "inc-new", ...showExtra });
  return fake((argv) => argv[1] === "list" ? { result: { terminals: [{ ...next, ...listExtra }] } } : { result: { terminal: next } });
};

test("#1811 AC2 a launch from an Orca pane records the pane key, tab id and workspace id", async () => {
  const { row, file } = await launched({ ORCA_PANE_KEY: "tab-1:leaf-1", ORCA_TAB_ID: "tab-1", ORCA_WORKSPACE_ID: "ws-1" });
  expect(row).toMatchObject({ handle: "term-old", paneKey: "tab-1:leaf-1", tabId: "tab-1", workspaceId: "ws-1" });
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual([row]);
});

test("#1811 AC1 a pane that exports no pane identity records none, and an oversized value is dropped", async () => {
  const plain = await launched({});
  expect(Object.keys(plain.row)).not.toContain("paneKey");
  const big = await launched({ ORCA_PANE_KEY: "k".repeat(300), ORCA_TAB_ID: "tab-1" });
  expect(big.row.paneKey).toBeUndefined();
  expect(big.row.tabId).toBe("tab-1");
});

test("#1811 AC2 recovery finds the pane by its key when the handle is gone", async () => {
  const { stateDir } = await launched({ ORCA_PANE_KEY: "tab-1:leaf-1" });
  const orca = reassigned({ tabId: "tab-1", leafId: "leaf-1" });
  const found = await inspectTerminals(root, { codex: session }, { runner: orca.runner, processIdentity: identity, stateDir, instanceId: "instance-1811" });
  expect(found.blockers).toEqual([]);
  expect(found.byPeer.codex).toMatchObject({ handle: "term-new", incarnationId: "inc-new" });
});

test("#1811 a different pane, a row without tab and leaf, or no recorded key binds nothing by pane", async () => {
  const { stateDir } = await launched({ ORCA_PANE_KEY: "tab-1:leaf-1" });
  for (const listExtra of [{ tabId: "tab-1", leafId: "leaf-2" }, { tabId: "tab-2", leafId: "leaf-1" }, { tabId: "tab-1" }, {}]) {
    const orca = reassigned(listExtra);
    const found = await inspectTerminals(root, { codex: session }, { runner: orca.runner, processIdentity: identity, stateDir, instanceId: "instance-1811" });
    expect(found.byPeer.codex).toBeUndefined();
    expect(found.manualRequired).toBe(true);
  }
  const bare = await launched({});
  const orca = reassigned({ tabId: "tab-1", leafId: "leaf-1" });
  const none = await inspectTerminals(root, { codex: session }, { runner: orca.runner, processIdentity: identity, stateDir: bare.stateDir, instanceId: "instance-1811" });
  expect(none.byPeer.codex).toBeUndefined();
});

test("#1811 a pane the person reused for a plain shell is never bound by its key", async () => {
  const { stateDir } = await launched({ ORCA_PANE_KEY: "tab-1:leaf-1" });
  for (const showExtra of [{ agentIdentity: undefined }, { agentIdentity: "claude" }]) {
    const orca = reassigned({ tabId: "tab-1", leafId: "leaf-1" }, showExtra);
    const found = await inspectTerminals(root, { codex: session }, { runner: orca.runner, processIdentity: identity, stateDir, instanceId: "instance-1811" });
    expect(found.byPeer.codex).toBeUndefined();
    expect(found.manualRequired).toBe(true);
  }
});

test("#1811 AC5 the opener lands an extra implementer in its own worktree and the base peer in the project's", async () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "ahub-open-1811-")));
  const stateDir = join(cwd, "state"); mkdirSync(stateDir);
  const instanceRoot = join(cwd, ".worktrees", "impl-2");
  const argv = [process.execPath, "/pkg/main.ts", "--project", cwd, "codex"], line = argv.map(shellQuote).join(" ");
  const calls: string[][] = [];
  const run = async (args: readonly string[]) => {
    calls.push([...args]);
    return (args[0] === "worktree"
      ? { result: { worktrees: [{ id: "wt-base", path: cwd }, { id: "wt-inst", path: instanceRoot }], totalCount: 2, truncated: false } }
      : { result: { terminal: { handle: "term-1" } } }) as never;
  };
  const opener = terminalOpener({ template: [], cwd, stateDir, env: { ORCA_WORKTREE_ID: "wt-base" }, run });
  expect(await opener.open("extra", argv, instanceRoot)).toEqual({ ok: true, via: "orca" });
  expect(calls.at(-1)).toEqual(["terminal", "create", "--worktree", "id:wt-inst", "--command", line, "--title", "extra", "--json"]);
  expect(await opener.open("base", argv)).toEqual({ ok: true, via: "orca" });
  expect(calls.at(-1)!.slice(0, 4)).toEqual(["terminal", "create", "--worktree", "id:wt-base"]);
  expect(await opener.open("same", argv, cwd)).toEqual({ ok: true, via: "orca" });
  expect(calls.at(-1)!.slice(0, 4)).toEqual(["terminal", "create", "--worktree", "id:wt-base"]);
  // An instance root Orca does not know falls back to the project root.
  expect(await opener.open("unknown", argv, join(cwd, ".worktrees", "other"))).toEqual({ ok: true, via: "orca" });
  expect(calls.at(-1)!.slice(0, 4)).toEqual(["terminal", "create", "--worktree", "id:wt-base"]);
});

test("#1811 AC1 outside Orca the opener reads nothing from Orca", async () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "ahub-open-1811-")));
  const stateDir = join(cwd, "state"); mkdirSync(stateDir);
  const calls: string[][] = [];
  const opener = terminalOpener({ template: [], cwd, stateDir, env: {}, run: async (args) => { calls.push([...args]); return {} as never; } });
  expect(await opener.open("t", ["x"], join(cwd, ".worktrees", "impl-2"))).toMatchObject({ ok: false });
  expect(calls).toEqual([]);
});
