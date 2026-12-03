// #1780 T2a-2b: the bridge's tools/call translation, moved out of `src/adapters/claude-channel.ts` so the daemon's MCP endpoint can run the same code. Every control request, refusal text and result shape is the bridge's;
// only the reads of the bridge's module state go through an explicit `McpToolCallState` the caller builds (its control client, detach reason, inbox buffer, pending counts and launch facts). No module-level state.
import { renderHeldInbox } from "./delivery-public.ts";
import { renderHeldHint } from "./delivery-hints.ts";
import { frame, sanitize, type Envelope } from "./envelope.ts";
import { IMPLEMENTER_HUB_TOOL_NAMES, CONDUCTOR_TOOL_NAMES, TASK_TOOL_NAMES } from "./hub-tools.ts";
import { acceptsNativePermissionRequest, buildNativePermissionProbe, NATIVE_PERMISSION_PROBE_MAX_PER_LAUNCH } from "./native-permission-request.ts";
import { toolWriteOperation } from "./tool-request.ts";
import { INVOCATION_CONTROL_TIMEOUT_MS, QUESTION_CONTROL_TIMEOUT_MS, type ControlClient } from "./control-client.ts";

export const text = (s: string) => ({ content: [{ type: "text" as const, text: s }] });
/** Marks a tool result whose text already states the queued count (#221), so the fresh-count block does not repeat it. Symbol keys never reach the client. */
const QUEUED_COUNTED = Symbol("queuedCounted");
/** Marks an inbox result that already renders its own bounded held/accepted delivery metadata. */
const HELD_HINT_INCLUDED = Symbol("heldHintIncluded");
const heldMetadataUnavailable = (value: unknown): boolean => !!value && typeof value === "object" && !Array.isArray(value)
  && Object.keys(value).length === 1 && (value as { unavailable?: unknown }).unavailable === true;
const heldMetadataNeedsReviewOnly = (value: unknown): boolean => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const held = value as { count?: unknown; rows?: unknown; truncated?: unknown };
  return Number.isSafeInteger(held.count) && (held.count as number) > 0 && held.truncated === false && Array.isArray(held.rows) && held.rows.length > 0
    && held.rows.every(row => !!row && typeof row === "object" && !Array.isArray(row)
      && ((row as { state?: unknown }).state === undefined || (row as { state?: unknown }).state === "needs_review"));
};

/** What the translation reads of its session. A getter reads the live value at the call, as the bridge's module variables were. */
export interface McpToolCallState {
  readonly hub: Pick<ControlClient, "request" | "standby" | "features"> | undefined;
  readonly detached: string | undefined;
  offline(): string;
  offlineToolResult(suffix?: string): ReturnType<typeof text> | { isError: true; content: ReturnType<typeof text>["content"] };
  readonly unidentified: boolean; readonly own: boolean; readonly sessionJoin: boolean;
  sessionSupported(): boolean;
  readonly permissionTool: boolean; readonly toolsMode: boolean; readonly channel: boolean; readonly deliveryOnly: boolean; readonly peerId: string;
  invalidPermissionAttempts: number;
  readonly inbox: string[];
  pendingQueued: { queued: number; important: number } | undefined;
  readonly HELD: string; readonly NO_PROJECT: string; readonly NO_SESSION_SUPPORT: string; readonly UNIDENTIFIED: string;
}

