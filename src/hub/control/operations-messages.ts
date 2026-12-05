// #1830 S2d: moved onMessage bodies and their private helpers. The daemon owns all state.
import { compareNextCodexQuotaHome } from "../../adapters/codex-appserver.ts";
import { isFixedBuiltinDefinition } from "../../adapters/registry.ts";
import { RoomRotationHoldError } from "../../rooms/commands.ts";
import { RoomStoreError } from "../../rooms/store.ts";
import { conductorPeer, publicPeerBudget } from "../conductor.ts";
import { sanitize } from "../envelope.ts";
import { QUESTION_SURFACES, questionView } from "../questions.ts";
import { LIMITS_MAX, USAGE_GROUPS } from "../usage-rollup.ts";
import type { ReceiptSurface } from "../control/scope.ts";
import type { UsageGroup } from "../usage-rollup.ts";
import type { ControlMessage, DaemonScope } from "./scope.ts";

const receiptSurface = (value: unknown): ReceiptSurface => (["terminal", "console", "dashboard", "acon"] as const).find(known => known === value) ?? "console";

export function roomMessage(scope: DaemonScope, m: ControlMessage): void {
  const { sock, c, msg, reply } = m;
  const client = sock.data;
  const personRoom = c.role === "console";
  const roomCurrent = () => !scope.stopping && !scope.recoveryActive() && !scope.bus.isRecoveryHeld
    && sock.data === client && sock.readyState === WebSocket.OPEN && personRoom;
  const roomFailure = (error?: unknown) => error instanceof RoomRotationHoldError
    ? reply({ ok: false, code: "epoch_rotated_hold_unavailable", error: error.message })
    : reply({ ok: false, error: "room operation refused; check room state, authority and arguments" });
  if (msg.op === "list" || msg.op === "status") {
    if (msg.input !== undefined && (!msg.input || typeof msg.input !== "object" || Array.isArray(msg.input)
      || Object.keys(msg.input).some(key => key !== "name") || (msg.input.name !== undefined && typeof msg.input.name !== "string"))) return roomFailure();
    void scope.roomCommands.rows(msg.input?.name, msg.op === "status").then(rooms => reply({ ok: true, rooms }), error => {
      const roomsUnavailable = scope.roomCommands.unavailable();
      if (roomsUnavailable) reply({ ok: false, code: "rooms_unavailable", roomsUnavailable });
      else roomFailure(error);
    });
    return;
  }
  if (["inbox_list", "inbox_show", "inbox_done", "inbox_discard"].includes(msg.op)) {
    if (!personRoom) return void reply({ ok: false, error: "room inbox is person-only" });
    if (!roomCurrent() || Object.keys(msg).some(key => !["t", "op", "input", "rid"].includes(key))) return roomFailure();
    const input = msg.input;
    if (!input || typeof input !== "object" || Array.isArray(input)) return roomFailure();
    if (msg.op === "inbox_list") {
      if (Object.keys(input).some(key => key !== "name") || (input.name !== undefined && typeof input.name !== "string")) return roomFailure();
      void scope.roomCommands.inboxRows(input.name, roomCurrent).then(inbox => {
        if (!roomCurrent()) return roomFailure();
        reply({ ok: true, inbox });
      }, error => {
        if (!roomCurrent()) return roomFailure();
        if (error instanceof RoomStoreError && error.code === "inbox_list_limit") return reply({ ok: false, code: "inbox_list_limit" });
        roomFailure();
      });
      return;
    }
    if (Object.keys(input).length !== 1 || typeof input.id !== "string" || !Object.hasOwn(input, "id")) return roomFailure();
    const operation = msg.op === "inbox_show" ? scope.roomCommands.inboxShow(input.id, roomCurrent)
      : scope.roomCommands.inboxDispose(input.id, msg.op === "inbox_done" ? "done" : "discard", roomCurrent);
    void operation.then(item => {
      if (!roomCurrent()) return roomFailure();
      if (!item) return reply({ ok: false, code: "inbox_not_found" });
      reply({ ok: true, item });
      if (msg.op !== "inbox_show") scope.roomCommands.retryInboxPending();
    }, roomFailure);
    return;
  }
  if (!personRoom) return void reply({ ok: false, error: "room mutations are person-only" });
  if (!roomCurrent()) return roomFailure();
  if (msg.op === "preview") {
    scope.roomTickets.delete(sock);
    void scope.roomCommands.preview(msg.action, msg.input, roomCurrent).then(preview => {
      if (!roomCurrent()) return roomFailure();
      const ticket = crypto.randomUUID();
      scope.roomTickets.set(sock, { id: ticket, expires: Date.now() + 30_000, preview });
      reply({ ok: true, owner: preview.owner, member: preview.member, ticket, ...(preview.outstanding ? { outstanding: preview.outstanding } : {}) });
    }, roomFailure);
    return;
  }
  if (msg.op === "execute") {
    const ticket = scope.roomTickets.get(sock); scope.roomTickets.delete(sock);
    if (!ticket || msg.ticket !== ticket.id || Date.now() >= ticket.expires
      || typeof msg.confirm !== "string" || !/^[0-9a-f]{16,64}$/.test(msg.confirm) || !ticket.preview.member.startsWith(msg.confirm)
      || Object.keys(msg).some(key => !["t", "op", "ticket", "confirm", "rid"].includes(key))) return roomFailure();
    void ticket.preview.commit().then(result => reply({ ok: true, ...result }), roomFailure);
    return;
  }
  return void reply({ ok: false, error: "unknown room operation" });
}

