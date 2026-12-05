// #1830 S5c: byte-identical CLI and console rigs that test files used to repeat, one export per shape.
// A test imports its shape as `run` or `rig`; nothing here unifies the variants.
import { join } from "node:path";
import { runConsole, type ConsoleTerminal } from "../../src/cli/console.ts";

const CLI = join(import.meta.dir, "../../src/cli/main.ts");
function cliEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("AGENTHUB_") || ["CODEX_THREAD_ID", "CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_ENTRYPOINT", "KIMI_CODE", "QWEN_CODE", "QWEN_CODE_SESSION_ID"].includes(key)) delete env[key];
  return env;
}

async function spawnCli(cwd: string, env: NodeJS.ProcessEnv, argv: string[], timeoutMs?: number) {
  const child = Bun.spawn([process.execPath, ...argv], { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const timeout = timeoutMs === undefined ? undefined : setTimeout(() => child.kill("SIGKILL"), timeoutMs);
  try {
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { code, stdout, stderr };
  } finally { clearTimeout(timeout); }
}

export function runCliAsCodex10s(root: string, args: string[]) {
  const env = cliEnv();
  Object.assign(env, { AGENTHUB_PEER_ID: "codex", AGENTHUB_HOME: join(root, "home"), HOME: join(root, "home") });
  return spawnCli(root, env, [CLI, ...args], 10_000);
}

export function runCompanionCli(home: string, cwd: string, args: string[], preload?: string) {
  const env = cliEnv();
  env.AGENTHUB_HOME = home;
  const entry = preload ? ["--preload", preload, join(import.meta.dir, "../../src/cli/main.js")] : [CLI];
  return spawnCli(cwd, env, [...entry, ...args]);
}

export function consoleRigScripted(answer: (msg: any) => any) {
  let data = (_text: string) => {};
  const requests: any[] = [], output: string[] = [];
  const terminal: ConsoleTerminal = { columns: 120, rows: 30, isTTY: true, write: text => { output.push(text); }, raw: () => {}, onData: listener => { data = listener; return () => {}; },
    onResize: () => () => {}, onSignal: () => () => {}, onError: () => () => {} };
  const client = { onPush: (_m: any) => {}, onClose: (_c: number, _r: string) => {}, send: () => {}, close: () => {},
    request: async (msg: any) => { requests.push(msg); return answer(msg); } };
  const running = runConsole({ client: client as any, cwd: "/tmp", stateDir: "/tmp", terminal, panels: true });
  return { requests, output, input: (text: string) => data(text), running };
}
