import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { definitionOf } from "../src/adapters/registry.ts";
import { assertConductorProject, conductorRecoveryBinding, conductorTerminals } from "../src/cli/conductor-recovery.ts";
import { VERSION } from "../src/version.ts";
import { preserveSource } from "../src/cli/upgrade-runtime.ts";
import { packageDigest, verifyRecoveryTarget } from "../src/cli/recovery-package.ts";
import { recoveryAuthorityMessage } from "../src/hub/control/recovery-messages.ts";
import { planFingerprint, type RecoveryOperation, type UpgradePlan } from "../src/cli/upgrade.ts";
import { Board } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import { loadConfig } from "../src/hub/config.ts";
import { DAEMON_FEATURES } from "../src/hub/control-client.ts";
import { startMessage, terminalLaunchMessage } from "../src/hub/control/peer-messages.ts";
import type { ControlMessage, DaemonScope } from "../src/hub/control/scope.ts";
import { startupConfigSources } from "../src/hub/daemon-startup-config.ts";
import { realPath } from "../src/hub/project.ts";
import { authorizeConductorRecovery, issueConductorRecoveryAuthority, retireConductorRecovery } from "../src/hub/recovery-authority.ts";
import { captureRecoveryPolicy, readRecoveryPolicyInputs } from "../src/hub/recovery-policy.ts";
import { claimRunner, operationPath, readOperation, writeOperation } from "../src/hub/recovery-store.ts";
import { writeRestartSnapshot, type RestartPeerSnapshot } from "../src/hub/restart.ts";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const undo of cleanup.splice(0).reverse()) undo(); });

