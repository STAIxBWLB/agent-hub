// #1830 S5k: the spawn, timeout kill and output collection that CLI tests repeated around `src/cli/main.ts`. The caller keeps its own env and cwd (they differ per file), so env and temp-dir ownership stay in the test.
import { join } from "node:path";

const MAIN = join(import.meta.dir, "../../src/cli/main.ts");

export async function spawnMainCli(args: string[], options: { cwd: string; env: Record<string, string | undefined>; stdin?: "ignore"; stdout?: "pipe"; stderr?: "pipe" }, timeoutMs: number) {
  const child = Bun.spawn([process.execPath, MAIN, ...args], { ...options, stdin: options.stdin ?? "ignore", stdout: "pipe", stderr: "pipe" } as never);
  const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
  try {
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { code, stdout, stderr };
  } finally { clearTimeout(timer); await child.exited; }
}
