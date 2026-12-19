// #1830 S2a: the second half of the `hub_*` dispatch, moved unchanged from taskOpBody in src/hub/daemon.ts.
import { isFixedBuiltinDefinition } from "../../adapters/registry.ts";
import { type TaskClass } from "../board.ts";
import { readShare, shareView } from "../capabilities.ts";
import { USER, sanitize, type PeerId } from "../envelope.ts";
import { readInstanceRoleConfig } from "../instance-config.ts";
import { effectiveInstanceRoles, instanceDefinitionOf } from "../instances.ts";
import { FOLLOWUP_DEFAULTS } from "../learn-followup.ts";
import { withChecklistLine, withoutChecklistLine } from "../learning.ts";
import { MEMORY_REVIEW_DEFAULTS, MEMORY_REVIEW_SCHEDULE_ID } from "../memory-review.ts";
import { CONDUCTOR_TASK_OPS } from "../operational-authority.ts";
import { publicReleaseRow } from "./board-messages.ts";
import { profileName, resolveProfile } from "../profiles.ts";
import { scheduleViews } from "../schedules.ts";
import { LEARN_CHECKLIST, writeConfigSetting } from "../settings.ts";
import { PreEffectToolRefusal } from "../tool-refusal.ts";
import type { Sock } from "../daemon.ts";
import type { DaemonScope } from "./scope.ts";

