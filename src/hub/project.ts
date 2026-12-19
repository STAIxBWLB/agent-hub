import { existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { hubGitSync } from "./git.ts";
import { idFor } from "./project-id.ts";

import { canonicalPath as canonical, realPath } from "@staix/agent-mem/platform";
export { canonicalPath, realPath } from "@staix/agent-mem/platform";

function gitRoot(dir: string): string | undefined {
  const result = hubGitSync(["-C", dir, "rev-parse", "--show-toplevel"], { encoding: "utf8" });
  if (result.status !== 0) return undefined;
  const root = result.stdout.trim();
  return root ? canonical(root) : undefined;
}

function hasConfig(dir: string): boolean {
  return existsSync(join(dir, ".agenthub", "config.json"));
}

/** Resolve the project root without crossing the nearest Git working-tree boundary. */
export function projectRoot(cwd: string): string {
  const input = isAbsolute(cwd) ? cwd : resolve(cwd);
  let dir: string;
  try {
    dir = canonical(input);
    if (!lstatSync(dir).isDirectory()) throw new Error(`${cwd} is not a directory`);
  } catch (error) {
    throw new Error(`cannot resolve project directory ${cwd}: ${(error as Error).message}`);
  }

  const boundary = gitRoot(dir);
  const stop = boundary ?? parseRoot(dir);
  for (let current = dir; ; current = dirname(current)) {
    if (hasConfig(current)) return canonical(current);
    if (current === stop || current === dirname(current)) break;
  }
  return boundary ?? dir;
}

function parseRoot(dir: string): string {
  let current = dir;
  while (dirname(current) !== current) current = dirname(current);
  return current;
}

function stateMarker(stateDir: string): string | undefined {
  for (const file of [join(stateDir, "project.json"), join(stateDir, "status.json")]) {
    try {
      const value = JSON.parse(readFileSync(file, "utf8")) as { root?: string; cwd?: string };
      const root = value.root ?? value.cwd;
      if (typeof root === "string") return canonical(root);
    } catch {
      // A missing or incomplete marker is not a valid proof of ownership.
    }
  }
  return undefined;
}

export interface ProjectContext {
  root: string;
  stateDir: string;
}

/** #1779 T2: what a daemon knows about its project, passed down explicitly. `env` is the environment its children inherit. */
export interface DaemonProjectContext extends ProjectContext {
  readonly env: NodeJS.ProcessEnv;
}

/** The one place a daemon takes its project identity and child environment from the process; everything below `startDaemon` reads the returned context. */
export function daemonProjectContext(root: string, stateDir: string, env: NodeJS.ProcessEnv): DaemonProjectContext {
  return Object.freeze({ root, stateDir, env: Object.freeze({ ...env }) });
}

/** A hosted project's context: the host's environment with this project's own state and project directories, never another project's. */
export function hostedProjectContext(project: ProjectContext, hostEnv: NodeJS.ProcessEnv): DaemonProjectContext {
  return daemonProjectContext(project.root, project.stateDir, { ...hostEnv, ...projectChildEnv(project) });
}

/** The two variables that bind a child process (a tool server, a hook) to this project. */
export function projectChildEnv(context: ProjectContext): { AGENTHUB_STATE_DIR: string; AGENTHUB_PROJECT_DIR: string } {
  return { AGENTHUB_STATE_DIR: context.stateDir, AGENTHUB_PROJECT_DIR: context.root };
}

/**
 * #2313: a caller that owns a directory tree can keep every state write outside it. `AGENTHUB_STATE_TREE` names the tree, `AGENTHUB_STATE_BASE` the directory the state goes under instead;
 * both are required, both absolute, both existing directories owned by this user, and the base must not be the tree or lie inside it. A root at or inside the tree resolves to `<base>/<project id>`,
 * which is that root's own state and joins no other project's hub; a root outside the tree ignores the declaration.
 */
export const STATE_TREE = "AGENTHUB_STATE_TREE";
export const STATE_BASE = "AGENTHUB_STATE_BASE";

function declaredDirectory(name: string, named: string): string {
  let real: string;
  try { real = realPath(named); } catch (error) { throw new Error(`${name} ${named} cannot be resolved: ${(error as Error).message}`); }
  const stats = statSync(real);
  if (!stats.isDirectory()) throw new Error(`${name} ${named} is not a directory`);
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  if (uid !== undefined && stats.uid !== uid) throw new Error(`${name} ${named} is not owned by this user`);
  return real;
}

const inside = (path: string, tree: string): boolean => path === tree || path.startsWith(`${tree}${sep}`);

/** `undefined` when no declaration is made or the root is outside the tree; a diagnostic when the declaration itself is malformed. */
export function declaredStateDir(root: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const tree = env[STATE_TREE]?.trim(), base = env[STATE_BASE]?.trim();
  if (tree === undefined && base === undefined) return undefined;
  if (!tree) throw new Error(`${STATE_TREE} is unset or empty; the declaration needs both ${STATE_TREE} and ${STATE_BASE}, or neither`);
  if (!base) throw new Error(`${STATE_BASE} is unset or empty; the declaration needs both ${STATE_TREE} and ${STATE_BASE}, or neither`);
  // Each child resolves its own copy: `ahub up` respawns the daemon with the project root as its cwd, so a relative pair would name a different directory there.
  if (!isAbsolute(tree)) throw new Error(`${STATE_TREE} ${tree} is not an absolute path; the declaration carries no working directory across the processes that resolve it`);
  if (!isAbsolute(base)) throw new Error(`${STATE_BASE} ${base} is not an absolute path; the declaration carries no working directory across the processes that resolve it`);
  const declaredTree = declaredDirectory(STATE_TREE, tree), declaredBase = declaredDirectory(STATE_BASE, base);
  if (inside(declaredBase, declaredTree)) throw new Error(`${STATE_BASE} ${declaredBase} is the tree ${STATE_TREE} ${declaredTree} or lies inside it; the state base must be outside that tree`);
  if (!inside(root, declaredTree)) return undefined;
  const stateDir = join(declaredBase, idFor(root));
  // A link parked under the base would carry every write back into the tree, or wherever else it points: the derived directory must be a real path.
  if (lstatSync(stateDir, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`${STATE_BASE} ${declaredBase} derives ${stateDir} for this root, but that path is a symbolic link; the state directory must be a real path under the base`);
  return stateDir;
}

/** A resolved project with the declaration applied: the per-root directory under the base outranks whichever registered row named the project. */
export function withDeclaredState(context: ProjectContext, env: NodeJS.ProcessEnv = process.env): ProjectContext {
  const declared = declaredStateDir(context.root, env);
  return declared === undefined ? context : { root: context.root, stateDir: declared };
}

/** Resolve a project and accept an inherited state directory only with an ownership proof. */
export function projectContext(cwd: string, env: NodeJS.ProcessEnv = process.env): ProjectContext {
  const root = projectRoot(cwd);
  const declaredState = declaredStateDir(root, env);
  if (declaredState) return { root, stateDir: declaredState };
  const override = env.AGENTHUB_STATE_DIR?.trim();
  if (!override) return { root, stateDir: canonical(join(root, ".agenthub", "state")) };
  const inherited = inheritedStateDir(root, env);
  return { root, stateDir: inherited ?? canonical(join(root, ".agenthub", "state")) };
}

/**
 * The ownership proof for an inherited state directory, on its own so the channel plugin applies the same rule as the CLI (#604 PR B, item 10). The directory is accepted only when the root
 * recorded in it equals `root`, or when it records none (a freshly initialized state) and the inherited `AGENTHUB_PROJECT_DIR` names `root`. A marker for another project is authoritative:
 * an inherited pair from the main checkout must not pull a process started in a linked worktree into the main repository's hub.
 */
export function inheritedStateDir(root: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const override = env.AGENTHUB_STATE_DIR?.trim();
  if (!override) return undefined;
  const declared = env.AGENTHUB_PROJECT_DIR?.trim();
  const stateDir = canonical(override);
  const recorded = stateMarker(stateDir);
  if (recorded === root) return stateDir;
  if (!recorded && declared && canonical(declared) === root) return stateDir;
  return undefined;
}

export function hubHome(env: NodeJS.ProcessEnv = process.env): string {
  return canonical(env.AGENTHUB_HOME?.trim() || join(homedir(), ".agenthub"));
}
