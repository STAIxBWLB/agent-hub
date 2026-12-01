import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG, startDaemon } from "../src/hub/daemon.ts";
import { Registry } from "../src/hub/registry.ts";
import { ControlClient } from "../src/hub/control-client.ts";
import { makeUpgradePlan } from "../src/cli/upgrade-runtime.ts";
import { planLines } from "../src/cli/upgrade-interactive.ts";
import { planFingerprint } from "../src/cli/upgrade.ts";
import { processSignature } from "../src/pi/process-signature.ts";
import { VERSION } from "../src/version.ts";

// #1808 T4 (AC5, the preflight half). A fake `run` port answers every Orca command; no real Orca and no vendor CLI is started. A real daemon is started only to give the plan a running project.
const terminal = { handle: "term-managed", incarnationId: "inc-term-managed", worktreeId: "wt", worktreePath: "", connected: true };
const ok = (result: unknown) => JSON.stringify({ ok: true, result });

async function withProject<T>(body: (project: { root: string; stateDir: string }, record: () => void) => Promise<T>): Promise<T> {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), "ahub-orca-preflight-")));
  mkdirSync(join(temp, "project"));
  const previousHome = process.env.AGENTHUB_HOME;
  process.env.AGENTHUB_HOME = join(temp, "home");
  const registry = new Registry(join(temp, "home", "registry.db"));
  const project = registry.register(join(temp, "project"));
  registry.close();
  const daemon = await startDaemon({ cwd: project.root, stateDir: project.stateDir, projectId: project.id, instanceId: "i-live", controlPort: 0, codexAppPort: 0, codexProxyPort: 0,
    config: { ...DEFAULT_CONFIG, memory: { ...DEFAULT_CONFIG.memory, enabled: false }, inference: { ...DEFAULT_CONFIG.inference, enabled: false }, omniroute: { ...DEFAULT_CONFIG.omniroute, urls: [] } } });
  const claude = await ControlClient.connect(project.stateDir, { role: "peer", peer: "claude" });
  const record = () => {
    writeFileSync(join(project.stateDir, "claude-launch.json"), JSON.stringify({ instanceId: "i-live", launchId: "launch-live" }));
    writeFileSync(join(project.stateDir, "claude-session.json"), JSON.stringify({ at: 1, instanceId: "i-live", sessionId: "session-live", launchId: "launch-live" }));
    writeFileSync(join(project.stateDir, "terminal-recovery.json"), JSON.stringify([{ peer: "claude", projectRoot: project.root, stateDir: project.stateDir, instanceId: "i-live",
      launcherPid: process.pid, launcherSignature: processSignature(process.pid)!, launchId: "launch-live", handle: terminal.handle, incarnationId: terminal.incarnationId, worktreeId: terminal.worktreeId, env: {} }]));
  };
  try { return await body(project, record); }
  finally {
    claude.close(); await daemon.stop();
    if (previousHome === undefined) delete process.env.AGENTHUB_HOME; else process.env.AGENTHUB_HOME = previousHome;
    rmSync(temp, { recursive: true, force: true });
  }
}
/** A fake Orca: `version` for --version, `terminalRow` as the one listed terminal. Records every argv. */
function fakeOrca(root: string, version: string, terminalRow: Record<string, unknown>) {
  const calls: string[][] = [];
  const row = { ...terminalRow, worktreePath: root };
  const run = async (argv: string[]) => {
    calls.push(argv.slice(1));
    const [, a, b] = argv;
    if (a === "--version") return { code: 0, stdout: `${version}\n`, stderr: "" };
    const result = a === "worktree" ? { worktrees: [{ id: "wt", path: root }] } : b === "list" ? { terminals: [row] } : { terminal: row };
    return { code: 0, stdout: ok(result), stderr: "" };
  };
  return { run, calls };
}

test("AC5: an Orca whose terminal list lacks a field the recovery reads blocks the plan's Orca rows before anything is closed", async () => {
  await withProject(async (project, record) => {
    record();
    const { incarnationId: _gone, ...broken } = terminal;
    const orca = fakeOrca(project.root, "1.4.281", broken);
    const plan = await makeUpgradePlan("restart", VERSION, project.root, orca.run);
    const blockers = plan.projects[0]!.blockers;
    expect(blockers.some(text => text.includes("Orca 1.4.281 answers differently from what the recovery reads") && text.includes("field incarnationId is missing or not text on 1 of 1 rows"))).toBe(true);
    expect(JSON.stringify(plan.projects[0]!.blockers)).not.toContain("term-managed");
    // Only reads happened: no close, create, switch or wait was ever asked of Orca.
    const verbs = new Set(orca.calls.map(argv => argv.slice(0, 2).join(" ")));
    for (const verb of verbs) expect(["--version", "terminal list", "terminal show", "worktree list"]).toContain(verb);
    expect(planLines(plan, VERSION).some(line => line.startsWith("  blocker: Orca 1.4.281 answers differently"))).toBe(true);
  });
});

test("AC5: a healthy Orca adds no blocker, and a newer version is a note that blocks nothing", async () => {
  await withProject(async (project, record) => {
    record();
    const healthy = fakeOrca(project.root, "1.4.250", terminal);
    const same = await makeUpgradePlan("restart", VERSION, project.root, healthy.run);
    expect(same.projects[0]!.blockers).toEqual([]);
    expect(same.notices).toBeUndefined();
    const newer = fakeOrca(project.root, "1.4.281", terminal);
    const plan = await makeUpgradePlan("restart", VERSION, project.root, newer.run);
    expect(plan.projects[0]!.blockers).toEqual([]);
    expect(plan.blockers).toEqual([]);
    expect(plan.notices).toEqual(["Orca 1.4.281 is newer than 1.4.250, the last version checked; the commands the recovery reads still have the fields it needs"]);
    expect(planLines(plan, VERSION).at(-1)).toBe(`note: ${plan.notices![0]}`);
    // The note is part of the fingerprint like every other plan field, so a changed note is a changed plan.
    expect(planFingerprint({ ...plan, notices: undefined } as never)).not.toBe(plan.fingerprint);
  });
});

test("a plan with no Orca rows is unchanged: no Orca command is run and no field is added", async () => {
  await withProject(async project => {
    // No launch record, no terminal: the claude peer is not attached, so no peer needs a terminal looked up.
    const orca = fakeOrca(project.root, "1.4.281", terminal);
    const plan = await makeUpgradePlan("restart", VERSION, project.root, orca.run);
    expect(orca.calls.filter(argv => argv[0] === "--version")).toEqual([]);
    expect(orca.calls.filter(argv => argv[1] === "list" && argv[0] === "worktree")).toEqual([]);
    expect(plan.notices).toBeUndefined();
    expect(Object.keys(plan)).not.toContain("notices");
    expect(plan.projects[0]!.blockers.some(text => text.includes("Orca"))).toBe(false);
  });
});
