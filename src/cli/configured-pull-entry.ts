import { spawnSync } from "node:child_process";
import type { ProjectAdapterCatalog } from "../adapters/registry.ts";
import { CONFIGURED_PULL_NOTICE } from "../adapters/configured-pull.ts";
import { peerChildEnv } from "../hub/child-process.ts";
import { rosterInStatus } from "../hub/status-roster.ts";

/** The words `ahub <kind>` passes through to the TUI; everything else is the declaration's. */
export interface ConfiguredPullLaunch { command: string; args: string[]; preview: boolean }

export function parseConfiguredPullArguments(raw: readonly string[], declared: { command: string; args: readonly string[] }): ConfiguredPullLaunch {
  const preview = raw.some(arg => arg === "--print-command" || arg === "--dry-run");
  const extra = raw.filter(arg => arg !== "--print-command" && arg !== "--dry-run");
  if (extra.some(arg => Buffer.byteLength(arg) > 4096 || /[\p{Cc}\p{Cf}]/u.test(arg))) throw new Error("launch arguments must be bounded and control-free");
  return { command: declared.command, args: [...declared.args, ...extra], preview };
}

export interface ConfiguredPullControl { features: readonly string[]; request(message: Record<string, unknown>, timeout?: number): Promise<any>; close(): void }

/** The environment of the person's TUI: its own identity, the project, and never a tools socket or another peer's marker. */
export function configuredPullEnv(kind: string, source: NodeJS.ProcessEnv, stateDir: string, projectRoot: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...peerChildEnv(kind, source, { preserveOrca: true }), AGENTHUB_STATE_DIR: stateDir, AGENTHUB_PROJECT_DIR: projectRoot };
  for (const name of ["AGENTHUB_UNATTENDED", "AGENTHUB_MODE", "AGENTHUB_CHANNEL", "AGENTHUB_RECOVERY_OPERATION"]) delete env[name];
  return env;
}

/**
 * #1809 AC4: `ahub <kind>` for a configured pull kind runs the person's command in their terminal with the kind's peer identity.
 * The TUI reaches the hub through the MCP server the person registered in that CLI; the hub never writes that registration.
 * ponytail: no terminal-launch record yet; a pull session has no recovery driver (its definition refuses recovery), so the record would feed nothing. Add it with the recovery driver.
 */
export async function runConfiguredPullEntry(context: {
  kind: string; raw: readonly string[]; catalog: ProjectAdapterCatalog; projectRoot: string; stateDir: string; env: NodeJS.ProcessEnv;
  declared: { command: string; args: readonly string[]; versionArgs: readonly string[] };
  connect(): Promise<ConfiguredPullControl>; print(text: string): void; warn(text: string): void;
  run(command: string, args: string[], env: NodeJS.ProcessEnv): number | Promise<number>;
}): Promise<number> {
  const launch = parseConfiguredPullArguments(context.raw, context.declared);
  if (launch.preview) {
    context.print(JSON.stringify({ command: launch.command, args: launch.args, mode: "tui", peer: context.kind, env: ["AGENTHUB_PEER_ID", "AGENTHUB_STATE_DIR", "AGENTHUB_PROJECT_DIR"], writes: false }, null, 2));
    return 0;
  }
  const probe = spawnSync(context.declared.command, [...context.declared.versionArgs], { encoding: "utf8", timeout: 5000, maxBuffer: 4096, env: peerChildEnv(context.kind, context.env) });
  if (probe.error || probe.status !== 0) throw new Error(`${context.declared.command} did not answer its version probe; install it or fix adapters.${context.kind}.versionArgs`);
  const hub = await context.connect();
  try {
    const reply = await hub.request({ t: "status" });
    const active = reply.status?.configuredAdapters;
    if (!Array.isArray(active) || !active.includes(context.kind)) throw new Error(`running hub has not loaded ${context.kind}; restart it after declaring the adapter`);
    if (rosterInStatus(reply.status, context.kind) !== true) throw new Error(`${context.kind} is off roster; add it with ahub roster add ${context.kind}`);
  } finally { hub.close(); }
  context.warn(CONFIGURED_PULL_NOTICE);
  return await context.run(launch.command, launch.args, configuredPullEnv(context.kind, context.env, context.stateDir, context.projectRoot));
}
