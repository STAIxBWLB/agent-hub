// #1830 S2a: the closures only `taskOpBody` used, with the daemon's scope as their first parameter.
import { registeredProjects } from "../../cli/upgrade.ts";
import { ensureMlx } from "../../models/mlx.ts";
import { parseRemotePeerId } from "../../rooms/application.ts";
import { type Task } from "../board.ts";
import { ControlClient, HANDOFF_CONNECT_MS, HANDOFF_REQUEST_MS, readControl } from "../control-client.ts";
import { HUB, USER, newEnvelope, sanitize, type Envelope, type PeerId } from "../envelope.ts";
import { HandoffRefusal, checkTarget, handoffAge, handoffConnectFailure, handoffOutcomeUnknown, handoffReach, parseHandoff, resolveTarget } from "../handoff.ts";
import { DIGEST, screenPii } from "../inference.ts";
import { isReviewObserverExcluded } from "../memory-policy.ts";
import { memoryReviewCountLine } from "../memory-review.ts";
import { canonicalPath, hubHome } from "../project.ts";
import { structureNotice } from "../structure-budget.ts";
import { readStructureBaseline, scanStructure } from "../structure-scan.ts";
import { PreEffectToolRefusal } from "../tool-refusal.ts";
import { resolveVisualAssets } from "../visual-assets.ts";
import { type VisualRecord, validateVisualInput, validateVisualPayload } from "../visual.ts";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { DaemonScope, VisualFilePolicy } from "./scope.ts";


export function planStructureNotice(scope: DaemonScope, task: Task): string | undefined {
  try {
    const rules = scope.readSdlcFile().structure;
    if (!rules) return;
    const plan = scope.tasks.publicView(task).plan as { paths?: string[] } | undefined;
    if (!plan?.paths?.length) return;
    const baseline = readStructureBaseline(join(scope.opts.cwd, rules.baseline));
    if (!baseline) return;
    const paths = plan.paths.filter(path => Object.hasOwn(baseline.sizes, path));
    if (!paths.length) return;
    return structureNotice(rules, baseline, scanStructure(scope.opts.cwd, { ...rules, roots: paths, shared: [] }), paths);
  } catch {
    return;
  }
}
/** #520: a task under review shows its review brief to whoever may read it (owner, reviewer, conductor). */
export const briefField = (scope: DaemonScope, task: Task): { brief?: string } => { if (task.state !== "in_review") return {}; const text = scope.tasks.briefText(task); return text ? { brief: text } : {}; };
/** #223 R2: a review-only instance reads the spec, refs and earlier verdicts of a task, never the builder's narrative. */
export const reviewerView = (scope: DaemonScope, peer: string, view: Record<string, unknown>): Record<string, unknown> => {
  if (!scope.reviewOnlyPeer(peer) || !Array.isArray(view.history)) return view;
  const task = typeof view.id === "number" && Number.isSafeInteger(view.id) ? scope.board.get(view.id) : undefined;
  // Public task views retain full original history order. A filtered/stale view cannot prove an original index.
  const history = view.history as { event?: unknown; note?: unknown; by?: unknown; at?: unknown }[];
  const rulings = new Map((task && history.length === task.history.length ? scope.tasks.plannerRulings(task, peer) : []).map(ruling => [ruling.historyIndex, ruling]));
  return { ...view, history: history.map(({ note, ...entry }, historyIndex) => {
    if (entry.event === "approved" || entry.event === "changes_requested") return { ...entry, note };
    const ruling = rulings.get(historyIndex), original = task?.history[historyIndex];
    return ruling && original && entry.event === "plan reviewed" && entry.by === original.by && entry.at === original.at
      ? { ...entry, note: ruling.note } : entry;
  }) };
};
export const checkpointRefusalMessage = (scope: DaemonScope, cause?: string) => cause
  ? `checkpoint refused because ${cause}; read the move or cancel notice and call hub_task_list before answering a fresh checkpoint request`
  : "checkpoint request expired or absent; read pending notices and wait for a fresh checkpoint request";
