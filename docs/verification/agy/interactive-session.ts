// Private host test helper. Uses the existing owned-process teardown, not PID-derived signals.
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { assertEnvironment } from "./runtime.ts";
assertEnvironment();
const { trackGroup, stopOwnedProcess, readProcessTable, descendantsOf } = await import(join(process.env.TASK801_WT!, "src/hub/child-process.ts"));
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const ESC = String.fromCharCode(27);
const ansi = new RegExp(ESC + "\\[[0-9;?<>]*[ -/]*[@-~]", "g");
const osc = new RegExp(ESC + "\\][^" + String.fromCharCode(7) + "]*" + String.fromCharCode(7), "g");
export const cleanTerminal = (text: string) => text.replace(ansi, "").replace(osc, "").replaceAll("\r", "\n");
export interface InteractiveBirth { pid: number; pgid: number; started: string; commandHash: string }
export class OwnedInteractive {
  private child: ChildProcess;
  private output = "";
  private controls = "";
  private listeners = new Set<() => void>();
  private closed = false;
  private exitCode: number | null = null;
  private failure: string | undefined;
  private stopWork: Promise<void> | undefined;
  private timer: ReturnType<typeof setTimeout>;
  readonly deadline: number;
  readonly births: InteractiveBirth[] = [];
  outputBytes = 0;
  stderrBytes = 0;
  nativePid: number | undefined;
  nativeExitCode: number | undefined;
  fallback = false;
  cleanupConfirmed = false;
  constructor(argv: readonly string[], cwd: string, env: NodeJS.ProcessEnv, totalMs = 80000) {
    this.deadline = performance.now() + totalMs;
    this.child = spawn(process.env.TASK801_BUN!, ["--no-install", join(process.env.TASK801_OUTPUT!, "interactive-bridge.ts"), ...argv], {
      cwd, env: { ...env, AGY_CLI_DISABLE_AUTO_UPDATE: "1" }, detached: true, stdio: ["pipe", "pipe", "pipe", "pipe"],
    });
    trackGroup(this.child);
    const interrupt = () => { this.failure = "interactive_cancelled"; this.notify(); void this.stop().catch(() => {}); };
    process.once("SIGTERM", interrupt); process.once("SIGINT", interrupt);
    this.child.once("close", () => { process.removeListener("SIGTERM", interrupt); process.removeListener("SIGINT", interrupt); });
    const notify = () => { for (const listener of [...this.listeners]) listener(); };
    this.child.stdout!.on("data", (bytes: Buffer) => {
      this.outputBytes += bytes.length;
      if (this.outputBytes > 400000) this.failure = "pty_output_bound";
      else this.output += bytes.toString();
      notify();
    });
    this.child.stderr!.on("data", (bytes: Buffer) => { this.stderrBytes += bytes.length; if (this.stderrBytes > 65536) this.failure = "bridge_error_bound"; notify(); });
    const streamFailure = () => { if (!this.closed && this.nativeExitCode === undefined) { this.failure = "interactive_stream_failed"; notify(); } };
    this.child.stdin!.on("error", streamFailure); this.child.stdout!.on("error", streamFailure); this.child.stderr!.on("error", streamFailure);
    const control = this.child.stdio[3] as Readable;
    control.on("error", streamFailure);
    control.on("data", (bytes: Buffer) => {
      this.controls += bytes.toString();
      if (this.controls.length > 4096) { this.failure = "bridge_control_bound"; notify(); return; }
      let end: number;
      while ((end = this.controls.indexOf("\n")) >= 0) {
        const line = this.controls.slice(0, end); this.controls = this.controls.slice(end + 1);
        try {
          const value = JSON.parse(line);
          if (value.type === "started" && Object.keys(value).sort().join() === "pid,type" && Number.isSafeInteger(value.pid) && value.pid > 1 && this.nativePid === undefined) this.nativePid = value.pid;
          else if (value.type === "native-exit" && Object.keys(value).sort().join() === "code,type" && Number.isSafeInteger(value.code) && this.nativeExitCode === undefined) this.nativeExitCode = value.code;
          else this.failure = "bridge_control_invalid";
        } catch { this.failure = "bridge_control_invalid"; }
      }
      notify();
    });
    this.child.once("error", () => { this.failure = "bridge_start_failed"; this.closed = true; notify(); });
    this.child.once("close", code => { this.closed = true; this.exitCode = code; notify(); });
    this.timer = setTimeout(() => { this.failure = "tui_total_bound"; notify(); void this.stop().catch(() => {}); }, totalMs);
  }
  notify(): void { for (const listener of [...this.listeners]) listener(); }
  checkpoint(): number { return this.output.length; }
  text(after = 0): string { return cleanTerminal(this.output.slice(after)); }
  write(keys: string): void {
    if (this.closed || this.nativeExitCode !== undefined || this.failure || performance.now() >= this.deadline) throw new Error("task801 interactive input is no longer admitted");
    this.child.stdin!.write(keys);
  }
  async wait(check: () => boolean, timeoutMs = this.deadline - performance.now(), allowClosed = false): Promise<void> {
    return new Promise((accept, reject) => {
      let done = false;
      const finish = (failure?: string) => { if (done) return; done = true; clearTimeout(timer); this.listeners.delete(inspect); failure ? reject(new Error(`task801 ${failure}`)) : accept(); };
      const inspect = () => {
        if (this.failure || performance.now() >= this.deadline) return finish(this.failure ?? "tui_total_bound");
        try { if (check()) return finish(); } catch { return finish("interactive_predicate_failed"); }
        if (this.closed && !allowClosed) finish("interactive_ended_before_barrier");
      };
      const timer = setTimeout(() => finish("setup_barrier_unobserved"), Math.max(1, Math.min(timeoutMs, this.deadline - performance.now())));
      this.listeners.add(inspect); inspect();
    });
  }
  async observeOwnership(): Promise<void> {
    const rows = await readProcessTable();
    if (!rows) throw new Error("task801 interactive ownership inventory unavailable");
    const own = rows.find(row => row.pid === this.child.pid);
    for (const row of [...(own ? [own] : []), ...(this.child.pid ? descendantsOf(rows, this.child.pid) : [])]) {
      if (!this.births.some(value => value.pid === row.pid && value.started === row.started && value.commandHash === hash(row.command))) this.births.push({ pid: row.pid, pgid: row.pgid, started: row.started, commandHash: hash(row.command) });
    }
  }
  async normalExit(): Promise<boolean> {
    const closeDeadline = performance.now() + 45000;
    await this.wait(() => this.nativeExitCode !== undefined, closeDeadline - performance.now());
    await this.wait(() => this.closed, closeDeadline - performance.now());
    return this.nativeExitCode === 0 && this.exitCode === 0 && !this.fallback;
  }
  stop(): Promise<void> {
    if (this.stopWork) return this.stopWork;
    this.fallback ||= !this.closed;
    this.stopWork = (async () => {
      await stopOwnedProcess(this.child, { group: true });
      const rows = await readProcessTable();
      if (!rows) throw new Error("task801 interactive final inventory unavailable");
      if (this.births.some(birth => rows.some(row => row.pid === birth.pid && row.pgid === birth.pgid && row.started === birth.started && hash(row.command) === birth.commandHash))) throw new Error("task801 tracked interactive process remains");
      this.cleanupConfirmed = true; clearTimeout(this.timer);
    })();
    return this.stopWork;
  }
}

/** Root-run positive helper control only; it is not native agy or compatibility evidence. */
export async function verifyInteractiveHelper(): Promise<Record<string, boolean | number>> {
  const source = "process.stdout.write('TASK801_INTERACTIVE_READY'); for await(const chunk of Bun.stdin.stream()){if(new TextDecoder().decode(chunk).includes('q')){process.stdout.write('TASK801_INTERACTIVE_CLOSED');process.exit(0);}}";
  const session = new OwnedInteractive([process.env.TASK801_BUN!, "-e", source], process.env.AGENTHUB_PROJECT_DIR!, process.env, 25000);
  try {
    await session.wait(() => session.nativePid !== undefined && session.text().includes("TASK801_INTERACTIVE_READY"));
    await session.observeOwnership(); session.write("q\r");
    const normal = await session.normalExit();
    return { ready: true, normalExit: normal, closedMarker: session.text().includes("TASK801_INTERACTIVE_CLOSED"), outputBytes: session.outputBytes };
  } finally { await session.stop(); }
}
