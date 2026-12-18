import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Board } from "../src/hub/board.ts";
import { ControlClient } from "../src/hub/control-client.ts";
import { DEFAULT_CONFIG, startDaemon } from "../src/hub/daemon.ts";
import { realPath } from "../src/hub/project.ts";
import { gitProject } from "./fakes/git-project.ts";

// #2279 review: the person-step gate over the real control path, not only by calling the handler. The daemon derives the caller from the
// connection itself, so this pins that an agent's own tools connection cannot borrow the conductor's step, and that the conductor's own
// connection still reaches the tool.
const REFUSED = "only the console user or the configured conductor may run this SDLC step; ask the person to run it in a terminal";
const HEAD = "a".repeat(40);

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

async function fixture() {
  const root = realPath(mkdtempSync(join(tmpdir(), "ahub-step-socket-2279-"))), stateDir = join(root, "state");
  cleanup.push(() => rmSync(root, { recursive: true, force: true })); gitProject(root); mkdirSync(join(root, ".agenthub")); mkdirSync(stateDir);
  const board = new Board(join(stateDir, "hub.db"));
  const task = board.propose("user", { title: "person step over the control socket", class: "test" });
  board.update(task.id, "user", "assigned", { owner: "claude", reviewer: "user" });
  const history = board.get(task.id)!.history.length;
  board.close();
  const daemon = await startDaemon({ cwd: root, stateDir, projectId: "step-socket-fixture", controlPort: 0, codexAppPort: 0, codexProxyPort: 0, configWatch: false,
    config: { ...DEFAULT_CONFIG, roles: { claude: ["conductor"], codex: ["implementer"] },
      roster: { ...DEFAULT_CONFIG.roster, claude: true, codex: true, kimi: false, qwen: false, jcode: false, pi: false, local: false },
      memory: { ...DEFAULT_CONFIG.memory, enabled: false, native: false }, inference: { ...DEFAULT_CONFIG.inference, enabled: false }, mlx: { ...DEFAULT_CONFIG.mlx, enabled: false },
      snapshots: { ...DEFAULT_CONFIG.snapshots, enabled: false }, pi: { ...DEFAULT_CONFIG.pi, enabled: false, auto_start: false }, research: { ...DEFAULT_CONFIG.research, enabled: false },
      task_sweep: { ...DEFAULT_CONFIG.task_sweep, enabled: false }, specs: { ...DEFAULT_CONFIG.specs, enabled: false } } });
  cleanup.push(() => daemon.stop());
  const connect = async (peer: string) => { const client = await ControlClient.connect(stateDir, { role: "tools", peer, projectRoot: root }); cleanup.push(() => client.close()); return client; };
  const read = () => { const live = new Board(join(stateDir, "hub.db")); try { return live.get(task.id)!; } finally { live.close(); } };
  return { id: task.id, history, connect, read };
}

test("#2279 an agent's own tools connection cannot run the conductor's step or accept a departure, and the board stays unchanged", async () => {
  const f = await fixture(), codex = await f.connect("codex");
  expect(await codex.request({ t: "sdlc", op: "step", tool: "hub_sdlc_record", args: { id: f.id, receipt: { repo: "owner/repo", issue: 1 } } })).toMatchObject({ ok: false, error: REFUSED });
  expect(await codex.request({ t: "sdlc", op: "accept-departure", id: f.id, head: HEAD, reason: "person asked" })).toMatchObject({ ok: false, error: REFUSED });
  const after = f.read();
  expect(after.sdlc).toBeUndefined();
  expect(after.history.length).toBe(f.history);
});

test("#2279 the configured conductor's own connection reaches the step's tool, and the receipt is recorded under its name", async () => {
  const f = await fixture(), claude = await f.connect("claude");
  expect(await claude.request({ t: "sdlc", op: "step", tool: "hub_sdlc_record", args: { id: f.id, receipt: { repo: "owner/repo", issue: 1 } } })).toMatchObject({ ok: true });
  const after = f.read();
  expect(after.sdlc).toMatchObject({ repo: "owner/repo", issue: 1 });
  expect(after.history.at(-1)).toMatchObject({ by: "claude" });
  expect(after.history.length).toBeGreaterThan(f.history);
});
