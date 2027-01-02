import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../src/hub/board.ts";
import { personEnv } from "../src/hub/child-process.ts";
import { ControlClient } from "../src/hub/control-client.ts";
import { DEFAULT_CONFIG, startDaemon } from "../src/hub/daemon.ts";
import { realPath } from "../src/hub/project.ts";
import { Registry } from "../src/hub/registry.ts";
import { gitProject } from "./fakes/git-project.ts";
import { untilReturnDeadlineMsSleep5P1 as until } from "./helpers/until.ts";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

function home() {
  const root = realPath(mkdtempSync(join(tmpdir(), "ahub-conversation-")));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  for (const key of ["HOME", "AGENTHUB_HOME", "AMEM_HOME", "CLAUDE_CONFIG_DIR", "KIMI_CODE_HOME"] as const) {
    const previous = process.env[key];
    const dir = join(root, key);
    mkdirSync(dir);
    process.env[key] = dir;
    cleanup.push(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  return root;
}

async function project(base: string, name: string, conductor = "claude") {
  const cwd = join(base, name);
  mkdirSync(cwd);
  gitProject(cwd);
  mkdirSync(join(cwd, ".agenthub"));
  writeFileSync(join(cwd, ".agenthub", "config.json"), "{}");
  const registry = new Registry();
  const { id, stateDir } = registry.register(cwd);
  registry.close();
  mkdirSync(stateDir, { recursive: true });
  const board = new Board(join(stateDir, "hub.db"));
  cleanup.push(() => board.close());
  const task = board.propose("user", { title: "synthetic spec", class: "test" });
  const daemon = await startDaemon({
    cwd, stateDir, projectId: id, controlPort: 0, codexAppPort: 0, codexProxyPort: 0, configWatch: false, notifier: () => {},
    boundedTools: { specEdit: async () => ({ code: 0, stdout: JSON.stringify({ data: { repository: {
      issue: { number: 7, lastEditedAt: null, updatedAt: "2026-12-01T00:00:00Z" },
    } } }) }) },
    config: { ...DEFAULT_CONFIG, roles: { [conductor]: ["conductor"], [conductor === "claude" ? "codex" : "claude"]: ["planner"] },
      roster: { ...DEFAULT_CONFIG.roster, claude: true, codex: true, kimi: false, qwen: false, jcode: false, pi: false, local: false },
      memory: { ...DEFAULT_CONFIG.memory, enabled: false, native: false }, inference: { ...DEFAULT_CONFIG.inference, enabled: false },
      mlx: { ...DEFAULT_CONFIG.mlx, enabled: false }, task_sweep: { ...DEFAULT_CONFIG.task_sweep, enabled: false },
      pi: { ...DEFAULT_CONFIG.pi, enabled: false, auto_start: false }, research: { ...DEFAULT_CONFIG.research, enabled: false },
      approvals: { ...DEFAULT_CONFIG.approvals, notify: false }, snapshots: { ...DEFAULT_CONFIG.snapshots, enabled: false } },
  });
  cleanup.push(() => daemon.stop());
  const attach = async () => {
    const peer = await ControlClient.connect(stateDir, { role: "peer", peer: "claude", channel: true, projectRoot: cwd });
    cleanup.push(() => peer.close());
    expect(await until(() => daemon.bus.stateOf("claude") === "idle")).toBe(true);
  };
  return { cwd, stateDir, id, board, task, attach, read: () => board.get(task.id)! };
}

type Project = Awaited<ReturnType<typeof project>>;

// Real CLI against only the temporary daemon. The issue metadata comes from the fixture port.
async function cli(shell: Project, args: string[]) {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli/main.ts"), ...args], {
    cwd: shell.cwd, env: { ...personEnv(), CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: crypto.randomUUID(),
      AGENTHUB_PROJECT_DIR: shell.cwd, AGENTHUB_STATE_DIR: shell.stateDir },
    stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, out, err };
}

const accept = (p: Project) => ["sdlc", "accept", String(p.task.id), "--issue", "7", "--repo", "owner/project"];
function accepted(p: Project) {
  expect(p.read().sdlc?.acceptance?.issue).toBe(7);
  expect(p.read().history.at(-1)).toMatchObject({ by: "claude", event: "spec accepted" });
  expect(p.read().history.at(-1)?.note).toContain("on the person's instruction");
}

test("#2702 AC1 a second shell records the conductor while another session is attached", async () => {
  const selected = await project(home(), "selected");
  await selected.attach();
  const result = await cli(selected, accept(selected));
  expect(result.code, result.err).toBe(0);
  accepted(selected);
}, 30000);

for (const allowed of [true, false]) test("#2702 AC2 the selected project decides who conducts, allowed " + allowed, async () => {
  const root = home(), origin = await project(root, "origin"), selected = await project(root, "selected", allowed ? "claude" : "codex");
  const before = [origin.read(), selected.read()];
  const result = await cli(origin, ["--project", selected.id, ...accept(selected)]);
  expect(origin.read()).toEqual(before[0]);
  if (allowed) {
    expect(result.code, result.err).toBe(0);
    accepted(selected);
  } else {
    expect(result.code).not.toBe(0);
    expect(result.err).toContain("configured conductor");
    expect(selected.read()).toEqual(before[1]);
  }
}, 30000);
