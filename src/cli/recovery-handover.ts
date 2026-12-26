import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectRoot, realPath } from "../hub/project.ts";
import { registeredProjects } from "../hub/registry.ts";
import { RecoveryAuthorityError, recoveryProof, recoveryRefusal } from "../hub/recovery-refusal.ts";
import { conductorRecoveryRequest } from "./conductor-recovery.ts";
import { delegateUpgrade, requireLifecycleTarget, runCoordinator } from "./upgrade-coordinator.ts";
import { registryRelease, runCommand, stageRelease, verifyRecoveryTarget, type RunCommand } from "./recovery-package.ts";

export function assertRecoveryOrigin(root: string, invokedFrom: string): void {
  const marked = process.env.AGENTHUB_PROJECT_DIR;
  if (recoveryProof("project-scope", () => projectRoot(invokedFrom)) !== root
    || marked !== undefined && (!marked || recoveryProof("project-scope", () => realPath(marked)) !== root))
    throw new RecoveryAuthorityError("project-scope");
}

async function proveSource(root: string, stateDir: string, peer: string, command: "restart" | "upgrade") {
  const project = recoveryProof("registry", () => registeredProjects()).find(row => row.root === root && row.stateDir === stateDir);
  if (!project) throw new RecoveryAuthorityError("project-scope");
  const reply = await conductorRecoveryRequest(project, peer, { t: "recovery_authority", op: "authorize", command });
  if (!project.instanceId || reply.instanceId !== project.instanceId) throw new RecoveryAuthorityError("source-instance");
  return project.instanceId;
}

/** Preserve the caller's tools identity. The verified child independently re-enters admission. */
export async function handOverCompiled(root: string, stateDir: string, peer: string, kind: "restart" | "upgrade",
  invokedFrom: string, restartRoute?: string): Promise<number> {
  if (kind === "restart" && restartRoute !== "prove") throw new RecoveryAuthorityError("source-root");
  await proveSource(root, stateDir, peer, kind);
  try { return await delegateUpgrade(process.execPath, process.argv.slice(2), invokedFrom, peer); }
  catch (error) { throw recoveryRefusal(error, "target-package"); }
}

/** Check the new coordinator in disposable storage before it can claim a lock or stage a project runtime. */
export async function withVerifiedCoordinator(version: string, prove: () => Promise<string>,
  invoke: (entry: string) => Promise<number>, run: RunCommand = runCommand): Promise<number> {
  const source = await prove();
  const release = await registryRelease(version, run).catch(error => { throw recoveryRefusal(error, "registry"); });
  if (await prove() !== source) throw new RecoveryAuthorityError("source-instance");
  const scratch = recoveryProof("target-package", () => mkdtempSync(join(realPath(tmpdir()), "ahub-coordinator-")));
  try {
    const staged = await stageRelease(version, release.integrity, run, scratch);
    await requireLifecycleTarget(staged.root);
    if (await prove() !== source) throw new RecoveryAuthorityError("source-instance");
    if (verifyRecoveryTarget("upgrade", staged.root, version) !== staged.digest) throw new RecoveryAuthorityError("target-digest");
    return await invoke(join(staged.root, "src/cli/main.js"));
  } catch (error) { throw recoveryRefusal(error, "target-package"); }
  finally { recoveryProof("target-package", () => rmSync(scratch, { recursive: true, force: true })); }
}

export async function handOverNewer(root: string, stateDir: string, peer: string, version: string, args: readonly string[]): Promise<number> {
  if (process.env.AGENTHUB_UPGRADE_HANDOVER === "1") throw new RecoveryAuthorityError("target-version");
  return withVerifiedCoordinator(version, () => proveSource(root, stateDir, peer, "upgrade"),
    entry => runCoordinator(process.execPath, entry, ["--project", root, "upgrade", ...args], root, "AGENTHUB_UPGRADE_HANDOVER"));
}
