import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../src/hub/board.ts";
import { ControlClient } from "../src/hub/control-client.ts";
import { loadConfig, startDaemon } from "../src/hub/daemon.ts";
import { newEnvelope, USER } from "../src/hub/envelope.ts";
import { readEvents } from "../src/hub/events.ts";
import { realPath } from "../src/hub/project.ts";
import { gitProject } from "./fakes/git-project.ts";
import { gitHubGitSyncExpectOk as git } from "./helpers/shell-helpers.ts";
import { untilExpectTries500Sleep10P1 as until } from "./helpers/until.ts";

const peer = "claude-worker";

// Exercise the daemon's actual chatTask and taskHintAllowed, including the launch environment
// and the accounting callbacks. Only the native executable is a fixture.
test("#1732 Claude implementer attributes chat to the host launch and fences earlier CLI audits", async () => {
  const cwd = realPath(mkdtempSync(join(tmpdir(), "ahub-impl-attribution-")));
  const stateDir = join(cwd, ".agenthub", "state"), bin = join(cwd, "bin"), home = join(cwd, "home");
  const started = join(cwd, "started"), finish = join(cwd, "finish"), log = join(cwd, "calls");
  const fake = join(import.meta.dir, "fakes/fake-claude-implementer.ts");
  const previous = { HOME: process.env.HOME, AMEM_HOME: process.env.AMEM_HOME, AGENTHUB_HOME: process.env.AGENTHUB_HOME,
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, PATH: process.env.PATH };
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined, client: ControlClient | undefined;
  try {
    mkdirSync(stateDir, { recursive: true }); mkdirSync(home); mkdirSync(bin);
    Object.assign(process.env, { HOME: home, AMEM_HOME: join(home, "memory"), AGENTHUB_HOME: join(home, "hub"),
      CLAUDE_CONFIG_DIR: join(home, ".claude"), PATH: bin + ":" + previous.PATH });
    gitProject(cwd);
    git(cwd, "worktree", "add", "-qb", "worker", join(cwd, ".worktrees", peer));
    writeFileSync(join(bin, "claude"), `#!${process.execPath}
if (process.argv.includes("--version")) { console.log("2.1.309 (Claude Code)"); process.exit(0); }
await Bun.write(${JSON.stringify(started)}, process.env.AGENTHUB_TASK_ID ?? "none");
while (!await Bun.file(${JSON.stringify(finish)}).exists()) await Bun.sleep(5);
process.argv = [process.execPath, ${JSON.stringify(fake)}, ${JSON.stringify(log)}, "success", ...process.argv.slice(2)];
await import(${JSON.stringify(fake)});
`, { mode: 0o700 });
    writeFileSync(join(cwd, ".agenthub/config.local.json"), JSON.stringify({
      instances: { [peer]: { kind: "claude", roles: ["implementer"], start_mode: "headless", worktree: ".worktrees/" + peer, permission_mode: "ask" } },
      roles: { [peer]: ["implementer"] }, roster: { [peer]: true }, memory: { enabled: false, native: false },
      inference: { enabled: false }, snapshots: { enabled: false }, mlx: { enabled: false },
      pi: { enabled: false, auto_start: false }, task_sweep: { enabled: false }, batch_ms: 0,
    }));
    const board = new Board(join(stateDir, "hub.db"));
    try {
      const active = board.propose(USER, { title: "active", class: "test" });
      board.update(active.id, peer, "accepted", { state: "in_progress", owner: peer });
      const other = board.propose(USER, { title: "other", class: "test" });
      board.update(other.id, USER, "assigned", { owner: peer });
    } finally { board.close(); }
    daemon = await startDaemon({ cwd, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0, configWatch: false, agentDrift: false, config: loadConfig(cwd) });
    client = await ControlClient.connect(stateDir, { role: "console", projectRoot: cwd });
    expect(await client.request({ t: "start", peer })).toMatchObject({ ok: true });
    const events = () => readEvents(join(stateDir, "events.jsonl")).filter(e => "peer" in e && e.peer === peer);
    const audits = [];
    for (const task of [undefined, "2", "01"]) {
      const offset = events().length, at = Date.now() - 1;
      const rows = () => events().slice(offset);
      daemon.bus.publish(newEnvelope(USER, "test", { to: [peer], ...(task ? { refs: { task } } : {}) }));
      await until(() => existsSync(started) && readFileSync(started, "utf8").length > 0, "owned child");
      const start = rows().find(e => e.type === "turn_start");
      if (start?.type !== "turn_start") throw new Error("missing turn_start");
      expect(readFileSync(started, "utf8")).toBe(task === "01" ? "none" : task ?? "1");
      if (task !== "01") {
        const id = crypto.randomUUID();
        mkdirSync(join(stateDir, "cli-audit"), { recursive: true });
        writeFileSync(join(stateDir, "cli-audit", id + ".json"), JSON.stringify({ v: 1, id, at, peer, command: "status", outcome: "run" }));
        await until(() => rows().some(e => e.type === "agent_cli"), "audit drain");
        audits.push(rows().find(e => e.type === "agent_cli"));
      }
      writeFileSync(finish, "");
      await until(() => rows().some(e => e.type === "turn_end"), "turn end");
      const measured = rows().filter(e => e.type === "tokens" || e.type === "usage" || e.type === "turn_end");
      expect(measured.map(e => e.type)).toEqual(["tokens", "usage", "turn_end"]);
      expect(measured[0]).toMatchObject({ n: 10 });
      expect(measured[1]).toMatchObject({ source: "claude_result", totalTokens: 10 });
      for (const row of measured) {
        if (task === "01") expect(row.attribution).not.toBe("launch_env");
        else expect(row).toMatchObject({ turn: start.turn, task: Number(task ?? 1), attribution: task ? "delivery" : "launch_env" });
      }
      rmSync(finish); rmSync(started);
    }
    // Both commands predate their dispatch. Only task 1 is in progress at the drain.
    expect(audits).toMatchObject([{ attribution: "single_open", task: 1 }, { attribution: "single_open", task: 1 }]);
    for (const audit of audits) expect(audit).not.toHaveProperty("turn");
  } finally {
    writeFileSync(finish, "");
    client?.close();
    await daemon?.stop();
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    rmSync(cwd, { recursive: true, force: true });
  }
}, 20_000);
