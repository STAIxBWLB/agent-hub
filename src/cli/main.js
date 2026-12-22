#!/usr/bin/env bun
// Keep this entrypoint plain JavaScript: Node must fail before loading TypeScript or bun:sqlite.
const version = /^(\d+)\.(\d+)\.(\d+)$/.exec(process.versions.bun ?? "");
if (!version || !(Number(version[1]) > 1 || (Number(version[1]) === 1 && Number(version[2]) >= 5))) {
  console.error("ahub: Bun >=1.5.0 is required. Install Bun: https://bun.sh");
  process.exit(1);
}

// An instructed child is confined to its inherited daemon IPC channel; a WebSocket cannot be substituted.
if (process.env.AGENTHUB_INSTRUCTED_IPC !== undefined) {
  const OriginalWebSocket = globalThis.WebSocket;
  globalThis.WebSocket = class extends OriginalWebSocket {
    constructor() { throw new Error("WebSocket unavailable in an instructed child"); }
  };
}

// #2336: the PreToolUse hook runs before every file edit. An install that compiled it (`ahub check-path --compile`) runs
// that program; without one, or inside the compiled program itself, the call goes on below.
if (process.argv.length === 4 && process.argv[2] === "check-path" && process.argv[3] === "--hook" && !import.meta.dir.startsWith("/$bunfs/")) {
  const code = (await import("./hook-program.ts")).runCompiledHook();
  if (code !== undefined) process.exit(code);
}

const compiled = import.meta.dir.startsWith("/$bunfs/");
if (compiled && process.argv.length === 3 && process.argv[2] === "__claude-instruction-hook") process.argv[2] = "instruction-hook";

// A standalone binary owns the relay and its fallback. The npm launcher still negotiates with Suite.
if (process.argv.length === 3 && process.argv[2] === "mcp-server" && compiled) {
  await import("../adapters/claude-relay.ts");
} else if (compiled && process.argv[2] === "__projection-exec") {
  await import("../hub/projection-exec.ts");
} else if (compiled && process.argv[2] === "__runtime-prune") {
  (await import("../hub/runtime-capture-prune.ts")).runRuntimePruneEntry(process.argv.slice(3));
} else if (compiled && process.argv[2] === "__smoke-pty") {
  await (await import("./smoke-pty-bridge.ts")).runPtyBridge(process.argv.slice(3));
} else if (compiled && process.argv.length === 3 && process.argv[2] === "__claude-profile-hook") {
  await (await import("./claude-profile-hook.ts")).runClaudeProfileEntry();
} else if (compiled && process.argv[2] === "__facts-hook" && process.argv.length <= 4) {
  await (await import("./facts-hook.ts")).runFactsHookEntry(process.argv[3]);
} else if (compiled && process.argv.length === 3 && process.argv[2] === "__statusline-tee") {
  await (await import("./statusline-tee.ts")).runStatusLineEntry();
} else if (compiled && process.argv.length === 3 && process.argv[2] === "__host-shell-supervisor") {
  await (await import("../hub/claude-shell-supervisor.ts")).runHostShellSupervisor();
} else if (compiled && process.argv[2] === "__host-shell") {
  await (await import("./claude-shell-wrapper.ts")).runHostShellClient(process.argv.slice(3));
} else if (process.argv[2] === "__complete") {
  // Shell completion asks on every Tab: answer from the help entries without loading the CLI (#603).
  const { completeWords } = await import("./completion.ts");
  console.log(completeWords(process.argv.slice(process.argv[3] === "--" ? 4 : 3)).join("\n"));
} else if (!lightEligible() || !await (await import("./light-dispatch.ts")).runLight(process.argv.slice(2), process.env)) await import("./main.ts");

// #1778 T7: the cheap half of the light gate, so nothing else is imported for a call that cannot be light. src/cli/light-dispatch.ts holds the same marker pattern and re-checks it.
function lightEligible() {
  const argv = process.argv.slice(2);
  if (argv.length !== 1 || !["version", "--version", "instruction-hook"].includes(argv[0])) return false;
  return !Object.keys(process.env).some(key => /^(?:AGENTHUB_(?:PEER_ID|PROJECT_DIR|INSTRUCTED|RECOVERY)|CLAUDECODE$|CLAUDE_CODE_SESSION_ID$|CODEX_THREAD_ID$)/.test(key));
}
