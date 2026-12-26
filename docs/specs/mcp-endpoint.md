---
id: mcp-endpoint
type: module
title: Per-project MCP endpoint socket
status: draft
parent: agent-hub-architecture
paths:
  - src/hub/mcp-endpoint.ts
  - src/hub/mcp-endpoint-serve.ts
  - src/hub/mcp-channel-push.ts
  - src/hub/mcp-tool-call.ts
  - test/mcp-endpoint-closer.test.ts
  - test/mcp-endpoint-push.test.ts
  - test/mcp-endpoint-session.test.ts
  - test/mcp-endpoint.test.ts
  - test/mcp-endpoint-daemon.test.ts
  - test/mcp-endpoint-parent.test.ts
  - src/adapters/claude-relay.ts
  - src/adapters/claude-connection-policy.ts
  - test/claude-relay.test.ts
---

# Per-project MCP endpoint socket (#1780 T1)

The daemon listens on a Unix socket, `<hub home>/run/<projectId>/mcp.sock`, so a later task can serve MCP to agent sessions without a bridge process per session. T1 serves no MCP: after a valid hello every request gets JSON-RPC error -32601 "not served yet".

## Contract

- **Directories:** `run/` and `run/<projectId>/` are created 0700 and the socket is chmod 0600. A directory that is group or world accessible, or owned by another user, is refused with the path and the fix (`chmod 700 <dir>`). The hub then runs without the endpoint and logs why.
- **Claiming the path:** by `bind()` itself. On EADDRINUSE the socket is probed: a live hub is named and never replaced. A stale socket file is left for the person to delete, with its path, except for a daemon that holds its project's fixed control port (`exclusiveOwner`, true when `controlPort` is not 0): only one daemon per project can hold that port, so no second process recovers; recoverers inside one process take turns (`recovering` in `src/hub/mcp-endpoint.ts`), so a later one finds the earlier one's live socket and refuses. It replaces the file only when it is a socket of this user that the probe positively finds unserved (ECONNREFUSED or ENOENT; a timeout, EACCES or any other error reads as maybe alive and keeps the refusal, which names the probe result (no answer within 1 s, or the errno) and says to check the socket's permissions or which process listens; "another hub already serves" is kept for an actual connect) and kept the same device and inode across the two looks; anything else is refused untouched. A bind that fails after the stale file was removed reports its own error code, not the stale-file instruction. A daemon on an ephemeral port (a test, a host that did not claim its port) keeps the refusal. Ceiling: the lstat, answer probe and unlink are not one atomic step, so the guarantee is the port ownership, not the filesystem (#329).
- **Directories:** created with `mkdir` and `EEXIST` tolerated (two hubs of one home may race), then judged by `lstat`: plain directory, this user, mode 0700.
- **uid check:** `ps` runs asynchronously, so a slow `ps` never blocks the daemon's loop; the lines that arrive during it wait in the buffer and are handled in order; a client that has gone by the time the check settles gets no session.
- **Path length:** a socket path over 100 bytes is refused before anything is created (platform limit about 104).
- **Hello:** the first line is one JSON object `{v:1, mode:"channel"|"tools", peer, pid, ppid, cwd, home?, token}` plus the optional fields of T2a-2c (below); a key outside that set is refused. The token is the daemon's control token, compared in constant time. Any failure (bad JSON, version, field, token, other user, 5 s without a hello, over 8 KB before hello) closes the connection with no reply. No MCP byte is read before a valid hello.
- **Session record:** peer, mode, pid, ppid and an account label derived from `home` as bridge sessions do. The home path itself is never kept.

## Ceiling: peer uid

Node and Bun expose no peer credentials (`SO_PEERCRED`, `LOCAL_PEERCRED`). The uid check runs `ps` on the pid the hello claims and refuses another user's process. A same-user process can claim any pid, so the real boundary is the 0600 socket inside a 0700 directory plus the token. The `ps` check catches mistakes and a token leaked to another user, not a malicious same-user client. Upgrade path: a native peer-credential call when the runtime offers one.

## Shared core (T2a-1)

`src/hub/mcp-bridge-core.ts` builds the `initialize` options (capabilities and instructions) and the `tools/list` result from an explicit `McpSurface` (peer id, tools mode, channel, permission tool, delivery-only, roles, session roles, profile) and the lifecycle facts. The Claude channel bridge reads its environment and project files and passes them in; `test/mcp-bridge-core.test.ts` shows the core equals the bridge process's answer for six peer and mode combinations. The tool list reads only the tool surface (`McpToolSurface`: mode, channel, permission tool, delivery-only, profile), so a `tools/list` or a reconnect comparison never rereads roles or the role catalog; they are read on the initialize path only. The endpoint still answers -32601 until the serving task lands.

## Serving (T2a-2c)

With `startDaemon({ mcpServe: true })` (off by default; no production caller sets it until the relay and channel pushes land) a valid hello opens a served session.

- **Admission by reuse:** the daemon opens a `ControlClient` over a Sock-shaped link (`ControlClient.inProcess`, `openMcpSession` in `src/hub/daemon.ts`) and sends the hello a bridge would send through the control WebSocket's own `message` handler (`controlWebsocket`). Peer admission, launch proof, session identity, account label and attachment are the control code. The control WebSocket protocol is unchanged.
- **Hello, additive optional fields:** `session` (label, at most 64 characters), `claudeSessionId` (a Claude session uuid), `launchId` (1 to 128 characters), `projectRoot` (1 to 4096), `permissionTool` and `deliveryOnly` (booleans, tools mode only for the first). Each is validated as on the control path, under the same token and size limits; unknown fields are refused. Roles, profile and catalog roles are derived by the daemon from its own configuration, never from the hello.
- **Mode mapping:** `tools` (or a hello with `session`) is a control `tools` client. A `channel` hello without `session` is a control `peer` client. The daemon grants channel mode after the parent-evidence check (T3), and otherwise serves pull-only with `hub_inbox`. It never asks to stand by.
- **JSON-RPC 2.0, newline-delimited:** `initialize` and `tools/list` come from `src/hub/mcp-bridge-core.ts` (`tools/list` reads the lifecycle through the session's own control client); `tools/call` goes through `hubToolCall` (`src/hub/mcp-tool-call.ts`), so a refusal carries the bridge's text. `ping` answers `{}`, `notifications/cancelled` aborts the named call, any other method is -32601, a handler error keeps its code or becomes -32603. Calls run concurrently; the endpoint does not await a line.
- **Refusal:** when the control path refuses the hello (project or instance mismatch, off roster, reserved id), the session gets one JSON-RPC error line (`id: null`, code -32000, the hub's reason) and the connection ends. A malformed hello still closes with no reply.
- **AC7:** `home` maps to `claude:<label>` as for a bridge session (#1810) because the control hello does the mapping; an undeclared, missing or invalid home budgets as the kind's default account: `claude:default` once the kind has a declared account (#1941), the bare key otherwise (a project without `accounts`, or a kind without a declared account). The home path is passed only into that mapping and appears in no log, event, status reply or output.

## Channel pushes and the buffer (T2b)

- **Parent evidence (T3, AC3, #2593):** after the hello's uid check, the hub queries one PID per asynchronous `ps` call, in order from relay to reported parent to relay. Relay reads request only PID and PPID. Only the parent read requests a command. Each row must match its requested PID and both relay rows must name the reported parent. All reads share an 800 ms deadline within the relay's 3 s connection window. Each sequence has at most 400 ms across its three reads. A timeout, failed read or missing row allows one retry within the remaining budget. A late result cannot enable pushes. A mismatch stops the check immediately. The bridge's classifier runs once on the parent's command after both checks pass. Unknown evidence produces one log line with the cause class only. Commands and identifiers stay out of that line. Missing, mismatched or unproven evidence keeps the connection pull-only with the existing inbox and receipts. A tools-mode or session-join hello skips the check. The socket permission and token ceiling above still applies.
- **Push:** a `deliver` for a channel session becomes one `notifications/claude/channel` line on that session's connection and no other (each peer is attached to one link). `channelPush` (`src/hub/mcp-channel-push.ts`) is the bridge's own notification builder, shared by both. The receipt is `accepted` once the line was handed to the connection.
- **Failure:** a delivery with an id whose connection is gone is receipted `needs_review`; one without an id is framed into the peer's buffer, kept up to 200 entries per peer id in the daemon (`PushBuffers`), so a reconnect of the same peer finds it; a session-join (a hello with `session`) holds none of the peer's roles and gets a buffer of its own, never the peer's and `hub_inbox` drains it. A delivery that was never pushed stays queued in the bus and reaches the session that reconnects.
- **Pull-only session:** a push it cannot show is receipted `failed_safe` (then `needs_review` for an older hub) and its originals return to the queue, as in the bridge.

## T2 closer: footer and re-announcement

- **Footer:** `withPendingHint` (#221, #493, #1172) moved from the bridge into `src/hub/mcp-tool-call.ts`; the bridge and the endpoint both call it. A `tools/call` result carries the fresh `delivery_holds` counts and the held hint, and an inbox result keeps its own count and never repeats it.
- **Re-announcement (#490), within one daemon's life:** the daemon keeps, per peer id (`ListedTools`, daemon memory), the tool definitions the host was last given. A new session of the same peer that finds a different list (or cannot read the lifecycle after two retries) writes `notifications/tools/list_changed`; an identical list writes nothing, and a peer whose host never listed gets nothing. A session-join keeps its own record. This does not cover a daemon replacement: the record is lost with the daemon, so the host that kept a stale list across an upgrade (the bridge's #490 case, where `listedTools` lives in the surviving bridge process) is not told.
## Bundled relay (T4)

The bundled plugin entry resolves the same project and inherited session as the bridge. Its eager import graph includes only the Hub modules for project resolution. Explicit non-default managed instances may load the existing resolver on demand. The legacy bridge handles startup unless status advertises MCP serving and the same project answers the relay's hello and ping within the startup bound. The probe takes place before the relay consumes stdin.

- **Hello:** the relay supplies its existing peer and account hints, the pinned project identity and the instance id from the current status, and its pid and parent. The daemon applies its own parent check before granting pushes. A relay that lacks the inherited channel marker asks for pull-only attachment. Nonempty session labels and the empty origin label both follow control admission.
- **Reconnect:** the relay verifies that status still describes the pinned project, then connects to the current instance with the bridge's backoff. It sends an internal ping to establish readiness and hides that response from the host. The host's initialize is forwarded once. In-flight requests are returned as uncertain on disconnect and are never replayed. After daemon replacement a previously initialized host gets one tool-list change notification.
- **Standby and terminal closes:** the relay opts into the control path's retained standby and handles close codes with the bridge's text. The endpoint carries a terminal close as a JSON-RPC error with the closed control code, and the relay returns the matching message. An invalid token still closes silently.
- **Scope:** T4 ships the Bun relay and retains bridge fallback in the same bundle. The process-memory saving needs the native relay (agent-suite#5).
