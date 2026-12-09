import type { createDaemonTaskPorts } from "./daemon-task-ports.ts";
import { ReleaseAuthorizations } from "./sdlc-release-authorization.ts";
import { readCommittedReleasePolicy } from "./sdlc-release-policy.ts";
import { sdlcGh } from "./sdlc.ts";
import { type HubEvent, type RoleIdentity } from "./events.ts";
import { conductorPeer } from "./conductor.ts";
import { type Bus } from "./bus.ts";
import { type TaskAttribution } from "./attribution.ts";
import { type PeerId } from "./envelope.ts";
import { type HeadMoveCursor } from "./snapshots.ts";
import { publishTerminalLaunch } from "../cli/terminal-recovery.ts";
import { TerminalLaunches, terminalOwnerReads } from "./terminal-launch.ts";
import { type HubConfig } from "./config.ts";
import type { DaemonOptions } from "./daemon.ts";
import type { InstanceConfig } from "./instances.ts";
import type { AdapterDefinition } from "../adapters/registry-types.ts";

interface DaemonTerminalRuntimeScope {
  readonly bus: Bus;
  readonly config: HubConfig;
  readonly contextPii: (peer: PeerId) => boolean;
  readonly declarations: Readonly<Record<string, InstanceConfig>>;
  readonly definitionOf: (peer: string) => AdapterDefinition | undefined;
  readonly event: (e: HubEvent) => boolean;
  readonly intervals: NodeJS.Timeout[];
  readonly log: (line: string) => void;
  readonly membershipAllowed: (peer: string) => boolean;
  readonly opts: DaemonOptions;
  readonly ownerWriteRoot: (peer: string) => string | undefined;
  readonly recoveryActive: () => boolean;
  readonly startupCleanup: (() => void | Promise<void>)[];
  readonly stopping: boolean;
  readonly taskPortsRuntime: Pick<ReturnType<typeof createDaemonTaskPorts>, "releaseReportPolicy">;
  readonly turns: Map<string, { capture?: boolean; id: string; start: number; tokens: number; tree?: string; head?: string | null; commit?: string | null; branches?: string; writeScope?: boolean; reflog?: HeadMoveCursor; snapshotMs?: number; private?: boolean; deliveryTask?: number; attribution: TaskAttribution; preparedRoles: RoleIdentity[] | null; writeTasks: { id: number; acceptance: number; }[]; taskEffect?: boolean; effectsPending?: number; }>;
}

export function createDaemonTerminalRuntime(scope: DaemonTerminalRuntimeScope) {
  const releaseAuthorizations = new ReleaseAuthorizations(scope.opts.cwd, {
    docs: scope.opts.releaseDocEvidence,
    policy: (commit, git) => readCommittedReleasePolicy(git, commit),
    gh: (args, timeout) => sdlcGh(args, timeout, scope.opts.cwd),
    current: () => !scope.stopping && !scope.recoveryActive() && !scope.bus.isRecoveryHeld,
    conductor: () => {
      const peer = conductorPeer(scope.config.roles);
      return peer && !scope.turns.get(peer)?.private && !scope.contextPii(peer) ? peer : undefined;
    },
    record: receipt => scope.event("source" in receipt.docs
      ? { type: "release_authorization", by: receipt.by, authorization: receipt.id, commit: receipt.commit, version: receipt.version, docs: "none" }
      : { type: "release_authorization", by: receipt.by, authorization: receipt.id, commit: receipt.commit, version: receipt.version, docsDigest: receipt.docs.digest, documents: receipt.docs.documents }),
  });
  scope.taskPortsRuntime.releaseReportPolicy = (head, repo) => releaseAuthorizations.reportPolicy(head, repo);
  const terminalReads = terminalOwnerReads();
  const terminalLaunches = new TerminalLaunches({
    owner: row => {
      const owner = scope.bus.peers.get(row.peer), proof = owner?.terminalOwner?.(row.launchId);
      if (!proof) return undefined;
      const terminalRootCurrent = () => !scope.declarations[row.peer] || scope.definitionOf(row.peer)?.transport !== "claude-channel" || !scope.config.roles[row.peer]?.includes("implementer") || (scope.ownerWriteRoot(row.peer) === row.executionCwd && row.executionCwd !== scope.opts.cwd);
      if (!terminalRootCurrent()) return undefined;
      return { ...proof, isCurrent: () => {
        if (scope.stopping || !scope.membershipAllowed(row.peer) || scope.bus.peers.get(row.peer) !== owner || !terminalRootCurrent()) return false;
        const current = owner?.terminalOwner?.(row.launchId);
        return current?.generation === proof.generation && current?.nativePid === proof.nativePid;
      } };
    },
    publish: (row, current) => publishTerminalLaunch(scope.opts.stateDir, row, current, { runner: terminalReads.run }),
    log: scope.log,
  });
  const terminalLaunchTimer = setInterval(() => { void terminalLaunches.reconcile(); }, 1_000);
  terminalLaunchTimer.unref();
  scope.intervals.push(terminalLaunchTimer);
  scope.startupCleanup.push(() => terminalLaunches.clear());

  return {
    releaseAuthorizations,
    terminalLaunches,
    terminalReads,
  };
}