export function budgetRenewMessage(scope: DaemonScope, m: ControlMessage): void {
  const { c, msg, reply } = m;
  // Authenticate the person before reading even the shape of the optional home field.
  if (c.role !== "console" || c.instructed) {
    return void reply({ t: "budget_renew", ok: false, error: "only the person may renew quota; run ahub budget renew in a person terminal" });
  }
  const peer = typeof msg.peer === "string" && scope.peerIdPattern.test(msg.peer) ? msg.peer : undefined;
  const mode = msg.mode;
  if (!peer || (mode !== "reset" && mode !== "switched")) {
    return void reply({ t: "budget_renew", ok: false, error: "renew requires a peer and exactly one mode; run ahub budget renew <peer> --reset or --switched" });
  }
  const def = scope.definitionOf(peer);
  if (!def) return void reply({ t: "budget_renew", ok: false, error: "unknown peer; choose a peer shown by ahub budget" });
  if (!def.budget || def.budget.quotaExempt) return void reply({ t: "budget_renew", ok: false, error: "this peer has no renewable quota; inspect ahub budget" });
  const account = scope.accountOf(peer);
  const accountBase = def.budget.account;
  const compareHomes = mode === "switched" && scope.definitionOf(accountBase)?.start.daemonPort === "codex-appserver";
  const quotaRuntime = (id: string) => isFixedBuiltinDefinition(scope.definitionOf(id)) ? scope.bus.peers.get(id) : undefined;
  const compare = () => {
    if (!compareHomes) return [];
    const caller = typeof msg.callerHome === "string" ? msg.callerHome : undefined;
    return scope.accountMembers(account).map(id => {
      try {
        const result = quotaRuntime(id)?.compareQuotaHome?.(caller) ?? compareNextCodexQuotaHome(id, caller);
        return { peer: id, result };
      } catch {
        return { peer: id, result: "unknown" as const };
      }
    });
  };
  const refused = (matches: ReturnType<typeof compare>) => {
    const mismatches = matches.filter(match => match.result !== "same");
    if (!mismatches.length) return false;
    reply({ t: "budget_renew", ok: false, homes: mismatches, error: "Codex home differs or could not be verified; quota was not renewed" });
    return true;
  };
  if (scope.recoveryActive() || scope.stopping) return void reply({ t: "budget_renew", ok: false, error: "quota was not renewed during recovery or shutdown; retry when the hub is ready" });
  if (refused(compare())) return;
  const changed = new Error("renewal home comparison changed");
  void scope.budget.renew(peer, mode, () => {
    if (refused(compare())) throw changed;
  }).then(result => {
    const members = scope.accountMembers(account);
    if (scope.definitionOf(accountBase)?.start.daemonPort === "codex-appserver") {
      for (const id of members) {
        try { quotaRuntime(id)?.readQuotaNow?.(); }
        catch { /* The renewal is already saved. A failed read must not replace its reply. */ }
      }
    }
    reply({ t: "budget_renew", ok: true, ...result, ...(compareHomes ? { homeComparison: "same" } : {}),
      ...(compareHomes ? { pending: members.filter(id => scope.definitionOf(id)?.start.daemonPort === "codex-appserver") } : {}),
      ...(mode === "switched" && scope.definitionOf(accountBase)?.transport === "claude-channel" ? {
        softQuota: "Claude quota stays unknown after switching. Its soft gate is off. A hard refusal still pauses Claude, and you can supply a value with ahub budget set.",
      } : {}) });
  }, error => {
    if (error === changed) return;
    const stalled = error instanceof Error && error.message.startsWith("budget renewal was not saved;");
    reply({ t: "budget_renew", ok: false, error: stalled ? error.message : "quota renewal did not finish; inspect ahub budget and retry when the hub is ready" });
  });
  return;
}

