import { lstatSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { DaemonScope } from "./control/scope.ts";
import { Registry } from "./registry.ts";
import { realPath } from "./project.ts";

export interface InstructedRuntime {
  root: string;
  command: readonly [string, ...string[]];
}

/** The daemon captures the real launcher once. A compiled install has no package root. */
export function captureInstructedRuntime(executable: string, packageRoot?: string): InstructedRuntime | undefined {
  try {
    const runtime = realPath(executable);
    if (packageRoot === undefined) return { root: dirname(runtime), command: [runtime] };
    const root = realPath(packageRoot);
    return { root, command: [runtime, join(root, "src/cli/main.js")] };
  } catch { return undefined; }
}

/** Runtime root is captured by the daemon once; unknown project or sandbox roots refuse. */
// used-by: test/instructed-tier.test.ts
export function instructedRuntimeAllowed(runtimeRoot: string, projectRoots: readonly string[]): boolean {
  if (!isAbsolute(runtimeRoot)) return false;
  try {
    for (const root of projectRoots) {
      const rel = relative(realPath(root), runtimeRoot);
      if (!rel || rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel)) return false;
    }
    for (let current = runtimeRoot; ; current = dirname(current)) {
      try { lstatSync(join(current, ".git")); return false; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false; }
      if (dirname(current) === current) return true;
    }
  } catch { return false; }
}

export function instructedRuntimeReady(scope: DaemonScope): boolean {
  if (!scope.instructedRuntime) return false;
  let registry: Registry | undefined;
  try {
    registry = new Registry();
    const roots = [scope.opts.cwd, ...registry.list().map(project => project.root), ...scope.executionRoots.values(), ...Object.values(scope.declarations).flatMap(instance => instance.worktree ? [resolve(scope.opts.cwd, instance.worktree)] : [])];
    return instructedRuntimeAllowed(scope.instructedRuntime.root, roots);
  } catch { return false; }
  finally { registry?.close(); }
}
