import { projectRoot, realPath } from "../hub/project.ts";
import { registeredProjects } from "../hub/registry.ts";
import { RecoveryAuthorityError, recoveryProof, recoveryRefusal } from "../hub/recovery-refusal.ts";
import { conductorRecoveryRequest } from "./conductor-recovery.ts";
import { delegateUpgrade } from "./upgrade-coordinator.ts";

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
}

/** Preserve the caller's tools identity. The verified child independently re-enters admission. */
export async function handOverCompiled(root: string, stateDir: string, peer: string, kind: "restart" | "upgrade",
  invokedFrom: string, restartRoute?: string): Promise<number> {
  if (kind === "restart" && restartRoute !== "prove") throw new RecoveryAuthorityError("source-root");
  await proveSource(root, stateDir, peer, kind);
  try { return await delegateUpgrade(process.execPath, process.argv.slice(2), invokedFrom, peer); }
  catch (error) { throw recoveryRefusal(error, "target-package"); }
}
