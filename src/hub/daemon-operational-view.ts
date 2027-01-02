import { OperationalAuthorityError } from "./operational-authority.ts";
import { operationalView } from "./operational-view.ts";
import { matchesPolicy } from "./path-policy.ts";
import { type Board, type Task } from "./board.ts";
import type { BusEvent } from "./bus.ts";
import type { HubEvent } from "./events.ts";
import { requireConductor, type ConductEvent } from "./conductor.ts";
import { type Tasks } from "./tasks.ts";
import { type Routing } from "./routing.ts";
import { sanitize, type PeerId } from "./envelope.ts";
import { benchReport, MIN_ATTEMPTS, readRuns, runSummary, type Measures, type RunSummary } from "./bench.ts";
import { type View as MemoryView } from "@staix/agent-mem";
import { type HubConfig } from "./config.ts";
import type { DaemonOptions } from "./daemon.ts";
import type { MemoryStore } from "@staix/agent-mem";
import type { Sock } from "./daemon.ts";

interface DaemonOperationalViewScope {
  readonly activeRouting: () => Routing;
  readonly auditConduct: (action: ConductEvent) => void;
  readonly board: Board;
  readonly boundedSafe: (text: string) => boolean;
  readonly checkMemory: () => void | undefined;
  readonly config: HubConfig;
  readonly configRevision: number;
  readonly contextPii: (peer: PeerId) => boolean;
  readonly event: (e: HubEvent) => boolean;
  readonly log: (line: string) => void;
  readonly membershipAllowed: (peer: string) => boolean;
  readonly memoryProject: string;
  readonly memoryStore: MemoryStore | undefined;
  readonly opts: DaemonOptions;
  readonly readOnlyPeer: (peer: string) => boolean;
  readonly redact: (e: BusEvent) => BusEvent;
  readonly stopping: boolean;
  readonly tasks: Tasks;
  readonly openTurnId: (peer: PeerId) => string | undefined;
}

