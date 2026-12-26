import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { definitionOf } from "../src/adapters/registry.ts";
import { planFingerprint, type UpgradePlan } from "../src/cli/upgrade.ts";
import { Board } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import { loadConfig } from "../src/hub/config.ts";
import { DAEMON_FEATURES } from "../src/hub/control-client.ts";
import { startMessage, terminalLaunchMessage } from "../src/hub/control/peer-messages.ts";
import type { ControlMessage, DaemonScope } from "../src/hub/control/scope.ts";
import { startupConfigSources } from "../src/hub/daemon-startup-config.ts";
import { realPath } from "../src/hub/project.ts";
import { issueConductorRecoveryAuthority } from "../src/hub/recovery-authority.ts";
import { captureRecoveryPolicy, readRecoveryPolicyInputs } from "../src/hub/recovery-policy.ts";
import { writeOperation } from "../src/hub/recovery-store.ts";
import { writeRestartSnapshot } from "../src/hub/restart.ts";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const undo of cleanup.splice(0).reverse()) undo(); });

function fixture(kind: "conductor" | "legacy" | "person" = "conductor") {
  const root = realPath(mkdtempSync(join(tmpdir(), "terminal-recovery-"))), stateDir = join(root, ".agenthub/state");
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const projectId = "synthetic", project = { id: projectId, root, stateDir };
  const operationId = crypto.randomUUID(), instanceId = crypto.randomUUID(), sourceInstanceId = crypto.randomUUID();
  const actor = "jcode", peer = "codex", sessionId = "saved-thread";
  const configFile = join(root, ".agenthub/config.local.json");
  writeFileSync(configFile, JSON.stringify({ roster: { jcode: true }, roles: { jcode: ["conductor"] }, memory: { native: false } }));
  new Board(join(stateDir, "hub.db")).close();
  const env = { AGENTHUB_HOME: join(root, "home"), AGENTHUB_RECOVERY_OPERATION: operationId,
    AGENTHUB_RECOVERY_CONDUCTOR: kind === "person" ? undefined : actor };
  for (const [key, value] of Object.entries(env)) {
    const old = process.env[key];
    cleanup.push(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  const inputs = readRecoveryPolicyInputs(root), config = loadConfig(root, inputs.layers);
  const targetRoot = realPath(resolve(import.meta.dir, "..")), targetDigest = "e".repeat(64);
  const saved = { id: peer, state: "idle" as const, threadId: sessionId, queueIds: [], launch: { mode: "tui", model: "recorded" } };
  const restored = { schemaVersion: 1 as const, projectRoot: root, projectId, operationId, sourceInstanceId, committedAt: Date.now(),
    peers: [saved], manualPaused: [], bus: new Bus({ batchMs: 0 }).snapshot() };
  writeRestartSnapshot(stateDir, restored);
  const terminal = { peer, sessionId, projectRoot: root, handle: "old", worktreeId: "tree", incarnationId: "old-pane", launch: { env: { CODEX_HOME: join(root, "profile") } } };
  const body = { schema: 1, kind: "restart", sourceRoot: targetRoot, sourceDigest: targetDigest,
    ...(kind === "legacy" ? {} : { scope: { projectRoot: root } }),
    projects: [{ project, source: { instanceId: sourceInstanceId, peers: [saved] }, terminals: kind === "legacy" ? [] : [terminal], blockers: [] }], blockers: [] } as unknown as Omit<UpgradePlan, "fingerprint">;
  const plan = { ...body, fingerprint: planFingerprint(body) };
  const operation = { id: operationId, schema: kind === "legacy" ? 1 : 3, plan, targetRoot, targetDigest, targetFeatures: DAEMON_FEATURES };
  if (kind !== "person") {
    issueConductorRecoveryAuthority(stateDir, { schema: 1, operationId, peer: actor, kind: "restart", projectId,
      projectRoot: root, stateDir, sourceInstanceId, targetRoot, targetDigest, planFingerprint: plan.fingerprint,
      ...captureRecoveryPolicy(project, actor, config, inputs) }, () => true);
    writeOperation(operationId, operation);
  }
  const opts = { cwd: root, projectId, stateDir, config };
  const startup = startupConfigSources({ opts, projectId, sourcePackageDigest: targetDigest, loadConfig });
  const owner = { id: actor, state: "idle" }, starts: unknown[] = [], registered: unknown[] = [];
  const scope = { ...startup, opts, config, projectId, instanceId, sourcePackageDigest: targetDigest, restored, policyRoles: config.roles,
    activeRouting: () => inputs.routing, acceptedSources: { trustLayers: inputs.layers }, runningRoutingDefault: inputs.routingFallback, loadConfig,
    membershipAllowed: () => true, contextPii: () => false, readOnlyPeer: () => false, definitionOf,
    recoveryActive: () => true, recoveryPeerAllowed: () => true, recoveryOperationId: operationId, recoveryPhase: "restored",
    bus: { peers: new Map([[actor, owner]]) }, retainedConfig: [], log() {},
    startPeer: async (_id: string, args: unknown, _replace: unknown, current?: () => void) => {
      current?.(); starts.push(args); return { ok: true };
    },
    terminalLaunches: { register: (row: unknown) => registered.push(row) },
  };
  const launch = { peer, projectRoot: root, stateDir, instanceId, launcherPid: 123, launcherSignature: "fixture",
    handle: "replacement", worktreeId: "tree", incarnationId: "new-pane", launchId: "new-launch", env: terminal.launch.env };
  const call = (register: boolean, role = "console") => new Promise<any>(reply => {
    const msg = { peer, operationId, launch, args: { model: "wire", sessionId: "wire", replaceSession: true } };
    (register ? terminalLaunchMessage : startMessage)(scope as unknown as DaemonScope, { c: { role }, msg, reply } as unknown as ControlMessage);
  });
  return { call, starts, registered, launch, scope, owner, configFile,
    remove: () => unlinkSync(join(stateDir, `conductor-recovery.${operationId}.json`)) };
}

test("#2531 only the recorded launch reaches a scoped target, still through console requests", async () => {
  const f = fixture();
  for (const register of [false, true]) expect((await f.call(register, "tools")).ok).toBe(false);
  expect(f.starts).toEqual([]); expect(f.registered).toEqual([]);
  expect(await f.call(false)).toMatchObject({ ok: true });
  expect(f.starts).toEqual([{ mode: "tui", model: "recorded", sessionId: "saved-thread" }]);
  expect(await f.call(true)).toMatchObject({ ok: true });
  expect(f.registered).toHaveLength(1);
  f.launch.env.CODEX_HOME += "-changed";
  expect((await f.call(true)).ok).toBe(false);
  expect(f.registered).toHaveLength(1);
});

for (const stop of ["legacy", "detached", "grant", "policy", "session", "phase"] as const) {
  test(`#2531 ${stop} refuses both terminal effects before mutation`, async () => {
    const f = fixture(stop === "legacy" ? stop : "conductor");
    if (stop === "detached") f.owner.state = "offline";
    if (stop === "grant") f.remove();
    if (stop === "policy") writeFileSync(f.configFile, "{}");
    if (stop === "session") f.scope.restored.peers[0]!.threadId = "unrelated";
    if (stop === "phase") { f.scope.recoveryPhase = "released"; f.scope.recoveryActive = () => false; }
    for (const register of [false, true]) expect((await f.call(register)).ok).toBe(false);
    expect(f.starts).toEqual([]); expect(f.registered).toEqual([]);
  });
}

test("#2531 a person’s restore keeps the existing console path", async () => {
  const f = fixture("person");
  expect((await f.call(false)).ok).toBe(true);
  expect((await f.call(true)).ok).toBe(true);
  expect(f.starts).toEqual([{ model: "wire", sessionId: "wire", replaceSession: true }]);
  expect(f.registered).toHaveLength(1);
});
