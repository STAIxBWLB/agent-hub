import { existsSync } from "node:fs";
import { join } from "node:path";
import { canonicalPath, declaredStateDir, inheritedStateDir, projectContext } from "./project.ts";

export interface ChannelProject {
  root: string; stateDir: string;
  /** True when the state directory came from the inherited environment, proven. */
  inherited: boolean;
  /**
   * Set when this process has no project of its own and an inherited state directory that records another project (agent-hub#1036): it joins that hub as a distinct session, never as the
   * peer id it names. `label` is the origin part of the id the hub mints (`<peer>~<label>`), or empty to let the hub choose a short one.
   */
  session?: { label: string };
}

/**
 * `cwd` is the plugin process's working directory, `env` its environment, `proveExtra` resolves a declared managed instance when the caller needs that path.
 * Returns `undefined` only when there is nothing to join at all: no project of its own and no inherited state directory. Everything else joins something (agent-hub#1036: nothing that
 * works today is refused): the proven project, the cwd's own project, or, when the process cannot prove it belongs to the hub its environment names, that hub as a distinct session.
 */
export function channelProjectBase(cwd: string, env: NodeJS.ProcessEnv,
  proveExtra?: (cwd: string, peer: string, declared: string, env: NodeJS.ProcessEnv) => ChannelProject | null | undefined): ChannelProject | undefined {
  const override = env.AGENTHUB_STATE_DIR?.trim(), declared = env.AGENTHUB_PROJECT_DIR?.trim();
  // A tools-mode helper (`AGENTHUB_MODE=tools`) is started by the hub or by an agent the hub started, with the state dir and project dir set for exactly that purpose: the Claude implementer child and
  // an external-module instance run in their own managed worktree and must reach the owning hub, as they always did. The daemon checks their launch id itself at the hello. The root check below is
  // for a channel session, a person's `claude` that may merely have inherited a pair (review thread on #1037; agent-hub#1036 AC4).
  if (env.AGENTHUB_MODE === "tools" && override && declared) return { root: canonicalPath(declared), stateDir: canonicalPath(override), inherited: true };
  // The origin label is left empty on purpose: the hub mints a short id, so no directory name reaches a header another agent reads.
  const asSession = (): ChannelProject | undefined => override
    ? { root: declared ? canonicalPath(declared) : "", stateDir: canonicalPath(override), inherited: false, session: { label: "" } } : undefined;
  let own: ReturnType<typeof projectContext>;
  try { own = projectContext(cwd, {}); } catch { return asSession(); }
  // #2313: inside a tree the caller declared, this project keeps its own state under the declared base, outside that tree. It is a project of its own rather than a session, and the malformed
  // declaration is a diagnostic here too rather than a silent session.
  const declaredState = declaredStateDir(own.root, env);
  if (declaredState) return { root: own.root, stateDir: declaredState, inherited: false };
  const peer = env.AGENTHUB_PEER_ID;
  if (peer && declared && proveExtra) {
    try {
      const extra = proveExtra(cwd, peer, declared, env);
      if (extra !== undefined) return extra ?? asSession();
    } catch { return asSession(); }
  }
  const inherited = inheritedStateDir(own.root, env);
  if (inherited) return { root: own.root, stateDir: inherited, inherited: true };
  // No project of its own (no .agenthub/config.json up to the git boundary) and an inherited state directory that is not proven to belong here: it joins that hub as a distinct session.
  // With a project of its own (a linked worktree, say) it keeps that project's own hub, as before.
  if (override && !existsSync(join(own.root, ".agenthub", "config.json"))) return asSession();
  return { root: own.root, stateDir: own.stateDir, inherited: false };
}
