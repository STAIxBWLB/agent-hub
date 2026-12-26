import { join } from "node:path";
import { PreEffectToolRefusal } from "./tool-refusal.ts";
import { type Board } from "./board.ts";
import { HUB } from "./envelope.ts";
import { type Conductor, conductorPeer } from "./conductor.ts";
import { MAX_REFS, taskRevision, type SupervisionFacts, type SupervisionHistoryFact } from "./supervision-rules.ts";
import { ProposalStore, SupervisionProposals, type SupervisionProposal } from "./supervision-proposals.ts";
import { type Tasks } from "./tasks.ts";
import { type Bus } from "./bus.ts";
import { USER, type PeerId } from "./envelope.ts";
import { EditEvidence } from "./edit-guard.ts";
import { type HubConfig } from "./config.ts";
import type { DaemonOptions } from "./daemon.ts";

interface DaemonSupervisionScope {
  readonly board: Board;
  readonly bus: Bus;
  readonly conductor: Conductor;
  readonly config: HubConfig;
  readonly log: (line: string) => void;
  readonly opts: DaemonOptions;
  readonly plannerPeers: () => string[];
  readonly recoveryActive: () => boolean;
  readonly reviewObserverHeld: (peer: PeerId) => boolean;
  readonly startupCleanup: (() => void | Promise<void>)[];
  readonly stopping: boolean;
  readonly tasks: Tasks;
}

