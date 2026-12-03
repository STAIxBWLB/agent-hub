import { hubToolCall, text, QUEUED_COUNTED, HELD_HINT_INCLUDED, type McpToolCallState } from "../hub/mcp-tool-call.ts";
import { realPath } from "../hub/project.ts";
import { readChannelInstanceConfig } from "./declaration-data.ts";
import { effectiveInstanceRoles } from "../hub/instances.ts";
import { activeLifecycle } from "../hub/lifecycle-schema.ts";
import { mcpServerOptions, mcpToolList, type McpSurface, type McpToolSurface } from "../hub/mcp-bridge-core.ts";
import { profileName, projectProfile, resolveProfile, mergeProfileOverrides, type ProjectProfile } from "../hub/profiles.ts";
import { catalogAssignments, loadRoleCatalog, selectedRoles } from "../hub/roles.ts";
// Claude Code channel plugin server (MCP over stdio). Bundled to plugins/agent-hub/server.js.
// Inbound: hub `deliver` -> notifications/claude/channel. Outbound: the hub_send tool.
// Claude channels are a research preview; everything Claude-specific stays in this file.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { homedir } from "node:os";
import { ControlClient } from "../hub/control-client.ts";
import { channelProject } from "../hub/channel-project.ts";
import { VERSION } from "../version.ts";
import { DEFAULT_ROLES } from "../hub/hub-tools.ts";
import { frame, replyParent, sanitize, type Envelope } from "../hub/envelope.ts";
import { renderHeldHint } from "../hub/delivery-hints.ts";
import { currentClaudeChannelEvidence } from "./claude-channel-evidence.ts";

// A native session is pinned at launch. Unlike a new CLI invocation after `cd`,
// its MCP server must not silently move to another hub (including while offline).
// ControlClient verifies the manifest identity on every connection.
//
// agent-hub#1036: which project this plugin joins is decided by `channelProject`, the same decision the CLI makes at startup. An inherited AGENTHUB_STATE_DIR is used as the peer only when the
// root recorded in it equals the resolved root of this process's cwd, or (a declared extra instance) when its managed worktree is this cwd. A session started in `<repo>/.worktrees/<name>`
// uses its own project. A session with no project of its own that inherited another project's state joins THAT hub as a distinct session (`<peer>~<id>`, minted by the hub): it can send and
// read, holds none of the peer's roles, and never replaces the attached session. Nothing is refused. Limit: this makes sessions distinguishable, it does not authenticate them.
const own = channelProject(process.cwd(), process.env, root => {
  const read = (name: string) => { try { return JSON.parse(readFileSync(join(root, ".agenthub", name), "utf8")).roles ?? {}; } catch { return {}; } };
  return { ...DEFAULT_ROLES, ...read("config.json"), ...read("config.local.json") };
});
/** Set when this process joins as a distinct session. The hub's answer names the minted id; until then the session is only "a session". */
const sessionJoin = own?.session;
/** A hub that predates `session_identity` would ignore the request and bind the real peer id, which is the takeover this exists to prevent: such a session does not connect, and says why. */
const NO_SESSION_SUPPORT = "this process has no project of its own and the hub it inherited predates session identities, so it would be taken for the peer it names; restart the hub (ahub restart) or start this session from its own project";
const NO_PROJECT = "agent-hub has no hub to join: this process has no project of its own and inherited no state directory. Start it from a project that runs agent-hub.";
if (process.env.AGENTHUB_STATE_DIR && own && !own.inherited && !own.session) console.error(`[agent-hub] ignoring an inherited AGENTHUB_STATE_DIR: it records another project, not ${own.root}. Using this project's own hub.`);
const stateDir = own?.stateDir ?? "";
const projectRoot = own?.root ?? "";
/** tools mode: the same server, run by Kimi (ACP mcpServers), Codex (mcp_servers override) or Jcode. Their messages arrive through their own adapters, so no channel here. Not the "tools-only" Claude below. */
const toolsMode = process.env.AGENTHUB_MODE === "tools";
const permissionTool = toolsMode && process.env.AGENTHUB_PERMISSION_TOOL === "1";
let invalidPermissionAttempts = 0;
/**
 * #368: a tools-mode server acts as exactly the peer whose owned launch started it, and the project's Jcode MCP entry names none, so the
 * id comes from the owned process env alone. With none (a person's own `jcode` run in this project outside the hub) it connects as nobody,
 * refuses every tool with a reason, and never defaults to "jcode" or any other id. Only a plain Claude session defaults to "claude".
 */
