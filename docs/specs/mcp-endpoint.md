---
id: mcp-endpoint
type: module
title: Per-project MCP endpoint socket
status: draft
parent: agent-hub-architecture
paths:
  - src/hub/mcp-endpoint.ts
  - test/mcp-endpoint.test.ts
  - test/mcp-endpoint-daemon.test.ts
---

# Per-project MCP endpoint socket (#1780 T1)

The daemon listens on a Unix socket, `<hub home>/run/<projectId>/mcp.sock`, so a later task can serve MCP to agent sessions without a bridge process per session. T1 serves no MCP: after a valid hello every request gets JSON-RPC error -32601 "not served yet".

## Contract

- **Directories:** `run/` and `run/<projectId>/` are created 0700 and the socket is chmod 0600. A directory that is group or world accessible, or owned by another user, is refused with the path and the fix (`chmod 700 <dir>`). The hub then runs without the endpoint and logs why.
- **Claiming the path:** by `bind()` itself. On EADDRINUSE the socket is probed: a live hub is named and never replaced. A stale socket file is left for the person to delete, with its path, except for a daemon that holds its project's fixed control port (`exclusiveOwner`, true when `controlPort` is not 0): only one daemon per project can hold that port, so no second process recovers; recoverers inside one process take turns (`recovering` in `src/hub/mcp-endpoint.ts`), so a later one finds the earlier one's live socket and refuses. It replaces the file only when it is a socket of this user that the probe positively finds unserved (ECONNREFUSED or ENOENT; a timeout, EACCES or any other error reads as maybe alive and keeps the refusal, which names the probe result (no answer within 1 s, or the errno) and says to check the socket's permissions or which process listens; "another hub already serves" is kept for an actual connect) and kept the same device and inode across the two looks; anything else is refused untouched. A bind that fails after the stale file was removed reports its own error code, not the stale-file instruction. A daemon on an ephemeral port (a test, a host that did not claim its port) keeps the refusal. Ceiling: the lstat, answer probe and unlink are not one atomic step, so the guarantee is the port ownership, not the filesystem (#329).
- **Directories:** created with `mkdir` and `EEXIST` tolerated (two hubs of one home may race), then judged by `lstat`: plain directory, this user, mode 0700.
- **uid check:** `ps` runs asynchronously, so a slow `ps` never blocks the daemon's loop; the lines that arrive during it wait in the buffer and are handled in order; a client that has gone by the time the check settles gets no session.
- **Path length:** a socket path over 100 bytes is refused before anything is created (platform limit about 104).
- **Hello:** the first line is one JSON object `{v:1, mode:"channel"|"tools", peer, pid, ppid, cwd, home?, token}`. The token is the daemon's control token, compared in constant time. Any failure (bad JSON, version, field, token, other user, 5 s without a hello, over 8 KB before hello) closes the connection with no reply. No MCP byte is read before a valid hello.
- **Session record:** peer, mode, pid, ppid and an account label derived from `home` as bridge sessions do. The home path itself is never kept.

## Ceiling: peer uid

Node and Bun expose no peer credentials (`SO_PEERCRED`, `LOCAL_PEERCRED`). The uid check runs `ps` on the pid the hello claims and refuses another user's process. A same-user process can claim any pid, so the real boundary is the 0600 socket inside a 0700 directory plus the token. The `ps` check catches mistakes and a token leaked to another user, not a malicious same-user client. Upgrade path: a native peer-credential call when the runtime offers one.

## Shared core (T2a-1)

`src/hub/mcp-bridge-core.ts` builds the `initialize` options (capabilities and instructions) and the `tools/list` result from an explicit `McpSurface` (peer id, tools mode, channel, permission tool, delivery-only, roles, session roles, profile) and the lifecycle facts. The Claude channel bridge reads its environment and project files and passes them in; `test/mcp-bridge-core.test.ts` shows the core equals the bridge process's answer for six peer and mode combinations. The tool list reads only the tool surface (`McpToolSurface`: mode, channel, permission tool, delivery-only, profile), so a `tools/list` or a reconnect comparison never rereads roles or the role catalog; they are read on the initialize path only. The endpoint still answers -32601 until the serving task lands.