export async function hubToolCall(s: McpToolCallState, req: { params: { name: string; arguments?: Record<string, unknown> } }, signal?: AbortSignal) {
  const { name, arguments: args } = req.params;
  if (s.hub?.standby) return text(s.detached ?? s.HELD);
  if (s.unidentified) return { ...text(s.UNIDENTIFIED), isError: true };
  if (!s.own) return { ...text(s.NO_PROJECT), isError: true };
  if (s.sessionJoin && !s.sessionSupported()) return { ...text(s.NO_SESSION_SUPPORT), isError: true };
  if (s.permissionTool && !IMPLEMENTER_HUB_TOOL_NAMES.includes(name)) return { ...text("tool unavailable to this owned implementer child"), isError: true };
  if (name === "hub_permission_request") {
    const deny = (message: string) => text(JSON.stringify({ behavior: "deny", message }));
    if (!s.permissionTool || !s.hub) return deny("hub permission unavailable");
    if (!acceptsNativePermissionRequest(args)) {
      // Diagnostic validation only: its response can never authorize this invalid native request.
      if (++s.invalidPermissionAttempts <= NATIVE_PERMISSION_PROBE_MAX_PER_LAUNCH) {
        const probe = buildNativePermissionProbe(args);
        if (probe) try { await s.hub.request(probe, 1000); } catch { /* Old or unavailable hubs still deny locally. */ }
      }
      return deny("invalid native permission request");
    }
    try {
      // Only this fixed client capability permits host wrapper grants; older clients keep person approval.
      const res = await s.hub.request({ t: "permission_request", tool: args?.tool_name, input: args?.input, wrapperProtocol: 1 }, 3_605_000);
      if (res.ok !== true || res.behavior !== "allow") return deny(typeof res.message === "string" ? res.message : "permission denied");
      if (res.wrapperProtocol !== undefined && res.wrapperProtocol !== 1) return deny("unsupported host execution response");
      const updated = res.wrapperProtocol === 1 ? res.updatedInput : undefined;
      if (res.wrapperProtocol === 1 && (args?.tool_name !== "Bash" || !updated || typeof updated !== "object" || Array.isArray(updated) || typeof updated.command !== "string")) return deny("invalid host execution response");
      return text(JSON.stringify({ behavior: "allow", updatedInput: updated ?? args?.input }));
    } catch { return deny("hub permission unavailable"); }
  }
  if (name === "hub_delivery_done" && s.channel) {
    if (!s.hub) return s.offlineToolResult();
    const a = args ?? {};
    const result = await s.hub.request({ t: "delivery_complete", deliveryId: a.delivery_id, generation: a.delivery_generation });
    if (result.outcome === "unknown") return text(typeof result.error === "string" ? result.error : "Write outcome unknown. Inspect the delivery before another write; call again only if it is absent, with the same delivery id and generation.");
    return text(result.ok ? "delivery completed" : `not completed: ${result.error}`);
  }
  if (name === "hub_inbox" && (!s.toolsMode || s.permissionTool)) {
    let remote: string[] = [], notice = "", polling = "", counted = false, heldHint = "", metadataWarning = "", heldBodies = "", heldMetadata: unknown;
    if (s.hub) {
      try {
        const res = await s.hub.request({ t: "inbox" });
        heldMetadata = res.held;
        try { heldBodies = renderHeldInbox(res.heldRead); } catch { heldBodies = "Held message bodies are unavailable; inspect the queue before repeating an action."; }
        const metadataUnavailable = heldMetadataUnavailable(res.held);
        heldHint = renderHeldHint(res.held, Date.now(), !s.deliveryOnly);
        if (metadataUnavailable) metadataWarning = `Delivery confirmation metadata is unavailable; inspect ahub queue list --peer ${sanitize(s.peerId)} before deciding whether anything is waiting.`;
        if (!res.ok) notice = `not read: ${res.error}`;
        else if (!Array.isArray(res.envs)) notice = "not read: malformed daemon inbox response";
        else {
          s.pendingQueued = { queued: typeof res.waiting === "number" ? res.waiting : 0, important: typeof res.waitingImportant === "number" ? res.waitingImportant : 0 };
          remote = (res.envs as Envelope[]).map(frame);
          if (!heldHint && !heldBodies && Number.isSafeInteger(res.pollingAdvice?.count) && res.pollingAdvice.count >= 3 && Number.isSafeInteger(res.pollingAdvice?.minutes) && res.pollingAdvice.minutes >= 0 && res.pollingAdvice.minutes <= 10) polling = `[polling detected] ${res.pollingAdvice.count} empty reads in ${res.pollingAdvice.minutes} min with no assigned work: end your turn`;
          // #713: a pull drains what fits one read; what is left is said plainly, with what to do about it. The count already says how many remain, so the pending hint adds only the important ones (#221).
          if (res.waiting) { notice = `(${res.waiting} more waiting: call hub_inbox again before you start work)`; counted = true; }
        }
      } catch { notice = "not read: daemon inbox unavailable; inspect the connection before another read"; }
    } else notice = s.offline();
    // Only pushes without a journal delivery id enter this buffer. Pull completion belongs to the daemon.
    const out = [...s.inbox.splice(0), ...remote];
    if (notice) out.push(notice);
    if (heldHint) out.push(heldHint);
    if (metadataWarning) out.push(metadataWarning);
    let body = out.length ? out.join("\n\n") : heldBodies ? "(no queued hub messages)" : "(no queued hub messages)\nNothing is waiting. Do not poll: if you have no assigned task, report and end your turn; new work waits here for your next boundary.";
    if (out.length === 1 && out[0] === heldHint && heldHint && heldMetadataNeedsReviewOnly(heldMetadata)) {
      body = `(no queued hub messages)\n\n${body}`;
    }
    const result = text(polling ? `${body}\n${polling}` : body);
    if (heldBodies) result.content.push({ type: "text", text: heldBodies });
    if (counted) Object.defineProperty(result, QUEUED_COUNTED, { value: true });
    if (heldHint || heldBodies || metadataWarning) Object.defineProperty(result, HELD_HINT_INCLUDED, { value: true });
    return s.detached === "detached by the person" ? { ...result, isError: true } : result;
  }
  if (name === "hub_send") {
    const { text: body, to, reply_to } = (args ?? {}) as { text?: string; to?: string[]; reply_to?: string };
    if (!s.hub) return s.offlineToolResult(" Message not sent.");
    const res = await s.hub.request({ t: "send", body, to, reply_to });
    if (!res.ok) return text(`not sent: ${res.error}`);
    if (res.recorded) return text("recorded only ([FYI]): it is on the hub console and log, and no peer spent a turn on it");
    if (res.dropped === "hop") return text(res.notice);
    const sent = `sent to: ${res.targets.join(", ") || "(no other peers attached)"}`;
    return text(typeof res.notice === "string" ? `${sent}; ${res.notice}` : sent);
  }
  if (TASK_TOOL_NAMES.has(name) || CONDUCTOR_TOOL_NAMES.has(name)) {
    if (!s.hub) return s.offlineToolResult();
    // #445 C2: a daemon that predates invocations would answer with a generic unknown-operation error; say what is missing instead.
    if (name === "hub_invoke" && !s.hub.features.includes("invocation")) return { ...text("error: this hub does not support invocations; restart it with the current agent-hub release (ahub restart)"), isError: true };
    // #1053: a hub that predates questions would answer "unknown operation"; say what is missing, and what to do meanwhile.
    if (name === "hub_ask" && !s.hub.features.includes("questions")) return { ...text("error: this hub does not support questions; restart it with the current agent-hub release (ahub restart), or ask the person with hub_send"), isError: true };
    const rawArgs = args ?? {}, operation = toolWriteOperation({ t: "task", op: name });
    let taskArgs = rawArgs, requestId: unknown;
    if (operation && Object.hasOwn(rawArgs, "request_id")) {
      requestId = rawArgs.request_id;
      const { request_id: _requestId, ...withoutRequestId } = rawArgs;
      taskArgs = withoutRequestId;
    }
    const res = await s.hub.request({ t: "task", op: name, args: taskArgs, ...(requestId !== undefined ? { requestId } : {}) }, name === "hub_invoke" ? INVOCATION_CONTROL_TIMEOUT_MS : name === "hub_ask" ? QUESTION_CONTROL_TIMEOUT_MS : undefined, name === "hub_invoke" || name === "hub_ask" ? signal : undefined);
    if (res.outcome === "unknown") return text(typeof res.error === "string" ? res.error : "Write outcome unknown. Inspect the task before another write; call again only if it is absent, with the same request_id and arguments.");
    return { ...text(res.ok ? res.text : `error: ${res.error}`), ...(res.ok ? {} : { isError: true }) };
  }
  return text(`unknown tool ${name}`);
}

