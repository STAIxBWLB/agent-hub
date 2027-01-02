import { spawn } from "node:child_process";
import { stopOwnedProcess } from "./child-process.ts";

/** One bounded child that never blocks the daemon's event loop: what it printed, or undefined on any failure, the time bound or an abort. `anyExit`: a nonzero exit is an answer too. */
export function childOutput(argv: readonly string[], options: { cwd: string; env?: NodeJS.ProcessEnv; argv0?: string; anyExit?: boolean }, timeoutMs: number, signal?: AbortSignal): Promise<string | undefined> {
  return new Promise(done => {
    let text = "", settled = false;
    const finish = (value: string | undefined) => { if (!settled) { settled = true; clearTimeout(timer); signal?.removeEventListener("abort", stop); done(value); } };
    // detached: the child leads its own group, so a stop (the bound or the daemon's shutdown) reaps its helpers too, inside the shutdown deadline.
    const child = spawn(argv[0]!, argv.slice(1), { cwd: options.cwd, env: options.env, argv0: options.argv0, stdio: ["ignore", "pipe", "ignore"], detached: true });
    const stop = () => { void stopOwnedProcess(child, { group: true, termMs: 200, killMs: 500 }).catch(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } }).finally(() => finish(undefined)); };
    const timer = setTimeout(stop, timeoutMs);
    if (signal?.aborted) stop(); else signal?.addEventListener("abort", stop, { once: true });
    child.stdout.on("data", chunk => { if (text.length < 65_536) text += String(chunk); });
    child.on("error", () => finish(undefined));
    child.on("close", code => finish(code === 0 || code !== null && options.anyExit ? text : undefined));
  });
}
