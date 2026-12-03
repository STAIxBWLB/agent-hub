// #1780 T2a-2c: the JSON-RPC 2.0 half of the MCP endpoint. One session per connection: `initialize` and `tools/list` come from the shared core (`mcp-bridge-core.ts`), `tools/call` from the bridge's own
// translation (`mcp-tool-call.ts`), over a ControlClient the daemon opened for the session. Nothing here reads the hello's home or any path; the daemon derives roles, profile and catalog itself.
import { hubToolCall, withPendingHint, text, type McpToolCallState } from "./mcp-tool-call.ts";
import { mcpServerOptions, mcpToolList, type McpSurface } from "./mcp-bridge-core.ts";
import { activeLifecycle } from "./lifecycle-schema.ts";
import type { ControlClient } from "./control-client.ts";
import type { McpSessionServer } from "./mcp-endpoint.ts";
import { frame, sanitize, type Envelope } from "./envelope.ts";
import { channelPush } from "./mcp-channel-push.ts";
import { VERSION } from "../version.ts";

/** What the SDK's server speaks: the client's version when it is one of these, else the newest. */
const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05", "2024-10-07"];

interface ServeMcpSessionInput {
  client: ControlClient;
  mode: "channel" | "tools";
  peer: string;
  permissionTool: boolean; deliveryOnly: boolean; sessionJoin: boolean;
  /** Read at each initialize and tools/list, as the bridge reads its files then: the daemon's current roles, profile and catalog roles. */
  surface(): McpSurface;
  /** True when the line was handed to a live connection; false when the connection is gone. */
  write(line: string): boolean;
  close(): void;
  /** #1780 T2b: a channel session gets deliveries as `notifications/claude/channel`; a pull-only one answers a push with a `failed_safe` receipt. */
  channel: boolean;
  /** The failed-push buffer of this peer (up to INBOX_CAP, drained by hub_inbox). Owned by the daemon, so it survives a reconnect of the same peer. */
  buffer: string[];
  /** The tool definitions the host was last given by a session of this peer (#490). A new session of the same peer that finds a different list asks the host to list again. Owned by the daemon, like the buffer. */
  listed?: { key?: string };
  log(line: string): void;
}
const INBOX_CAP = 200;

/** The failed-push buffers of the daemon's endpoint sessions, one per peer id. A session-join holds none of the peer's roles and never drains its pushes, so it gets a buffer of its own that no reconnect finds (AC2: kept for that session). */
export class PushBuffers {
  private readonly byPeer = new Map<string, string[]>();
  forSession(peer: string, sessionJoin: boolean): string[] {
    if (sessionJoin) return [];
    const kept = this.byPeer.get(peer) ?? [];
    this.byPeer.set(peer, kept);
    return kept;
  }
}

const reply = (id: unknown, result: unknown) => JSON.stringify({ jsonrpc: "2.0", id, result });
const failure = (id: unknown, code: number, message: string) => JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } });

