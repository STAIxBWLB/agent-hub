// #1830 S2d: exact control message labels, with shared handlers for the original case groups.
import { titleMessage, queueMessage, deliveryHoldsMessage, deliveryReceiptMessage, inboxMessage, deliveryCompleteMessage, sendMessage, askMessage } from "./delivery-messages.ts";
import { silencedMessage, watchMessage, tailMessage, uiMessage, statusMessage, cliAuditAckMessage, uiSnapshotMessage, uiActionMessage, autonomyMessage, modelMessage, settingsGetMessage, settingsReloadMessage, settingsPreviewMessage, settingsSetMessage, settingsUndoMessage, configEditGetMessage, configEditPreviewMessage, configEditApplyMessage } from "./dashboard-messages.ts";
import { peerTakeoverMessage, kimiLaunchEndMessage, terminalLaunchMessage, nativeTuiLaunchMessage, peerStartMessage, peerStopMessage, startMessage, resumeMessage, killMessage } from "./peer-messages.ts";
import { roomMessage, budgetRenewMessage, budgetMessage, usageMessage, permitMessage, answerMessage, questionsMessage, resultSeenMessage, resultsMessage, worktreesRefreshPrsMessage } from "./operations-messages.ts";
import { nativeHookLaunchMessage, nativeFactsMessage, instructionExecuteMessage, instructionHookMessage, factsMessage } from "./native-messages.ts";
import { requestCancelMessage, permissionFailureProbeMessage, permissionRequestMessage, permissionDefaultMessage, permissionMessage, executionBudgetMessage, recoveryRestoreMessage, recoveryAuthorityMessage, recoveryMessage } from "./recovery-messages.ts";
import { boardRevision, conductorOperational, goalLink, guidanceMessage, guidanceProbeMessage, evidenceMessage, lineageMessage, reviewBlob, reviewCommentWrite, reviewCommentsRead, taskCatalogRole, taskHandoff, taskHandoffByKey, taskHandoffEvent, taskHandoffStates, taskMessage } from "./board-messages.ts";
import { piReceiptsMessage } from "./pi-receipts.ts";
import { receiptChallengeMessage, receiptProposeMessage, receiptShowMessage } from "./receipt-messages.ts";
import { sdlcMessage } from "./sdlc-messages.ts";
import { conversationalHandoff } from "./handoff-instruction.ts";
import { specsStampMessage } from "./specs-stamp-messages.ts";
import type { ControlMessage, DaemonScope } from "./scope.ts";

