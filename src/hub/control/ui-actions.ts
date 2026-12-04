import type { DaemonScope } from "./scope.ts";
import { newEnvelope, parseMarker, sanitize, USER } from "../envelope.ts";
import type { MilestoneLinkKind, MilestoneState } from "../roadmap.ts";
import type { SettingAuthority } from "../settings.ts";
import { PreEffectToolRefusal } from "../tool-refusal.ts";
import type { DashboardSession } from "../ui.ts";

/** A dashboard roadmap refusal is the only text the page may echo: a `PreEffectToolRefusal` sentence is canned and
 * carries refs or an id, never task text. Anything else is reported without its message (the terminal has it). */
function roadmapRefusal(error: unknown): string {
  return error instanceof PreEffectToolRefusal ? error.message : "roadmap action failed; see ahub ui in the terminal";
}

/** The revision the page rendered, checked before any write: a stale page is refused with its cause named. */
function roadmapFresh(scope: DaemonScope, rawId: unknown, rawRevision: unknown): number {
  if (typeof rawId !== "number" || !Number.isSafeInteger(rawId) || rawId < 1) throw new PreEffectToolRefusal("roadmap milestone id is missing; reload the dashboard");
  if (typeof rawRevision !== "number" || !Number.isSafeInteger(rawRevision) || rawRevision < 0) throw new PreEffectToolRefusal("roadmap revision is missing; reload the dashboard");
  let current: number;
  try { current = scope.tasks.milestoneShow(USER, rawId).revision; } catch { throw new PreEffectToolRefusal("roadmap milestone is gone; reload the dashboard"); }
  if (current !== rawRevision) throw new PreEffectToolRefusal("roadmap changed since this page loaded; reload the dashboard before editing");
  return rawId;
}

/** One move renumbers its lane, so a card's `order` is its position and a drag and a Move button agree. */
async function roadmapMove(scope: DaemonScope, id: number, horizon: string | undefined, order: number) {
  const view = scope.tasks.milestoneShow(USER, id), fields: Record<string, unknown> = { order };
  if (horizon === "now" || horizon === "next" || horizon === "later") if (horizon !== view.horizon) fields.horizon = horizon;
  if (Object.keys(fields).length) await scope.tasks.milestoneEdit(USER, id, view.revision, fields);
  const lane = (fields.horizon === undefined ? view.horizon : fields.horizon) as string;
  const others = scope.tasks.milestoneList(USER).filter(row => row.id !== id && row.horizon === lane).sort((left, right) => left.order - right.order || left.id - right.id).map(row => row.id);
  const at = Math.min(Math.max(order, 0), others.length);
  // ponytail: one write per card, so a failure partway leaves gaps in this lane's `order`; the next move renumbers it
  // from scratch, and a board transaction is the upgrade if a gap ever has to survive without one.
  for (const [index, cardId] of [...others.slice(0, at), id, ...others.slice(at)].entries())
    if (scope.tasks.milestoneShow(USER, cardId).order !== index) scope.tasks.milestoneOrder(USER, cardId, index);
}

function watchSentence(watch: unknown): string {
  const w = watch as { command?: string; opened?: string } | undefined;
  return w?.command ? (w.opened ? ` A watch pane is open (${w.command}).` : ` Watch it with ${w.command}.`) : "";
}