const unidentified = toolsMode && !process.env.AGENTHUB_PEER_ID;
const peerId = process.env.AGENTHUB_PEER_ID ?? (toolsMode ? "" : "claude");
const UNIDENTIFIED = "agent-hub tools refused: this process was not started by the hub (no AGENTHUB_PEER_ID), so it has no peer identity. Start the agent with ahub jcode (or the hub's own start) to use hub tools.";
// Exposure hint only; the daemon verifies the actual adapter before any retry mutation.
const deliveryOnly = process.env.AGENTHUB_DELIVERY_ONLY === "true";
/**
 * Channel evidence (issue #1171): the marker alone is inherited by background and nested Claude processes. The direct
 * parent argv must also prove the native development-channel launch. Without that proof Claude may drop notifications,
 * so the session attaches
 * "tools-only" (as status calls it; unrelated to toolsMode): no channel capability, its messages wait at the hub for
 * hub_inbox, and it never reports a delivery `accepted`.
 */
/** #1810: the configuration home this session runs under. The daemon maps it to a declared account label and keeps no path. */
const claudeHome = process.env.CLAUDE_CONFIG_DIR && isAbsolute(process.env.CLAUDE_CONFIG_DIR) ? process.env.CLAUDE_CONFIG_DIR : join(homedir(), ".claude");
const channelEvidence = !toolsMode ? currentClaudeChannelEvidence() : "unknown";
const channel = !toolsMode && channelEvidence === "development-channel-launch";