const handlers = Object.freeze({
  request_cancel: requestCancelMessage,
  permission_failure_probe: permissionFailureProbeMessage,
  permission_request: permissionRequestMessage,
  conductor_operational: conductorOperational,
  permission_default: permissionDefaultMessage,
  permission: permissionMessage,
  title: titleMessage,
  queue: queueMessage,
  delivery_holds: deliveryHoldsMessage,
  delivery_receipt: deliveryReceiptMessage,
  inbox: inboxMessage,
  delivery_complete: deliveryCompleteMessage,
  execution_budget: executionBudgetMessage,
  recovery_restore: recoveryRestoreMessage,
  recovery_authority: recoveryAuthorityMessage,
  recovery: recoveryMessage,
  send: sendMessage,
  native_hook_launch: nativeHookLaunchMessage,
  native_facts: nativeFactsMessage,
  instruction_execute: instructionExecuteMessage,
  handoff_step: (scope: DaemonScope, m: ControlMessage) => conversationalHandoff(scope, m, instructionExecuteMessage),
  instruction_hook: instructionHookMessage,
  facts: factsMessage,
  silenced: silencedMessage,
  watch: watchMessage,
  tail: tailMessage,
  ui: uiMessage,
  sdlc: sdlcMessage,
  specs: specsStampMessage,
  room: roomMessage,
  status: statusMessage,
  peer_takeover: peerTakeoverMessage,
  cli_audit_ack: cliAuditAckMessage,
  review_comment_put: reviewCommentWrite,
  review_comment_delete: reviewCommentWrite,
  review_comment_send: reviewCommentWrite,
  review_comments: reviewCommentsRead,
  review_blob: reviewBlob,
  ui_snapshot: uiSnapshotMessage,
  ui_action: uiActionMessage,
  task_catalog_role: taskCatalogRole,
  autonomy: autonomyMessage,
  guidance_list: guidanceMessage,
  guidance_show: guidanceMessage,
  guidance_create: guidanceMessage,
  guidance_withdraw: guidanceMessage,
  guidance_probe_register: guidanceProbeMessage,
  guidance_probe_start: guidanceProbeMessage,
  guidance_probe_show: guidanceProbeMessage,
  guidance_probe_receipts: guidanceProbeMessage,
  guidance_probe_cancel: guidanceProbeMessage,
  evidence_show: evidenceMessage,
  lineage_show: lineageMessage,
  lineage_link: lineageMessage,
  model: modelMessage,
  settings_get: settingsGetMessage,
  settings_reload: settingsReloadMessage,
  settings_preview: settingsPreviewMessage,
  settings_set: settingsSetMessage,
  settings_undo: settingsUndoMessage,
  config_edit_get: configEditGetMessage,
  config_edit_preview: configEditPreviewMessage,
  config_edit_apply: configEditApplyMessage,
  kimi_launch_end: kimiLaunchEndMessage,
  terminal_launch: terminalLaunchMessage,
  jcode_home_init: (scope: DaemonScope, { c, reply }: ControlMessage) => {
    if (c.role !== "console" || c.instructed || scope.stopping || scope.recoveryActive()) return reply({ ok: false, error: "Jcode home setup requires an available console session" });
    void scope.initJcodeHome().then(reason => reply({ ok: true, reason }), () => reply({ ok: false, error: "Jcode home setup failed" }));
  },
  native_tui_launch: nativeTuiLaunchMessage,
  peer_start: peerStartMessage,
  peer_stop: peerStopMessage,
  start: startMessage,
  pi_receipts: piReceiptsMessage,
  task: taskMessage,
  receipt_challenge: receiptChallengeMessage,
  receipt_propose: receiptProposeMessage,
  receipt_show: receiptShowMessage,
  pause: resumeMessage,
  resume: resumeMessage,
  goal_link: goalLink,
  ask: askMessage,
  budget_renew: budgetRenewMessage,
  budget: budgetMessage,
  usage: usageMessage,
  permit: permitMessage,
  answer: answerMessage,
  questions: questionsMessage,
  // #1635: the board's write counter alone, for acon's revision polling. A console-role read of one bare number: no task, title or text, and no board write. An older hub answers an unknown message with ok:false, which the plugin turns into a value that never repeats (always fetch).
  board_revision: boardRevision,
  result_seen: resultSeenMessage,
  results: resultsMessage,
  kill: killMessage,
  worktrees: worktreesRefreshPrsMessage,
  worktree_override_set: worktreesRefreshPrsMessage,
  worktree_override_clear: worktreesRefreshPrsMessage,
  worktrees_refresh_prs: worktreesRefreshPrsMessage,
  // #604 (agent-hub#1030): another project's daemon hands us a task, or reports a state change of one we handed it. Console role only (the same token and the same machine user as every
  // control message): an agent connection never reaches these. The origin peer named in the request is a record, never an identity here, and nothing in it grants a role.
  task_handoff: taskHandoff,
  task_handoff_event: taskHandoffEvent,
  task_handoff_by_key: taskHandoffByKey,
  task_handoff_states: taskHandoffStates,
});

export function dispatchControlMessage(scope: DaemonScope, message: ControlMessage): void {
  const { msg, reply } = message;
  const type = msg.t;
  if (type === "start" && message.c.instructed && msg.args?.replaceSession !== undefined) {
    return reply({ t: "started", ok: false, error: "Pi session replacement requires explicit person authorization" });
  }
  const handle = typeof type === "string" && Object.hasOwn(handlers, type) ? handlers[type as keyof typeof handlers] : undefined;
  if (handle) return handle(scope, message);
  // A newer CLI talking to an older hub must get an answer, not wait forever.
  if (msg.rid !== undefined) reply({ t: String(msg.t), ok: false, error: `this hub does not know "${msg.t}" (restart it: ahub kill && ahub up)` });
}