export function serveMcpSession(input: ServeMcpSessionInput): McpSessionServer {
  const { client, peer } = input;
  const listed = input.listed ?? {};
  const toolsMode = input.mode === "tools";
  let detached: string | undefined, closed = false;
  let pendingQueued: { queued: number; important: number } | undefined;
  let invalidPermissionAttempts = 0;
  const inflight = new Map<string | number, AbortController>();
  /** One delivery = one notification (the bridge's `push`): written to this session's connection only, then receipted `accepted`; a write that cannot happen is `needs_review`, or buffered when it has no delivery id. */
  const push = async (envs: Envelope[], deliveryId?: string, generation?: string): Promise<void> => {
    const receipt = (fields: Record<string, unknown>) => client.request({ t: "delivery_receipt", deliveryId, generation, ...fields });
    if (!input.channel) {
      // A push this session cannot show has not reached the model: safely return its originals for pull.
      if (!deliveryId) return input.log("hub push without a delivery id dropped: this session cannot show channel pushes");
      const base = { reason: "this session cannot show channel pushes" };
      try {
        const result = await receipt({ ...base, state: "failed_safe" });
        if (result.ok) return;
        // An older hub cannot accept failed_safe: preserve its prior uncertainty contract rather than strand dispatching.
        if (!(await receipt({ ...base, state: "needs_review" })).ok) input.log(`delivery receipt for ${deliveryId} remains unconfirmed by hub`);
      } catch { input.log(`delivery receipt for ${deliveryId} remains unconfirmed by hub`); }
      return;
    }
    const written = input.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/claude/channel", params: channelPush(envs, deliveryId, generation) }));
    if (written) {
      if (!deliveryId) return;
      try { const result = await receipt({ state: "accepted" }); if (!result.ok) input.log(`delivery receipt rejected by hub: ${result.error}`); }
      catch (error) { input.log(`channel delivery accepted but receipt could not be sent: ${(error as Error).message}`); }
      return;
    }
    input.log(`channel push failed${deliveryId ? ", delivery requires review" : ", queued for hub_inbox"}: connection closed`);
    if (deliveryId) {
      try { const result = await receipt({ state: "needs_review", reason: "connection closed" }); if (!result.ok) input.log(`delivery receipt rejected by hub: ${result.error}`); }
      catch { input.log(`channel push failed while hub was unavailable; delivery ${deliveryId} remains unresolved`); }
    } else {
      for (const env of envs) input.buffer.push(frame(env)); // the same sanitized header as everywhere else
      while (input.buffer.length > INBOX_CAP) input.buffer.shift();
    }
  };
  client.onPush = msg => {
    if (msg.t === "deliver") return void push(msg.envs ?? [msg.env], msg.deliveryId, msg.generation);
    if (msg.t === "queued" && !input.channel && input.mode !== "tools" && Number.isSafeInteger(msg.important) && Number.isSafeInteger(msg.queued) && msg.important >= 0 && msg.queued >= msg.important) pendingQueued = { queued: msg.queued, important: msg.important };
  };
  client.onClose = (_code, reason) => { detached = reason || "hub connection closed"; closed = true; for (const call of inflight.values()) call.abort(); input.close(); };
  const offline = () => detached ?? "hub is not running for this project (start it with: ahub up).";
  const state: McpToolCallState = {
    get hub() { return closed ? undefined : client; }, get detached() { return detached; }, offline,
    offlineToolResult: (suffix = "") => text(`${offline()}${suffix}`),
    unidentified: false, own: true, sessionJoin: input.sessionJoin, sessionSupported: () => client.features.includes("session_identity"),
    permissionTool: input.permissionTool, toolsMode, channel: input.channel, deliveryOnly: input.deliveryOnly, peerId: peer,
    get invalidPermissionAttempts() { return invalidPermissionAttempts; }, set invalidPermissionAttempts(value) { invalidPermissionAttempts = value; },
    inbox: input.buffer,
    get pendingQueued() { return pendingQueued; }, set pendingQueued(value) { pendingQueued = value; },
    // A session served here never stands by (the hello asks for no standby), and the project and identity are the daemon's own: the three refusals that guard the bridge's start are unreachable.
    HELD: `another session is attached to the hub as "${peer}"`, NO_PROJECT: "agent-hub has no hub to join", NO_SESSION_SUPPORT: "the hub predates session identities", UNIDENTIFIED: "agent-hub tools refused: no peer identity",
  };

  const handleRequest = async (id: unknown, method: string, params: any): Promise<string> => {
    if (method === "ping") return reply(id, {});
    if (method === "initialize") {
      const wanted = params && typeof params === "object" && typeof params.protocolVersion === "string" ? params.protocolVersion : undefined;
      const options = mcpServerOptions(input.surface());
      return reply(id, { protocolVersion: wanted && PROTOCOL_VERSIONS.includes(wanted) ? wanted : PROTOCOL_VERSIONS[0], capabilities: options.capabilities, serverInfo: { name: "agent-hub", version: VERSION }, instructions: options.instructions });
    }
    if (method === "tools/list") {
      const lifecycle = await activeLifecycle("", peer, "", closed ? undefined : client);
      const list = mcpToolList(input.surface(), lifecycle);
      listed.key = JSON.stringify(list.tools);
      return reply(id, list);
    }
    if (method === "tools/call") {
      if (!params || typeof params !== "object" || typeof params.name !== "string" || (params.arguments !== undefined && (typeof params.arguments !== "object" || params.arguments === null || Array.isArray(params.arguments))))
        return failure(id, -32602, "Invalid params");
      const key = typeof id === "string" || typeof id === "number" ? id : undefined, abort = new AbortController();
      if (key !== undefined) inflight.set(key, abort);
      try {
        // Inbox results still show fresh counts, without telling a held or refused reader to retry in a loop (the bridge's footer).
        const result = await hubToolCall(state, { params: { name: params.name, ...(params.arguments ? { arguments: params.arguments } : {}) } }, abort.signal);
        return reply(id, await withPendingHint(state, result, params.name !== "hub_inbox" && params.name !== "hub_source_read"));
      }
      finally { if (key !== undefined) inflight.delete(key); }
    }
    return failure(id, -32601, "Method not found");
  };

  /** After a reconnect of the same peer: when the host last listed tools and the hub's list now differs, ask it to list again. The status probe can time out right after a restart; retry it, and when it stays unavailable announce anyway (#490). */
  const reannounce = async () => {
    for (let tries = 0; ; tries++) {
      if (closed) return;
      const lifecycle = await activeLifecycle("", peer, "", client);
      if (lifecycle === undefined && tries < 2) { await new Promise(resolve => setTimeout(resolve, 1000)); continue; }
      if (lifecycle === undefined || JSON.stringify(mcpToolList(input.surface(), lifecycle).tools) !== listed.key) input.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" }));
      return;
    }
  };
  if (listed.key !== undefined) void reannounce().catch(() => {});

  return {
    handle(line) {
      let message: any;
      try { message = JSON.parse(line); } catch { return input.write(failure(null, -32700, "Parse error")); }
      if (!message || typeof message !== "object" || Array.isArray(message)) return input.write(failure(null, -32600, "Invalid Request"));
      if (typeof message.method !== "string") return; // a response to a request this server never made
      if (!("id" in message)) {
        // The one notification that matters: a client withdrawing a call it made.
        if (message.method === "notifications/cancelled" && message.params && (typeof message.params.requestId === "string" || typeof message.params.requestId === "number")) inflight.get(message.params.requestId)?.abort();
        return;
      }
      const id = message.id;
      if (typeof id !== "string" && typeof id !== "number") return input.write(failure(null, -32600, "Invalid Request"));
      void handleRequest(id, message.method, message.params).then(input.write, error => {
        // The SDK's own shape for a handler that threw: the error's code when it has one, else internal error. The message is cleaned: it may carry text another agent wrote.
        const code = Number.isSafeInteger((error as { code?: unknown })?.code) ? (error as { code: number }).code : -32603;
        input.write(failure(id, code, sanitize(String((error as Error)?.message ?? "Internal error"))));
      });
    },
    close() { if (closed) return; closed = true; for (const call of inflight.values()) call.abort(); client.close(); },
  };
}

/** What the host last listed, per peer id; a session-join keeps its own (it is not the peer's host). */
export class ListedTools {
  private readonly byPeer = new Map<string, { key?: string }>();
  forSession(peer: string, sessionJoin: boolean): { key?: string } {
    if (sessionJoin) return {};
    const kept = this.byPeer.get(peer) ?? {};
    this.byPeer.set(peer, kept);
    return kept;
  }
}