export function createDaemonOperationalView(scope: DaemonOperationalViewScope) {
  let operationalViewCache: { board: number; config: number; routing: ReturnType<typeof scope.activeRouting>; privacy: string; view: ReturnType<typeof operationalView> } | undefined;
  function publicOperationalView() {
    const revision=scope.board.statusRevision(),routing=scope.activeRouting(),privacy=JSON.stringify([scope.config.pii?.paths??[],scope.config.local.deny]);
    if(operationalViewCache && operationalViewCache.board===revision && operationalViewCache.config===scope.configRevision && operationalViewCache.routing===routing && operationalViewCache.privacy===privacy)return operationalViewCache.view;
    const privatePaths=[...(scope.config.pii?.paths??[]),...scope.config.local.deny];
    const currentPrivate=(task:Task)=>scope.tasks.isPii(task) || [...(task.refs.paths??[]),...(task.plan?.paths??[])].some(path=>matchesPolicy(scope.opts.cwd,path,privatePaths,true));
    const view=operationalView({tasks:scope.board.list(),isPii:currentPrivate,publicView:task=>scope.tasks.publicView(task),publicMetadataText:text=>scope.tasks.publicMetadataText(text) && scope.boundedSafe(text),redact:record=>scope.redact(record as BusEvent)});
    operationalViewCache={board:revision,config:scope.configRevision,routing,privacy,view};return view;
  }
  function operationalFailure(error: unknown, fallback?: string): Record<string, unknown> {
    return {ok:false,error:error instanceof OperationalAuthorityError?error.message:fallback??(error instanceof Error?error.message:"operational request refused"),...(error instanceof OperationalAuthorityError?{authorityRefused:true,authorityScope:error.scope}: {})};
  }
  /** Ordinary read authority never borrows the console identity or conductor admission. */
  function publicReadCurrent(sock: Sock): () => void {
    const client = sock.data, peer = client.peer;
    return () => {
      if (sock.data !== client || sock.readyState !== WebSocket.OPEN || client.role !== "tools" || !peer || client.toolsOwner
        || !scope.membershipAllowed(peer) || scope.stopping || scope.contextPii(peer)) throw new Error("public read unavailable for this caller");
    };
  }
  function publicReadValue(value: unknown, depth = 0): unknown {
    if (depth > 10) return "[withheld]";
    if (value === null || typeof value === "boolean" || typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string") return value.length <= 2000 && scope.tasks.publicMetadataText(value) ? sanitize(value) : "[withheld]";
    if (Array.isArray(value)) return value.length > 1000 ? "[withheld: read bound]" : value.map(item => publicReadValue(item, depth + 1));
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).slice(0, 128).filter(([key]) => /^[A-Za-z][A-Za-z0-9_]*$/.test(key)).map(([key, item]) => [key, publicReadValue(item, depth + 1)]));
    return null;
  }
  function operationalCurrent(sock:Sock,acceptedAfterClose=false,committedRecovery=false):()=>void {
    const client=sock.data,peer=client.peer;
    return ()=>{
      if(!peer || sock.data!==client || client.role!=="tools" || !acceptedAfterClose && sock.readyState!==WebSocket.OPEN || client.toolsOwner || scope.readOnlyPeer(peer) || scope.stopping && !committedRecovery || !scope.membershipAllowed(peer) || scope.contextPii(peer))throw new OperationalAuthorityError("operational conductor authority unavailable");
      try {requireConductor(peer,scope.config.roles);}
      catch {throw new OperationalAuthorityError("this operation requires the explicit conductor role","conductor");}
    };
  }
  function admitOperational(sock:Sock,command:string,instructionReceipt?:string | true):()=>void {
    const current=operationalCurrent(sock);current();
    const peer = sock.data.peer!;
    const turn = scope.openTurnId(peer);
    if(!scope.event({type:"agent_cli",peer,command,refused:false,...(instructionReceipt ? {instructed:true} : {}),...(typeof instructionReceipt === "string" ? {instructionReceipt} : {}),...(turn?{turn}:{})}))throw new Error("CLI audit event was not retained");
    scope.auditConduct({kind:"conduct",actor:peer,action:`admitted ${command}${instructionReceipt === true ? " on the person's instruction" : ""}`});
    current();return current;
  }

  /** #251: this machine's benchmark runs for the dashboard: summaries and per-arm measures, never suite text. */
  // ponytail: reads every run file on each dashboard poll; an index of run summaries if the store grows large.
  function benchView(): { bench?: { runs: RunSummary[]; arms: { suite: string; arm: string; runs: number; measures: Measures }[]; minute: number; minAttempts: number } } {
    try {
      const runs = readRuns();
      if (!runs.length) return {};
      // An arm per suite version (name and file hash), from every run of it that is over, a stopped one included.
      const groups = new Map<string, typeof runs>();
      for (const r of runs.filter((x) => x.state !== "running" && x.state !== "unknown")) {
        const key = `${r.header.suite}\0${r.header.suiteHash}\0${r.header.arm}`;
        groups.set(key, [...(groups.get(key) ?? []), r]);
      }
      const versions = (suite: string) => new Set(runs.filter((r) => r.header.suite === suite).map((r) => r.header.suiteHash)).size;
      return { bench: { runs: runs.slice(0, 20).map(runSummary), minute: Math.floor(Date.now() / 60_000), minAttempts: MIN_ATTEMPTS, // the minute keeps "running for" current
        arms: [...groups.values()].map((rs) => ({ suite: versions(rs[0]!.header.suite) > 1 ? `${rs[0]!.header.suite} (${rs[0]!.header.suiteHash.slice(0, 8)})` : rs[0]!.header.suite,
          arm: rs[0]!.header.arm, runs: rs.length, measures: benchReport(rs).overall })) } };
    } catch { return {}; } // an unreadable store never breaks the dashboard
  }
  /**
   * #258: the dashboard's Memory section, read-only: one tier, filtered, with the neighbourhood and detail of the
   * selected node. The query is validated here; anything malformed reads as no filter. Hub memory never holds PII task
   * text (Tasks refuses it), and the page shows it inside the loopback session only.
   */
  // ponytail: recomputed on every poll from the whole index; cache by index revision if the store grows large.
  function memoryView(raw: unknown) {
    if (!scope.memoryStore) return {};
    try {
      scope.checkMemory();
      const q = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
      const text = (v: unknown, max = 200) => typeof v === "string" && v.trim() && v.length <= max ? v.trim() : undefined;
      const tier = q.tier === "short" || q.tier === "long" || q.tier === "goals" ? q.tier : "long";
      const kind = typeof q.kind === "string" && (["decision", "finding", "contract", "fail"] as string[]).includes(q.kind) ? q.kind as MemoryView["kind"] : undefined;
      const peer = text(q.peer, 32), machine = text(q.machine, 32), search = text(q.q), node = text(q.node, typeof q.node === "string" && q.node.startsWith("symbol:") ? 512 : 200), since = [text(q.since, 40)].find((v) => v !== undefined && !Number.isNaN(Date.parse(v))); // an unreadable since filters nothing
      const hops = q.hops === 2 ? 2 : 1;
      const all = scope.memoryStore.list({ project: scope.memoryProject, limit: Number.MAX_SAFE_INTEGER });
      const goals = scope.memoryStore.goals(scope.memoryProject);
      const rows = tier === "goals" ? [] : scope.memoryStore.list({ project: scope.memoryProject, tier, ...(kind ? { kind } : {}), ...(peer ? { peer } : {}), ...(machine ? { machine } : {}), ...(since ? { since } : {}), ...(search ? { q: search } : {}), limit: 50 });
      const shape = (v: MemoryView, full = false) => ({ id: v.id, at: v.at, tier: v.tier, kind: v.kind, peer: v.peer, machine: v.machine, project: v.project, scope: v.scope, title: v.title, text: full ? v.text : v.text.slice(0, 600),
        task: v.task, about: v.about, source: v.source, supersededBy: v.supersededBy, promotedFrom: v.promotedFrom, expiresAt: v.expiresAt });
      const selected = node?.startsWith("mem:") ? scope.memoryStore.get(node.slice(4), scope.memoryProject) : undefined;
      return { memory: { tier, counts: { short: all.filter((v) => v.tier === "short").length, long: all.filter((v) => v.tier === "long").length, goals: goals.filter((g) => g.state !== "done" && g.state !== "dropped").length },
        ...(tier === "goals" ? { goals: goals.slice(0, 50) } : {}),
        peers: [...new Set(all.map((v) => v.peer))].sort(), machines: [...new Set(all.map((v) => v.machine))].sort(), machine: scope.memoryStore.machine.id,
        entries: rows.map((v) => shape(v)), ...(node ? { node, graph: scope.memoryStore.graph(scope.memoryProject, node, hops, 200), ...(selected ? { detail: shape(selected, true) } : {}) } : {}) } };
    } catch (e) { scope.log(`hub memory view failed: ${(e as Error).message}`); return {}; } // an unreadable store never breaks the dashboard
  }

  return {
    publicOperationalView,
    admitOperational,
    operationalCurrent,
    operationalFailure,
    publicReadCurrent,
    publicReadValue,
    benchView,
    memoryView,
  };
}
