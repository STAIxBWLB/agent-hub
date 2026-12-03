// #1830 S5l: the roadmap daemon rig that roadmap-daemon and roadmap-r3-daemon declared with the same text. The caller passes its own `cleanup` list (its afterEach drains it) and the values that differed: temp prefix, project id, fake `gh`, control-request timeout, CLI columns and CLI timeout. Push order is unchanged: temp dir, daemon stop, clients, board.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../../src/hub/board.ts";
import { DEFAULT_CONFIG, startDaemon } from "../../src/hub/daemon.ts";
import { ControlClient } from "../../src/hub/control-client.ts";
import { BasePeer } from "../../src/hub/peers.ts";
import { realPath } from "../../src/hub/project.ts";
import { sdlcConfig } from "../../src/hub/sdlc.ts";
import { gitProject } from "../fakes/git-project.ts";
import { spawnMainCli } from "./cli-spawn.ts";

class FixturePeer extends BasePeer {
  async start() { this.setState("idle"); }
  async stop() { this.setState("offline"); }
  async deliver() {}
}

export type RoadmapRigOptions = { prefix: string; projectId: string; gh?: (args: string[]) => Promise<{ code: number; stdout: string }>; opTimeoutMs: number; columns: string; cliTimeoutMs: number };

export function roadmapDaemonRig(cleanup: (() => unknown)[]) {
  return async function roadmapFixture(options: RoadmapRigOptions) {
    const cwd = realPath(mkdtempSync(join(tmpdir(), options.prefix))), stateDir = join(cwd, ".agenthub/state"), home = join(cwd, "home");
    cleanup.push(() => rmSync(cwd, { recursive: true, force: true }));
    gitProject(cwd); mkdirSync(join(cwd, ".agenthub"), { recursive: true }); mkdirSync(home);
    writeFileSync(join(cwd, ".agenthub/config.local.json"), '{"instances":{}}\n');
    const daemon = await startDaemon({ cwd, stateDir, projectId: options.projectId, controlPort: 0, codexAppPort: 0, codexProxyPort: 0, configWatch: false, ...(options.gh ? { roadmapGh: options.gh } : {}),
      sdlc: sdlcConfig(undefined), config: { ...DEFAULT_CONFIG, roles: { claude: ["conductor"], kimi: ["planner"], codex: ["implementer"] }, batch_ms: 0,
        roster: { claude: true, kimi: true, codex: true, qwen: false, jcode: false, pi: false, local: false },
        memory: { ...DEFAULT_CONFIG.memory, enabled: false, native: false }, snapshots: { ...DEFAULT_CONFIG.snapshots, enabled: false },
        inference: { ...DEFAULT_CONFIG.inference, enabled: false, triage: false }, mlx: { ...DEFAULT_CONFIG.mlx, enabled: false },
        pi: { ...DEFAULT_CONFIG.pi, enabled: false, auto_start: false }, omniroute: { ...DEFAULT_CONFIG.omniroute, urls: [], access_hosts: [] }, specs: { ...DEFAULT_CONFIG.specs, enabled: false } } });
    cleanup.push(() => daemon.stop());
    for (const id of ["claude", "kimi", "codex"]) { const peer = new FixturePeer(id); daemon.bus.add(peer); await peer.start(); }
    const person = await ControlClient.connect(stateDir, { role: "console", projectRoot: cwd });
    const planner = await ControlClient.connect(stateDir, { role: "tools", peer: "kimi", projectRoot: cwd });
    const conductor = await ControlClient.connect(stateDir, { role: "tools", peer: "claude", projectRoot: cwd });
    const ordinary = await ControlClient.connect(stateDir, { role: "tools", peer: "codex", projectRoot: cwd });
    cleanup.push(() => { for (const client of [person, planner, conductor, ordinary]) client.close(); });
    const board = new Board(join(stateDir, "hub.db")); cleanup.push(() => board.close());
    const op = (client: ControlClient, name: string, args: object) => client.request({ t: "task", op: name, args }, options.opTimeoutMs);
    const cli = async (args: string[], markers: Record<string, string> = {}) => {
      const env = { PATH: process.env.PATH ?? "", HOME: home, AGENTHUB_HOME: join(home, "hub"), NO_COLOR: "1", COLUMNS: options.columns, ...markers };
      const r = await spawnMainCli(args, { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" }, options.cliTimeoutMs);
      return { code: r.code, out: r.stdout, err: r.stderr };
    };
    return { cwd, stateDir, daemon, person, planner, conductor, ordinary, board, op, cli };
  };
}