export function budgetMessage(scope: DaemonScope, m: ControlMessage): void {
  const { c, msg, reply } = m;
  if (c.role !== "console") {
    if (msg.resume !== undefined || msg.set !== undefined) return void reply({ t: "budget", ok: false, error: "budget mutations are console commands" });
    return void reply({ t: "budget", ok: true, budget: publicPeerBudget(scope.budgetViews(scope.budget.status()), text => scope.tasks.nameable(text)), peers: scope.budgetPeerNotes(), kimiSource: scope.kimiUsage.status(), gate: scope.config.budget.gate, review: scope.reviewerBudgetView() });
  }
  if (scope.recoveryActive()) return void reply({ t: "budget", ok: false, error: "recovery is holding mutations" });
  if (msg.resume) {
    if (!scope.budget.override(String(msg.resume))) return void reply({ t: "budget", ok: false, error: `${msg.resume} is not paused by the budget coordinator` });
  } else if (msg.set) {
    if (c.instructed) return void reply({ t: "budget", ok: false, error: "only the person may set quota; use ahub budget in a person terminal" });
    const used = Number(msg.set.used);
    if (!scope.bus.peers.has(String(msg.set.peer)) && !scope.budget.record(String(msg.set.peer)) && scope.budget.renewalAt(String(msg.set.peer)) === undefined) return void reply({ t: "budget", ok: false, error: `unknown peer: ${msg.set.peer}` });
    if (!(used >= 0 && used <= 1)) return void reply({ t: "budget", ok: false, error: "used must be between 0 and 1" });
    scope.budget.report(String(msg.set.peer), [{ id: msg.set.window === "week" ? "week" : "5h", kind: "manual", used, ...(msg.set.resetsInMs ? { resetsAt: Date.now() + Number(msg.set.resetsInMs) } : {}), source: "ahub budget set" }]);
  }
  return void reply({ t: "budget", ok: true, budget: scope.budgetViews(scope.budget.status()), peers: scope.budgetPeerNotes(), kimiSource: scope.kimiUsage.status(), gate: scope.config.budget.gate, review: scope.reviewerBudgetView() });
}

