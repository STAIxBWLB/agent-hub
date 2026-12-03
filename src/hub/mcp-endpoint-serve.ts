// #1780 T2a-2c: the JSON-RPC 2.0 half of the MCP endpoint. One session per connection: `initialize` and `tools/list` come from the shared core (`mcp-bridge-core.ts`), `tools/call` from the bridge's own
// translation (`mcp-tool-call.ts`), over a ControlClient the daemon opened for the session. Nothing here reads the hello's home or any path; the daemon derives roles, profile and catalog itself.
import { hubToolCall, text, type McpToolCallState } from "./mcp-tool-call.ts";
import { mcpServerOptions, mcpToolList, type McpSurface } from "./mcp-bridge-core.ts";
import { activeLifecycle } from "./lifecycle-schema.ts";
import type { ControlClient } from "./control-client.ts";
import type { McpSessionServer } from "./mcp-endpoint.ts";
import { sanitize } from "./envelope.ts";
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
  write(line: string): void;
  close(): void;
}

const reply = (id: unknown, result: unknown) => JSON.stringify({ jsonrpc: "2.0", id, result });
const failure = (id: unknown, code: number, message: string) => JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } });

export function serveMcpSession(input: ServeMcpSessionInput): McpSessionServer {
  const { client, peer } = input;
  const toolsMode = input.mode === "tools";
  let detached: string | undefined, closed = false;
  let pendingQueued: { queued: number; important: number } | undefined;
  let invalidPermissionAttempts = 0;
  const inflight = new Map<string | number, AbortController>();
  client.onPush = msg => {
    // ponytail: this session is pull-only (channel false), so the only push it needs is the advisory `queued` count the bridge keeps; channel pushes and the failed-push buffer are the next T2 task.
    if (msg.t === "queued" && Number.isSafeInteger(msg.important) && Number.isSafeInteger(msg.queued) && msg.important >= 0 && msg.queued >= msg.important) pendingQueued = { queued: msg.queued, important: msg.important };
  };
  client.onClose = (_code, reason) => { detached = reason || "hub connection closed"; closed = true; for (const call of inflight.values()) call.abort(); input.close(); };
  const offline = () => detached ?? "hub is not running for this project (start it with: ahub up).";
  const state: McpToolCallState = {
    get hub() { return closed ? undefined : client; }, get detached() { return detached; }, offline,
    offlineToolResult: (suffix = "") => text(`${offline()}${suffix}`),
    unidentified: false, own: true, sessionJoin: input.sessionJoin, sessionSupported: () => client.features.includes("session_identity"),
    permissionTool: input.permissionTool, toolsMode, channel: false, deliveryOnly: input.deliveryOnly, peerId: peer,
    get invalidPermissionAttempts() { return invalidPermissionAttempts; }, set invalidPermissionAttempts(value) { invalidPermissionAttempts = value; },
    inbox: [],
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
      return reply(id, mcpToolList(input.surface(), lifecycle));
    }
    if (method === "tools/call") {
      if (!params || typeof params !== "object" || typeof params.name !== "string" || (params.arguments !== undefined && (typeof params.arguments !== "object" || params.arguments === null || Array.isArray(params.arguments))))
        return failure(id, -32602, "Invalid params");
      const key = typeof id === "string" || typeof id === "number" ? id : undefined, abort = new AbortController();
      if (key !== undefined) inflight.set(key, abort);
      try { return reply(id, await hubToolCall(state, { params: { name: params.name, ...(params.arguments ? { arguments: params.arguments } : {}) } }, abort.signal)); }
      finally { if (key !== undefined) inflight.delete(key); }
    }
    return failure(id, -32601, "Method not found");
  };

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
