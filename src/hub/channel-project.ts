// Which project and state directory the Claude channel plugin joins (#604 PR B, agent-hub#1030 item 10). It applies the same decision the CLI makes at startup: `projectContext` for an
// ordinary process, plus the one exception the CLI has for a declared extra instance, whose cwd is its own managed worktree and whose state directory is the main project's by design.
// Without this the plugin trusted an inherited AGENTHUB_STATE_DIR as is, so a Claude process started in `<repo>/.worktrees/<name>` that inherited the main checkout's variables joined the
// main repository's hub.
//
// Limit, stated plainly: this stops accidental and inherited-environment joins. It is not a defence against a same-user process that sets the variables and the launch evidence itself.
import { builtinPolicyOf as definitionOf } from "../adapters/declaration-data.ts";
import { readChannelInstanceConfig } from "../adapters/declaration-data.ts";
import { effectiveInstanceRoles } from "./instances.ts";
import { resolveInstanceExecutionCwd } from "./instance-execution.ts";
import { readFileSync } from "node:fs";
import { DEFAULT_ROLES } from "../adapters/definitions/native-adapter-policy.ts";
import { join } from "node:path";
import { channelProjectBase, type ChannelProject } from "./channel-project-base.ts";
import { inheritedStateDir, projectRoot, realPath } from "./project.ts";

export type { ChannelProject } from "./channel-project-base.ts";

export function channelProject(cwd: string, env: NodeJS.ProcessEnv, policyRoles: (root: string) => Record<string, string[]>): ChannelProject | undefined {
  return channelProjectBase(cwd, env, (cwd, peer, declared, env) => {
    if (definitionOf(peer)) return undefined;
    // A declared extra instance must be in its exact managed worktree.
    const root = realPath(declared), config = readChannelInstanceConfig(root);
    if (!config.instances || !Object.hasOwn(config.instances, peer)) return undefined;
    const workspace = resolveInstanceExecutionCwd(root, peer, config.instances, effectiveInstanceRoles(peer, config.instances, policyRoles(root), config.catalog), config.catalog);
    if (realPath(projectRoot(cwd)) !== realPath(workspace)) return null;
    const stateDir = inheritedStateDir(root, env);
    return stateDir ? { root, stateDir, inherited: true } : null;
  });
}

/** Project resolution applies the same shared and machine-local role overrides on both startup paths. */
export function channelProjectRoles(root: string): Record<string, string[]> {
  const read = (name: string) => { try { return JSON.parse(readFileSync(join(root, ".agenthub", name), "utf8")).roles ?? {}; } catch { return {}; } };
  return { ...DEFAULT_ROLES, ...read("config.json"), ...read("config.local.json") };
}