function fixture(kind: "conductor" | "legacy" | "unlisted" | "person" = "conductor", peer = "codex") {
  const root = realPath(mkdtempSync(join(tmpdir(), "terminal-recovery-"))), stateDir = join(root, ".agenthub/state");
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const projectId = "synthetic", project = { id: projectId, root, stateDir };
  const operationId = crypto.randomUUID(), instanceId = crypto.randomUUID(), sourceInstanceId = crypto.randomUUID();
  const actor = "jcode", sessionId = "saved-thread";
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
  const saved: RestartPeerSnapshot = { id: peer, state: "idle", ...(peer === "claude" ? { sessionId } : { threadId: sessionId }), queueIds: [], launch: { mode: "tui", model: "recorded" } };
  const restored = { schemaVersion: 1 as const, projectRoot: root, projectId, operationId, sourceInstanceId, committedAt: Date.now(),
    peers: [saved], manualPaused: [], bus: new Bus({ batchMs: 0 }).snapshot() };
  writeRestartSnapshot(stateDir, restored);
  const terminal = { peer, sessionId, projectRoot: root, handle: "old", worktreeId: "tree", incarnationId: "old-pane", launch: { env: peer === "claude" ? { CLAUDE_CONFIG_DIR: join(root, "profile") } : { CODEX_HOME: join(root, "profile") } } };
  const body = { schema: 1, kind: "restart", sourceRoot: targetRoot, sourceDigest: targetDigest,
    ...(kind === "legacy" ? {} : { scope: { projectRoot: root } }),
    projects: [{ project, source: { instanceId: sourceInstanceId, peers: [saved] }, terminals: kind === "legacy" || kind === "unlisted" ? [] : [terminal], blockers: [] }], blockers: [] } as unknown as Omit<UpgradePlan, "fingerprint">;
  const plan = { ...body, fingerprint: planFingerprint(body) };
  const operation = { id: operationId, schema: kind === "legacy" ? 1 : 3, plan, targetRoot, targetDigest, targetFeatures: DAEMON_FEATURES,
    phase: "running", step: "restore:" + projectId,
    delegatedAudits: [{ peer: actor, command: plan.kind, operationId, at: Date.now() }],
    projects: [{ id: projectId, phase: "started", instanceId, terminals: { ["restored:" + peer]: { state: "pending" } } }] };
  if (kind !== "person") {
    issueConductorRecoveryAuthority(stateDir, { schema: 1, operationId, peer: actor, kind: "restart", projectId,
      projectRoot: root, stateDir, sourceInstanceId, targetRoot, targetDigest, planFingerprint: plan.fingerprint,
      ...captureRecoveryPolicy(project, actor, config, inputs) }, () => true);
    writeOperation(operationId, operation);
  }
  const opts = { cwd: root, projectId, stateDir, config, controlPort: 0, codexAppPort: 0, codexProxyPort: 0 };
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
  const call = (register: boolean, role = "console", caller?: string, id: string | undefined = operationId) => new Promise<any>(reply => {
    const msg = { peer, operationId: id || undefined, launch, args: { model: "wire", sessionId: "wire", replaceSession: true } };
    (register ? terminalLaunchMessage : startMessage)(scope as unknown as DaemonScope, { c: { role, peer: caller }, msg, reply } as unknown as ControlMessage);
  });
  return { call, starts, registered, launch, scope, owner, configFile, plan, terminal, actor, project, inputs, operation,
    save: () => writeOperation(operationId, operation),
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

test("#2531 an idle channel must still have its own attached socket at both terminal effects", async () => {
  const f = fixture();
  const channel = Object.assign(f.owner, { acceptedSettlement: "explicit", attached: false });
  let owner = channel;
  Object.assign(f.scope, { claudeLaunchProof: { owner: () => owner } });
  for (const register of [false, true]) {
    expect(await f.call(register)).toMatchObject({ ok: false, recoveryCause: "caller-authority" });
    owner = { ...channel, attached: true };
    expect(await f.call(register)).toMatchObject({ ok: false, recoveryCause: "caller-authority" });
    owner = channel;
  }
  expect(f.starts).toEqual([]); expect(f.registered).toEqual([]);
  channel.attached = true;
  expect((await f.call(false)).ok).toBe(true);
  expect((await f.call(true)).ok).toBe(true);
});

test("#2531 a person's restore keeps the existing console path", async () => {
  const f = fixture("person");
  expect((await f.call(false)).ok).toBe(true);
  expect((await f.call(true)).ok).toBe(true);
  expect(f.starts).toEqual([{ model: "wire", sessionId: "wire", replaceSession: true }]);
  expect(f.registered).toHaveLength(1);
});

test("#2531 a legacy or expanded receipt cannot enter a project coordinator", () => {
  const { plan, terminal, project, actor } = fixture();
  const projects = plan.projects;
  expect(() => assertConductorProject(plan, project.root)).not.toThrow();
  for (const candidate of [{ ...plan, scope: undefined }, { ...plan, projects: [...projects, ...projects] }])
    expect(() => assertConductorProject(candidate, project.root)).toThrow("[cause: project-scope]");
  expect(() => conductorTerminals({ ...plan, scope: undefined }, actor)).toThrow("[cause: managed-terminal]");
  for (const change of [{ projectRoot: "/" }, { sessionId: "other" }, { launch: { env: { PATH: "/tmp" } } }]) {
    const row = { ...projects[0]!, terminals: [{ ...terminal, ...change }] };
    expect(() => conductorTerminals({ ...plan, projects: [row] }, actor)).toThrow("[cause: terminal-inventory]");
  }
});

test("#2531 the source issues only for the scoped managed session and records the conductor", async () => {
  const { scope, project, actor, plan, inputs } = fixture("person");
  const root = join(project.root, "runtime"), version = "1.2.3";
  for (const dir of ["src/cli", "src/hub", "plugins/agent-hub/.claude-plugin", "templates", ".claude-plugin"])
    mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "@staix/agent-hub", version }));
  writeFileSync(join(root, "src/cli/main.js"), 'throw Error("fixture must not run")');
  writeFileSync(join(root, "plugins/agent-hub/.claude-plugin/plugin.json"), JSON.stringify({ version }));
  const audits: unknown[] = [];
  const issue = async (scoped: boolean, features: string[]) => {
    writeFileSync(join(root, "src/hub/control-client.ts"), "export const DAEMON_FEATURES = " + JSON.stringify(features) + ";");
    const digest = verifyRecoveryTarget("restart", root, version);
    const { fingerprint: _, ...body } = plan;
    const candidate = { ...body, scope: scoped ? plan.scope : undefined, version, sourceRoot: root, sourceDigest: digest };
    const sourceInstanceId = scope.restored.sourceInstanceId;
    const binding = { schema: 1, operationId: crypto.randomUUID(), peer: actor, kind: "restart", projectId: project.id,
      projectRoot: project.root, stateDir: project.stateDir, sourceInstanceId, targetRoot: root, targetDigest: digest,
      planFingerprint: planFingerprint(candidate), ...captureRecoveryPolicy(project, actor, scope.config, inputs) };
    const source = { ...scope, instanceId: sourceInstanceId, sourcePackageDigest: digest, operationalCurrent: () => () => {},
      recoveryActive: () => false, recoveryPeers: () => scope.restored.peers, taskAttribution: () => ({}),
      event: (event: unknown) => audits.push(event) };
    const msg = { op: "issue", binding, plan: { ...candidate, fingerprint: binding.planFingerprint } };
    const result = await new Promise<any>(reply => recoveryAuthorityMessage(source as unknown as DaemonScope,
      { c: { role: "tools", peer: actor }, msg, reply } as unknown as ControlMessage));
    expect(existsSync(join(project.stateDir, "conductor-recovery." + binding.operationId + ".json"))).toBe(result.ok);
    return result;
  };
  const features = ["conductor_recovery", "conductor_project_lifecycle"];
  expect(await issue(false, features)).toMatchObject({ ok: false, recoveryCause: "managed-terminal" });
  expect(await issue(true, ["conductor_recovery"])).toMatchObject({ ok: false, recoveryCause: "target-feature" });
  expect(audits).toEqual([]);
  expect(await issue(true, features)).toMatchObject({ ok: true });
  expect(audits).toEqual([{ type: "agent_cli", peer: actor, command: "restart", refused: false }]);
});