export async function taskOpPart2(scope: DaemonScope, by: PeerId, op: string, a: Record<string, any>, inProcess: boolean, piiTurn: boolean, toolSocket: Sock | undefined, onPrem: boolean, line: (t: { id: number; state: string; owner: PeerId | null; reviewer: PeerId | null }) => string, need: (cap: "propose" | "assign" | "remember" | "memory_read" | "memory_correct" | "spec_read" | "check_run" | "invoke", what: string) => void): Promise<string> {
  // #2257: a person or a configured planner reads the full planning row; any delegated caller gets the scoped public view
  // `ahub release show` already uses, so an edit's readback names no train, task, dependency or planner.
  const releaseRow = (id: number) => by === USER || scope.tasks.isConfiguredPlanner(by)
    ? scope.tasks.releaseList(USER).find(row => row.id === id) ?? null
    : publicReleaseRow(scope, scope.board.release(id)!);
  switch (op) {
    case "release_new":
      return JSON.stringify(await scope.tasks.newRelease(by, { name: a.name, goal: a.goal, order: a.order }));
    case "claim_verdict": { // #901: same person-only record; a synthesis descriptor is validated transiently, never retained.
      const claim = { slot: a.slot, verdict: a.verdict, ...(a.model === undefined ? {} : { model: a.model }), ...(a.modelVerdict === undefined ? {} : { modelVerdict: a.modelVerdict }), ...(a.synthesis === undefined ? {} : { synthesis: a.synthesis }) };
      const task = a.synthesis === undefined ? scope.tasks.recordClaimVerdict(by, a.id, claim) : await scope.tasks.recordSynthesisClaimVerdict(by, a.id, claim, a.manifest);
      return JSON.stringify({ task: task.id, recorded: task.history.at(-1)?.claim });
    }
    case "github_import":
      return JSON.stringify(await scope.tasks.importGitHub(by, { repo: a.repo, label: a.label, milestone: a.milestone }));
    // R3 (#1481): not in CONDUCTOR_TASK_OPS on purpose: only the person imports GitHub milestones, and a dry run is the default.
    case "roadmap_import_github":
      return JSON.stringify(await scope.tasks.roadmapImportGitHub(by, { repo: a.repo, apply: a.apply }));
    case "roadmap_sync_apply":
      if (!a || typeof a !== "object" || Array.isArray(a) || Object.keys(a).some(key => !["apply", "confirm"].includes(key)) || a.apply !== true) throw new PreEffectToolRefusal("invalid roadmap sync operation; preview before applying");
      return JSON.stringify(await scope.tasks.roadmapSync(by, a));
    case "roadmap_export_apply":
      if (!a || typeof a !== "object" || Array.isArray(a) || Object.keys(a).some(key => !["issue", "apply", "confirm"].includes(key)) || a.apply !== true) throw new PreEffectToolRefusal("invalid roadmap export operation; preview before applying");
      return JSON.stringify(await scope.tasks.roadmapExport(by, a));
    case "release_show": {
      const release = a.id !== undefined ? (Number.isSafeInteger(a.id) && a.id > 0 ? scope.board.release(a.id) : undefined) : scope.board.releases().find(release => release.name === a.name);
      if (!release) throw new PreEffectToolRefusal("no such release");
      return JSON.stringify(releaseRow(release.id));
    }
    case "release_change": {
      const release = a.id !== undefined ? (Number.isSafeInteger(a.id) && a.id > 0 ? scope.board.release(a.id) : undefined) : scope.board.releases().find(release => release.name === a.name);
      if (!release) throw new PreEffectToolRefusal("no such release");
      if (!a.fields || typeof a.fields !== "object" || Array.isArray(a.fields) || Object.hasOwn(a.fields, "id") || Object.hasOwn(a.fields, "revision")) throw new PreEffectToolRefusal("invalid release fields");
      const updated = scope.tasks.changeRelease(by, { ...a.fields, id: release.id, revision: a.revision });
      return JSON.stringify(releaseRow(updated.id));
    }
    case "backlog_pull":
    case "backlog_return":
      return line(await scope.tasks.moveBacklog(by, a.id, op === "backlog_pull"));
    // #335: the person's schedule commands; #933: the admitted conductor's too. Tasks refuses any other actor.
    case "schedule_list":
      if (by !== USER) throw new PreEffectToolRefusal("schedule list is a console command");
      return JSON.stringify(scheduleViews(scope.scheduleEntries(), scope.schedulesStore.rows(), scope.scheduleNow(), scope.tasks.openScheduled(), scope.tasks.schedulesHeld() || scope.opts.schedulesHeld?.() === true));
    case "schedule_run": {
      // The run is registered with the shutdown drain, so `stopOnce` waits for it, as for a timer pass, before the board and the store close (#335). A run that arrives
      // once stop has begun is refused earlier still, by the control layer ("hub is stopping"); the test below holds that, so nothing here repeats it.
      const run = scope.tasks.runScheduleNow(by, scope.schedulesStore, scope.scheduleEntries(), a.id, scope.scheduleNow(), () => scope.opts.schedulesHeld?.() === true);
      const drained = run.then(() => undefined, () => undefined);
      scope.manualSchedulePasses.add(drained); void drained.finally(() => scope.manualSchedulePasses.delete(drained));
      return JSON.stringify(await run);
    }
    case "schedule_pause":
    case "schedule_resume":
      scope.tasks.setSchedulePaused(by, scope.schedulesStore, scope.scheduleEntries(), a.id, op === "schedule_pause", scope.scheduleNow());
      return JSON.stringify(scheduleViews(scope.scheduleEntries(), scope.schedulesStore.rows(), scope.scheduleNow(), scope.tasks.openScheduled(), scope.tasks.schedulesHeld() || scope.opts.schedulesHeld?.() === true).filter(view => view.id === a.id));
    case "memory_sync_succeeded":
      if (by !== USER) throw new PreEffectToolRefusal("only a person can clear the pause with a successful ahub memory sync");
      return JSON.stringify({ reset: scope.manualSyncSucceeded(a.homeHash) });
    // #1329 part 1: `ahub memory review on|off|status`. Person only: it is deliberately absent from CONDUCTOR_TASK_OPS, so the
    // gate above refuses every other caller. The switch is the machine-local `memory.review.enabled` key, written through the
    // same writer and loader check as `ahub settings set`, so enabling without both caps is refused by the config, not here;
    // a store write beside it makes the change take effect now instead of at the next period, and `off` cancels the card the
    // last run left open through `Tasks.cancel`, the normal cancel path (AC2).
    case "memory_review": {
      const reviewView = () => scheduleViews(scope.scheduleEntries(), scope.schedulesStore.rows(), scope.scheduleNow(), scope.tasks.openScheduled(), scope.tasks.schedulesHeld() || scope.opts.schedulesHeld?.() === true).find(candidate => candidate.id === MEMORY_REVIEW_SCHEDULE_ID);
      const action = a.action;
      if (action === "status") {
        const view = reviewView();
        // #1329 AC5: the spend is the hub's own counted tokens for the last card and, when one is open, for this week.
        const open = scope.tasks.openScheduled().get(MEMORY_REVIEW_SCHEDULE_ID);
        const card = open === undefined ? undefined : scope.board.get(open);
        const spend = card ? scope.reviewSpend(card) : undefined;
        return JSON.stringify({ action: "status", enabled: scope.config.memory.review?.enabled === true, review: scope.config.memory.review ?? MEMORY_REVIEW_DEFAULTS,
          ...(spend ? { spend, ...(card ? { task: card.id } : {}) } : {}), ...(view ? { schedule: view } : {}) });
      }
      if (action !== "on" && action !== "off") throw new PreEffectToolRefusal("memory review takes on, off or status; ahub memory review status shows the switch");
      const def = scope.settingDef("memory.review.enabled");
      if (typeof def === "string") throw new PreEffectToolRefusal(`this hub has no memory.review setting; upgrade it, then run ahub memory review ${action}`);
      // The fence and the cancellation come before the config write: the write reloads the entries, and a pass already past its
      // hold check must meet the paused epoch rather than a schedule list that no longer explains why it is running.
      let cancelled: number | undefined;
      if (action === "off") {
        // #335's epoch, set before the write on purpose: the `tasks.cancel` below yields, so a timer pass can begin while the
        // config still says enabled, and that pass has to meet the paused epoch. Nothing has to undo it afterwards: the row
        // goes with the entry the reload drops (`Tasks.proposeFromSchedules` prunes a removed schedule).
        scope.schedulesStore.setPaused(MEMORY_REVIEW_SCHEDULE_ID, true, scope.scheduleNow());
        const open = scope.tasks.openScheduled().get(MEMORY_REVIEW_SCHEDULE_ID);
        if (open !== undefined) { await scope.tasks.cancel(open, by, { reason: "ahub memory review off stopped the schedule" }); cancelled = open; }
      }
      writeConfigSetting(scope.opts.cwd, scope.opts.stateDir, def, action === "on", scratch => scope.configWriteCheck(scratch, "terminal", def.path.join(".")));
      const reloaded = await scope.reloadConfig("terminal", def.key);
      // The write is on disk, so the switch survives a restart either way; only this daemon's view of it failed to catch up.
      if (reloaded.ok !== true) throw new Error(`memory.review.enabled was ${action === "on" ? "set" : "cleared"} in .agenthub/config.local.json but this hub did not apply it: ${sanitize(typeof reloaded.error === "string" ? reloaded.error : "the reload failed")}; fix the config and run ahub memory review status`);
      // `on` clears the pause here rather than leaving it to the reload: a key that is already `true` changes nothing, so
      // there is no reload to carry the fence, and this command must still resume a schedule a person paused by hand.
      if (action === "on") scope.schedulesStore.setPaused(MEMORY_REVIEW_SCHEDULE_ID, false, scope.scheduleNow());
      const view = reviewView();
      return JSON.stringify({ action, enabled: action === "on", review: scope.config.memory.review ?? MEMORY_REVIEW_DEFAULTS, ...(cancelled === undefined ? {} : { cancelled }), ...(view ? { schedule: view } : {}) });
    }
    // #334: natural-language intake. Person only, except approve for the admitted conductor (#933): Tasks refuses any other actor.
    case "intake": {
      const result = await scope.tasks.intake(by, { text: a.text, sources: a.sources });
      return JSON.stringify({ draft: scope.tasks.publicView(result.draft), children: result.children.map(child => scope.tasks.publicView(child)), split: result.split, ...(result.reason ? { reason: result.reason } : {}) });
    }
    case "intake_approve":
      return JSON.stringify((await scope.tasks.approveIntake(by, a.id)).map(task => scope.tasks.publicView(task)));
    case "intake_discard":
      return JSON.stringify((await scope.tasks.discardIntake(by, a.id)).map(task => scope.tasks.publicView(task)));
    // #514b: the person's verdict on a recurring-criterion candidate. Person only (Tasks refuses any other `by`, and the generic gate above already refuses every non-person caller, the configured
    // conductor included: none of these is in CONDUCTOR_TASK_OPS). Accept writes ONE key, derived from the card's key line, through the settings writer.
    // #1642 T2: `--accepted` reads what each followed line did, against the checklist this project uses now. A config that does not load reads no checklist: refused, never an empty one.
    case "learn_list": {
      if (a.accepted !== true) return JSON.stringify(scope.tasks.learnCandidates(by, { all: a.all === true }));
      const stored = scope.storedConfig();
      if (!stored) throw new PreEffectToolRefusal("the config files do not load; no checklist was read. Fix .agenthub/config.json or config.local.json in your editor, then run ahub learn list --accepted again");
      const current = resolveProfile(stored.profile, stored.profile_overrides).review_checklist ?? [];
      return JSON.stringify({ view: "accepted", minReviewed: FOLLOWUP_DEFAULTS.minReviewed, ...scope.tasks.learnFollowed(by, current) });
    }
    // #445 C1: the person's view of every peer's capabilities, shared or not. Person only (not in CONDUCTOR_TASK_OPS); it shows what a peer offers, never calls it.
    case "capabilities_list": {
      const share = readShare(scope.config.invocation?.share), peers: unknown[] = [];
      for (const id of [...scope.bus.peers.keys()].sort()) {
        const manifest = await scope.manifestOf(id);
        if (manifest?.capabilities.length) peers.push({ peer: id, observedAt: manifest.observedAt, permission_mode: scope.permissionMode(id), entries: shareView(id, manifest, share) });
      }
      return JSON.stringify({ peers });
    }
    case "learn_reject":
      return JSON.stringify(scope.tasks.publicView(await scope.tasks.learnClose(by, a.id, "rejected")));
    case "learn_accept": {
      // A card the person already accepted answers with a success that writes nothing: no config, no undo record, no event. A rejected or otherwise closed card falls through and is refused.
      const decided = scope.tasks.learnAccepted(by, a.id);
      if (decided) return JSON.stringify({ card: scope.tasks.publicView(scope.board.get(decided.id)!), accepted: { profile: decided.profile, class: decided.class, criterion: decided.criterion, alreadyAccepted: true, file: ".agenthub/config.local.json" } });
      const plan = scope.tasks.learnAcceptPlan(by, a.id);
      const stored = scope.storedConfig();
      if (!stored) throw new PreEffectToolRefusal("the config files do not load; fix them in your editor first: nothing was written");
      const active = profileName(stored.profile);
      if (plan.profile !== active) throw new PreEffectToolRefusal(`this card is for the ${plan.profile} profile and the project's profile is ${active}: nothing was written; reject the card, or switch profile first`);
      // review_checklist replaces as a unit: extend, or for a removal card shorten, the checklist the profile uses now (the person's, else the shipped one), never start from one line.
      const current = resolveProfile(stored.profile, stored.profile_overrides).review_checklist ?? [];
      if ("marker" in plan) {
        // #1642 T3: exactly the one line the card's criterion names, and only while it is the checklist's own generated line.
        const removed = withoutChecklistLine(current, plan.marker);
        if ("refused" in removed) throw new PreEffectToolRefusal(`${removed.refused}. ahub learn reject ${plan.id} closes this card; ahub learn list --all shows the removal cards and their windows`);
        const written = await scope.settingsSet(LEARN_CHECKLIST.key, removed.list, "terminal", undefined, undefined, `ahub learn accept #${plan.id}: remove the checklist line`, LEARN_CHECKLIST);
        if (written.ok !== true) throw new PreEffectToolRefusal(`${written.error ?? "the checklist could not be written"}; the removal card stays open: fix what the error names, then run ahub learn accept on it again`);
        const closed = await scope.tasks.learnClose(by, a.id, "accepted");
        return JSON.stringify({ card: scope.tasks.publicView(closed), accepted: { kind: "removal", profile: plan.profile, class: plan.class, criterion: plan.criterion, removed: true, lines: removed.list.length, file: ".agenthub/config.local.json", applies: "after a restart (profile contracts are bound at startup)", undo: "ahub settings undo" } });
      }
      const next = withChecklistLine(current, plan.line);
      if ("refused" in next) throw new PreEffectToolRefusal(next.refused);
      const already = next.list.length === current.length;
      if (!already) {
        const written = await scope.settingsSet(LEARN_CHECKLIST.key, next.list, "terminal", undefined, undefined, `ahub learn accept #${plan.id}`, LEARN_CHECKLIST);
        if (written.ok !== true) throw new PreEffectToolRefusal(String(written.error ?? "the checklist could not be written") + "; the candidate stays open");
      }
      // #1642 T1: the before rate rides the closed card's own note, so the outcome view compares against what was true at acceptance.
      const before = scope.tasks.learnBeforeRate(by, a.id);
      const closed = await scope.tasks.learnClose(by, a.id, "accepted", before);
      return JSON.stringify({ card: scope.tasks.publicView(closed), accepted: { kind: "addition", profile: plan.profile, class: plan.class, criterion: plan.criterion, line: plan.line, tasks: plan.tasks, before, lines: next.list.length, alreadyPresent: already, file: ".agenthub/config.local.json", applies: "after a restart (profile contracts are bound at startup)", undo: already ? undefined : "ahub settings undo" } });
    }
    case "review_brief": {
      const task = scope.board.get(Number(a.id));
      return task ? scope.tasks.briefText(task) || `task #${task.id} names no commit, or is private: no brief` : `no task #${a.id}`;
    }
    case "task_show": {
      const task = scope.board.get(Number(a.id));
      if (!task) return JSON.stringify(`no task #${a.id}`);
      const { codeSymbols: _storedCodeSymbols, ...detail } = task;
      const publicTask = scope.tasks.publicView(task), codeSymbols = publicTask.codeSymbols;
      const consoleDeliverables = await scope.tasks.deliverableStatus(task);
      const related = scope.tasks.isPii(task) ? undefined : await scope.taskMemoryResult(task, true).catch(() => ({ items: [], state: "unknown" as const }));
      const fresh = scope.board.get(task.id);
      const relatedMemory = related && fresh?.updated === task.updated && !scope.tasks.isPii(fresh) ? { state: related.state, count: related.items.length, ...("head" in related ? { head: related.head } : {}) } : { state: "unknown" };
      return JSON.stringify({ ...detail, ...scope.holderReasons(publicTask), relatedMemory, ...(publicTask.claims !== undefined ? { claims: publicTask.claims } : {}), ...(publicTask.handoffOrigin ? { handoffOrigin: publicTask.handoffOrigin } : {}), ...(codeSymbols ? { codeSymbols } : {}), ...(consoleDeliverables ? { deliverables: consoleDeliverables } : {}), symbolOverlaps: scope.tasks.symbolOverlaps(task), flowRevision: task.history.length, reviews: scope.board.reviews({ task: task.id }) }, null, 2);
    }
    case "deliverables": {
      // #317 (`ahub deliverables`): the board's deliverable records, person only. `check` measures the files now; without it nothing is opened.
      if (a.task !== undefined && (!Number.isSafeInteger(a.task) || (a.task as number) <= 0)) throw new PreEffectToolRefusal("task must be a positive integer");
      return JSON.stringify(await scope.tasks.deliverableList({ ...(a.task !== undefined ? { task: a.task as number } : {}), approvedOnly: a.approved === true, check: a.check === true }));
    }
    case "task_assign":
    case "task_assign_checked": {
      const peer = scope.peerArg(a.peer, "peer");
      if (!peer) throw new Error("peer is required");
      if (a.role !== undefined && a.role !== "owner" && a.role !== "reviewer" && a.role !== "planner") throw new Error("role must be owner, reviewer or planner");
      if (op === "task_assign_checked" && (typeof a.revision !== "number" || !Number.isSafeInteger(a.revision) || a.revision < 0)) throw new Error("revision must be a nonnegative integer");
      return line(await scope.tasks.assignTo(a.id, peer, USER, true, a.role, op === "task_assign_checked" ? a.revision : undefined));
    }
    case "task_unassign": {
      if (a.role !== undefined && a.role !== "owner" && a.role !== "reviewer") throw new Error("role must be owner or reviewer");
      if (a.revision !== undefined && (typeof a.revision !== "number" || !Number.isSafeInteger(a.revision) || a.revision < 0)) throw new Error("revision must be a nonnegative integer");
      return line(await scope.tasks.unassign(a.id, USER, true, a.role, a.revision));
    }
    case "task_escalate":
      return line(await scope.tasks.escalate(USER, a.id, undefined, undefined, true));
    case "route_explain": {
      const trace = scope.tasks.explain(a.id !== undefined ? Number(a.id) : { title: String(a.title ?? ""), class: a.class as TaskClass });
      return [...trace, ...scope.bus.knownPeers().flatMap(peer => {
        if (trace.some(line => line.startsWith(`  hold: ${peer}'s queue is held:`))) return [];
        const hold = scope.queueHold(peer); return hold ? [`${peer} queue: ${hold}`] : [];
      })].join("\n");
    }
    case "turn_revert": {
      // `ahub undo --context` (issue #33): the conversation half of an undo; the CLI restores the files itself.
      const turn = scope.turnLog?.get(String(a.turn));
      if (!turn) throw new Error(`no turn ${a.turn} recorded`);
      if (!isFixedBuiltinDefinition(scope.definitionOf(turn.peer)) || !scope.definitionOf(turn.peer)?.session.nativeRevert || !turn.native) throw new Error(`turn ${turn.id} has no Codex conversation turn to revert`);
      if (scope.turnLog!.latest(turn.peer)?.id !== turn.id) throw new Error(`turn ${turn.id} is not Codex's latest turn; reverting it would drop the later ones too`);
      const codex = scope.bus.peers.get(turn.peer);
      if (!codex?.revertTurn) throw new Error("codex is not attached");
      const workspace = scope.turnLog!.workspace(turn.id);
      if (workspace !== undefined) {
        const current = readInstanceRoleConfig(scope.opts.cwd), adapter = instanceDefinitionOf(turn.peer, current.instances, current.catalog);
        if (!current.instances?.[turn.peer] || adapter?.kind !== scope.definitionOf(turn.peer)?.kind) throw new Error("turn workspace declaration changed; inspect before reverting");
        const validated = scope.resolveExecutionCwd(turn.peer, current.instances, effectiveInstanceRoles(turn.peer, current.instances, current.roles, current.catalog), current.catalog);
        const bound = scope.executionOwners.get(turn.peer);
        if (validated !== workspace || scope.executionRoot(turn.peer) !== workspace || bound?.owner !== codex || bound.cwd !== workspace) throw new Error("turn workspace differs from the current native owner; inspect before reverting");
      }
      // Nothing may reach Codex while its history is rewritten: a turn started meanwhile would go with the reverted ones.
      const held = scope.bus.stateOf(turn.peer) !== "paused";
      if (held) scope.bus.pause(turn.peer);
      try {
        await codex.revertTurn(turn.native);
      } finally {
        if (held && !scope.manualPaused.has(turn.peer) && !scope.budget.record(turn.peer) && !scope.conductorHolds.has(turn.peer)) scope.bus.resume(turn.peer);
      }
      scope.log(`turn_revert ${turn.id}: Codex conversation reverted to before ${turn.native}`);
      return `Codex's conversation no longer holds turn ${turn.id}`;
    }
  }
  if (op.startsWith("hub_roadmap_")) throw new PreEffectToolRefusal("unknown roadmap operation; use hub_roadmap_list or ahub roadmap list");
  throw new Error(`unknown task operation ${op}`);
}
