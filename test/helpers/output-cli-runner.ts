// #1830 S5k: the `run` that the output tests declared around a wrapper script that pins the clock. The marker lists and extra env differ per file and are passed in; root, bin and wrapper stay owned by the caller, and there is no timeout, as in the copies it replaces.
import { join } from "node:path";

const COMMON_MARKERS = ["AGENTHUB_PEER_ID", "AGENTHUB_CHANNEL", "CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "AGENTHUB_PROJECT_DIR", "AGENTHUB_STATE_DIR", "AGENTHUB_INSTANCE_ID", "AGENTHUB_LAUNCH_ID", "NO_COLOR", "COLUMNS"];

export function outputCliRunner(rig: { root: string; bin: string; wrapper: string; baseEnv?: Record<string, string>; extraMarkers?: string[] }) {
  return async (args: string[], env: Record<string, string> = {}) => {
    const childEnv: Record<string, string> = { ...process.env as Record<string, string>, HOME: rig.root, ...(rig.baseEnv ?? {}), AGENTHUB_HOME: join(rig.root, "home"), PATH: `${rig.bin}:${process.env.PATH}`, TERM: "xterm-256color", ...(rig.baseEnv?.OMNIROUTE_API_KEY ? { OMNIROUTE_API_KEY: rig.baseEnv.OMNIROUTE_API_KEY } : {}), ...env };
    for (const marker of [...COMMON_MARKERS, ...(rig.extraMarkers ?? [])]) if (!(marker in env)) delete childEnv[marker];
    const proc = Bun.spawn([process.execPath, rig.wrapper, ...args], { cwd: rig.root, env: childEnv, stdout: "pipe", stderr: "pipe" });
    const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    return { code, stdout, stderr };
  };
}
