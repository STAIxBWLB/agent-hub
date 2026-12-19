#!/usr/bin/env bun
// Keep this entrypoint plain JavaScript: Node must fail before loading TypeScript or bun:sqlite.
const version = /^(\d+)\.(\d+)\.(\d+)$/.exec(process.versions.bun ?? "");
if (!version || !(Number(version[1]) > 1 || (Number(version[1]) === 1 && (Number(version[2]) > 4 || (Number(version[2]) === 4 && Number(version[3]) >= 4))))) {
  console.error("ahub: Bun >=1.4.4 is required. Install Bun: https://bun.sh");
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

// Shell completion asks on every Tab: answer from the help entries without loading the CLI (#603).
if (process.argv[2] === "__complete") {
  const { completeWords } = await import("./completion.ts");
  console.log(completeWords(process.argv.slice(process.argv[3] === "--" ? 4 : 3)).join("\n"));
} else if (!lightEligible() || !await (await import("./light-dispatch.ts")).runLight(process.argv.slice(2), process.env)) await import("./main.ts");

// #1778 T7: the cheap half of the light gate, so nothing else is imported for a call that cannot be light. src/cli/light-dispatch.ts holds the same marker pattern and re-checks it.
function lightEligible() {
  const argv = process.argv.slice(2);
  if (argv.length !== 1 || !["version", "--version", "instruction-hook"].includes(argv[0])) return false;
  return !Object.keys(process.env).some(key => /^(?:AGENTHUB_(?:PEER_ID|PROJECT_DIR|INSTRUCTED|RECOVERY)|CLAUDECODE$|CLAUDE_CODE_SESSION_ID$|CODEX_THREAD_ID$)/.test(key));
}
