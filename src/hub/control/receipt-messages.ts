// #1824 (issue #2597): the three control messages of the private creation receipt. Console role only, never a peer or a tool, and
// every operation proves the person's terminal confirmation with an HMAC over a daemon challenge. Errors are fixed texts: no value is echoed.
import { CLASSES } from "../task-classes.ts";
import { profileName } from "../profiles.ts";
import { USER } from "../envelope.ts";
import { PreEffectToolRefusal } from "../tool-refusal.ts";
import { ReceiptChallenges, RECEIPT_VERSION, illFormed, insertedTitle, isCommitment, loadScopeKey, parseExact, receiptBinding, scopeDigest, stateSha256, type ReceiptOperation } from "../private-receipts.ts";
import type { ControlMessage, DaemonScope } from "./scope.ts";

const challenges = new ReceiptChallenges();
const KEYS: Record<ReceiptOperation, readonly string[]> = { "receipt-propose": ["commitment", "class", "title", "detail"], "receipt-show": ["commitment"] };
const LOOKUP = "the outcome needs a lookup: run ahub task receipt-show with the same commitment before any resubmission";
const KEY_HELP = "create receipt-scope.key in the project's state directory: a regular file owned by you, mode 0600, one link, exactly 64 lowercase hex characters and no newline (see docs/design/task-board.md, Private creation receipts)";
const AGAIN = "run the command again from your terminal, which asks for a fresh challenge";

// Every cause that can surface mid-proposal has one fixed text. Anything else a proposal refuses with is mapped to the generic text, so no request value can ride along.
const NOT_CONSOLE = "a receipt operation is the person's own console command: run ahub task receipt-propose or receipt-show yourself from a terminal with no agent markers";
const HOLDING = "recovery or shutdown is holding mutations: check ahub status and run the command again after it ends";
const SESSION_GONE = "the requesting session closed before the request ran: run the command again";
const SCREEN_NEEDS = "set signals.pii_screen to \"local\" and constraints.pii to \"local_only\" in the routing settings (ask the person; both are required)";
const SCREEN_TURNED_OFF = `the PII screen stopped being active while the proposal ran: ${SCREEN_NEEDS}, then run ahub task receipt-show with the same commitment and run ahub task receipt-propose again only if it finds nothing`;
const CONDITIONS_CHANGED = "the receipt conditions changed while the proposal ran (profile, PII screen or class): check ahub status and run ahub task receipt-propose again";
const OWN_TEXTS: readonly string[] = [NOT_CONSOLE, HOLDING, SESSION_GONE, SCREEN_TURNED_OFF, CONDITIONS_CHANGED];
function refusal(scope: DaemonScope, { sock, c }: ControlMessage): string | undefined {
  if (c.role !== "console" || c.instructed) return NOT_CONSOLE;
  if (scope.stopping || scope.recoveryActive()) return HOLDING;
  if (sock.data !== c || c.closed || sock.readyState !== WebSocket.OPEN) return SESSION_GONE;
  return undefined;
}

export function receiptChallengeMessage(scope: DaemonScope, m: ControlMessage): void {
  const { c, msg, reply } = m;
  const operation = msg.op === "receipt-propose" || msg.op === "receipt-show" ? msg.op as ReceiptOperation : undefined;
  const refused = refusal(scope, m);
  if (refused || !operation) return void reply({ t: "receipt_challenge", ok: false, definite: true, error: refused ?? "unknown receipt operation: use receipt-propose or receipt-show" });
  if (!loadScopeKey(scope.opts.stateDir)) return void reply({ t: "receipt_challenge", ok: false, definite: true, error: `private receipts are not enabled for this project or the scope key is unsafe: ${KEY_HELP}` });
  reply({ t: "receipt_challenge", ok: true, challenge: challenges.issue(c, operation) });
}

/** The shared gate: live console caller, a safe scope key, and a valid answer to this connection's single challenge. */
function authorized(scope: DaemonScope, m: ControlMessage, operation: ReceiptOperation): { scopeKey: string; request: Record<string, unknown> } | string {
  const { c, msg } = m;
  const refused = refusal(scope, m);
  if (refused) return refused;
  const scopeKey = loadScopeKey(scope.opts.stateDir);
  if (!scopeKey) { challenges.verify(c, operation, "0".repeat(64), "", undefined, undefined); return `private receipts are unavailable: the scope key is missing or unsafe: ${KEY_HELP}`; }
  if (typeof msg.request !== "string" || !challenges.verify(c, operation, scopeKey, msg.request, msg.challenge, msg.mac)) return `the receipt authorization was refused (wrong, reused or expired challenge, or a changed request): ${AGAIN}`;
  const request = parseExact(msg.request, KEYS[operation]);
  if (!request || !isCommitment(request.commitment)) return "the receipt request is malformed: send one JSON object with exactly commitment (64 lowercase hex characters) and, for receipt-propose, class, title and detail";
  return { scopeKey, request };
}

