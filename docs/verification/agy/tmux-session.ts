// Private, unexecuted task801 adapter. Every tmux request names only this fresh owned socket.
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, watch } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { assertEnvironment } from "./runtime.ts";
assertEnvironment();
const { trackGroup, stopOwnedProcess, readProcessTable, descendantsOf } = await import(join(process.env.TASK801_WT!, "src/hub/child-process.ts"));
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
export interface InteractiveBirth { pid: number; pgid: number; started: string; commandHash: string }
export class OwnedInteractive {
  readonly deadline: number;
  readonly births: InteractiveBirth[] = [];
  outputBytes = 0;
  stderrBytes = 0;
  nativePid: number | undefined;
  nativeExitCode: number | undefined;
  fallback = false;
  cleanupConfirmed = false;
  private readonly socket: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly cwd: string;
  private readonly binary = process.env.TASK801_TMUX ?? "/opt/homebrew/bin/tmux";
  private readonly server: ChildProcess;
  private readonly clients = new Set<ChildProcess>();
  private readonly listeners = new Set<() => void>();
  private readonly timer: ReturnType<typeof setTimeout>;
  private readonly interrupt = () => { this.fail("interactive_cancelled"); void this.stop().catch(() => {}); };
  private readonly ready: Promise<void>;
  private screen = "";
  private revision = 0;
  private failure: string | undefined;
  private stopping = false;
  private stopped: Promise<void> | undefined;
  private refreshing: Promise<void> | undefined;
  private dirty = false;
  private input: Promise<void> = Promise.resolve();
  private paneKnown = false;
  private paneDead = false;
  constructor(argv: readonly string[], cwd: string, env: NodeJS.ProcessEnv, totalMs = 80000) {
    const root = process.env.TASK801_ROOT!;
    const rel = relative(root, cwd);
    if (!argv.length || argv.some(value => typeof value !== "string" || value.includes(String.fromCharCode(0))) || !isAbsolute(cwd) || rel === ".." || rel.startsWith("../") || isAbsolute(rel) || !Number.isSafeInteger(totalMs) || totalMs <= 0 || totalMs > 80000) throw Error("task801 tmux_arguments_refused");
    this.socket = join(root, "t.sock"); this.cwd = cwd;
    if (Buffer.byteLength(this.socket) >= 103 || existsSync(this.socket)) throw Error("task801 tmux_socket_not_fresh");
    this.env = {};
    for (const key of ["PATH", "HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "TMPDIR", "AGENTHUB_HOME", "AMEM_HOME", "AGENTHUB_PROJECT_DIR", "AGENTHUB_STATE_DIR", "AGENTHUB_PEER_ID", "LANG", "LC_ALL", "TZ", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "GIT_OPTIONAL_LOCKS", "GEMINI_API_KEY", "GOOGLE_GEMINI_BASE_URL"]) if (env[key] !== undefined) this.env[key] = env[key];
    for (const key of Object.keys(env)) if (key.startsWith("TASK801_")) this.env[key] = env[key];
    Object.assign(this.env, { TERM: "xterm-256color", TMUX_TMPDIR: root, AGY_CLI_DISABLE_AUTO_UPDATE: "1" });
    if (this.env.GEMINI_API_KEY && this.env.GEMINI_API_KEY !== "fixture-key") throw Error("task801 fixture_credentials_required");
    if (this.env.GOOGLE_GEMINI_BASE_URL && !/^http:\/\/127\.0\.0\.1:[0-9]+$/.test(this.env.GOOGLE_GEMINI_BASE_URL)) throw Error("task801 fixture_provider_required");
    this.deadline = performance.now() + totalMs;
    // -D keeps this server in the owned foreground process group, with exit-empty disabled.
    this.server = this.launch(["-D", "-S", this.socket, "-f", "/dev/null"], false);
    this.server.stdout!.on("data", (chunk: Buffer) => { this.outputBytes += chunk.length; if (this.outputBytes > 400000) this.fail("pty_output_bound"); });
    this.server.once("close", () => { if (!this.stopping) this.fail("tmux_server_ended"); });
    process.once("SIGTERM", this.interrupt); process.once("SIGINT", this.interrupt);
    this.timer = setTimeout(() => { this.fail("tui_total_bound"); void this.stop().catch(() => {}); }, totalMs);
    this.ready = this.initialize(argv);
    void this.ready.catch(() => { this.fail("tmux_setup_failed"); });
  }
  private fail(code: string): void { this.failure ??= code; this.notify(); }
  notify(): void { for (const listener of [...this.listeners]) listener(); }
  checkpoint(): number { return this.revision; }
  text(after = 0): string { return this.revision > after ? this.screen : ""; }
  private launch(args: string[], client = true): ChildProcess {
    const child = spawn(this.binary, args, { cwd: this.cwd, env: this.env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    trackGroup(child); if (client) this.clients.add(child);
    child.stdin!.on("error", () => { if (!this.stopping) this.fail("tmux_input_failed"); });
    child.stderr!.on("data", (bytes: Buffer) => { this.stderrBytes += bytes.length; if (this.stderrBytes > 65536) this.fail("tmux_error_bound"); });
    child.once("error", () => { if (!this.stopping) this.fail("tmux_start_failed"); });
    // Kept in the owned set until joined cleanup, including already exited clients.
    return child;
  }
  private async command(args: string[], cap = 65536): Promise<string> {
    if (this.stopping || performance.now() >= this.deadline) throw Error("task801 tmux_command_not_admitted");
    const child = this.launch(["-S", this.socket, "-f", "/dev/null", ...args]);
    let output = "", size = 0, overflow = false;
    child.stdout!.on("data", (chunk: Buffer) => { size += chunk.length; if (size <= cap) output += chunk.toString(); else overflow = true; });
    let timeout: ReturnType<typeof setTimeout>;
    try {
      const code = await new Promise<number | null>((accept, reject) => {
        timeout = setTimeout(() => { reject(Error("task801 tmux_command_bound")); }, Math.max(1, Math.min(5000, this.deadline - performance.now())));
        child.once("error", () => reject(Error("task801 tmux_command_failed")));
        child.once("close", accept);
      });
      if (code !== 0 || overflow) throw Error("task801 tmux_command_failed");
      return output;
    } finally { clearTimeout(timeout!); await stopOwnedProcess(child, { group: true }); this.clients.delete(child); }
  }
  private socketReady(): Promise<void> {
    return new Promise((accept, reject) => {
      let done = false;
      const finish = (error?: Error) => { if (done) return; done = true; observer.close(); clearTimeout(timer); error ? reject(error) : accept(); };
      const inspect = () => {
        try {
          const info = lstatSync(this.socket);
          if (!info.isSocket() || info.isSymbolicLink() || info.uid !== process.getuid?.()) return finish(Error("task801 tmux_socket_invalid"));
          finish();
        } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") finish(Error("task801 tmux_socket_invalid")); }
      };
      const observer = watch(process.env.TASK801_ROOT!, inspect);
      const timer = setTimeout(() => finish(Error("task801 tmux_socket_unobserved")), Math.max(1, Math.min(5000, this.deadline - performance.now())));
      observer.once("error", () => finish(Error("task801 tmux_socket_watch_failed"))); inspect();
    });
  }
  private async initialize(argv: readonly string[]): Promise<void> {
    await this.socketReady();
    await this.command(["set-option", "-g", "default-terminal", "xterm-256color"]);
    await this.command(["set-option", "-g", "status", "off"]);
    await this.command(["set-window-option", "-g", "remain-on-exit", "on"]);
    await this.command(["set-hook", "-g", "pane-died", "wait-for -S task801-ended"]);
    // wait-for signal is retained by tmux even if a very short child exits before this waiter is scheduled.
    const waiter = this.launch(["-S", this.socket, "-f", "/dev/null", "wait-for", "task801-ended"]);
    waiter.stdout!.resume();
    waiter.once("close", code => { if (!this.stopping) { if (code === 0) void this.refresh(); else this.fail("tmux_exit_signal_failed"); } });
    const startedPid = (await this.command(["new-session", "-d", "-P", "-F", "#{pane_pid}", "-s", "fixture", "-c", this.cwd, "-x", "120", "-y", "40", "--", ...argv])).trim();
    if (!/^[1-9][0-9]*$/.test(startedPid) || !Number.isSafeInteger(Number(startedPid))) throw Error("task801 tmux_initial_pane_pid_unknown");
    this.nativePid = Number(startedPid);
    this.paneKnown = true;
    const control = this.launch(["-S", this.socket, "-f", "/dev/null", "-C", "attach-session", "-t", "fixture"]);
    // Raw control-mode output is discarded; it only requests a fresh terminal-screen snapshot.
    control.stdout!.on("data", (chunk: Buffer) => { this.outputBytes += chunk.length; if (this.outputBytes > 400000) this.fail("pty_output_bound"); else void this.refresh(); });
    control.once("close", () => { if (!this.stopping && !this.paneDead) this.fail("tmux_control_ended"); });
    await this.refresh(); await this.observeOwnership();
  }
  private refresh(): Promise<void> {
    this.dirty = true;
    if (this.refreshing) return this.refreshing;
    if (this.stopping || !this.paneKnown) return Promise.resolve();
    const work = (async () => {
      while (this.dirty && !this.stopping) {
        this.dirty = false;
        const state = (await this.command(["display-message", "-p", "-t", "fixture:0.0", "#{pane_pid}:#{pane_dead}:#{pane_dead_status}"])).trim();
        const match = /^([1-9][0-9]*|):([01]):([0-9]*)$/.exec(state);
        if (!match) throw Error("task801 tmux_pane_state_invalid:"+JSON.stringify(state));
        const dead = match[2] === "1", pid = match[1] ? Number(match[1]) : dead ? this.nativePid : undefined;
        if (pid === undefined || !Number.isSafeInteger(pid) || (this.nativePid !== undefined && this.nativePid !== pid)) throw Error("task801 tmux_pane_replaced");
        if (dead && (!match[3] || !Number.isSafeInteger(Number(match[3])))) throw Error("task801 tmux_exit_status_unknown");
        const screen = await this.command(["capture-pane", "-p", "-t", "fixture:0.0"], 400000);
        if (screen !== this.screen) { this.screen = screen; this.revision++; }
        // Publish exit and its final screen together, including to external notify() callers.
        this.nativePid = pid; this.paneDead = dead;
        if (dead) this.nativeExitCode = Number(match[3]);
        this.notify();
      }
    })();
    this.refreshing = work;
    void work.catch(error => { if (!this.stopping) this.fail(error instanceof Error&&error.message.startsWith("task801 ")?error.message.slice(8):"tmux_capture_failed"); }).finally(() => {
      if (this.refreshing === work) this.refreshing = undefined;
      if (this.dirty && !this.stopping && !this.failure) void this.refresh();
    });
    return work;
  }
  write(keys: string): void {
    if (this.stopping || this.paneDead || this.failure || performance.now() >= this.deadline || Buffer.byteLength(keys) > 4096) throw Error("task801 interactive input is no longer admitted");
    const parts: { literal?: string; key?: string }[] = [];
    let literal = "";
    const flush = () => { if (literal) { parts.push({ literal }); literal = ""; } };
    const escape = String.fromCharCode(27);
    for (let index = 0; index < keys.length;) {
      const arrow = keys[index] === escape ? /^\[([ABCD])/.exec(keys.slice(index + 1)) : null;
      if (arrow) { flush(); parts.push({ key: ({ A: "Up", B: "Down", C: "Right", D: "Left" } as Record<string, string>)[arrow[1]!]! }); index += 3; }
      else if (keys[index] === "\r" || keys[index] === "\n") { flush(); parts.push({ key: "Enter" }); index++; }
      else { if (keys.charCodeAt(index) < 32 || keys.charCodeAt(index) === 127) throw Error("task801 unsupported_terminal_key"); literal += keys[index++]; }
    }
    flush();
    this.input = this.input.then(async () => {
      await this.ready;
      for (const part of parts) await this.command(["send-keys", "-t", "fixture:0.0", ...(part.key ? [part.key] : ["-l", "--", part.literal!])]);
    });
    void this.input.catch(() => this.fail("tmux_send_failed"));
  }
  async wait(check: () => boolean, timeoutMs = this.deadline - performance.now(), allowClosed = false): Promise<void> {
    await new Promise<void>((accept, reject) => {
      let done = false;
      const finish = (code?: string) => { if (done) return; done = true; clearTimeout(timer); this.listeners.delete(inspect); code ? reject(Error(`task801 ${code}`)) : accept(); };
      const inspect = () => {
        if (this.failure || performance.now() >= this.deadline) return finish(this.failure ?? "tui_total_bound");
        try { if (check()) return finish(); } catch { return finish("interactive_predicate_failed"); }
        if ((this.paneDead || this.stopping) && !allowClosed) finish("interactive_ended_before_barrier");
      };
      const timer = setTimeout(() => finish("setup_barrier_unobserved"), Math.max(1, Math.min(timeoutMs, this.deadline - performance.now())));
      this.listeners.add(inspect); inspect();
    });
  }
  async observeOwnership(): Promise<void> {
    const rows = await readProcessTable(); if (!rows) throw Error("task801 interactive ownership inventory unavailable");
    for (const child of [this.server, ...this.clients]) {
      const own = rows.find(row => row.pid === child.pid);
      for (const row of [...(own ? [own] : []), ...(child.pid ? descendantsOf(rows, child.pid) : [])]) {
        const commandHash = digest(row.command);
        if (!this.births.some(birth => birth.pid === row.pid && birth.started === row.started && birth.commandHash === commandHash)) this.births.push({ pid: row.pid, pgid: row.pgid, started: row.started, commandHash });
      }
    }
  }
  async normalExit(): Promise<boolean> {
    await this.wait(() => this.paneDead && this.nativeExitCode !== undefined, 45000, true);
    return this.nativeExitCode === 0 && !this.fallback;
  }
  stop(): Promise<void> {
    if (this.stopped) return this.stopped;
    this.stopped = (async () => {
      // Determine actual pane liveness before stopping the foreground server. Server cleanup alone is not fallback.
      if (this.paneKnown && !this.paneDead) {
        try { await this.refresh(); } catch { /* Unknown pane state remains unconfirmed and fallback is recorded. */ }
        this.fallback ||= !this.paneDead;
      }
      this.stopping = true; this.notify();
      await this.ready.catch(() => {});
      await this.input.catch(() => {});
      await this.refreshing?.catch(() => {});
      await this.observeOwnership();
      for (const child of [...this.clients]) await stopOwnedProcess(child, { group: true });
      await stopOwnedProcess(this.server, { group: true });
      const rows = await readProcessTable(); if (!rows) throw Error("task801 interactive final inventory unavailable");
      if (this.births.some(birth => rows.some(row => row.pid === birth.pid && row.pgid === birth.pgid && row.started === birth.started && digest(row.command) === birth.commandHash))) throw Error("task801 tracked interactive process remains");
      clearTimeout(this.timer); process.removeListener("SIGTERM", this.interrupt); process.removeListener("SIGINT", this.interrupt);
      this.cleanupConfirmed = true;
    })();
    return this.stopped;
  }
}

/** Fixed stdin helper only, not native qualification. Root must explicitly enable its separate controller. */
export async function verifyInteractiveHelper(): Promise<Record<string, boolean | number>> {
  const source = String.raw`const keepAlive=setTimeout(()=>process.exit(3),15000);process.stdout.write('TASK801_INTERACTIVE_READY\n');let pending='';for await(const chunk of Bun.stdin.stream()){pending+=new TextDecoder().decode(chunk);let end;while((end=pending.indexOf('\n'))>=0){const line=pending.slice(0,end).replace(/\r$/,'');pending=pending.slice(end+1);if(line==='q'){clearTimeout(keepAlive);process.stdout.write('TASK801_INTERACTIVE_CLOSED\n');process.exit(0);}}}clearTimeout(keepAlive);process.exit(2);`;
  const session = new OwnedInteractive([process.env.TASK801_BUN!, "--no-install", "-e", source], process.env.AGENTHUB_PROJECT_DIR!, process.env, 25000);
  try {
    await session.wait(() => session.nativePid !== undefined && session.text().includes("TASK801_INTERACTIVE_READY"));
    await session.observeOwnership(); const checkpoint = session.checkpoint(); session.write("q\r");
    const normal = await session.normalExit();
    return { ready: true, normalExit: normal, closedMarker: session.text(checkpoint).includes("TASK801_INTERACTIVE_CLOSED"), outputBytes: session.outputBytes };
  } finally { await session.stop(); }
}
