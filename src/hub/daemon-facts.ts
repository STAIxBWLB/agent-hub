import { isDenied } from "../local/deny.ts";
import { TextProjections } from "./text-projection.ts";
import { matchesPolicy } from "./path-policy.ts";
import { profileName } from "./profiles.ts";
import { sdlcConfig } from "./sdlc.ts";
import { ProgressObserver } from "./progress.ts";
import { join } from "node:path";
import { type HubEvent, type RoleIdentity } from "./events.ts";
import { type Board, isClosedTaskState } from "./board.ts";
import { conductorProgressSink } from "./conductor.ts";
import { type SupervisionFeed } from "./supervision.ts";
import { taskRevision } from "./supervision-rules.ts";
import { type Tasks } from "./tasks.ts";
import { type Inference } from "./inference.ts";
import { type Bus } from "./bus.ts";
import { type TaskAttribution } from "./attribution.ts";
import { type PeerId } from "./envelope.ts";
import { type PeerAdapter } from "./peers.ts";
import { VERSION } from "../version.ts";
import { Facts, type FactScope } from "./facts.ts";
import { type EditEvidence, editGuard } from "./edit-guard.ts";
import { repoOf, type SnapshotBudget, type HeadMoveCursor } from "./snapshots.ts";
import { type HubConfig } from "./config.ts";
import type { DaemonOptions } from "./daemon.ts";
import type { Sock } from "./daemon.ts";

interface DaemonFactsScope {
  readonly board: Board;
  readonly bus: Bus;
  readonly config: HubConfig;
  readonly currentExecutionOwner: (peer: string, fresh?: boolean) => { owner: PeerAdapter; cwd: string; socket?: Sock; launchId?: string; generation?: string | number; } | undefined;
  readonly editEvidence: EditEvidence;
  readonly event: (e: HubEvent) => boolean;
  readonly executionOwners: Map<string, { owner: PeerAdapter; cwd: string; socket?: Sock; launchId?: string; generation?: string | number; }>;
  readonly executionRoots: Map<string, string>;
  readonly inference: Inference | undefined;
  readonly instanceId: string;
  readonly log: (line: string) => void;
  readonly nativeStateDir: (peer: string) => string;
  readonly notify: (line: string) => void;
  readonly opts: DaemonOptions;
  readonly proposeObserved: (task: number) => void;
  readonly recoveryActive: () => boolean;
  readonly reviewObserverHeld: (peer: PeerId) => boolean;
  readonly stopping: boolean;
  readonly supervision: SupervisionFeed;
  readonly supervisionMode: () => "advisory" | "off" | "shadow";
  readonly tasks: Tasks;
  readonly turnFree: () => boolean;
  readonly turns: Map<string, { capture?: boolean; id: string; start: number; tokens: number; tree?: string; head?: string | null; commit?: string | null; branches?: string; writeScope?: boolean; reflog?: HeadMoveCursor; snapshotMs?: number; private?: boolean; deliveryTask?: number; attribution: TaskAttribution; preparedRoles: RoleIdentity[] | null; writeTasks: { id: number; acceptance: number; }[]; taskEffect?: boolean; effectsPending?: number; }>;
}

