import { crashPlan, type CrashNotice, type SessionsFile } from "./crash.ts";
import { type StartMode } from "./start-mode.ts";
import type { InstanceConfig } from "./instances.ts";
import type { AdapterDefinition } from "../adapters/registry-types.ts";
import type { ProjectAdapterCatalog } from "../adapters/registry-types.ts";
import type { JournalDelivery } from "./delivery-journal.ts";

interface DaemonCrashRecoveryScope {
  readonly adapterCatalog: ProjectAdapterCatalog;
  readonly archivedPiContinuity: boolean;
  readonly autoResume: () => boolean;
  readonly crashNotices: CrashNotice[];
  crashReported: boolean;
  readonly declarations: Readonly<Record<string, InstanceConfig>>;
  readonly definitionOf: (peer: string) => AdapterDefinition | undefined;
  readonly isExternalInstance: (peer: string) => boolean;
  readonly lost: Map<string, JournalDelivery[]>;
  readonly notify: (line: string) => void;
  readonly piAutoStart: () => boolean;
  readonly startMode: (peer: string) => StartMode;
  readonly startPeer: (peer: string, args: { model?: string; route?: string; mode?: "headless" | "tui"; backend?: "auto" | "dgx" | "mlx"; sessionId?: string; sessionFile?: string; replaceSession?: boolean; fresh?: boolean; unattended?: boolean; providerProfile?: string; }, replacementAuthority?: symbol, startCurrent?: () => void) => Promise<Record<string, unknown>>;
  readonly writeStatus: () => void;
}

export function createDaemonCrashRecovery(scope: DaemonCrashRecoveryScope) {
  const recoverAfterCrash = async (prev: SessionsFile) => {
    // `peer` marks a line that asks something of that peer's owner (it clears when the peer attaches); a line with neither is what recovery found or did and stays (#1082).
    const report = (line: string, notice: { peer?: string; inFlight?: true } = {}, shown = line) => { scope.crashNotices.push({ text: line, ...notice }); scope.crashReported = true; scope.notify(`crash recovery: ${shown}`); };
    const lostCount = [...scope.lost.values()].reduce((n, l) => n + l.length, 0);
    report("the previous hub run stopped without shutting down", { inFlight: true }, `the previous hub run stopped without shutting down${lostCount ? `; ${lostCount} deliveries it had in flight are in needs_review (ahub queue list)` : ""}`);
    const start = (peer: string, args: Parameters<typeof scope.startPeer>[1]) => scope.startPeer(peer, args).catch((e: Error) => ({ ok: false, error: e.message }));
    for (const step of crashPlan(prev.peers, scope.declarations, scope.adapterCatalog)) {
      if (scope.isExternalInstance(step.peer)) { report(`${step.peer}: external module instance stays stopped; use an explicit same-binding start`, { peer: step.peer }); continue; }
      if (!scope.declarations[step.peer] && scope.definitionOf(step.peer)?.session.restoreOnStart && scope.archivedPiContinuity) { report("pi: archived continuity evidence holds crash-session resume and fresh fallback; pi.auto_start uses only the recorded archived session", { peer: step.peer }); continue; }
      // `pi.auto_start` already asks for Pi (#66): its recorded headless session comes back, auto-resume or not, and a
      // fresh one starts when that fails or there is nothing headless to resume. Pi runs on-prem: no cloud quota.
      if (!scope.declarations[step.peer] && scope.definitionOf(step.peer)?.session.restoreOnStart && scope.piAutoStart()) {
        if (step.resume) {
          const r = await start(step.peer, step.resume as Parameters<typeof scope.startPeer>[1]);
          if (r.ok) { report(`pi resumed (pi.auto_start): ${step.how}`); continue; }
          report(`pi not resumed (${String(r.error)}); ${step.how}`); // what happened, true after a fresh start too: history. Whether Pi is back is the last line of this branch.
        } else report(step.how);
        // #269: a Pi that ran in a terminal is not replaced by a headless one unless headless is its start mode.
        if (step.tui && scope.startMode(step.peer) === "tui") { report("pi.auto_start starts no headless Pi in place of a terminal one: run the command above, or set peers.pi.start_mode to headless", { peer: step.peer }); continue; }
        const fresh = await start(step.peer, { ...(step.fresh as Parameters<typeof scope.startPeer>[1]), fresh: true });
        const back = step.tui ? `; to go back to the recorded session, run ahub kill, start the hub without pi.auto_start, then the command above` : "";
        report(fresh.ok ? `pi.auto_start started a fresh session${back}` : `pi.auto_start could not start Pi either (${String(fresh.error)})`, fresh.ok ? {} : { peer: step.peer });
        continue;
      }
      if (!step.resume || !scope.autoResume()) {
        report(`${step.how}${step.resume ? " (recovery.auto_resume_after_crash is off)" : ""}`, { peer: step.peer });
        continue;
      }
      const r = await start(step.peer, step.resume as Parameters<typeof scope.startPeer>[1]);
      report(r.ok ? `${step.peer} resumed: ${step.how}` : `${step.peer} not resumed (${String(r.error)}); ${step.how}`, r.ok ? {} : { peer: step.peer });
    }
    scope.writeStatus();
  };

  return {
    recoverAfterCrash,
  };
}