async function refusedAtBoth(f: ReturnType<typeof fixture>, cause: string) {
  for (const register of [false, true]) expect(await f.call(register)).toMatchObject({ ok: false, recoveryCause: cause });
  expect(f.starts).toEqual([]); expect(f.registered).toEqual([]);
}

test("#2531 the recorded initiator must match the sealed actor at each console effect", async () => {
  const f = fixture();
  f.operation.delegatedAudits[0]!.peer = "other";
  f.save();
  await refusedAtBoth(f, "caller-authority");
});

test("#2531 a console cannot present a different peer as the initiating conductor", async () => {
  const f = fixture();
  for (const register of [false, true]) expect((await f.call(register, "console", "other")).ok).toBe(false);
  expect(f.starts).toEqual([]); expect(f.registered).toEqual([]);
});

test("#2531 a rostered peer without a scoped terminal is refused", async () => {
  await refusedAtBoth(fixture("unlisted"), "restore-peer");
});

test("#2531 the operation and target must still be restoring on disk during both requests", async () => {
  for (const field of ["phase", "step", "id", "target", "release", "project", "missing"] as const) {
    const f = fixture(), op = f.operation, row = op.projects[0]!;
    if (field === "phase") op.phase = "blocked";
    if (field === "step") op.step = "release:" + row.id;
    if (field === "id") op.id = crypto.randomUUID();
    if (field === "target") row.instanceId = crypto.randomUUID();
    if (field === "release") Object.assign(row, { releaseRequested: true });
    if (field === "project") row.phase = "verified";
    if (field === "missing") unlinkSync(operationPath(op.id));
    else f.save();
    await refusedAtBoth(f, field === "missing" ? "operation-read" : "restore-phase");
  }
});

test("#2531 a changed terminal plan is refused under the original fingerprint", async () => {
  const f = fixture();
  f.terminal.sessionId = "another";
  f.save();
  await refusedAtBoth(f, "plan-fingerprint");
});

test("#2531 an operation that leaves restore between start and registration cannot register", async () => {
  const f = fixture();
  expect((await f.call(false)).ok).toBe(true);
  f.operation.phase = "completed"; f.save();
  expect(await f.call(true)).toMatchObject({ ok: false, recoveryCause: "restore-phase" });
  expect(f.registered).toEqual([]);
});

test("#2531 a retired grant loses terminal authority at both handlers", async () => {
  const f = fixture();
  // The separate coordinator retires its own handle. The target still holds the original proof.
  const binding = f.scope.conductorRestore!.proof!.binding;
  retireConductorRecovery(authorizeConductorRecovery(f.project.stateDir, binding, () => true));
  await refusedAtBoth(f, "grant-stale");
});

test("#2531 an unscoped legacy grant has no terminal roster", async () => {
  const f = fixture("legacy");
  expect(f.scope.conductorRestore!.terminals).toEqual([]);
  await refusedAtBoth(f, "restore-peer");
});

test("#2531 a normal start without recovery still refuses a peer caller", async () => {
  const f = fixture("person");
  f.scope.recoveryActive = () => false;
  for (const role of ["peer", "tools"]) {
    for (const register of [false, true]) expect((await f.call(register, role, f.actor, "")).ok).toBe(false);
  }
  expect(f.starts).toEqual([]); expect(f.registered).toEqual([]);
});