export function usageMessage(scope: DaemonScope, m: ControlMessage): void {
  const { c, msg, reply } = m;
  // #683 U2: the console, the person and a configured planner read usage; every other agent is refused. Always answered (rid).
  const planner = c.role === "tools" && !!c.peer && !!scope.config.roles[c.peer]?.includes("planner");
  if (c.role !== "console" && !planner) return void reply({ t: "usage", ok: false, error: "usage is read by the person and a configured planner" });
  if (planner && c.peer && scope.turns.get(c.peer)?.private) return void reply({ t: "usage", ok: false, error: "usage is unavailable during a private turn" });
  const op = msg.op === undefined ? "query" : msg.op;
  const num = (v: unknown): number | undefined | null => v === undefined ? undefined : typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
  const since = num(msg.since), until = num(msg.until);
  if (since === null || until === null) return void reply({ t: "usage", ok: false, error: "since and until are epoch milliseconds" });
  if (msg.task !== undefined && !(Number.isSafeInteger(msg.task) && (msg.task as number) > 0)) return void reply({ t: "usage", ok: false, error: "task is a positive task id" });
  try {
    // Fold what the log has now, within a time budget: a hub that has just started is still behind a large log, and an answer built from the
    // part folded so far would read as "no records" for a peer that did use tokens. `behind` says so when the budget ran out (#683 U3).
    // ponytail: catchUp runs synchronously on the daemon loop, so a request on a log far behind stalls it for up to this budget (about 250 ms
    // folds the real 47 MB log). Ceiling: a log several times larger answers `behind` and finishes over the 10 s polls; move the fold to a worker if a stall is felt.
    const behind = !scope.usageRollup.catchUp(250);
    const reply_ = (body: Record<string, unknown>) => reply({ ...body, ...(behind ? { behind: true } : {}) });
    if (op === "limits") {
      if (msg.peer !== undefined && (typeof msg.peer !== "string" || !scope.peerIdPattern.test(msg.peer))) return void reply({ t: "usage", ok: false, error: "peer must be a peer id" });
      if (msg.limit !== undefined && !(Number.isInteger(msg.limit) && (msg.limit as number) >= 1 && (msg.limit as number) <= LIMITS_MAX)) return void reply({ t: "usage", ok: false, error: `limit is an integer from 1 to ${LIMITS_MAX}` });
      const status = scope.budget.status();
      // The pauses the hub holds now: an event-open pause it no longer holds (an `ahub reset` cleared it) is reported as ended, not open.
      const live = new Set(Object.entries(status).filter(([, v]) => v.paused).map(([peer]) => peer));
      return void reply_({ t: "usage", ok: true, op, limits: scope.usageRollup.limits(msg.peer, { ...(msg.limit !== undefined ? { limit: msg.limit as number } : {}), live }), current: publicPeerBudget(status, text => scope.tasks.nameable(text)) });
    }
    if (op === "total") return void reply_({ t: "usage", ok: true, op, total: scope.usageRollup.total() });
    if (op !== "query") return void reply({ t: "usage", ok: false, error: "op is query, limits or total" });
    const by = (msg.by ?? "peer") as UsageGroup;
    if (!USAGE_GROUPS.includes(by)) return void reply({ t: "usage", ok: false, error: `by is one of ${USAGE_GROUPS.join(", ")}` });
    // issue, pr and release are the board's current links of each task (ids only, never a title).
    const board_ = new Map(scope.board.list().map(t => [t.id, t]));
    const links = (id: number) => { const t = board_.get(id); return t ? { ...(t.sdlc?.issue ? { issue: t.sdlc.issue } : {}), ...(t.sdlc?.pr ? { pr: t.sdlc.pr } : {}), ...(t.release ? { release: t.release } : {}) } : undefined; };
    return void reply_({ t: "usage", ok: true, op, usage: scope.usageRollup.query({ by, ...(since !== undefined ? { since } : {}), ...(until !== undefined ? { until } : {}), ...(msg.task !== undefined ? { task: msg.task as number } : {}) }, links) });
  } catch (error) { return void reply({ t: "usage", ok: false, error: `usage unavailable: ${(error as Error).message.slice(0, 120)}` }); }
}

export function permitMessage(scope: DaemonScope, m: ControlMessage): void {
  const { c, msg, reply } = m;
  if (c.role !== "console") return void reply({ t: "permit", ok: false, error: "permit is a console command" });
  return void reply({ t: "permit", ok: scope.permissions.get(String(msg.id))?.done(msg.option ? String(msg.option) : undefined, msg.surface === "console" ? "console" : "terminal") === true });
}

// #1053: a person's answer to a question a peer asked. Console role ONLY, like `permit`: a peer's connection, a `hub_send` body or a tool result that quotes an answer
// is text and never reaches this case. The reply is always sent (rid), and a refusal names the row's terminal state, never its text.
export function answerMessage(scope: DaemonScope, m: ControlMessage): void {
  const { c, msg, reply } = m;
  if (c.role !== "console" || msg.instructed !== undefined) {
    if (c.role !== "tools" || !c.peer || conductorPeer(scope.config.roles) !== c.peer) return void reply({ t: "answer", ok: false, error: "answer is a console command unless explicitly instructed through the configured conductor; use ahub console" });
    if (c.toolsOwner || c.externalOwner) return void reply({ t: "answer", ok: false, error: "delegated runs cannot record person answers; use ahub console" });
    if (scope.readOnlyPeer(c.peer)) return void reply({ t: "answer", ok: false, error: "read-only sessions cannot record person answers; use ahub console" });
    if (scope.turns.get(c.peer)?.private || scope.contextPii(c.peer) || scope.reviewObserverInput(c.peer)) return void reply({ t: "answer", ok: false, error: "private or observer context cannot record person answers; use ahub console" });
    const result = scope.questionDesk.instructedAnswer(msg.questionSet, msg.answers, msg.instructed, c.peer);
    return void reply(result.ok ? { t: "answer", ok: true, questionSet: result.row.set, state: result.row.state, actor: c.peer, instructed: true } : { t: "answer", ok: false, error: result.error });
  }
  if (scope.recoveryActive() || scope.stopping) return void reply({ t: "answer", ok: false, error: "recovery or shutdown is holding answers; answer again once the hub is back" });
  const surface = msg.surface !== "conductor" && QUESTION_SURFACES.includes(msg.surface as never) ? msg.surface : "console";
  // The verified identity the acon plugin read from its console's `ActionMeta` rides only on the `acon` surface, one line and bounded, never text of the question or the answer.
  const person = surface === "acon" && typeof msg.person === "string" && msg.person.trim() ? sanitize(msg.person).replace(/\s+/g, " ").trim().slice(0, 200) : undefined;
  const result = scope.questionDesk.answer(msg.questionSet, msg.answers, surface, person);
  return void reply(result.ok ? { t: "answer", ok: true, questionSet: result.row.set, state: result.row.state } : { t: "answer", ok: false, error: `${result.error}; the questions read lists the open ones (console)`, ...(result.state ? { state: result.state } : {}) });
}