export async function uiAction(scope: DaemonScope, a: Record<string, unknown>, session?: DashboardSession): Promise<unknown> {
  const bad = { ok: false, error: "invalid or unavailable dashboard action" };
  // #269: a session opened by `ahub ui --settings` may raise authority while its window lasts; any other may not.
  const authority: SettingAuthority = session?.settings ? "settings" : "ordinary";
  const text = (key: string, max: number) => typeof a[key] === "string" && (a[key] as string).length <= max;
  const peer = () => text("peer", 32) && scope.peerIdPattern.test(a.peer as string);
  const taskId = () => typeof a.id === "number" && Number.isSafeInteger(a.id) && a.id > 0;
  if (a.action === "sdlc_queue" || a.action === "sdlc_release") {
    const liveIssues = a.liveIssues ?? [];
    if (typeof a.repo !== "string" || !Array.isArray(liveIssues) || liveIssues.length > 32) return bad;
    const report = a.action === "sdlc_queue" ? await scope.tasks.deliveryQueue(a.repo) : scope.releaseAuthorizations.report(await scope.tasks.releaseReadiness(a.repo, liveIssues));
    return { ok: true, report };
  }
  switch (a.action) {
    // #1483 R5: the dashboard's roadmap writes. Each one carries the revision the page rendered (checked by
    // `roadmapFresh`), so a stale page is refused with its cause named instead of overwriting a newer edit.
    case "roadmap_new":
    case "roadmap_edit":
    case "roadmap_link":
    case "roadmap_unlink":
    case "roadmap_move":
    case "roadmap_state":
    case "roadmap_accept":
    case "roadmap_reject":
    case "roadmap_check":
    case "roadmap_unplaced":
    case "roadmap_triage":
      try {
        switch (a.action) {
          case "roadmap_new":
            if (scope.stopping || scope.recoveryActive()) return { ok: false, error: "recovery or shutdown is holding roadmap changes" };
            return { ok: true, milestone: await scope.tasks.milestoneNew(USER, { title: a.title, outcome: a.outcome, ...(a.horizon === undefined ? {} : { horizon: a.horizon }), ...(a.target === undefined ? {} : { target: a.target }) }) };
          case "roadmap_edit": {
            if (scope.stopping || scope.recoveryActive()) return { ok: false, error: "recovery or shutdown is holding roadmap changes" };
            const id = roadmapFresh(scope, a.id, a.revision);
            if (!a.fields || typeof a.fields !== "object" || Array.isArray(a.fields)) return bad;
            return { ok: true, milestone: await scope.tasks.milestoneEdit(USER, id, scope.tasks.milestoneShow(USER, id).revision, a.fields) };
          }
          case "roadmap_link":
          case "roadmap_unlink": {
            if (scope.stopping || scope.recoveryActive()) return { ok: false, error: "recovery or shutdown is holding roadmap changes" };
            const id = roadmapFresh(scope, a.id, a.revision);
            if (typeof a.kind !== "string" || typeof a.ref !== "string") return bad;
            const kind = a.kind as MilestoneLinkKind;
            return { ok: true, milestone: a.action === "roadmap_link" ? scope.tasks.milestoneLink(USER, id, kind, a.ref) : scope.tasks.milestoneUnlink(USER, id, kind, a.ref) };
          }
          case "roadmap_move": {
            if (scope.stopping || scope.recoveryActive()) return { ok: false, error: "recovery or shutdown is holding roadmap changes" };
            const id = roadmapFresh(scope, a.id, a.revision);
            if (typeof a.order !== "number" || !Number.isSafeInteger(a.order) || a.order < 0) return bad;
            await roadmapMove(scope, id, typeof a.horizon === "string" ? a.horizon : undefined, a.order);
            return { ok: true, milestones: scope.tasks.milestoneList(USER) };
          }
          case "roadmap_state": {
            if (scope.stopping || scope.recoveryActive()) return { ok: false, error: "recovery or shutdown is holding roadmap changes" };
            const id = roadmapFresh(scope, a.id, a.revision);
            if (typeof a.state !== "string") return bad;
            return { ok: true, milestone: scope.tasks.milestoneState(USER, id, a.state as MilestoneState) };
          }
          case "roadmap_accept":
          case "roadmap_reject": {
            if (scope.stopping || scope.recoveryActive()) return { ok: false, error: "recovery or shutdown is holding roadmap changes" };
            if (a.suggestion === undefined) return bad;
            return a.action === "roadmap_accept" ? { ok: true, milestone: await scope.tasks.roadmapAccept(USER, a.suggestion) } : { ok: true, rejected: await scope.tasks.roadmapReject(USER, a.suggestion) };
          }
          case "roadmap_check":
            scope.roadmapDrift = { at: Date.now(), ...(await scope.tasks.roadmapCheck(USER)) };
            return { ok: true, drift: scope.roadmapDrift };
          case "roadmap_triage":
            return { ok: true, suggestions: (await scope.tasks.roadmapTriage(USER)).suggestions };
          default:
            return { ok: true, unplaced: await scope.tasks.roadmapUnplaced(USER) };
        }
      } catch (error) { return { ok: false, error: roadmapRefusal(error) }; }
    case "intake": {
      if (session?.liveTest) return { ok: false, error: "live-test dashboard cannot write person-attributed content; use peer tools" };
      if (scope.stopping || scope.recoveryActive()) return { ok: false, error: "recovery or shutdown is holding mutations" };
      // Reuse the CLI task dispatch, including in-flight recovery accounting and publicView projections.
      return { ok: true, ...JSON.parse(await scope.taskOp(USER, "intake", { text: a.text, sources: a.sources })) };
    }
    case "pause":
    case "resume":
      return peer() ? scope.holdPeer(a.action, a.peer as string) : bad;
    case "permit": {
      if (!text("id", 64) || !text("option", 128)) return bad;
      const pending = scope.permissions.get(a.id as string);
      if (!pending) return { ok: false, error: "permission expired or already answered" };
      const req = JSON.parse(pending.push);
      const option = req.options.find((o: { optionId: string }) => o.optionId === a.option);
      if (!option || (scope.definitionOf(req.peer)?.trust.hubSandboxed === true && option.kind !== "reject_once")) return bad;
      return pending.done(option.optionId, "dashboard") ? { ok: true } : { ok: false, error: "permission expired or already answered" };
    }
    case "supervision": {
      // #1221 T2 AC5: an advisory inbox row decides one proposal as the person, through the same fence the hub tool
      // uses (`decide`); the console supplies the verb and the id, never an actor, a task or an action.
      if (typeof a.id !== "string" || (a.verb !== "accept" && a.verb !== "dismiss")) return bad;
      if (scope.stopping || scope.recoveryActive()) return { ok: false, error: "recovery or shutdown is holding supervision decisions" };
      const decision = await scope.supervisionProposals.decide(USER, a.id, a.verb);
      return decision.ok
        ? { ok: true, proposal: scope.proposalView(decision.proposal), ...(decision.receipt ? { receipt: decision.receipt } : {}) }
        : { ok: false, error: decision.error };
    }
    case "send": {
      if (!text("body", 8000)) return bad;
      if (a.to !== undefined && (!Array.isArray(a.to) || a.to.length > 32 || a.to.some((id) => typeof id !== "string" || !scope.peerIdPattern.test(id) || !scope.bus.knownPeers().includes(id) && scope.membershipAllowed(id)))) return bad;
      const { body, priority } = parseMarker(a.body as string, "important");
      if (!body) return bad;
      const targets = Array.isArray(a.to) ? a.to as string[] : [];
      const off = targets.filter(id => !scope.membershipAllowed(id));
      if (off.length && off.length === targets.length) return { ok: false, error: `off roster: ${off.join(", ")}` };
      scope.bus.publish(newEnvelope(USER, body, { priority, ...(targets.length ? { to: targets } : {}) }));
      return { ok: true, ...(off.length ? { text: `retained off roster for ${off.join(", ")}` } : {}) };
    }
    case "propose": {
      if (!text("title", 300) || (a.detail !== undefined && !text("detail", 8000)) || (a.class !== undefined && !text("class", 32)) || (a.owner !== undefined && !(typeof a.owner === "string" && scope.peerIdPattern.test(a.owner))) || (a.backlog !== undefined && typeof a.backlog !== "boolean")) return bad;
      const result = await scope.taskOp(USER, "hub_task_propose", { title: a.title, detail: a.detail, class: a.class, owner: a.owner, ...(a.backlog === true ? { backlog: true } : {}) });
      return { ok: true, text: result };
    }
    case "backlog_split":
      if (!taskId()) return bad;
      await scope.taskOp(USER, "hub_backlog_split", { id: a.id, revision: a.revision, parts: a.parts, reason: a.reason });
      return { ok: true, text: "Parts staged; the original task retains integration and acceptance." };
    case "planner_pull":
      if (!taskId()) return bad;
      await scope.taskOp(USER, "hub_backlog_pull", { id: a.id, revision: a.revision, reason: a.reason });
      return { ok: true, text: "WIP slot reserved; task pulled into To Do." };
    case "planning":
    case "planning_undo": {
      if (!taskId()) return bad;
      await scope.taskOp(USER, a.action === "planning" ? "hub_backlog_plan" : "hub_backlog_undo", { id: a.id, revision: a.revision, fields: a.fields, reason: a.reason });
      return { ok: true, text: "Task planning updated." };
    }
    case "release_new":
      await scope.taskOp(USER, "release_new", { name: a.name, goal: a.goal, order: a.order });
      return { ok: true, text: "Release created." };
    case "release_change":
      await scope.taskOp(USER, "release_change", { id: a.id, name: a.name, revision: a.revision, fields: a.fields });
      return { ok: true, text: "Release updated." };
    case "backlog_pull":
    case "backlog_return":
      return taskId() ? { ok: true, text: await scope.taskOp(USER, a.action, { id: a.id }) } : bad;
    case "assign":
      return taskId() && peer() && (a.role === undefined || a.role === "owner" || a.role === "reviewer") ? { ok: true, text: await scope.taskOp(USER, "task_assign", { id: a.id, peer: a.peer, role: a.role }) } : bad;
    case "start_peer": {
      // #269: the hub's own start of a peer from the closed list, in the mode a person set. No argument reaches a command.
      if (!peer()) return bad;
      const result = await scope.hubStart(a.peer, "the dashboard", session?.liveTest !== true);
      if (result.ok === true) return { ok: true, text: result.already ? `${a.peer} is already attached.` : result.opened ? `Opened a terminal running ${result.command}; ${a.peer} attaches when its TUI is ready.` : `${a.peer} started (headless).${watchSentence(result.watch)}` };
      // A refusal the hub worded itself carries the command to run by hand; an adapter's own failure text stays in the log.
      if (typeof result.command === "string" || typeof a.peer === "string" && !scope.membershipAllowed(a.peer)) return { ok: false, error: sanitize(String(result.error)) };
      scope.log(`dashboard start ${a.peer} failed: ${String(result.error)}`);
      return { ok: false, error: `${a.peer} did not start; inspect ahub status and hub.log` };
    }
    case "setting":
      return scope.settingsSet(a.key, a.value, authority, a.confirm, a.now, a.reason);
    case "model_preview":
    case "model_confirm": {
      const current = () => session?.settings === true && session.liveTest !== true && typeof session.authorityId === "string"
        && typeof session.settingsUntil === "number" && session.settingsUntil > Date.now();
      if (!current()) return scope.modelFailure("model changes require a current person settings session; reopen ahub ui --settings and preview again");
      return scope.modelCommandSafe(a.action === "model_preview" ? { op: "preview", action: a.modelAction, peer: a.peer, model: a.model } : { op: "confirm", token: a.token },
        { source: "dashboard", scope: session!.authorityId!, expiresAt: session!.settingsUntil, current });
    }
    case "setting_undo":
      return scope.settingsUndo(authority, a.confirm, a.now, a.reason, a.key, a.undoDigest);
    case "setting_preview":
      return a.undo === true ? scope.settingsUndoPreview() : scope.settingsPreview(a.key, a.value);
    case "setting_reload":
      return scope.reloadConfig(authority);
    case "worktree_override_set":
    case "worktree_override_clear":
    case "worktrees_refresh_prs": {
      // The person's console and the dashboard session the manager forwards for it; a live-test dashboard never reaches this (ui.ts allowlist), and is refused here too.
      if (session?.liveTest) return { ok: false, error: "live-test dashboard cannot change the worktree shelf" };
      const out = await scope.worktreeShelf({ t: a.action, path: a.path, value: a.value });
      if (out.ok !== true) return { ok: false, error: String(out.error ?? "the worktree shelf could not be read") };
      const r = out.refreshed as { read: number; failed: number; skipped: number } | undefined;
      return { ok: true, text: r ? `Read ${r.read} PR state${r.read === 1 ? "" : "s"}${r.failed ? `, ${r.failed} unreadable` : ""}${r.skipped ? `, ${r.skipped} left for the next refresh` : ""}.` : a.action === "worktree_override_set" ? "Worktree moved." : "Worktree override cleared." };
    }
    // #1054 T6: a person's receipt from the dashboard session. The manager forwards these only from the server-side acon provider's `receipt` port (after it checked the console's
    // person meta) or from the page of `ahub ui` itself, which is the person's own browser session; a live-test dashboard is refused here as in `ui.ts`. The writes are the same three
    // the console control messages make, so a receipt means the same on every surface; the surface is `dashboard`, and `acon` only through the control message the port sends.
    case "result_seen":
    case "results_read_all":
    case "results_unread_last": {
      if (session?.liveTest) return { ok: false, error: "live-test dashboard cannot write a receipt for the person" };
      const done = a.action === "result_seen" ? scope.markResultSeen(a.id, "dashboard") : a.action === "results_read_all" ? scope.markAllResultsSeen("dashboard") : scope.unmarkLastResult();
      if (!done.ok) return { ok: false, error: done.error };
      return { ok: true, text: a.action === "result_seen" ? "Marked read." : a.action === "results_read_all" ? `Marked ${(done as { marked: number }).marked} read.` : "Marked unread again." };
    }
    case "config_edit_preview":
      return scope.configEditor!.preview(a.edit, authority);
    case "config_edit_apply":
      // A dashboard session is never given the typed confirmation of an executable key: that is the console's, and refused here by the editor.
      return scope.configEditor!.apply(a.edit, authority, undefined, a.reason);
    default:
      return bad;
  }
}