export const reviewCount = (scope: DaemonScope, task: number, field: "notes" | "corrections" | "remembered", by = 1): void => {
  const row = scope.reviewCounts.get(task) ?? { notes: 0, corrections: 0, remembered: 0 };
  row[field] += by; scope.reviewCounts.set(task, row);
};
export const reviewCountLine = (scope: DaemonScope, card: Task): string => memoryReviewCountLine({ ...(scope.reviewCounts.get(card.id) ?? { notes: 0, corrections: 0, remembered: 0 }), tokens: scope.reviewCountedTokens([card.id]) });
/**
 * #1329 AC3: the review card the caller's current turn is bound to. The turn's own attribution names it: the card is
 * delivered to its owner, `Tasks.ownerTurnTasks` excludes a `review` card, and a call made outside that turn - the
 * reviewer's, or the owner's work on another task - is not in the review's scope.
 */
export const reviewTurnCard = (scope: DaemonScope, by: PeerId): Task | undefined => scope.tasks.reviewCardFor(by, scope.turns.get(by)?.attribution.task);
/**
 * #734 (AC6): the person's list of handoffs this project made, each with its age since the last report and whether its target can be reached now: `reachable`, `unreachable` with the cause
 * (the last failure this hub logged, else what the registry and the target's descriptor say) or `moved` (the project id is not in the registry). Read from the registry and the descriptor
 * files only: a list never opens a connection, so it answers at once and a slow target cannot hold it.
 */
export const handoffListView = (scope: DaemonScope) => {
  const now = Date.now(), projects = registeredProjects(hubHome());
  return scope.tasks.handoffList().map(row => {
    const project = projects.find(candidate => candidate.id === row.remoteProject);
    const descriptor = project && readControl(project.stateDir);
    const failure = scope.handoffFailures.get(row.remoteProject);
    const reach = handoffReach({ registered: project !== undefined, descriptor: descriptor && { ...(descriptor.features ? { features: descriptor.features } : {}) }, ...(failure ? { lastFailure: failure.cause } : {}) });
    return { ...row, age: handoffAge(now - row.updatedAt), ageMs: Math.max(0, now - row.updatedAt), ...reach };
  });
};
/**
 * #604 ORIGIN side. Order matters: the caller's authority and the PII gates run first (nothing has left this project), then the target is resolved from the machine registry and its own
 * status descriptor is read, and only then is the request sent. The target answers with the task id it created, which is recorded here. A refusal at any step leaves no row in either board.
 */