function roles(): Record<string, string[]> {
  // The machine's own file overrides the shared one, as in loadConfig (issue #17).
  const read = (name: string) => {
    try {
      return JSON.parse(readFileSync(join(projectRoot, ".agenthub", name), "utf8")).roles ?? {};
    } catch {
      return {};
    }
  };
  const configured = { ...DEFAULT_ROLES, ...read("config.json"), ...read("config.local.json") };
  try {
    const { instances: declarations, catalog } = readChannelInstanceConfig(projectRoot);
    for (const id of Object.keys(declarations ?? {})) configured[id] = effectiveInstanceRoles(id, declarations, configured, catalog);
  } catch { /* Invalid declarations authorize no extra role; the daemon remains the write authority. */ }
  return configured;
}
function sessionProfile(): ProjectProfile {
  let raw: unknown, overrides: unknown;
  try {
    for (const name of ["config.json", "config.local.json"]) {
      let data: any;
      try { data = JSON.parse(readFileSync(join(projectRoot, ".agenthub", name), "utf8")); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
      if (data.profile !== undefined) raw = data.profile;
      resolveProfile(raw, data.profile_overrides);
      overrides = mergeProfileOverrides(overrides, data.profile_overrides);
    }
    return resolveProfile(raw, overrides);
  } catch {
    console.error("[agent-hub] invalid project profile overrides; retaining shipped guidance");
    try { return projectProfile(profileName(raw)); } catch { return projectProfile("dev"); }
  }
}

const profile = sessionProfile();
function sessionRoles(): import("../hub/roles.ts").CatalogRole[] {
  try {
    const read = (name: string) => { let raw: unknown; try { raw = JSON.parse(readFileSync(join(projectRoot, ".agenthub", name), "utf8")).catalog_roles; } catch { return {}; } return catalogAssignments(raw); };
    const assignments = catalogAssignments({ ...profile.catalog_roles, ...read("config.json"), ...read("config.local.json") });
    const catalog = loadRoleCatalog(projectRoot);
    for (const error of catalog.errors) console.error(`[agent-hub] catalog role ${error.id}: ${error.reason}`);
    return selectedRoles(peerId, roles(), assignments, catalog);
  } catch { console.error("[agent-hub] catalog role assignment refused: invalid id, shape or flow base"); return []; }
}
const MAX_RECONNECT_DELAY_MS = 30_000;
const WIRE_MISMATCH_RETRY_MS = 5 * 60_000;
const WIRE_MISMATCH_CLOSE = 4426;
/** Close codes a retry cannot fix: bad token, wrong project, reserved or taken id. */
const TERMINAL_CLOSES: Record<number, string> = {
  4401: "the hub refused the control token",
  4404: "the hub belongs to a different project or instance; restart this session from the intended project",
  4403: `the hub refused "${peerId}": the id is reserved or malformed, or this process is not an owned launch of that peer (start it with ahub jcode)`,
  4405: "detached by the person",
  4409: `the peer id "${peerId}" is taken by a hub-managed adapter`,
  4430: "this Claude launch ended; start a new session with ahub claude, or use a plain session with hub_inbox",
};
/** Another session attached under this peer id. Unlike the other closes this one ends on its own, so the
 *  session stands by and takes the peer back once the hub reports it offline (issue #30). */
const HELD_CLOSE = 4000;
const HELD = `another session is attached to the hub as "${peerId}"; this one is standing by and takes the peer back when that session leaves`;
const INBOX_CAP = 200;

/**
 * Whether a live session holds this peer id, per the daemon's own status file. The hub gives the id to
 * whoever said hello last, so reconnecting blind would evict the session that just took it and the two
 * would trade the peer forever. This file is advisory: a standby hello also checks live ownership at the daemon.
 */
/** Whether the hub this process would join as a session knows `session_identity`, from the daemon's own status file. Unknown reads as unsupported. */
function sessionSupported(): boolean {
  try { return (JSON.parse(readFileSync(join(stateDir, "status.json"), "utf8")).features ?? []).includes("session_identity"); } catch { return false; }
}
function peerHeld(): boolean {
  try {
    const status = JSON.parse(readFileSync(join(stateDir, "status.json"), "utf8")) as { peers?: Record<string, { state?: string; claiming?: boolean; toolsOnly?: string }> };
    const peer = status.peers?.[peerId];
    // A session with pushes takes the peer from one without them (issue #205); the hub never lets the reverse happen.
    if (channel && peer?.toolsOnly && !peer.claiming) return false;
    // `claiming`: a hello that has not finished its preface. It reads as offline but a session is arriving.
    return !!peer && (peer.state !== "offline" || peer.claiming === true);
  } catch {
    return false;
  }
}

/** Everything the shared core needs from this process (#1780 T2a-1). Roles and profile are read when called, as the blocks it replaced did. */
const toolSurface = (): McpToolSurface => ({ toolsMode, channel, permissionTool, deliveryOnly, profile });
const surface = (): McpSurface => ({ peerId, toolsMode, channel, permissionTool, deliveryOnly, roles: roles(), sessionRoles: toolsMode ? [] : sessionRoles(), profile });

const log = (line: string) => console.error(`[agent-hub] ${line}`);

const server = new Server({ name: "agent-hub", version: VERSION }, mcpServerOptions(surface()));

const inbox: string[] = []; // pushes that failed; drained by hub_inbox
let hub: ControlClient | undefined;
let detached: string | undefined; // why this server stopped reconnecting; tool calls report it
const offline = () => detached === "detached by the person"
  ? `detached by the person; this session no longer acts as ${peerId}. Stop here and tell the person. If they want this session back, start a fresh ahub claude.`
  : detached ?? "hub is not running for this project (start it with: ahub up).";
const offlineToolResult = (suffix = "") => {
  const result = text(`${offline()}${suffix}`);
  return detached === "detached by the person" ? { ...result, isError: true } : result;
};
/**
 * The hub's advisory `queued` nudge (issue #398): important work waiting in this pull-only session's queue.
 * Surfaced on the next tool result; the pull itself still happens only through hub_inbox.
 */
let pendingQueued: { queued: number; important: number } | undefined;
/** Fresh own-peer counts accompany all tool modes; only old plain sessions use advisory queued nudges. */
async function withPendingHint<T>(result: T, recommendInbox = true): Promise<T> {
  if (hub?.standby) return result;
  const r = result as { content?: { type: string; text?: string }[] };
  const appendQueued = (hint: string) => {
    // Preserve the inbox's existing first-block refusal/readback contract; counts remain separate advisory text.
    if (!recommendInbox) { r.content?.push({ type: "text", text: hint }); return; }
    const last = r.content?.[r.content.length - 1];
    if (last?.type === "text" && typeof last.text === "string") last.text += `\n\n${hint}`;
    else r.content?.push({ type: "text", text: hint });
  };
  if (hub && r.content) {
    let freshCounts = false;
    let hint = "";
    try {
      const response = await hub.request({ t: "delivery_holds" }, 1000);
      // A hold that refuses pulls (#221): hub_inbox would only be refused again, so the counts stay and the advice goes.
      hint = response?.ok ? renderHeldHint(response.held, Date.now(), !deliveryOnly) : "";
      if (response?.ok && Number.isSafeInteger(response.queued) && response.queued >= 0
        && Number.isSafeInteger(response.important) && response.important >= 0 && response.important <= response.queued) {
        freshCounts = true;
        pendingQueued = undefined; // A current zero must never resurrect an earlier queued nudge.
        if (response.important > 0) {
          const next = !recommendInbox || hint ? "" : toolsMode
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
    if (!freshCounts && !hint && recommendInbox && !channel && !toolsMode && pendingQueued && pendingQueued.important > 0) {
      appendQueued(`(${pendingQueued.important} important hub message(s) waiting: call hub_inbox before starting long local work)`);
    }
  }
  return result;
}

/** One delivery = one notification, because every notification can cost Claude a turn. */
async function push(envs: Envelope[], deliveryId?: string, generation?: string): Promise<void> {
  const parent = replyParent(envs); // reply_to on this id keeps the hop count honest
  const single = envs.length === 1;
  const channelBody = (body: string) => { const safe = sanitize(body); return safe.startsWith("/") ? `\\${safe}` : safe; };
  const content = single ? channelBody(parent.body) : envs.map((e) => `--- from ${e.from} (id ${e.id}, kind ${e.kind}) ---\n${channelBody(e.body)}`).join("\n\n");
  const meta = {
    source: single ? parent.from : "hub-digest",
    ...(single ? {} : { sources: [...new Set(envs.map((e) => e.from))].join(",") }),
    message_id: parent.id,
    ...(deliveryId && generation ? { delivery_id: deliveryId, delivery_generation: generation } : {}),
    kind: parent.kind,
    priority: envs.some((e) => e.priority === "important") ? "important" : "status",
    ts: new Date(parent.ts).toISOString(),
  };
  try {
    await server.notification({ method: "notifications/claude/channel", params: { content, meta } });
    if (deliveryId && hub) {
      try {
        const receipt = await hub.request({ t: "delivery_receipt", deliveryId, generation, state: "accepted" });
        if (!receipt.ok) log(`delivery receipt rejected by hub: ${receipt.error}`);
      } catch (e) {
        log(`channel delivery accepted but receipt could not be sent: ${(e as Error).message}`);
      }
    }
  } catch (e) {
    log(`channel push failed${deliveryId ? ", delivery requires review" : ", queued for hub_inbox"}: ${(e as Error).message}`);
    if (deliveryId) {
      if (hub) {
        const receipt = await hub.request({ t: "delivery_receipt", deliveryId, generation, state: "needs_review", reason: (e as Error).message });
        if (!receipt.ok) log(`delivery receipt rejected by hub: ${receipt.error}`);
      } else {
        log(`channel push failed while hub was unavailable; delivery ${deliveryId} remains unresolved`);
      }
    } else {
      for (const env of envs) inbox.push(frame(env)); // same sanitized header as everywhere else
      while (inbox.length > INBOX_CAP) inbox.shift();
    }
  }
}

async function connectLoop(): Promise<void> {
  let standingBy = false;
  for (let attempt = 0; ; attempt++) {
    // Standing by after a take-over: wait for the slot rather than evicting whoever holds it now.
    if (standingBy && peerHeld()) {
      await new Promise((r) => setTimeout(r, Math.min(1000 * 2 ** Math.max(attempt, 0), MAX_RECONNECT_DELAY_MS)));
      continue;
    }
    let code: number | undefined;
    let closeReason: string | undefined;
    try {
      let executionCwd: string | undefined;
      if (!toolsMode) {
        try { executionCwd = realPath(process.cwd()); }
        catch { /* A removed native cwd revokes root evidence, never the messaging connection. */ }
      }
      const client = await ControlClient.connect(stateDir, { role: toolsMode || sessionJoin ? "tools" : "peer", peer: peerId, ...(toolsMode || sessionJoin ? {} : { channel, channelEvidence }),
        ...(!toolsMode && !sessionJoin ? { retainStandby: true, clientPid: process.pid, home: claudeHome } : {}),
        ...(sessionJoin ? { session: sessionJoin.label } : {}),
        ...(process.env.CLAUDE_CODE_SESSION_ID ? { claudeSessionId: process.env.CLAUDE_CODE_SESSION_ID } : {}),
        ...(process.env.AGENTHUB_LAUNCH_ID ? { launchId: process.env.AGENTHUB_LAUNCH_ID } : {}),
        ...(executionCwd !== undefined ? { cwd: executionCwd } : {}),
        ...(!toolsMode && standingBy ? { standby: true } : {}),
        ...(process.env.AGENTHUB_PROJECT_DIR ? { projectRoot } : {}) });
      client.onPush = (msg) => {
        if (msg.t === "peer_attached") {
          standingBy = false;
          detached = undefined;
          log(`connected to hub as "${peerId}"`);
          return;
        }
        if (msg.t === "queued") {
          // Advisory counts for a pull-only session (issue #398); surfaced by withPendingHint on the next tool result.
          if (!channel && !toolsMode && Number.isSafeInteger(msg.important) && Number.isSafeInteger(msg.queued) && msg.important >= 0 && msg.queued >= msg.important) pendingQueued = { queued: msg.queued, important: msg.important };
          return;
        }
        if (msg.t !== "deliver") return;
        if (channel) return void push(msg.envs ?? [msg.env], msg.deliveryId, msg.generation);
        // A push this session cannot show has not reached the model: safely return its originals for pull.
        if (!msg.deliveryId) return log("hub push without a delivery id dropped: this session cannot show channel pushes");
        const receipt = { t: "delivery_receipt", deliveryId: msg.deliveryId, generation: msg.generation, reason: "this session cannot show channel pushes" };
        void client.request({ ...receipt, state: "failed_safe" }).then(async result => {
          if (result.ok) return;
          // An older hub cannot accept failed_safe: preserve its prior uncertainty contract rather than strand dispatching.
          const fallback = await client.request({ ...receipt, state: "needs_review" });
          if (!fallback.ok) log(`delivery receipt for ${msg.deliveryId} remains unconfirmed by hub`);
        }).catch(() => log(`delivery receipt for ${msg.deliveryId} remains unconfirmed by hub`));
      };
      hub = client;
      attempt = -1;
      standingBy = client.standby;
      detached = client.standby ? `${HELD}; a person can hand it over with ahub peer takeover ${peerId}` : undefined;
      log(sessionJoin ? `connected to hub as the distinct session "${client.sessionId ?? "?"}", not as "${peerId}": it can send and read, and holds none of ${peerId}'s roles`
        : client.standby ? `standing by: ${detached}` : `connected to hub as "${peerId}"`);
      // The tool list depends on the connected hub (its lifecycle): when it differs from what the host last listed,
      // ask the host to list it again (#490).
      if (listedTools !== undefined) void reannounce(client).catch(() => {});
      code = await new Promise<number>((r) => { client.onClose = (value, reason) => { closeReason = reason; r(value); }; });
      hub = undefined;
      log("hub connection lost");
    } catch (e) {
      code = (e as { code?: number }).code;
      closeReason = (e as Error).message;
      if (attempt === 0) log((e as Error).message);
    }
    if (code === WIRE_MISMATCH_CLOSE) {
      const reason = "wire version mismatch with the running hub; this session retries every 5 minutes. Check the project hub with ahub status. If the hub upgrade does not restore compatibility, run ahub setup and restart this session.";
      if (detached !== reason) log(reason);
      detached = reason;
      await Bun.sleep(WIRE_MISMATCH_RETRY_MS);
      continue;
    }
    // Retrying these only hammers a hub that will refuse again.
    if (code !== undefined && TERMINAL_CLOSES[code]) {
      detached = TERMINAL_CLOSES[code];
      return log(`stopped reconnecting: ${detached}`);
    }
    if (code === HELD_CLOSE) {
      const reason = closeReason?.includes("off roster") ? `${peerId} is off roster; a person can add it with ahub roster add ${peerId}` : HELD;
      if (!standingBy || detached !== reason) log(`standing by: ${reason}`);
      standingBy = true;
      detached = reason;
    }
    await new Promise((r) => setTimeout(r, Math.min(1000 * 2 ** Math.max(attempt, 0), MAX_RECONNECT_DELAY_MS)));
  }
}

/** The tool definitions the host was last given; a reconnect that changes any of them asks the host to list again (#490).
 * Whole definitions, not names: a lifecycle change alters schemas (stage enums, required fields) under the same names. */
let listedTools: string | undefined;
const toolKey = (list: { tools: unknown[] }) => JSON.stringify(list.tools);

/** After a reconnect, re-announce the tools when they differ from what the host listed. The status probe can time out
 * right after a restart; retry it, and when it stays unavailable announce anyway: a needless re-list costs less than a
 * session that keeps a short list until the next disconnect (#490). */
async function reannounce(client: ControlClient) {
  for (let tries = 0; ; tries++) {
    if (hub !== client) return;
    const lifecycle = await activeLifecycle(stateDir, peerId, projectRoot, client);
    if (lifecycle === undefined && tries < 2) { await new Promise(r => setTimeout(r, 1000)); continue; }
    if (lifecycle === undefined || toolKey(toolListFor(lifecycle)) !== listedTools) await server.sendToolListChanged();
    return;
  }
}

async function buildToolList() { return toolListFor(await activeLifecycle(stateDir, peerId, projectRoot, hub)); }

function toolListFor(lifecycle: Awaited<ReturnType<typeof activeLifecycle>>) { return mcpToolList(toolSurface(), lifecycle); }

server.setRequestHandler(ListToolsRequestSchema, async () => {
  const list = await buildToolList();
  listedTools = toolKey(list);
  return list;
});

const toolCallState: McpToolCallState = {
  get hub() { return hub; }, get detached() { return detached; }, offline, offlineToolResult, unidentified, own: !!own, sessionJoin: !!sessionJoin, sessionSupported, permissionTool, toolsMode, channel, deliveryOnly, peerId, inbox,
  get invalidPermissionAttempts() { return invalidPermissionAttempts; }, set invalidPermissionAttempts(value) { invalidPermissionAttempts = value; },
  get pendingQueued() { return pendingQueued; }, set pendingQueued(value) { pendingQueued = value; },
  HELD, NO_PROJECT, NO_SESSION_SUPPORT, UNIDENTIFIED,
};
async function callTool(req: { params: { name: string; arguments?: Record<string, unknown> } }, signal?: AbortSignal) { return hubToolCall(toolCallState, req, signal); }

// Inbox results still show fresh counts, without telling a held or refused reader to retry in a loop.
server.setRequestHandler(CallToolRequestSchema, async (req, extra) => withPendingHint(await callTool(req, extra.signal), req.params.name !== "hub_inbox" && req.params.name !== "hub_source_read"));

await server.connect(new StdioServerTransport());
// The host (Claude Code, Codex, Kimi) talks over stdin; once it is gone nothing can use this server, and a leftover would keep reconnecting.
process.stdin.on("end", () => process.exit(0));
process.stdin.on("close", () => process.exit(0));
if (unidentified) log(UNIDENTIFIED); else if (!own) log(NO_PROJECT); else if (sessionJoin && !sessionSupported()) log(NO_SESSION_SUPPORT); else void connectLoop();
