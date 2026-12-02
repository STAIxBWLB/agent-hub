import { accessSync, constants } from "node:fs";
import { resolve } from "node:path";

/** The absolute program spawn would run: execve never searches PATH. Undefined when the runtime has no execve or the program cannot be found and executed (the caller then spawns and reports the error as before). */
function replaceTarget(bin: string, env: NodeJS.ProcessEnv, cwd: string, hasExecve = typeof process.execve === "function"): string | undefined {
  if (!hasExecve) return undefined;
  const found = bin.includes("/") ? resolve(cwd, bin) : Bun.which(bin, { PATH: env.PATH ?? "", cwd }) ?? undefined;
  if (!found) return undefined;
  try { accessSync(found, constants.X_OK); return found; } catch { return undefined; }
}

/**
 * #1778 T6a: the wrapper becomes the agent. The process at the wrapper's pid is then the agent, no ahub process stays resident, and the agent's exit status or terminating signal reaches the caller directly.
 * Returns only when execve is not available for this program, so the caller takes its spawn path; a failed execve is reported through `fail`.
 * The caller closes every hub handle before calling: execve keeps an inherited descriptor open, and the hub client is the one the wrapper holds.
 */
export function replaceProcess(bin: string, argv: string[], env: NodeJS.ProcessEnv, cwd: string, fail: (message: string) => never, hasExecve?: boolean): void {
  const target = replaceTarget(bin, env, cwd, hasExecve);
  if (!target) return;
  try { process.chdir(cwd); process.execve!(target, [bin, ...argv], env as Record<string, string>); }
  catch (error) { fail(`cannot run ${bin}: ${error instanceof Error ? error.message : String(error)}`); }
}