export async function handoffOut(scope: DaemonScope, by: PeerId, input: unknown): Promise<{ project: string; task: number; state: string; note?: string }> {
  const request = parseHandoff(input);
  const grant = scope.operationalContext.getStore();
  const current = () => {
    // Check even when the conductor independently holds the planner role.
    grant?.current();
    const own = request.task === undefined ? undefined : scope.board.get(request.task);
    if (request.task !== undefined && !own) throw new HandoffRefusal("invalid", `no task #${request.task} in this project to hand off from`);
    scope.tasks.handoffOutAuthority(by, own);
  };
  current();
  const self = { id: scope.projectId, root: scope.opts.cwd };
  const target = resolveTarget(request.project, registeredProjects(hubHome()).map(project => ({ id: project.id, root: project.root, stateDir: project.stateDir })), self, canonicalPath);
  const descriptor = readControl(target.stateDir);
  checkTarget(target, descriptor && { ...(descriptor.features ? { features: descriptor.features } : {}), ...(descriptor.projectId ? { projectId: descriptor.projectId } : {}) });
  // #731 (agent-hub#1203): the request carries a key this origin minted (or the caller passed to retry), so the target files it once however many times it arrives. Only a target that advertises
  // `task_handoff_key` is sent one: an older target refuses the unknown field, and keeps today's behavior without it.
  const keyed = descriptor!.features?.includes("task_handoff_key") === true;
  const { project: _project, task: originTask, handoffKey: given, ...body } = request;
  const key = keyed ? given ?? randomUUID() : undefined;
  const requestMs = scope.opts.handoffRequestMs ?? HANDOFF_REQUEST_MS;
  const attempt = async (): Promise<{ reply: any } | { unreachable: unknown }> => {
    current();
    let client: ControlClient;
    try { client = await ControlClient.connect(target.stateDir, { role: "console", projectRoot: descriptor!.cwd ?? target.root }, HANDOFF_CONNECT_MS); }
    catch (error) { return { unreachable: error }; }
    try {
      current();
      return { reply: await client.request({ t: "task_handoff", origin: { projectId: scope.projectId, peer: by, ...(originTask === undefined ? {} : { taskId: originTask }) }, request: key === undefined ? body : { ...body, handoffKey: key } }, requestMs) };
    } finally { client.close(); }
  };
  const result = await attempt();
  if ("unreachable" in result) {
    // #734 (H8): a wire-version or instance-pin refusal is named for what it is, with the target's upgrade step, and never reported as "not running".
    const failure = handoffConnectFailure(result.unreachable, target);
    scope.handoffLog(target.id, failure.cause, `handoff to ${target.id} failed: ${failure.cause}`);
    throw new HandoffRefusal(failure.code, failure.message);
  }
  // A timeout or a closed connection is not a refusal: the target may have written the task. With a key the same request is sent once more (the target answers a key it has with its task);
  // then the target is asked by key, and only then is the outcome reported as unknown, naming the key to retry with. The first attempt keeps running on the target after the origin stopped waiting, so
  // a refusal of the RESEND settles nothing about it (the resend's PII screen may refuse while the first one's still pending and later files the task): it is kept as a note, and the lookup still runs.
  let reply = result.reply, resendRefused: string | undefined;
  if (key !== undefined && handoffOutcomeUnknown(reply)) {
    // The first request may already have committed. Revocation bars a resend, never reconciliation by key.
    const again = await attempt().catch((unreachable: unknown) => ({ unreachable }));
    if ("reply" in again) {
      if (again.reply.ok === true || handoffOutcomeUnknown(again.reply)) reply = again.reply;
      else resendRefused = sanitize(String(again.reply.error ?? "the resend was refused")).slice(0, 160);
    }
  }
  if (key !== undefined && handoffOutcomeUnknown(reply)) {
    const found = await scope.handoffStateByKey(target, descriptor!.cwd ?? target.root, key, grant?.checkLookup);
    if (found) reply = { ok: true, task: found.task, state: found.state, byKey: found };
  }
  if (handoffOutcomeUnknown(reply)) {
    const cause = sanitize(String(reply.error)).slice(0, 120) + (resendRefused ? `; the resend was refused: ${resendRefused}` : "");
    throw new HandoffRefusal("outcome_unknown", key === undefined
      ? `the hub of ${target.id} did not confirm the handoff (${cause}); it may exist on its board: check \`ahub board\` there before handing it off again. That hub is too old to take a handoff key (run \`ahub upgrade\` in ${target.root}), so a retry could file a second task`
      : `the hub of ${target.id} did not confirm the handoff (${cause}); it may exist on its board. Retry with the same key and it is filed once: --key ${key} (handoffKey ${key} in hub_task_handoff)`);
  }
  if (!reply.ok) {
    const text = sanitize(String(reply.error ?? "the target refused the handoff")).slice(0, 300);
    // #1175: a target from before the duplicate check refuses the new field as unknown; name the step instead of repeating its closed-shape error.
    if (request.duplicate_ok !== undefined && /unknown field: duplicate_ok/.test(text)) throw new HandoffRefusal("older_target", `the hub of ${target.id} predates duplicate_ok: run \`ahub upgrade\` in ${target.root}, or hand the task off without duplicate_ok`);
    throw new HandoffRefusal("invalid", text);
  }
  const remote = Number(reply.task);
  if (!Number.isSafeInteger(remote) || remote < 1) throw new HandoffRefusal("invalid", "the target answered without a task id");
  scope.tasks.handoffSent(by, { projectId: target.id }, remote, request.title, request.task);
  // An answer that came from the by-key lookup, or a replay, may already be past "proposed": record where the target says it stands, so the origin is not behind until some later event.
  const known = reply.byKey ?? (reply.replayed === true ? await scope.handoffStateByKey(target, descriptor!.cwd ?? target.root, key, grant?.checkLookup) : undefined);
  if (known && known.state !== "proposed") scope.tasks.handoffCaughtUp(target.id, [known]);
  return { project: target.id, task: remote, state: String(reply.state ?? "proposed"), ...(typeof reply.note === "string" && reply.note ? { note: sanitize(reply.note).slice(0, 300) } : {}) };
}
// Routing can skip a sandboxed owner that needs the issue. The board's read-only tools remain available while auth is probed.
export const specRoutingOps = new Set(["hub_task_propose", "hub_task_accept", "hub_task_decline", "hub_task_cancel", "hub_task_wait",
  "hub_roadmap_decompose", "hub_backlog_pull", "hub_backlog_split", "task_assign", "task_assign_checked", "task_unassign", "task_escalate", "route_explain"]);
