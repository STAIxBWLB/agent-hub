import { recoveryCause, recoveryProof, recoveryRefusal, type RecoveryAuthorityCause } from "../hub/recovery-refusal.ts";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { ControlClient, readControl } from "../hub/control-client.ts";
import { loadConfig, type HubConfig } from "../hub/config.ts";
import { captureRecoveryPolicy, readRecoveryPolicyInputs, type RecoveryPolicyInputs } from "../hub/recovery-policy.ts";
import { authorizeConductorRecovery, assertConductorRecovery, retireConductorRecovery, RecoveryAuthorityError, type ConductorRecoveryBinding } from "../hub/recovery-authority.ts";
import { operationPath } from "../hub/recovery-store.ts";
import { readRestartSnapshot } from "../hub/restart.ts";
import { processLiveness } from "../pi/process-signature.ts";
import { packageDigest, recoveryTargetDigest } from "./recovery-package.ts";
import type { Project } from "../hub/registry.ts";
import { planFingerprint, recoveryScope, registeredProjects, type RecoveryOperation, type UpgradePlan } from "./upgrade.ts";
import { realPath } from "../hub/project.ts";

function unavailable(cause: RecoveryAuthorityCause): never { throw new RecoveryAuthorityError(cause); }
function validateConductorOperation(op: RecoveryOperation): void {
  try {
    const { fingerprint, ...body } = op.plan;
    const scope = recoveryScope(op.plan);
    if (!(op.schema === 1 || op.schema === 3 && scope !== undefined) || !["restart", "upgrade"].includes(op.plan.kind) || planFingerprint(body) !== fingerprint || !op.plan.projects.length
      || op.plan.projects.length > 128 || new Set(op.plan.projects.map(row => row.project.id)).size !== op.plan.projects.length) unavailable("operation-plan");
  } catch (error) { throw recoveryRefusal(error, "operation-plan"); }
}
export function conductorRecoveryBinding(op: RecoveryOperation, project: Pick<Project, "root" | "id" | "stateDir">, peer: string,
  captured?: { config: HubConfig; inputs: RecoveryPolicyInputs }): ConductorRecoveryBinding {
  validateConductorOperation(op);
  const planned = op.plan.projects.find(row => row.project.id === project.id);
  if (!planned?.source.instanceId) unavailable("source-instance");
  if (op.plan.projects.some(row => row.terminals.length > 0)) unavailable("managed-terminal");
  if (!op.targetRoot || !op.targetDigest) unavailable("target-package");
  if (!op.targetFeatures?.includes("conductor_recovery")) unavailable("target-feature");
  if (op.disposition || op.audit?.length || op.freshOverride) unavailable("operation-override");
  const inputs = captured?.inputs ?? readRecoveryPolicyInputs(project.root, op.conductorRoutingDefaults?.[project.id]);
  const candidate = captured?.config ?? recoveryProof("policy-read", () => loadConfig(project.root, inputs.layers, inputs.routing.retired ?? [], []));
  const policy = captureRecoveryPolicy(project, peer, candidate, inputs);
  return { schema: 1, operationId: op.id, peer, kind: op.plan.kind, projectId: project.id, projectRoot: project.root, stateDir: project.stateDir,
    sourceInstanceId: planned.source.instanceId, targetRoot: op.targetRoot, targetDigest: op.targetDigest, planFingerprint: op.plan.fingerprint, ...policy };
}
export async function conductorRecoveryRequest(project: Project, peer: string, message: Record<string, unknown>): Promise<any> {
  let client: ControlClient | undefined;
  try {
    const issuing = message.op === "authorize" || message.op === "issue";
    const descriptor = readControl(project.stateDir);
    if (!descriptor?.instanceId) unavailable("source-descriptor");
    if (!descriptor.features?.includes("conductor_recovery")) unavailable("descriptor-feature");
    if (issuing && !descriptor.features.includes("conductor_project_lifecycle")) unavailable("descriptor-feature");
    client = await ControlClient.connect(project.stateDir, { role: "tools", peer, projectId: project.id, projectRoot: project.root, instanceId: descriptor.instanceId,
      ...(issuing && process.env.CLAUDECODE === "1" && process.env.CLAUDE_CODE_SESSION_ID ? { claudeSessionId: process.env.CLAUDE_CODE_SESSION_ID } : {}) });
    if (!client.features.includes("conductor_recovery")) unavailable("source-feature");
    if (issuing && !client.features.includes("conductor_project_lifecycle")) unavailable("source-feature");
    const result = await client.request(message, 30_000);
    if (result.ok !== true) unavailable(recoveryCause(result.recoveryCause, "source-refused"));
    return result;
  } catch (error) { throw recoveryRefusal(error, client ? "source-request" : "source-connect"); }
  finally { client?.close(); }
}
/** No hold, lock, staging or package effect precedes proof in every affected project. */
export async function preflightConductorRecovery(plan: Pick<UpgradePlan, "projects" | "kind">, peer: string): Promise<Record<string, string>> {
  const defaults: Record<string, string> = {};
  if (!Array.isArray(plan.projects) || !plan.projects.length) unavailable("project-scope");
  for (const row of plan.projects) {
    if (!Array.isArray(row.terminals)) unavailable("terminal-inventory");
    if (row.terminals.some(item => (item as { peer?: unknown } | null)?.peer === peer)) unavailable("own-terminal");
    if (row.terminals.length > 0) unavailable("managed-terminal");
  }
  for (const row of plan.projects) {
    const result = await conductorRecoveryRequest(row.project, peer, { t: "recovery_authority", op: "authorize", command: plan.kind });
    if (row.source.instanceId && result.instanceId !== row.source.instanceId) unavailable("source-instance");
    if (result.routingDefault !== undefined) {
      if (typeof result.routingDefault !== "string" || Buffer.byteLength(result.routingDefault) > 1024 * 1024) unavailable("routing-default");
      defaults[row.project.id] = result.routingDefault;
    }
  }
  return defaults;
}
/** This is called only before the new public receipt exists; resume can never mint a grant. */
export async function issueConductorOperation(op: RecoveryOperation, peer: string): Promise<void> {
  if (existsSync(operationPath(op.id))) unavailable("operation-exists");
  await preflightConductorRecovery(op.plan, peer);
  for (const row of op.plan.projects) {
    const binding = conductorRecoveryBinding(op, row.project, peer);
    await conductorRecoveryRequest(row.project, peer, { t: "recovery_authority", op: "issue", binding, plan: op.plan });
  }
  // A positive transport reply is not a source-issued grant. Prove every durable record before the public lock.
  await authorizeConductorOperation(op, peer);
}
function localAuthority(op: RecoveryOperation, project: Project, peer: string) {
  try {
  const expected = conductorRecoveryBinding(op, project, peer);
  if (packageDigest(op.sourceRoot, { ownDependencies: true }) !== op.plan.sourceDigest) unavailable("source-digest");
  if (recoveryTargetDigest(op.plan.kind, expected.targetRoot) !== expected.targetDigest) unavailable("target-digest");
  return authorizeConductorRecovery(project.stateDir, expected, () => {
    return JSON.stringify(conductorRecoveryBinding(op, project, peer)) === JSON.stringify(expected);
  });
  } catch (error) { throw recoveryRefusal(error, "package-read"); }
}
/** Synchronous fence for the already authenticated private bootstrap's local effect boundaries. */
export function assertConductorOperationLocal(op: RecoveryOperation, peer: string): void {
  validateConductorOperation(op);
  for (const row of op.plan.projects) assertConductorRecovery(localAuthority(op, row.project, peer));
}
export async function authorizeConductorOperation(op: RecoveryOperation, peer: string): Promise<void> {
  validateConductorOperation(op);
  const proofs = [];
  for (const row of op.plan.projects) {
    const proof = localAuthority(op, row.project, peer);
    proofs.push(proof);
    const descriptor = readControl(row.project.stateDir);
    if (descriptor) {
      if (!descriptor.pid || !descriptor.pidSignature) unavailable("source-process");
      const live = processLiveness(descriptor.pid, descriptor.pidSignature);
      if (live !== "gone") {
        if (live !== "live") unavailable("source-process");
        await conductorRecoveryRequest(row.project, peer, { t: "recovery_authority", op: "verify", binding: proof.binding });
      } else requireConductorCheckpoint(op, row.project);
    } else requireConductorCheckpoint(op, row.project);
    assertConductorRecovery(proof);
  }
  // A can change while B answers: every project is checked again after the last await.
  for (const proof of proofs) assertConductorRecovery(proof);
}
export async function requireOwnedConductorTarget(op: RecoveryOperation, project: Project, peer: string): Promise<void> {
  const binding = conductorRecoveryBinding(op, project, peer);
  const result = await conductorRecoveryRequest(project, peer, { t: "recovery_authority", op: "verify", binding });
  if (result.target !== true || result.operationId !== op.id || !["restored", "released"].includes(result.phase)) unavailable("target-ownership");
}
export function requireConductorCheckpoint(op: RecoveryOperation, project: Project): void {
  try {
    const snapshot = readRestartSnapshot(project.stateDir, { projectRoot: project.root, projectId: project.id, operationId: op.id });
    if (!snapshot || snapshot.operationId !== op.id || snapshot.sourceInstanceId !== op.plan.projects.find(row => row.project.id === project.id)?.source.instanceId) unavailable("checkpoint");
  } catch (error) { throw recoveryRefusal(error, "checkpoint"); }
}
export function retireConductorOperation(op: RecoveryOperation, peer: string): void {
  if (op.phase !== "completed" && op.phase !== "cancelled") unavailable("operation-phase");
  for (const row of op.plan.projects) retireConductorRecovery(localAuthority(op, row.project, peer));
}
/** Private launcher continuation, only the reviewed target and a captured effect, never arbitrary console argv. */
export async function authorizeConductorLaunch(op: RecoveryOperation, peer: string, root: string, targetRoot: string, command: string, args: readonly string[]): Promise<void> {
  if (!["pending", "running", "blocked"].includes(op.phase)) unavailable("operation-phase");
  await authorizeConductorOperation(op, peer);
  if (!op.targetRoot || realPath(targetRoot) !== realPath(op.targetRoot)) unavailable("target-root");
  const planned = op.plan.projects.find(row => row.project.root === root);
  if (!planned) unavailable("project-scope");
  if ((command === "up" || command === "daemon") && args.length === 0) {
    const descriptor = readControl(planned.project.stateDir);
    if (descriptor && processLiveness(descriptor.pid, descriptor.pidSignature) !== "gone") unavailable("source-running");
    const claim = recoveryProof("registry", () => registeredProjects()).find(row => row.id === planned.project.id);
    if (!claim || claim.root !== root || claim.stateDir !== planned.project.stateDir
      || claim.pid !== null && processLiveness(claim.pid, claim.pidSignature) !== "gone"
      || claim.pid === null && claim.instanceId !== null) unavailable("source-claim");
    requireConductorCheckpoint(op, planned.project); return;
  }
  if (command === "setup" && op.plan.kind === "upgrade" && args.length === 1 && args[0] === "--yes") {
    for (const row of op.plan.projects) await requireOwnedConductorTarget(op, row.project, peer);
    await authorizeConductorOperation(op, peer); return;
  }
  unavailable("launch-command");
}
