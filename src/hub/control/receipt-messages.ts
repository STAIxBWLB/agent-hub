// #1824 (issue #2597): the three control messages of the private creation receipt. Console role only, never a peer or a tool, and
// every operation proves the person's terminal confirmation with an HMAC over a daemon challenge. Errors are fixed texts: no value is echoed.
import { CLASSES } from "../task-classes.ts";
import { USER } from "../envelope.ts";
import { PreEffectToolRefusal } from "../tool-refusal.ts";
import { ReceiptChallenges, RECEIPT_VERSION, illFormed, insertedTitle, isCommitment, loadScopeKey, parseExact, receiptBinding, scopeDigest, stateSha256, type ReceiptOperation } from "../private-receipts.ts";
import type { ControlMessage, DaemonScope } from "./scope.ts";

const challenges = new ReceiptChallenges();
const KEYS: Record<ReceiptOperation, readonly string[]> = { "receipt-propose": ["commitment", "class", "title", "detail"], "receipt-show": ["commitment"] };
const LOOKUP = "the outcome needs a lookup: run ahub task receipt-show with the same commitment";

function refusal(scope: DaemonScope, { sock, c }: ControlMessage): string | undefined {
  if (c.role !== "console" || c.instructed) return "a receipt operation is the person's own console command";
  if (scope.stopping || scope.recoveryActive()) return "recovery or shutdown is holding mutations; retry after it ends";
  if (sock.data !== c || c.closed || sock.readyState !== WebSocket.OPEN) return "the requesting session is not live";
  return undefined;
}

export function receiptChallengeMessage(scope: DaemonScope, m: ControlMessage): void {
  const { c, msg, reply } = m;
  const operation = msg.op === "receipt-propose" || msg.op === "receipt-show" ? msg.op as ReceiptOperation : undefined;
  const refused = refusal(scope, m);
  if (refused || !operation) return void reply({ t: "receipt_challenge", ok: false, error: refused ?? "unknown receipt operation" });
  if (!loadScopeKey(scope.opts.stateDir)) return void reply({ t: "receipt_challenge", ok: false, error: "private receipts are not enabled for this project" });
  reply({ t: "receipt_challenge", ok: true, challenge: challenges.issue(c, operation) });
}

/** The shared gate: live console caller, a safe scope key, and a valid answer to this connection's single challenge. */
function authorized(scope: DaemonScope, m: ControlMessage, operation: ReceiptOperation): { scopeKey: string; request: Record<string, unknown> } | string {
  const { c, msg } = m;
  const refused = refusal(scope, m);
  if (refused) return refused;
  const scopeKey = loadScopeKey(scope.opts.stateDir);
  if (!scopeKey) { challenges.verify(c, operation, "0".repeat(64), "", undefined, undefined); return "private receipts are unavailable for this project"; }
  if (typeof msg.request !== "string" || !challenges.verify(c, operation, scopeKey, msg.request, msg.challenge, msg.mac)) return "the receipt authorization was refused";
  const request = parseExact(msg.request, KEYS[operation]);
  if (!request || !isCommitment(request.commitment)) return "the receipt request is malformed";
  return { scopeKey, request };
}

export function receiptShowMessage(scope: DaemonScope, m: ControlMessage): void {
  const { reply } = m;
  const gate = authorized(scope, m, "receipt-show");
  if (typeof gate === "string") return void reply({ t: "receipt_show", ok: false, error: gate });
  const commitment = gate.request.commitment as string, scopeId = scopeDigest(gate.scopeKey);
  let row, others = false;
  try { row = scope.board.receipts.get(scopeId, commitment); others = !row && scope.board.receipts.otherScopes(scopeId); } catch { return void reply({ t: "receipt_show", ok: false, error: "the receipt lookup is unavailable" }); }
  if (!row) return void reply({ t: "receipt_show", ok: true, status: "not_found", ...(others ? { note: "rows of another scope exist; this is not proof the proposal never arrived" } : {}) });
  reply(row.binding === null ? { t: "receipt_show", ok: true, status: "spent" } : { t: "receipt_show", ok: true, status: "receipt", receipt: { v: row.v, commitment, createdMs: row.createdMs, binding: row.binding } });
}

export function receiptProposeMessage(scope: DaemonScope, m: ControlMessage): void {
  const { reply } = m;
  const fail = (error: string): void => reply({ t: "receipt_propose", ok: false, error });
  const gate = authorized(scope, m, "receipt-propose");
  if (typeof gate === "string") return fail(gate);
  const { scopeKey, request } = gate;
  const commitment = request.commitment as string, explicitClass = request.class, rawTitle = request.title, rawDetail = request.detail;
  if (typeof explicitClass !== "string" || !(CLASSES as readonly string[]).includes(explicitClass) || typeof rawTitle !== "string" || typeof rawDetail !== "string") return fail("the receipt request is malformed");
  const title = insertedTitle(rawTitle);
  if (!title || illFormed(rawTitle) || illFormed(rawDetail) || illFormed(title) || rawDetail.length > 8000) return fail("the title or detail is not valid text");
  if (scope.config.profile !== "dev") return fail("receipts are limited to the built-in development profile");
  if (!scope.tasks.screenOn()) return fail("receipts need the PII screen to be on");
  const scopeId = scopeDigest(scopeKey);
  try { if (scope.board.receipts.get(scopeId, commitment)) return fail("this commitment was already used"); } catch { return fail("the receipt store is unavailable"); }
  scope.taskOpsInFlight++;
  const live = (): string | undefined => refusal(scope, m) ?? (scope.tasks.screenOn() ? undefined : "the PII screen was turned off");
  void Promise.resolve(scope.startupSpecPending() ? scope.firstSpecProbe : undefined).then(() => scope.tasks.propose(USER, { title: rawTitle, detail: rawDetail, class: explicitClass }, undefined, undefined, live, (task, context) => {
    if (context.screen === "off" || !context.builtinDev || context.explicitClass !== explicitClass || task.class !== explicitClass) throw new PreEffectToolRefusal("the receipt conditions no longer hold; check ahub status and run ahub task receipt-propose again");
    if (context.screen !== "clear" || context.isPii || task.signals.includes("pii") || task.signals.includes("pii_path")) return void scope.board.receipts.insert(scopeId, commitment, { v: RECEIPT_VERSION, createdMs: null, binding: null });
    const createdMs = Date.now();
    scope.board.receipts.insert(scopeId, commitment, { v: RECEIPT_VERSION, createdMs, binding: receiptBinding(scopeKey, commitment, createdMs, stateSha256(task.title, task.detail), explicitClass) });
  })).then(task => {
    const row = scope.board.receipts.get(scopeId, commitment);
    if (!row) return fail(LOOKUP);
    reply(row.binding === null ? { t: "receipt_propose", ok: true, task: task.id, status: "created_without_receipt" } : { t: "receipt_propose", ok: true, task: task.id, status: "receipt", receipt: { v: row.v, commitment, createdMs: row.createdMs, binding: row.binding } });
  }, error => {
    let stored = false;
    try { stored = scope.board.receipts.get(scopeId, commitment) !== undefined; } catch { /* unknown */ }
    fail(stored ? LOOKUP : error instanceof PreEffectToolRefusal ? "the proposal was refused and no task was created" : "the proposal failed; run ahub task receipt-show to check the outcome");
  }).finally(() => { scope.taskOpsInFlight--; });
}