// The person's read of the open questions (the console, `ahub`, the panel). Question text is the person's surface only: a tools connection is refused.
export function questionsMessage(scope: DaemonScope, m: ControlMessage): void {
  const { c, msg, reply } = m;
  if (c.role !== "console") return void reply({ t: "questions", ok: false, error: "questions are shown to the person: use the console" });
  return void reply({ t: "questions", ok: true, questions: scope.questionStore.list(msg.state === "all" ? {} : { state: "open" }, 100).map(questionView), answeredQuestions: scope.instructedQuestionViews() });
}

// #1054: a person's receipt for a result. Console role ONLY, like `permit`: a peer's connection, a `hub_send` body or a tool result that quotes a receipt is text and never reaches
// the store. A snapshot or a `results` read never writes one. Every message gets a reply (rid), a refusal included.
export function resultSeenMessage(scope: DaemonScope, m: ControlMessage): void {
  const { c, msg, reply } = m;
  if (c.role !== "console") return void reply({ t: "result_seen", ok: false, error: "result_seen is a console command: only the person marks a result read" });
  const marked = scope.markResultSeen(msg.id, receiptSurface(msg.surface));
  return void reply({ t: "result_seen", ...marked });
}

export function resultsMessage(scope: DaemonScope, m: ControlMessage): void {
  const { c, msg, reply } = m;
  if (c.role !== "console") return void reply({ t: "results", ok: false, error: "results are shown to the person: use the console" });
  if (msg.action === "read-all" || msg.action === "unread-last") {
    return void reply({ t: "results", ...(msg.action === "read-all" ? scope.markAllResultsSeen(receiptSurface(msg.surface)) : scope.unmarkLastResult()) });
  }
  const unreadOnly = msg.unread === true;
  const rows = scope.completionStore.listWithState(100, unreadOnly).map(scope.resultView);
  // Say so when the listing is shorter than the truth, instead of letting "no unread results" hide an older one status still counts.
  const more = unreadOnly ? Math.max(0, scope.completionStore.unreadCount() - rows.length) : 0;
  return void reply({ t: "results", ok: true, results: rows, ...(more ? { more } : {}) });
}

// #1057: the worktree shelf. `worktrees` is a read (facts and the derived partition, never a GitHub call); `worktree_override_set|clear` write the person's
// park or pin; `worktrees_refresh_prs` is the one explicit action that reads GitHub. Console role only except the read, always answered (rid). The daemon deletes
// no worktree and no branch: removal is the person's CLI process (AC4).
export function worktreesRefreshPrsMessage(scope: DaemonScope, m: ControlMessage): void {
  const { c, msg, reply } = m;
  // The read is open to an agent (it can preview a tidy); setting or clearing an override and the GitHub refresh are the person's.
  const person = c.role === "console";
  if (!person && (msg.t !== "worktrees" || c.role !== "tools" || !c.peer || scope.turns.get(c.peer)?.private)) return void reply({ t: msg.t, ok: false, error: "the worktree shelf is the person's: ask them to run ahub worktrees" });
  void scope.worktreeShelf({ t: msg.t, path: msg.path, value: msg.value }).then(reply, () => reply({ t: msg.t, ok: false, error: "the worktree shelf could not be read; inspect the hub log" }));
  return;
}