test("#2531 recovery resume and abort refuse a named operation belonging to a different project", () => {
  const f = fixture(), root = join(f.project.root, "other");
  mkdirSync(root);
  const env = { HOME: root, AGENTHUB_HOME: join(f.project.root, "home"), AGENTHUB_PROJECT_DIR: root,
    PATH: process.env.PATH, AGENTHUB_PEER_ID: f.actor };
  for (const action of ["resume", "abort"]) {
    const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/cli/main.js"), "recovery", action, f.operation.id], { cwd: root, env });
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("[cause: project-scope]");
  }
});

test("#2531 a managed Claude session waits for the channel restore step", async () => {
  const f = fixture("conductor", "claude");
  await refusedAtBoth(f, "restore-phase");
  f.operation.projects[0]!.phase = "peers-restored";
  f.operation.step = "restore-claude:" + f.project.id;
  f.save();
  expect((await f.call(false)).ok).toBe(true);
  expect((await f.call(true)).ok).toBe(true);
  expect(f.starts).toEqual([{ mode: "tui", model: "recorded", sessionId: "saved-thread" }]);
  expect(f.registered).toHaveLength(1);
});

for (const command of ["resume", "abort", "recovery-run"] as const) {
  test(`#2531 retained #900 ${command} requires every original grant`, () => {
    const a = fixture("person"), b = fixture("person"), id = a.operation.id;
    const home = join(b.project.root, "home"), packageRoot = realPath(resolve(import.meta.dir, ".."));
    const projects = [a, b].map((f, i) => {
      const row = f.plan.projects[0]!, project = { ...row.project, id: "project-" + i };
      writeRestartSnapshot(project.stateDir, { ...f.scope.restored, projectId: project.id, operationId: id });
      return { ...row, project, terminals: [] };
    });
    const body: Omit<UpgradePlan, "fingerprint"> = { schema: 1, kind: "restart", version: VERSION, sourceRoot: packageRoot,
      sourceDigest: packageDigest(packageRoot), projects, blockers: [] };
    const plan: UpgradePlan = { ...body, fingerprint: planFingerprint(body) };
    const sourceRoot = preserveSource(plan, home);
    const op: RecoveryOperation = { schema: 1, id, plan, sourceRoot, targetRoot: sourceRoot, targetDigest: plan.sourceDigest,
      targetFeatures: ["conductor_recovery"], createdAt: 1, updatedAt: 1,
      phase: command === "recovery-run" ? "completed" : "pending", step: command === "recovery-run" ? "completed" : "stage",
      projects: projects.map(({ project }) => ({ id: project.id, phase: "pending", terminals: {} })) };
    writeOperation(id, op, home);
    const issue = (row: typeof projects[number]) => issueConductorRecoveryAuthority(row.project.stateDir,
      conductorRecoveryBinding(op, row.project, a.actor), () => true);
    const runner = command === "recovery-run";
    const run = () => Bun.spawnSync([process.execPath, join(sourceRoot, "src/cli/main.js"),
      ...(runner ? [command, id] : ["recovery", command, id])], { cwd: a.project.root, env: {
      PATH: process.env.PATH, HOME: home, AGENTHUB_HOME: home, AGENTHUB_PROJECT_DIR: a.project.root, AGENTHUB_PEER_ID: a.actor,
      ...(runner ? { AGENTHUB_RECOVERY_OPERATION: id, AGENTHUB_RECOVERY_CONDUCTOR: a.actor } : {}),
    } });
    issue(projects[0]!);
    const refused = run();
    expect(refused.exitCode).toBe(1);
    expect(readOperation(id, home)).toEqual(op);
    issue(projects[1]!);
    // Observe an existing runner on resume. The completed runner case retires the grants without starting a daemon.
    const release = command === "resume" ? claimRunner(id, home) : undefined;
    try {
      const result = run();
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      expect(refused.stderr.toString()).toContain("[cause: grant-missing]");
      if (command === "resume") expect(result.stdout.toString()).toContain("is still working on this operation");
      if (command === "abort") expect(readOperation<RecoveryOperation>(id, home).phase).toBe("cancelled");
      if (command !== "resume") for (const { project } of projects)
        expect(() => authorizeConductorRecovery(project.stateDir, conductorRecoveryBinding(op, project, a.actor), () => true)).toThrow("[cause: grant-retired]");
    } finally { release?.(); }
  }, 20_000);
}
