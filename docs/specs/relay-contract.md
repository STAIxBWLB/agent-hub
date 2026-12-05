# MCP relay contract

**Contract version:** 1

The relay bridges host stdio and the project Unix socket using UTF-8, newline-delimited JSON. This contract describes the bundled Bun relay. The endpoint applies its own admission and MCP rules as described in [Per-project MCP endpoint](mcp-endpoint.md).

## Launcher negotiation

The Claude plugin looks up `asuite` on its inherited PATH. It checks that executable with `mcp-shim ahub --contract`, a 500 ms limit, and stdio isolated from the MCP host. The command advertises version 1 by exiting successfully with only `1` on stdout. On a match, the launcher replaces itself with the same executable and arguments `mcp-shim ahub`, preserving stdio and the process identity. A missing executable, failed probe, version mismatch or exec error selects the bundled `server.js` with the usual Bun invocation. No shell interprets the probe output.

## Startup and hello

- Pin the resolved project before reading stdio. Read `status.json` in its state directory. A served endpoint requires `mcpServing: true` and an absolute `mcpSocket` ending in `run/<projectId>/mcp.sock`. The socket and its parent must belong to the current uid and have modes 0600 and 0700 respectively. Read the trimmed token from `control-token` in that state directory.
- Send a hello with `v: 1`, `relay: true`, `mode` (`channel` or `tools`), `peer`, `pid`, `ppid`, `cwd`, `home`, `token`, `projectId`, `instanceId`, `projectRoot`, `channelRequested`, `standby` and `reconnect`. The project ID and root stay pinned. The instance ID comes from the current descriptor. `home` is the absolute Claude configuration directory or the user's `.claude` directory. `channelRequested` reflects the inherited channel marker. `standby` and `reconnect` start false.
- Include `session` when a session label was resolved, including an empty origin label. Include `claudeSessionId` for a UUID-shaped native session ID and `launchId` for a nonempty launch ID of at most 128 characters. Send `permissionTool: true` only when requested in tools mode and `deliveryOnly: true` only when requested.
- Follow the hello immediately with an internal JSON-RPC `ping` using an `ahub-relay-` prefixed UUID. A matching successful response with a result establishes readiness and stays internal. If startup cannot resolve or reach a served endpoint, the probe is refused, or readiness takes over three seconds, start the legacy bridge with stdin untouched.

## Reconnect and refusal

- Once serving, keep ownership of stdio. Re-read the descriptor and token on reconnect, and refuse a descriptor for a different project ID or root. Retry after 1 second, doubling to a 30-second cap. Reset after a served connection. Code 4426 uses a five-minute retry, and code 4000 sets standby on subsequent hellos.
- Forward host `initialize` as received. A successful reply marks the host initialized and makes subsequent hellos say `reconnect: true`. Reconnect sends hello and internal ping, with no synthesized `initialize`. After readiness on a different instance ID, emit one `notifications/tools/list_changed` for an initialized host. A reconnect to the same instance emits no relay-generated notification.
- Never replay an outstanding request on a lost socket. Reply with JSON-RPC error -32000 using the terminal reason when available, or report that the outcome may be unknown. A new tool call arriving during an ordinary reconnect can wait up to 30 seconds for readiness. Send held calls in arrival order. Standby, terminal closes and wire mismatches do not hold new calls.
- An endpoint line with `id: null` and error code -32000 is a refusal. Consume it and close the connection. With no terminal code, it follows the startup fallback or post-start retry policy. After startup, codes 4401, 4403, 4404, 4405, 4409 and 4430 stop reconnecting and use the shared [connection-policy text](../../src/adapters/claude-connection-policy.ts). Unsent tool calls receive that text as tool content, with `isError: true` for a person detach. Unsent non-tool requests receive JSON-RPC error -32000. A silent close has no refusal text.

## Replay fixtures

Each line starts with its direction and a space. `host>` writes to relay stdin, `endpoint<` checks a relay-to-endpoint line, `endpoint>` writes a socket response, and `host<` checks relay stdout. `stderr<` checks the relay diagnostic stream. `control drop` closes the active socket, and `control replace` changes the advertised instance before closing it. The absent-endpoint fixture starts without a served socket and checks the legacy bridge's response.

Replay substitutes `{{PID}}`, `{{PPID}}`, `{{PROJECT}}`, `{{HOME}}`, `{{TOKEN}}` and `{{READY_ID}}` with fixture process and socket values. The readiness ID is captured once and reused through reconnect. All wire lines are checked byte for byte after substitution, excluding their framing newline. Only the terminal-close fixture asserts stderr, since the legacy bridge has its own startup diagnostics.

| Fixture | SHA-256 |
| --- | --- |
| [absent-endpoint.txt](../../test/fixtures/relay/absent-endpoint.txt) | `21cb62b606c2f36c25363c5d0032f9696e327c0a8798e308dbe755721bcc0f21` |
| [daemon-replacement.txt](../../test/fixtures/relay/daemon-replacement.txt) | `ec85347223fc95eb018e8f2febb7aabf8ea938774fd7e7a794d6f3570811e4ef` |
| [normal.txt](../../test/fixtures/relay/normal.txt) | `1f7968827e6bda4a228947adaaa21b6c2d0edae6472601701e132a90b2ff45a7` |
| [reconnect.txt](../../test/fixtures/relay/reconnect.txt) | `eb51cc287e1401e82d111db3993090c7ec4ee1b917340874eff06bdbaf8edb7e` |
| [refusal.txt](../../test/fixtures/relay/refusal.txt) | `87be356212bd7577e898749e3d78f94afd3834a14151ea740cd56252a5002a43` |
| [terminal-close.txt](../../test/fixtures/relay/terminal-close.txt) | `838d5ffda65478bc6d51ffb02610300b3378bbaa1af34f736ce6d3b90c4fc5e6` |
