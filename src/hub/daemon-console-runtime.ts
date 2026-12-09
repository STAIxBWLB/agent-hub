import { type StartupTimings } from "./startup-timing.ts";
import { InboxPolling } from "./inbox-polling.ts";
import { type HubEvent } from "./events.ts";
import type { BusEvent } from "./bus.ts";
import { type ConductEvent } from "./conductor.ts";
import { type startDashboard } from "./ui.ts";
import { type PeerAdapter } from "./peers.ts";
import { VERSION } from "../version.ts";
import type { Sock } from "./daemon.ts";

interface DaemonConsoleRuntimeScope {
  readonly event: (e: HubEvent) => boolean;
  readonly log: (line: string) => void;
  readonly setMemoryNotice: (notify: (line: string) => void) => void;
  readonly startupTimings: StartupTimings;
}

export function createDaemonConsoleRuntime(scope: DaemonConsoleRuntimeScope) {
  let dashboard: ReturnType<typeof startDashboard> | undefined;
  const uiEvents: { seq: number; event: BusEvent }[] = [];
  let uiSequence = 0;
  const consoles = new Set<Sock>();
  /** #1385: admitted `tools` connections (the MCP servers Codex, Kimi, agy and Jcode run), only so status can show the agent-hub version each one loaded. */
  const toolsSockets = new Set<Sock>();
  /** Per peer, the sorted distinct versions its open tools connections reported (`unreported` for a hello without one). One pass per status read. */
  const toolsVersions = (): Map<string, string[]> => {
    const byPeer = new Map<string, Set<string>>();
    for (const sock of toolsSockets) {
      const peer = sock.data.peer;
      if (!peer || sock.data.closed) continue;
      const seen = byPeer.get(peer) ?? new Set<string>();
      seen.add(sock.data.clientVersion ?? "unreported");
      byPeer.set(peer, seen);
    }
    return new Map([...byPeer].map(([peer, seen]) => [peer, [...seen].sort()]));
  };
  /** #1385: what agent-hub code a peer runs (status `peerVersions`): the daemon's own for an in-daemon adapter, else what its attached client reported. Absent while no client is attached. */
  const ahubStatus = (p: PeerAdapter | undefined, tools: string[] | undefined) => {
    const client = p?.hubClient;
    const ahub = !p ? undefined : !client ? { runs: "daemon" as const, version: VERSION } : client.attached ? { runs: "client" as const, version: client.version ?? "unreported" } : undefined;
    return { ...(ahub ? { ahub } : {}), ...(tools?.length ? { ahubTools: tools } : {}) };
  };
  /** A line for the human: hub.log and every open `ahub tail`. */
  const notify = (line: string) => {
    scope.log(line);
    for (const c of consoles) if (c.data.tail) c.send(JSON.stringify({ t: "notice", line }));
  };
  scope.setMemoryNotice(notify);
  const auditConduct = (action: ConductEvent) => {
    scope.event({ type: "conduct", peer: action.actor, action: action.action, ...(action.task === undefined ? {} : { task: action.task }), ...(action.peer ? { target: action.peer } : {}) });
    try { notify(`conductor ${action.actor}: ${action.action}${action.task === undefined ? "" : ` #${action.task}`}${action.peer ? ` ${action.peer}` : ""}`); } catch { /* never throw after a task/hold write */ }
  };
  const inboxPolling = new InboxPolling();
  scope.startupTimings.mark("model_runtime");

  return {
    consoles,
    toolsSockets,
    notify,
    inboxPolling,
    auditConduct,
    get dashboard() { return dashboard; },
    set dashboard(value: typeof dashboard) { dashboard = value; },
    toolsVersions,
    ahubStatus,
    uiEvents,
    get uiSequence() { return uiSequence; },
    set uiSequence(value: typeof uiSequence) { uiSequence = value; },
  };
}