/** Fresh own-peer counts accompany all tool modes; only old plain sessions use advisory queued nudges. */
export async function withPendingHint<T>(s: McpToolCallState, result: T, recommendInbox = true): Promise<T> {
  if (s.hub?.standby) return result;
  const r = result as { content?: { type: string; text?: string }[] };
  const appendQueued = (hint: string) => {
    // Preserve the inbox's existing first-block refusal/readback contract; counts remain separate advisory text.
    if (!recommendInbox) { r.content?.push({ type: "text", text: hint }); return; }
    const last = r.content?.[r.content.length - 1];
    if (last?.type === "text" && typeof last.text === "string") last.text += `\n\n${hint}`;
    else r.content?.push({ type: "text", text: hint });
  };
  if (s.hub && r.content) {
    let freshCounts = false;
    let hint = "";
    try {
      const response = await s.hub.request({ t: "delivery_holds" }, 1000);
      // A hold that refuses pulls (#221): hub_inbox would only be refused again, so the counts stay and the advice goes.
      hint = response?.ok ? renderHeldHint(response.held, Date.now(), !s.deliveryOnly) : "";
      if (response?.ok && Number.isSafeInteger(response.queued) && response.queued >= 0
        && Number.isSafeInteger(response.important) && response.important >= 0 && response.important <= response.queued) {
        freshCounts = true;
        s.pendingQueued = undefined; // A current zero must never resurrect an earlier queued nudge.
        if (response.important > 0) {
          const next = !recommendInbox || hint ? "" : s.toolsMode
            ? ": use hub_inbox on a pull-capable peer session; otherwise finish the current turn to receive queued deliveries"
            : ": call hub_inbox before starting long local work";
          // One queued count per result (#221): a hub_inbox result that already says how many remain unread adds only the important count.
          const counted = (result as { [QUEUED_COUNTED]?: boolean })[QUEUED_COUNTED] === true;
          appendQueued(counted ? `(${response.important} important hub message(s) waiting${next})` : `(${response.queued} queued hub message(s), ${response.important} important hub message(s) waiting${next})`);
        }
      }
      if (hint && (result as { [HELD_HINT_INCLUDED]?: boolean })[HELD_HINT_INCLUDED] !== true) r.content.push({ type: "text", text: hint });
    } catch { /* advisory metadata can never change a saved tool result or its effect classification */ }
    // A pre-#493 daemon sends held rows without counts; the legacy nudge must not advise a read the hold refuses (#221).
    if (!freshCounts && !hint && recommendInbox && !s.channel && !s.toolsMode && s.pendingQueued && s.pendingQueued.important > 0) {
      appendQueued(`(${s.pendingQueued.important} important hub message(s) waiting: call hub_inbox before starting long local work)`);
    }
  }
  return result;
}