export async function visualTool(scope: DaemonScope, by: PeerId, op: string, a: Record<string, unknown>, piiTurn: boolean): Promise<string> {
  if (!a || typeof a !== "object" || Array.isArray(a)) throw new PreEffectToolRefusal("visual arguments must be an object; retry with the documented fields");
  const authority = scope.childToolAuthority.getStore();
  const actor = (publishing: boolean) => {
    if (scope.stopping) throw scope.visualOperational("stopping");
    let current = false;
    try { current = !authority || authority.by === by && authority.current(); } catch { /* stale authority */ }
    if (!current) throw scope.visualOperational("authority");
    if (piiTurn || scope.turns.get(by)?.private || scope.contextPii(by)) throw scope.visualUnavailable();
    if (!scope.membershipAllowed(by)) throw scope.visualOperational("membership");
    if (!publishing) return;
    if (scope.recoveryActive() || scope.bus.isRecoveryHeld) throw scope.visualOperational("recovery");
    if (scope.readOnlyPeer(by) || !scope.may(by, "remember")) throw scope.visualOperational("role");
    if (scope.reviewObserverHeld(by) || scope.bus.lastDeliveredTo(by).some(isReviewObserverExcluded)) throw scope.visualOperational("observer");
    if (!scope.bus.deliveryJournalAvailable()) throw scope.visualOperational("storage");
  };
  actor(op !== "hub_visual_show");
  if (op === "hub_visual_show") {
    if (Object.keys(a).some(key => key !== "id")) throw new PreEffectToolRefusal("visual show takes only id; retry with a visual id");
    const record = scope.visualRecord(a.id, scope.visualFilePolicy());
    if (!record) throw scope.visualUnavailable();
    return JSON.stringify(scope.visualView(record));
  }
  if (Object.keys(a).some(key => !["payload", "task", "to"].includes(key))) throw new PreEffectToolRefusal("visual has an unsupported field; use payload, task and to only");
  if (a.task !== undefined && (!Number.isSafeInteger(a.task) || Number(a.task) < 1)) throw new PreEffectToolRefusal("visual task must be a positive integer; retry with a task id");
  const task = a.task as number | undefined, before = task === undefined ? undefined : scope.board.get(task);
  if (task !== undefined && !before) throw new PreEffectToolRefusal("visual task is unavailable; choose an existing public task and retry");
  const generation = scope.connectionGeneration(by), turn = scope.turns.get(by);
  const policyVersion = (filePolicy: VisualFilePolicy) => JSON.stringify({ revision: scope.configRevision, filePolicy, pii: scope.config.pii, deny: scope.config.local.deny, signals: scope.activeRouting().signals, constraints: scope.activeRouting().constraints, mlx: scope.config.mlx, model: scope.activeRouting().local.fixed_model });
  const initialPolicy = scope.visualFilePolicy(), policy = policyVersion(initialPolicy);
  const current = (): VisualFilePolicy => {
    actor(true);
    const filePolicy = scope.visualFilePolicy();
    if (policyVersion(filePolicy) !== policy || scope.connectionGeneration(by) !== generation || scope.turns.get(by) !== turn)
      throw scope.visualOperational("concurrency");
    if (task !== undefined) {
      const now = scope.board.get(task);
      if (!before || !now || now.created !== before.created || now.updated !== before.updated || now.history.length !== before.history.length)
        throw scope.visualOperational("concurrency");
    }
    if (!scope.visualTaskPublic(task, filePolicy)) throw scope.visualUnavailable();
    return filePolicy;
  };
  current();
  const recipients = typeof a.to === "string" && a.to.length ? [a.to] : a.to;
  if (a.to !== undefined && (!Array.isArray(recipients) || recipients.some(id => typeof id !== "string" || !id.length)))
    throw new PreEffectToolRefusal("visual to must be a peer id or array of peer ids; retry with local recipients");
  const to = a.to === undefined ? [USER] : Array.isArray(recipients) && recipients.length ? [...new Set(recipients as string[])] : scope.bus.knownPeers().filter(id => !parseRemotePeerId(id));
  if (to.some(id => id !== USER && (!scope.bus.knownPeers().includes(id) || parseRemotePeerId(id)))) throw new PreEffectToolRefusal("visual recipient unavailable; choose a known local peer or user and retry");
  const id = randomUUID(), priority = a.to === undefined ? "fyi" : "status";
  const early = newEnvelope(by, `[visual ${id}]`, { priority, to, refs: { visual: id, ...(task === undefined ? {} : { task: String(task) }) } });
  const preflight = (stub: Envelope, dry: boolean) => {
    try { scope.bus.checkRemotePublication(stub); } catch { throw new PreEffectToolRefusal("visual delivery unavailable; choose local recipients and retry"); }
    const offRoster = scope.bus.offRosterRecipients(stub).filter(peer => peer !== USER);
    const audience = new Set(stub.to?.filter(peer => peer !== by && peer !== USER));
    if (offRoster.length && offRoster.length === audience.size) throw new PreEffectToolRefusal("visual recipients are off roster; choose an available local peer and retry");
    const hushed = scope.bus.hushed(stub);
    if (hushed.length && hushed.length === scope.bus.audience(stub).length) throw new PreEffectToolRefusal("visual delivery is held by the current silence policy; wait for the hold to clear");
    const effective = offRoster.length ? { ...stub, to: stub.to!.filter(peer => !offRoster.includes(peer)) } : stub;
    const refused = dry
      ? (by === USER || by === HUB || by === DIGEST || stub.priority === "fyi" ? undefined : scope.limiter.peek(by, effective.to, effective.priority, effective.body))
      : scope.admit(effective);
    if (refused) throw new PreEffectToolRefusal("visual delivery is rate limited; wait before retrying");
  };
  // No screen, image read, or consuming admission has occurred at this point.
  preflight(early, true);
  const input = validateVisualInput(a.payload, text => scope.visualSafeText(text, initialPolicy));
  if (scope.tasks.screenOn()) {
    const screen = scope.opts.piiScreen ?? ((value: string) => screenPii(value, { ...(scope.config.mlx.enabled === false ? {} : { device: () => ensureMlx(scope.config.mlx) }), onCampus: scope.onCampus, omni: scope.omni, fixedModel: () => scope.activeRouting().local.fixed_model }));
    const verdict = await screen(JSON.stringify(input)).catch(() => undefined);
    current();
    if (verdict?.label === "pii") throw scope.visualUnavailable();
    if (verdict?.label !== "clear") throw scope.visualOperational("screen");
  }
  const beforeRead = current(), resolved = await resolveVisualAssets(input, id, scope.visualPorts(beforeRead));
  const finalPolicy = current();
  const payload = validateVisualPayload(resolved.payload, text => scope.visualSafeText(text, finalPolicy));
  const title = "title" in payload ? payload.title ?? "" : "caption" in payload ? payload.caption ?? "" : "";
  const record: VisualRecord = { id, ...(task === undefined ? {} : { task }), from: by, kind: payload.kind, title, payload, files: resolved.files, created: Date.now() };
  if (!scope.visualPublic(record, finalPolicy) || resolved.files.some(file => !scope.visualPathPublic(file.path, finalPolicy))) throw scope.visualUnavailable();
  const stub = newEnvelope(by, `[visual ${id}] ${payload.kind}: ${sanitize(title)}`, { priority, to, refs: { visual: id, ...(task === undefined ? {} : { task: String(task) }) } });
  preflight(stub, false); // Recheck after every await; consume shared admission exactly once.
  if (!scope.recoveryActive() && !scope.bus.isRecoveryHeld) scope.visuals.prune(scope.config.visuals.retention_days, Date.now(), task => !!scope.board.get(task));
  scope.visuals.insert(record);
  try {
    scope.event({ type: "visual", id, kind: payload.kind, bytes: Buffer.byteLength(JSON.stringify(payload)), files: resolved.files.length, ...(task === undefined ? {} : { task }) });
    scope.bus.publish(stub);
  } catch { throw new Error(`visual ${id} was stored but its stub delivery failed; inspect the visual before posting again`); }
  return `visual ${id}`;
}
