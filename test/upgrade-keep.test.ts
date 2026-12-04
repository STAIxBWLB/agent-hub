import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOperation, planFingerprint, runRecovery, type Inspection, type UpgradePlan } from "../src/cli/upgrade.ts";
import { makeRecoveryDriver, makeUpgradePlan, PACKAGE_ROOT } from "../src/cli/upgrade-runtime.ts";
import { ControlClient, PROTOCOL, PROTOCOL_MIN } from "../src/hub/control-client.ts";
import { DEFAULT_CONFIG, startDaemon } from "../src/hub/daemon.ts";
import { realPath } from "../src/hub/project.ts";
import { writeProjectRuntimeState } from "../src/hub/project-runtime-state.ts";
import { Registry } from "../src/hub/registry.ts";
import { processSignature } from "../src/pi/process-signature.ts";
import { SESSION_CONTRACT, VERSION } from "../src/version.ts";
import { isWsPeer } from "../src/adapters/channel-peer.ts";
import { untilExpectTries500Sleep10P1 as until } from "./helpers/until.ts";

for (const scenario of ["managed", "unmanaged", "unknown", "recreate", "changed"] as const) {
  test(`Claude upgrade plans handle the ${scenario} session without an unnecessary terminal command`, async () => {
    const root = realPath(mkdtempSync(join(tmpdir(), "ahub-plan-keep-")));
    const previous = process.env.AGENTHUB_HOME;
    process.env.AGENTHUB_HOME = join(root, "home");
    const cwd = join(root, "project");
    mkdirSync(cwd);
    const registry = new Registry(join(root, "home", "registry.db"));
    const project = registry.register(cwd);
    const daemon = await startDaemon({
      cwd, stateDir: project.stateDir, projectId: project.id, instanceId: "keep-plan", controlPort: 0, codexAppPort: 0, codexProxyPort: 0,
      config: { ...DEFAULT_CONFIG, memory: { ...DEFAULT_CONFIG.memory, enabled: false }, inference: { ...DEFAULT_CONFIG.inference, enabled: false } },
    });
    try {
      registry.runtimeCaptureLocked(() => writeProjectRuntimeState(project, {
        version: VERSION, root: realPath(join(import.meta.dir, "..")), digest: "a".repeat(64), kind: "restart",
        sessionContract: scenario === "changed" ? { ...SESSION_CONTRACT, claude: SESSION_CONTRACT.claude + 1 } : SESSION_CONTRACT,
      }, "keep-plan"));
      const sessionId = randomUUID();
      const reported = scenario === "unknown" ? undefined : sessionId;
      const client = await ControlClient.connect(project.stateDir, { role: "peer", peer: "claude", claudeSessionId: reported });
      try {
        await until(() => isWsPeer(daemon.bus.peers.get("claude")) && daemon.bus.stateOf("claude") === "idle");
        if (scenario === "managed") writeFileSync(join(project.stateDir, "terminal-recovery.json"), JSON.stringify([{
          peer: "claude", projectRoot: project.root, stateDir: project.stateDir, instanceId: "keep-plan",
          launcherPid: process.pid, launcherSignature: processSignature(process.pid), launchId: "live-launch",
          handle: "term-managed", incarnationId: "inc-managed", worktreeId: "worktree", env: {},
        }]));
        const run = async (argv: string[]) => {
          expect(argv[0]).toBe(process.execPath);
          return { code: 0, stdout: JSON.stringify({ v: PROTOCOL, vMin: PROTOCOL_MIN }), stderr: "" };
        };
        const plan = await makeUpgradePlan("restart", VERSION, cwd, run, undefined, scenario === "recreate");
        const row = plan.projects[0]!;
        expect(row.terminals).toEqual([]);
        if (scenario === "managed" || scenario === "unmanaged") {
          expect(row.keptRoster).toEqual([{ peerId: "claude", sessionId, sessionContract: SESSION_CONTRACT.claude }]);
          expect(row.peerActions).toContainEqual({ peerId: "claude", action: "keep", reason: "matching session contract and compatible bridge" });
        } else if (scenario === "changed") {
          expect(row.keptRoster).toBeUndefined();
          expect(row.blockers.join("\n")).toContain("Claude session contract changed");
        } else {
          expect(row.keptRoster ?? []).toEqual([]);
          expect(row.reconnectOnly).toEqual(["claude"]);
          expect(row.peerActions?.[0]).toMatchObject({ action: "resume", reason: scenario === "unknown" ? "session id unknown" : "--recreate requested" });
        }
      } finally { client.close(); }
    } finally {
      await daemon.stop();
      registry.close();
      if (previous === undefined) delete process.env.AGENTHUB_HOME;
      else process.env.AGENTHUB_HOME = previous;
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("a project with keep, daemon resume and fresh rows completes without Orca", async () => {
  const home = realPath(mkdtempSync(join(tmpdir(), "ahub-keep-project-")));
  try {
    const sessionId = randomUUID(), projectRoot = join(home, "project");
    mkdirSync(projectRoot);
    const project = { id: "keep-project", root: projectRoot, stateDir: join(projectRoot, "state"), pid: null, instanceId: "source", basePort: 4600 };
    const peers = [{ id: "claude", state: "busy", reportedClaudeSessionId: sessionId }, { id: "pi", state: "idle", sessionId: "pi-conversation" }, { id: "local", state: "idle" }];
    const source: Inspection = { state: "running", version: VERSION, instanceId: "source", peers, blockers: [] };
    const keptRoster = [{ peerId: "claude", sessionId, sessionContract: SESSION_CONTRACT.claude }];
    const body: Omit<UpgradePlan, "fingerprint"> = {
      schema: 1, kind: "upgrade", scope: { projectRoot }, version: VERSION, sourceRoot: PACKAGE_ROOT, sourceDigest: "digest",
      targetSessionContract: SESSION_CONTRACT, blockers: [],
      projects: [{ project, source, keptRoster, blockers: [], terminals: [], peerActions: [
        { peerId: "claude", action: "keep", reason: "compatible bridge" },
        { peerId: "pi", action: "resume", reason: "recorded daemon-owned session" },
        { peerId: "local", action: "fresh", reason: "start a new local session" },
      ] }],
    };
    let live = structuredClone(source);
    const terminalCommands: string[][] = [];
    const driver = makeRecoveryDriver(async argv => {
      terminalCommands.push(argv);
      throw new Error("a plan with no terminal rows issued a native terminal command");
    });
    driver.stage = async () => ({ root: PACKAGE_ROOT, digest: "target-digest" });
    driver.inspect = async () => structuredClone(live);
    driver.prepare = async (_project, operation, _instance, _features, roster) => {
      expect(roster).toEqual(keptRoster);
      live.recovery = { operationId: operation, ready: true, phase: "prepared" };
    };
    driver.commit = async () => { live = { state: "stopped", peers: [], blockers: [] }; };
    driver.start = async (_project, op) => {
      live = { ...source, instanceId: "target", recovery: { operationId: op.id, phase: "restored", ready: true } };
    };
    const restore: string[] = [];
    driver.restore = async (_project, _progress, _op, group) => { restore.push(group); };
    driver.verify = async () => {};
    driver.release = async () => { live.recovery!.phase = "released"; };
    const op = createOperation({ ...body, fingerprint: planFingerprint(body) }, PACKAGE_ROOT, home);
    expect((await runRecovery(op.id, driver, home)).phase).toBe("completed");
    expect(restore).toEqual(["native", "claude"]);
    expect(terminalCommands).toEqual([]);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
