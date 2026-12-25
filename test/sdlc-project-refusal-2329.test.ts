import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../src/hub/board.ts";
import { ControlClient } from "../src/hub/control-client.ts";
import { DEFAULT_CONFIG, startDaemon } from "../src/hub/daemon.ts";
import { realPath } from "../src/hub/project.ts";
import { Registry } from "../src/hub/registry.ts";
import { shellQuote } from "../src/primitives.ts";
import { outputCliRunner } from "./helpers/output-cli-runner.ts";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

async function fixture() {
  const base = realPath(mkdtempSync(join(tmpdir(), "ahub-2329-")));
  cleanup.push(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, "B's project"), stateDir = join(root, ".agenthub/state"), other = join(base, "A");
  for (const dir of [root, other]) {
    mkdirSync(join(dir, ".agenthub/state"), { recursive: true });
    writeFileSync(join(dir, ".agenthub/config.json"), "{}");
  }
  writeFileSync(join(root, ".agenthub/sdlc.toml"), 'mode = "enforce"\n');
  const registry = new Registry(join(base, "home/registry.db"));
  const project = registry.register(root, stateDir);
  registry.close();
  const daemon = await startDaemon({ cwd: root, stateDir, projectId: project.id, controlPort: 0, codexAppPort: 0, codexProxyPort: 0,
    releaseHostAdmission: async () => ({ admitted: true, current: () => true, close: async () => {} }),
    config: { ...DEFAULT_CONFIG, roles: { claude: ["conductor"] }, budget: { ...DEFAULT_CONFIG.budget, kimi_tokens_5h: 0 },
      memory: { ...DEFAULT_CONFIG.memory, enabled: false, native: false }, snapshots: { ...DEFAULT_CONFIG.snapshots, enabled: false },
      inference: { ...DEFAULT_CONFIG.inference, enabled: false }, mlx: { ...DEFAULT_CONFIG.mlx, enabled: false } } });
  cleanup.push(() => daemon.stop());
  const board = new Board(join(stateDir, "hub.db"));
  cleanup.push(() => board.close());
  const run = (cwd: string) => outputCliRunner({ root: cwd, bin: base, wrapper: join(import.meta.dir, "../src/cli/main.ts") });
  return { root, other, base, board, daemon, stateDir, run, env: { AGENTHUB_HOME: join(base, "home") },
    notice: "Commands apply to project " + shellQuote(root) + "\n" };
}

test("#2329 a paused release names the selected project only outside it", async () => {
  const { root, base, other, board, daemon, stateDir, run, env, notice } = await fixture();
  const release = board.newRelease("quota", "Train", 1);
  board.updateRelease(release.id, { state: "active", train: { history: [] } }, 0);
  const task = board.propose("user", { title: "fix", class: "implement" });
  board.update(task.id, "user", "accepted", { state: "in_progress" });
  board.update(task.id, "user", "approved", { state: "approved" });
  board.plan(task.id, "user", { release: release.id }, 0);
  daemon.bus.add({ id: "kimi", state: "idle", start: async () => {}, stop: async () => {}, deliver: async () => {} });
  const person = await ControlClient.connect(stateDir, { role: "console" });
  cleanup.push(() => person.close());
  expect(await person.request({ t: "pause", peer: "kimi" })).toMatchObject({ ok: true });
  const cut = ["sdlc", "train", "cut", String(release.id), "1"];
  const stderr = "ahub: release cut deferred: kimi: manual pause; ahub resume kimi; kimi: no quota source; inspect ahub budget and ahub budget set <peer> <0..1>; stop or resume the paused peer; the person can use ahub release drop or explicitly disable lifecycle mode before retrying; see where the release train stands before any retry\n";
  const alias = join(base, "alias");
  symlinkSync(root, alias);
  expect(await run(root)(cut, env)).toEqual({ code: 1, stdout: "", stderr });
  expect(await run(root)(["--project", alias, ...cut], env)).toEqual({ code: 1, stdout: "", stderr });
  expect(await run(other)(["--project", root, ...cut], env)).toEqual({ code: 1, stdout: "", stderr: stderr + notice });
  const missing = ["sdlc", "train", "report", "999"];
  const refused = await run(root)(missing, env);
  expect(refused.code).toBe(1);
  expect(await run(other)(["--project", root, ...missing], env)).toEqual({ ...refused, stderr: refused.stderr + notice });
  const report = await run(other)(["--project", root, "sdlc", "status", "--json"], env);
  expect(report.code, report.stderr).toBe(0);
  expect(report.stderr).toBe("");
  expect(JSON.parse(report.stdout)).toBeDefined();
});

test("#2329 a conductor's refused build receipt names the selected project", async () => {
  const { root, other, board, run, env, notice } = await fixture();
  const task = board.propose("user", { title: "build", class: "implement" });
  board.update(task.id, "user", "assigned", { owner: "claude", sdlc: { repo: "owner/repo", issue: 7, stage: "intent" } });
  const record = ["sdlc", "record", String(task.id), '{"stage":"build"}'];
  const caller = { ...env, AGENTHUB_PEER_ID: "claude" };
  const stderr = `ahub: task #${task.id}: SDLC build entry blocked: spec not accepted (person: ahub sdlc accept ${task.id} --issue 7). The configured conductor may run this on your instruction in its session.; see where the task's lifecycle receipt and history stands before any retry\n`;
  expect(await run(root)(record, caller)).toEqual({ code: 1, stdout: "", stderr });
  expect(await run(other)(["--project", root, ...record], caller)).toEqual({ code: 1, stdout: "", stderr: stderr + notice });
});