export function createDaemonFacts(scope: DaemonFactsScope) {
  // Turn-free facts (issue #108): what the others changed in an owner's files, at its tool calls. Scopes are read from
  // the board once per change of it: every boundary asks for them.
  let scopes = new Map<PeerId, FactScope | undefined>();
  const projections = new TextProjections({ cwd: scope.opts.cwd, stateDir: scope.opts.stateDir, config: scope.config.text_projection ?? {}, deny: scope.config.local.deny, readAllow: scope.config.local.read_allow, log: scope.log });
  const factsRepo = repoOf(scope.opts.cwd);
  const repositoryFacts = !!factsRepo || profileName(scope.config.profile) === "dev";
  if (!factsRepo) scope.log(repositoryFacts ? "project has no Git or shadow repository; snapshots/undo and Git directory facts are unavailable; dev named-file facts remain (opt in with ahub init --shadow)" : "project has no Git or shadow repository; facts, snapshots and undo are off (opt in with ahub init --shadow)");
  const editFactTask = (peer: PeerId) => {
    if (scope.turns.get(peer)?.private || scope.reviewObserverHeld(peer)) return undefined;
    const id = scope.turns.get(peer)?.attribution.task, row = id === undefined ? undefined : scope.board.get(id);
    return row && row.owner === peer && row.state === "in_progress" && !scope.tasks.isPii(row) ? row : undefined;
  };
  const editFactPorts = {
    editTask: (peer: PeerId) => scope.supervisionMode() === "off" ? undefined : editFactTask(peer)?.id,
    onEdit: (peer: PeerId, file: string, route: "edit" | "shell", grade: 1 | 2 | 3 | undefined) => {
      if (scope.supervisionMode() === "off") return;
      const row = editFactTask(peer); if (!row) return;
      scope.editEvidence.write(row.id, taskRevision({ history: row.history }).revision, file, route === "shell" || grade === 3);
      scope.proposeObserved(row.id);
    },
    onUnknownShell: (peer: PeerId) => {
      if (scope.supervisionMode() === "off") return;
      const row = editFactTask(peer); if (!row) return;
      scope.editEvidence.unknownShell(row.id, taskRevision({ history: row.history }).revision); scope.proposeObserved(row.id);
    },
    onDiagnosticRead: (peer: PeerId) => {
      if (scope.supervisionMode() === "off") return;
      const row = editFactTask(peer); if (!row) return;
      scope.editEvidence.diagnosticRead(row.id, taskRevision({ history: row.history }).revision); scope.proposeObserved(row.id);
    },
  };
  const facts: Facts = new Facts({ ...editFactPorts, root: scope.opts.cwd, repo: factsRepo, tmp: join(scope.opts.stateDir, "facts"), instance: scope.instanceId.slice(0, 8), scope: (peer) => repositoryFacts ? (scopes.has(peer) ? scopes.get(peer) : scopes.set(peer, scope.tasks.factScope(peer)).get(peer)) : undefined, peers: () => [...scope.bus.peers.keys()], nameable: scope.tasks.nameable, deny: scope.config.local.deny, privatePath: path => matchesPolicy(scope.opts.cwd, path, scope.config.pii?.paths ?? []), projection: file => projections.project(file) });
  const worktreeFacts = new Map<string, Facts>();
  const worktreeProjections = new Map<string, TextProjections>();
  const executionRoot = (peer: string) => {
    if (scope.executionOwners.get(peer)?.socket && !scope.currentExecutionOwner(peer)) return scope.opts.cwd;
    return scope.executionRoots.get(peer) ?? scope.opts.cwd;
  };
  const repoFor = (peer: string, budget?: SnapshotBudget) => executionRoot(peer) === scope.opts.cwd ? factsRepo : repoOf(executionRoot(peer), budget);
  /** The screening every review brief of `root` is built with, so the stored brief, the prepare pass and a brief-scoped read agree. */
  const briefPolicy = (root: string) => ({
    privatePath: (path: string) => isDenied(path, scope.config.local.deny) || matchesPolicy(root, path, scope.config.pii?.paths ?? [], true),
    nameable: scope.tasks.nameable,
    structureRules: (config: unknown) => sdlcConfig(config, VERSION).structure,
  });
  const projectionsFor = (peer: string): TextProjections => {
    const root = executionRoot(peer);
    if (root === scope.opts.cwd) return projections;
    let projection = worktreeProjections.get(peer);
    if (!projection) {
      projection = new TextProjections({ cwd: root, projectRoot: scope.opts.cwd, stateDir: scope.nativeStateDir(peer), config: scope.config.text_projection ?? {}, deny: scope.config.local.deny, readAllow: scope.config.local.read_allow, log: scope.log });
      worktreeProjections.set(peer, projection);
    }
    return projection;
  };
  const factsFor = (peer: string): Facts => {
    const root = executionRoot(peer);
    if (root === scope.opts.cwd) return facts;
    let store = worktreeFacts.get(peer);
    if (!store) {
      const projection = projectionsFor(peer);
      store = new Facts({ ...editFactPorts, root, repo: repoFor(peer), tmp: join(scope.nativeStateDir(peer), "facts"), instance: `${scope.instanceId.slice(0, 8)}-${peer}`,
        scope: id => scopes.has(id) ? scopes.get(id) : scopes.set(id, scope.tasks.factScope(id)).get(id),
        peers: () => [...scope.bus.peers.keys()].filter(id => executionRoot(id) === root), nameable: scope.tasks.nameable, deny: scope.config.local.deny,
        privatePath: path => matchesPolicy(root, path, scope.config.pii?.paths ?? []), projection: file => projection.project(file) });
      worktreeFacts.set(peer, store);
    }
    return store;
  };
  const editGuardFor = (peer: PeerId, taskText: string | undefined, turnCurrent: () => boolean) => {
    const id = Number(taskText), row = Number.isSafeInteger(id) && id > 0 ? scope.board.get(id) : undefined;
    if (!row || row.owner !== peer || row.state !== "in_progress" || scope.tasks.isPii(row) || scope.turns.get(peer)?.private || scope.reviewObserverHeld(peer)) return undefined;
    const root = executionRoot(peer), revision = taskRevision({ history: row.history }).revision;
    const current = () => {
      const fresh = scope.board.get(id);
      return turnCurrent() && !scope.stopping && !scope.recoveryActive() && executionRoot(peer) === root && !!fresh && fresh.owner === peer
        && fresh.state === "in_progress" && !scope.tasks.isPii(fresh) && !scope.turns.get(peer)?.private && !scope.reviewObserverHeld(peer)
        && taskRevision({ history: fresh.history }).revision === revision;
    };
    const arm = () => scope.config.edit_governance?.arm ?? "baseline";
    const guard = editGuard({ root, peer, task: id, turn: scope.turns.get(peer)?.id ?? "", ownerEpoch: revision,
      arm, current, facts: factsFor(peer), evidence: scope.editEvidence, revision, changed: () => scope.proposeObserved(id), observeShell: () => scope.supervisionMode() !== "off" });
    // Observation is best-effort in baseline; it must never introduce a refusal in the existing tool path.
    return {
      read: (...args: Parameters<typeof guard.read>) => { const mode = scope.supervisionMode(); if (arm() !== "baseline") guard.read(...args); else if (mode !== "off") try { guard.read(...args); } catch { /* observation only */ } },
      write: (...args: Parameters<typeof guard.write>) => { const mode = scope.supervisionMode(); if (arm() !== "baseline") return guard.write(...args); if (mode !== "off") try { return guard.write(...args); } catch { /* observation only */ } return undefined; },
      written: (...args: Parameters<typeof guard.written>) => { if (scope.supervisionMode() !== "off") guard.written(...args); },
      shell: (...args: Parameters<typeof guard.shell>) => { const mode = scope.supervisionMode(); if (arm() !== "baseline") return guard.shell(...args); if (mode !== "off") try { return guard.shell(...args); } catch { /* observation only */ } return undefined; },
    };
  };
  const progress = new ProgressObserver({
    tasks: () => scope.board.list(),
    isPrivate: () => [...scope.turns.values()].some(turn => turn.private) || scope.board.list().some(task => !isClosedTaskState(task.state) && scope.tasks.isPii(task)),
    inference: { escalate: (conversation, turn) => scope.inference?.escalate(conversation, turn) ?? Promise.resolve(undefined) },
    emit: conductorProgressSink(scope.event, scope.supervision),
    notify: scope.notify,
  });
  /** Whether facts are tracked now. When tracking resumes (a PII task closed), everything observed before is dropped. */
  let factsWereOn = false;
  const factsOn = (): boolean => {
    const on = repositoryFacts && scope.turnFree();
    if (on && !factsWereOn) { facts.reset(); for (const store of worktreeFacts.values()) store.reset(); }
    // A PII task opened: every silent cohort speaks again, for good, and its members hear so at once (issue #108).
    if (!on && factsWereOn) for (const cohort of scope.tasks.cohorts.liftAll()) scope.tasks.announceLift(cohort, "a private task opened, and facts are off while it is open");
    factsWereOn = on;
    return on;
  };
  const editObservationOn = (peer: PeerId): boolean => scope.supervisionMode() !== "off" && !scope.turns.get(peer)?.private && !scope.reviewObserverHeld(peer)
    && !scope.board.list().some(task => !isClosedTaskState(task.state) && scope.tasks.isPii(task));
  /** Peers whose context path is verified in their current native session: a readback found an offered fact there. */
  const capable = new Set<PeerId>();
  const probes = new Map<PeerId, number>();
  const factSessions = new Map<PeerId, string>();
  /** A new native session or thread: its context path is unverified until a readback says otherwise. */
  const factSession = (peer: PeerId, id: string | undefined) => {
    if (!id || factSessions.get(peer) === id) return;
    if (factSessions.has(peer)) {
      if (capable.delete(peer)) loseCapability(peer, "a new native session started");
      probes.delete(peer);
    }
    factSessions.set(peer, id);
    factsFor(peer).session(peer, id);
  };
  const acked = (peer: PeerId, id: string, via: string) => {
    const got = factsFor(peer).ack(peer, id);
    if (!got) return;
    scope.event({ type: "fact_ack", peer, id, via, ms: Date.now() - got.at });
    if (via !== "done" && !capable.has(peer)) {
      capable.add(peer);
      scope.event({ type: "capability", peer, state: "verified", via });
      scope.log(`turn-free: ${peer}'s context path is verified (${via} readback of ${id})`);
    }
  };
  /** Silent cohorts with this peer speak again; their members hear so. */
  const loseCapability = (peer: PeerId, why: string) => {
    scope.event({ type: "capability", peer, state: "lost" });
    scope.log(`turn-free: ${peer}'s context path is no longer verified (${why})`);
    for (const cohort of scope.tasks.cohorts.lift(peer)) scope.tasks.announceLift(cohort, `${peer}'s context path is no longer verified (${why})`);
  };
  /**
   * A verified peer with three offers past a minute and no readback has lost its context path. Facts sent with an
   * integration request wait for the next done, not a readback, so they never count.
   */
  const checkCapability = (peer: PeerId) => {
    if (capable.has(peer) && factsFor(peer).pending(peer).filter((o) => !o.done && Date.now() - o.at > 60_000).length >= 3) {
      capable.delete(peer);
      loseCapability(peer, "three facts found no readback");
    }
  };
  /**
   * An offer for this boundary: the facts due, or, until the context path is verified, a probe (three per session).
   * A peer without a verified path that left three offers unread gets none until a readback arrives: the same diff is
   * not injected at every tool call.
   */
  const offerFor = (peer: PeerId, toolUseId?: string) => {
    if (!repositoryFacts) return undefined;
    if (!capable.has(peer) && factsFor(peer).pending(peer).filter((o) => !o.done).length >= 3) return undefined;
    const due = factsFor(peer).due(peer, toolUseId);
    if (due || capable.has(peer) || factsFor(peer).pending(peer).some((o) => o.probe) || (probes.get(peer) ?? 0) >= 3) return due;
    probes.set(peer, (probes.get(peer) ?? 0) + 1);
    return factsFor(peer).probe(peer, toolUseId);
  };

  return {
    progress,
    executionRoot,
    briefPolicy,
    projections,
    factsRepo,
    capable,
    facts,
    factsOn,
    factsFor,
    acked,
    get scopes() { return scopes; },
    set scopes(value: typeof scopes) { scopes = value; },
    worktreeFacts,
    repoFor,
    worktreeProjections,
    projectionsFor,
    checkCapability,
    editObservationOn,
    factSession,
    loseCapability,
    offerFor,
    editFactTask,
    editGuardFor,
  };
}