export function receiptShowMessage(scope: DaemonScope, m: ControlMessage): void {
  const { reply } = m;
  const gate = authorized(scope, m, "receipt-show");
  if (typeof gate === "string") return void reply({ t: "receipt_show", ok: false, error: gate, definite: true });
  const commitment = gate.request.commitment as string, scopeId = scopeDigest(gate.scopeKey);
  let row, others = false;
  try { row = scope.board.receipts.get(scopeId, commitment); others = !row && scope.board.receipts.otherScopes(scopeId); } catch { return void reply({ t: "receipt_show", ok: false, error: "the receipt store could not be read (a database read failed and nothing was changed): check ahub status, then run ahub task receipt-show again with the same commitment; do not resubmit a proposal before it answers", definite: true }); }
  if (!row) return void reply({ t: "receipt_show", ok: true, status: "not_found", ...(others ? { note: "rows of another scope exist; this is not proof the proposal never arrived" } : {}) });
  reply(row.binding === null ? { t: "receipt_show", ok: true, status: "spent" } : { t: "receipt_show", ok: true, status: "receipt", receipt: { v: row.v, commitment, createdMs: row.createdMs, binding: row.binding } });
}

export function receiptProposeMessage(scope: DaemonScope, m: ControlMessage): void {
  const { reply } = m;
  const fail = (error: string, definite = true): void => reply({ t: "receipt_propose", ok: false, error, ...(definite ? { definite: true } : {}) });
  const gate = authorized(scope, m, "receipt-propose");
  if (typeof gate === "string") return fail(gate);
  const { scopeKey, request } = gate;
  const commitment = request.commitment as string, explicitClass = request.class, rawTitle = request.title, rawDetail = request.detail;
  if (typeof rawTitle !== "string" || typeof rawDetail !== "string") return fail("title and detail must be strings: send them as JSON strings");
  if (typeof explicitClass !== "string" || !(CLASSES as readonly string[]).includes(explicitClass)) return fail(`class must be one of ${CLASSES.join(", ")}: send one of them`);
  const title = insertedTitle(rawTitle);
  if (illFormed(rawTitle) || illFormed(rawDetail) || illFormed(title)) return fail("the title or detail has ill-formed Unicode (a lone surrogate, possibly from the 300 character title limit): remove or replace it");
  if (!title) return fail("the title is empty after whitespace is collapsed: give a non-empty title");
  if (rawDetail.length > 8000) return fail("the detail is longer than 8000 characters: shorten it, or put the full text in a spec issue and keep a short detail");
  if (profileName(scope.config.profile) !== "dev") return fail("receipts are limited to the built-in development profile: use ahub task propose for this project, or ask the person to run it with profile dev");
  if (!scope.tasks.builtinDevProfile()) return fail("receipts need the built-in development profile unchanged: a customized profile or class set is refused; use ahub task propose, or ask the person to remove the profile overrides");
  if (!scope.tasks.screenOn()) return fail(`receipts need the PII screen active: ${SCREEN_NEEDS}, then run the command again`);
  const scopeId = scopeDigest(scopeKey);
  try { if (scope.board.receipts.get(scopeId, commitment)) return fail("this commitment was already used in this scope: run ahub task receipt-show with it to read the receipt, or choose a new commitment"); } catch { return fail("the receipt store is unavailable: check ahub status, then run ahub task receipt-show with the commitment before any resubmission"); }
  scope.taskOpsInFlight++;
  const live = (): string | undefined => refusal(scope, m) ?? (scope.tasks.screenOn() ? undefined : SCREEN_TURNED_OFF);
  void Promise.resolve(scope.startupSpecPending() ? scope.firstSpecProbe : undefined).then(() => scope.tasks.propose(USER, { title: rawTitle, detail: rawDetail, class: explicitClass }, undefined, undefined, live, (task, context) => {
    if (context.screen === "off" || !context.builtinDev || context.explicitClass !== explicitClass || task.class !== explicitClass) throw new PreEffectToolRefusal("the receipt conditions changed while the proposal ran (profile, PII screen or class): check ahub status and run ahub task receipt-propose again");
    if (context.screen !== "clear" || context.isPii || task.signals.includes("pii") || task.signals.includes("pii_path")) return void scope.board.receipts.insert(scopeId, commitment, { v: RECEIPT_VERSION, createdMs: null, binding: null });
    const createdMs = task.created;
    scope.board.receipts.insert(scopeId, commitment, { v: RECEIPT_VERSION, createdMs, binding: receiptBinding(scopeKey, commitment, createdMs, stateSha256(task.title, task.detail), explicitClass) });
  })).then(task => {
    let row;
    try { row = scope.board.receipts.get(scopeId, commitment); } catch { return fail(LOOKUP, false); } // the task exists: a failed read-back must still answer, with the lookup
    if (!row) return fail(LOOKUP, false);
    reply(row.binding === null ? { t: "receipt_propose", ok: true, task: task.id, status: "created_without_receipt" } : { t: "receipt_propose", ok: true, task: task.id, status: "receipt", receipt: { v: row.v, commitment, createdMs: row.createdMs, binding: row.binding } });
  }, error => {
    let stored = false;
    try { stored = scope.board.receipts.get(scopeId, commitment) !== undefined; } catch { /* unknown */ }
    if (stored) return fail(LOOKUP, false);
    if (error instanceof PreEffectToolRefusal) return fail(OWN_TEXTS.includes(error.message) ? `${error.message} (no task was created)` : "the proposal was refused before a task was created: check ahub status and run ahub task receipt-propose again (no task was created)");
    fail("the proposal failed and its outcome is unknown: run ahub task receipt-show with the same commitment before any resubmission", false);
  }).finally(() => { scope.taskOpsInFlight--; });
}
