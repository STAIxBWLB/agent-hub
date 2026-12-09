import type { ClaudeLaunchProof } from "./claude-launch-proof.ts";
import { readClaudeLaunchProof } from "./claude-launch-proof.ts";
import { InstructionReceipts } from "./instruction-receipt.ts";
import { Registry } from "./registry.ts";
import { usedClaudeHomes } from "../cli/autonomy-homes.ts";
import { claudePeer as defaultChannelPeer, claudeStateFile, ownTerminalRow } from "./claude-state.ts";
import { fstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { readEditable } from "./config-edit.ts";
import { processLiveness } from "../pi/process-signature.ts";
import { closeSync, constants as fsConstants, openSync, readSync } from "node:fs";
import { realPath } from "./project.ts";
import { type Bus } from "./bus.ts";
import type { DaemonOptions } from "./daemon.ts";
import type { AdapterDefinition } from "../adapters/registry-types.ts";

interface DaemonNativeSessionRuntimeScope {
  readonly bus: Bus;
  readonly claudeLaunchProof: ClaudeLaunchProof;
  readonly definitionOf: (peer: string) => AdapterDefinition | undefined;
  readonly instanceId: string;
  readonly opts: DaemonOptions;
  readonly startupCleanup: (() => void | Promise<void>)[];
  readonly stopping: boolean;
}

export function createDaemonNativeSessionRuntime(scope: DaemonNativeSessionRuntimeScope) {
  /** #450 I3: each Claude peer (claude and every claude-<name> instance) has its own session and launch files. */
  const claudeSession = (peer: string): { sessionId?: string; transcriptPath?: string; launchId?: string } => {
    if (scope.definitionOf(peer)?.transport !== "claude-channel") return {}; // #624: Claude state files belong to Claude peers only
    try {
      const value = JSON.parse(readFileSync(join(scope.opts.stateDir, claudeStateFile("claude-session", peer)), "utf8"));
      if (value.instanceId !== scope.instanceId) return {};
      let currentLauncher = false;
      try {
        const launch = readClaudeLaunchProof(scope.opts.stateDir, peer, scope.instanceId);
        if (launch) {
          currentLauncher = true;
          if (value.launchId !== launch.launchId) return {};
        }
      } catch { /* older/manual launches retain the existing instance fence */ }
      try {
        const records = JSON.parse(readFileSync(join(scope.opts.stateDir, "terminal-recovery.json"), "utf8"));
        const current = ownTerminalRow(records, peer, scope.opts.cwd, scope.instanceId);
        if (!currentLauncher && current?.launchId && value.launchId !== current.launchId) return {};
      } catch { /* no managed terminal record: the instance fence is still enforced */ }
      return {
        ...(typeof value.launchId === "string" ? { launchId: value.launchId } : {}),
        ...(typeof value.sessionId === "string" && value.sessionId ? { sessionId: value.sessionId } : {}),
        ...(typeof value.transcriptPath === "string" && value.transcriptPath ? { transcriptPath: value.transcriptPath } : {}),
      };
    } catch { return {}; }
  };
  // Host-only confirmation re-reads the native session and the same managed-home inventory as setup.
  const instructionReceipts = (scope.opts.instructionReceiptStore ?? (store => store))(new InstructionReceipts(join(scope.opts.stateDir, "hub.db"), async (session, peer) => {
    const first = claudeSession(peer), owner = scope.claudeLaunchProof.owner(peer), launch = readClaudeLaunchProof(scope.opts.stateDir, peer, scope.instanceId);
    if (!owner || !owner.attached || owner.claiming || owner.state === "offline" || first.sessionId !== session || !first.transcriptPath || !first.launchId
      || !launch?.privateRecord || launch.launchId !== first.launchId || !launch.launcherPid || !launch.launcherSignature
      || processLiveness(launch.launcherPid, launch.launcherSignature) !== "live") return;
    const generation = owner.sessionGeneration;
    if (!generation) return;
    let registry: Registry | undefined;
    try {
      registry = new Registry();
      const found = await usedClaudeHomes(registry, homedir(), process.env);
      if (!found.complete) return;
      const current = claudeSession(peer);
      if (scope.stopping || scope.bus.peers.get(peer) !== owner || !owner.attached || owner.claiming || scope.bus.stateOf(peer) === "offline" || owner.sessionGeneration !== generation
        || current.sessionId !== first.sessionId || current.transcriptPath !== first.transcriptPath || current.launchId !== first.launchId) return;
      const currentLaunch = readClaudeLaunchProof(scope.opts.stateDir, peer, scope.instanceId);
      if (!currentLaunch?.privateRecord || currentLaunch.launchId !== launch.launchId || currentLaunch.executionCwd !== launch.executionCwd
        || currentLaunch.launcherPid !== launch.launcherPid || currentLaunch.launcherSignature !== launch.launcherSignature
        || processLiveness(launch.launcherPid, launch.launcherSignature) !== "live") return;
      const cwd = realPath(currentLaunch.executionCwd ?? scope.opts.cwd);
      for (const home of found.homes) {
        const root = realPath(home.path), expected = join(root, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"), `${session}.jsonl`);
        if (first.transcriptPath === expected && realPath(expected) === expected) return { session, transcript: expected, home: root, cwd, peer };
      }
    } catch { /* Unknown native session or home never confirms a receipt. */ }
    finally { registry?.close(); }
  }));
  scope.startupCleanup.push(() => instructionReceipts.close());
  instructionReceipts.seedMode(() => {
    try {
      const instructionDisplay = readEditable(scope.opts.cwd, "config.local.json");
      const value = instructionDisplay === null ? undefined : JSON.parse(instructionDisplay)?.instructed?.mode;
      return value === "off" || value === "exact" || value === "intent" || value === undefined ? value : "off";
    } catch { return "off"; } // Unknown display state cannot re-enable a lost witness.
  });
  /**
   * Claude Code's version, from the last row of its transcript that names one (its rows carry it): the last MiB is read,
   * opened without blocking and only as a regular file, and the last version found is kept for a tail of big rows.
   */
  const claudeVersions = new Map<string, string>();
  const claudeStamps = new Map<string, string>(); // the transcript's size and mtime when its version was read (#115)
  const claudeVersion = (): string | undefined => {
    const path = claudeSession(defaultChannelPeer(undefined)).transcriptPath;
    if (!path) return undefined;
    let fd: number | undefined;
    try {
      fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
      const st = fstatSync(fd);
      if (!st.isFile()) return claudeVersions.get(path);
      // Asked several times per assignment: the last MiB is read again only once the transcript changed.
      const stamp = `${st.size}:${st.mtimeMs}`;
      if (claudeStamps.get(path) === stamp) return claudeVersions.get(path); // no version in it is an answer too
      const buf = Buffer.alloc(Math.min(st.size, 1024 * 1024));
      readSync(fd, buf, 0, buf.length, st.size - buf.length);
      claudeStamps.set(path, stamp); // after the read: one that failed is tried again
      for (const line of buf.toString("utf8").split("\n").reverse()) {
        try {
          const version = JSON.parse(line)?.version;
          const found = typeof version === "string" ? /^\d+\.\d+\.\d+(?:-[\w.]+)?/.exec(version)?.[0] : undefined;
          if (found) {
            claudeVersions.set(path, found);
            return found;
          }
        } catch { /* the cut first line, or not JSON */ }
      }
    } catch { /* no transcript yet */ } finally { if (fd !== undefined) closeSync(fd); }
    return claudeVersions.get(path);
  };

  return {
    claudeSession,
    instructionReceipts,
    claudeVersion,
  };
}