export function createDaemonSupervision(scope: DaemonSupervisionScope) {
  /**
   * #1221 T2: the bounded proposal queue. The store is built even while the mode is off (its tables are additive and a
   * person may turn the mode on at the next reload), and nothing in it runs until an explicit decision arrives: reading
   * the board is the only thing this side does on its own.
   */
  const proposalStore = new ProposalStore(join(scope.opts.stateDir, "hub.db"));
  scope.startupCleanup.push(() => proposalStore.close());
  const supervisionProposals = new SupervisionProposals(proposalStore, {
    facts: (task) => proposalFacts(task),
    isPrivate: (task) => { const row = scope.board.get(task); return !row || scope.tasks.isPii(row); },
    // The native generation this reading was made under: the owner's session, or `hub` when no agent owns the task.
    generation: (task) => {
      const owner = scope.board.get(task)?.owner;
      return !owner || owner === USER || owner === HUB ? "hub" : `${owner}@${scope.bus.peers.get(owner)?.sessionGeneration ?? "unknown"}`;
    },
    // Present roles only, and no new one: the task's owner and reviewer, the configured planner, the conductor, the person.
    mayDecide: (actor, task) => {
      const row = scope.board.get(task);
      if (!row) return false;
      if (actor === USER || actor === conductorPeer(scope.config.roles) || scope.plannerPeers().includes(actor)) return true;
      return row.owner === actor || row.reviewer === actor;
    },
    // The action's own authority, which a decision does not carry: `escalate` is the conductor's move and the person's,
    // while the hub's owner notice for a recheck or an integration request runs for whoever may decide.
    mayRun: (actor, proposal) =>
      proposal.action !== "escalate" || actor === USER || actor === conductorPeer(scope.config.roles),
    // A needs_review delivery holds the owner's advice too; unavailable hold evidence is held, never a pass.
    held: (task) => {
      const owner = scope.board.get(task)?.owner;
      if (!owner || owner === USER || owner === HUB) return false;
      const hints = scope.bus.heldDeliveryHints(owner);
      return hints === undefined || hints.count > 0;
    },
    run: (proposal, actor) => runSupervisionProposal(proposal, actor),
    now: () => Date.now(),
  });
  const editEvidence = new EditEvidence();
  const { board, tasks, reviewObserverHeld } = scope;
  /** The bounded fact set one proposal reads: the task, its declared overlap partners, and its own measurement. */
  async function proposalFacts(task: number): Promise<SupervisionFacts> {
    const row = board.get(task);
    if (!row) return { tasks: [] };
    const partners = tasks.overlapTasks(row).filter((id) => id !== row.id).slice(0, MAX_REFS);
    const read = [row, ...partners.map((id) => board.get(id)).filter((candidate): candidate is typeof row => !!candidate)];
    const facts: SupervisionFacts = {
      tasks: read.map((candidate) => ({ id: candidate.id, state: candidate.state, history: candidate.history as SupervisionHistoryFact[] })),
      overlaps: partners.map((other) => ({ task: row.id, other })),
    };
    const side = facts.tasks[0]!;
    if (!tasks.isPii(row)) { const edits = editEvidence.snapshot(row.id, taskRevision(side).revision); if (edits) facts.edits = [edits]; }
    const window = side.history.slice(taskRevision(side).from);
    // Hashing is only owed when this revision recorded a check pass over delivered ids; otherwise the rule says so itself.
    if (!tasks.isPii(row) && window.some((entry) => entry.event === "check passed" || entry.event === "check run passed") && window.some((entry) => (entry.deliverables?.length ?? 0) > 0)) {
      const status = await tasks.deliverableStatus(row);
      if (status) {
        facts.deliverables = [{
          task: row.id, checked: status.files.every((file) => file.state !== "unknown"),
          changed: status.files.filter((file) => file.state === "changed").map((file) => file.id),
          missing: status.files.filter((file) => file.state === "missing").map((file) => file.id),
        }];
      }
    }
    const latest = board.get(task);
    if (!latest || latest.owner !== row.owner || latest.state !== row.state || latest.history.length !== row.history.length || tasks.isPii(latest) || latest.owner && reviewObserverHeld(latest.owner)) return { tasks: [] };
    return facts;
  }
  /**
   * The existing action a proposal names, through that action's own authority. `escalate` is the conductor's move (the
   * person may always escalate, exactly as the console does); the other two are the hub's own owner notice, whose own
   * authority is the delivery path: the check re-run and the integration stay the owner's actions, and their results
   * land on the board as their own records.
   */
  async function runSupervisionProposal(proposal: SupervisionProposal, actor: string): Promise<{ outcome: "ran" | "refused" | "unknown"; detail?: string }> {
    if (proposal.action === "escalate") {
      try {
        if (actor === USER) await scope.tasks.escalate(USER, proposal.task, "a supervision proposal the person accepted", "manual", true);
        else await scope.conductor.execute(actor, "hub_task_escalate", { id: proposal.task });
      } catch (error) {
        // An action's own pre-effect refusal is a certain outcome: nothing ran. Anything else may have had an effect, and
        // the queue records it `unknown` instead of pretending either way.
        if (error instanceof PreEffectToolRefusal) return { outcome: "refused", detail: error.message.slice(0, 200) };
        throw error;
      }
      return { outcome: "ran", detail: "escalate" };
    }
    const partner = proposal.refs.find((ref) => ref.startsWith("task:"));
    const other = proposal.action === "request_integration" && partner ? Number(partner.slice("task:".length)) : undefined;
    const stale = proposal.refs.filter((ref) => ref.startsWith("deliverable:")).join(", ");
    const body = proposal.action === "recheck"
      ? proposal.rule === "unverified_shell_write" ? `Task #${proposal.task}: supervision recheck. Unverified writes exceeded the observation threshold. Re-read affected files and run the relevant check.`
        : proposal.rule === "cascading_edit_after_failed_check" ? `Task #${proposal.task}: supervision recheck. Further distinct edits followed a failed check without a diagnostic read. Inspect the failure and run the relevant check.`
        : `Task #${proposal.task}: supervision recheck. The files delivered before the recorded check pass changed since then${stale ? ` (${stale})` : ""}. Run the check again and re-file hub_task_done with its result.`
      : `Task #${proposal.task}: supervision integration. #${proposal.task} and #${other ?? "?"} declared overlapping work, both owners accepted, and no integration is recorded since. Land the integration, or record why the overlap does not need one.`;
    const told = scope.tasks.supervisionNotice(proposal.task, other, body);
    return told.sent.length ? { outcome: "ran", detail: `notice to ${told.sent.join(", ")}` } : { outcome: "refused", detail: told.refused ?? "no owner to tell" };
  }
  /** `off` evaluates nothing; `shadow` stores bounded proposals with no console row or notice; `advisory` may show one. */
  let evidenceMode = scope.config.supervision?.mode ?? "off";
  const supervisionMode = () => {
    const mode = scope.config.supervision?.mode ?? "off";
    if (mode !== evidenceMode) { editEvidence.reset(); evidenceMode = mode; }
    return mode;
  };
  /** What a tool result and the inbox show: codes and ids only, never a title, a note or a path. */
  const proposalView = (proposal: SupervisionProposal) => ({
    id: proposal.id, task: proposal.task, rule: proposal.rule, version: proposal.version, revision: proposal.revision, trigger: proposal.trigger,
    refs: proposal.refs, limits: { records: proposal.records, truncated: proposal.truncated }, action: proposal.action, reason: proposal.reason,
    state: proposal.state, created: proposal.createdAt, ...(proposal.actor ? { actor: proposal.actor } : {}),
    ...(proposal.disposedAt === undefined ? {} : { decided: proposal.disposedAt }), ...(proposal.receipt ? { receipt: proposal.receipt } : {}),
  });
  const proposeObserved = (task: number): void => {
    if (supervisionMode() === "off" || scope.stopping || scope.recoveryActive()) return;
    const row = scope.board.get(task);
    // A declared pair's reading is bound to its lower task id, so a change on the higher-id side is only read by
    // re-reading each partner: without that, a pair proposal would be created or invalidated from one side alone.
    for (const id of new Set([task, ...(row ? scope.tasks.overlapTasks(row) : [])])) {
      const candidate = scope.board.get(id);
      if (!candidate || candidate.state === "backlog" || scope.tasks.isPii(candidate)) continue;
      void supervisionProposals.observe(id).catch((error: Error) => scope.log(`supervision observe for #${id} failed: ${error.message}`));
    }
  };

  return {
    proposalStore,
    supervisionProposals,
    supervisionMode,
    editEvidence,
    proposeObserved,
    proposalView,
  };
}
