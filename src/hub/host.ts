import type { WebSocketHandler } from "bun";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, lstatSync, rmSync } from "node:fs";
import { connect, createServer, type Server } from "node:net";
import { join } from "node:path";
import type { Project, Registry } from "./registry.ts";
import { hubHome } from "./project.ts";
import { processSignature } from "../pi/process-signature.ts";
import { ensureHostDirectory } from "./host-directory.ts";

/** #1779 T3a: one process that owns several project daemons of the same runtime. Off by default (`host.shared`). */

/** What a launched project gives the host: the daemon's stop and its end, and the registry claim to give back. */
export interface HostedDaemon { stop(): Promise<void>; stopped: Promise<unknown> }
export interface Launched { daemon: HostedDaemon; release(): void }
export interface HostLaunchOptions {
  unattended: boolean;
  hostId: string;
  runControlWebSocket(callback: () => void): void;
}
export type Launch = (project: Project, options: HostLaunchOptions) => Promise<Launched>;

export function hostedControlWebSocket<T>(handler: WebSocketHandler<T> & Required<Pick<WebSocketHandler<T>, "message">>, run?: HostLaunchOptions["runControlWebSocket"]): WebSocketHandler<T> {
  if (!run) return handler;
  return {
    ...handler,
    message(socket, data) { run(() => handler.message(socket, data)); },
    close(socket, code, reason) { run(() => handler.close?.(socket, code, reason)); },
  };
}

export interface HostOptions {
  launch: Launch;
  log?: (line: string) => void;
  /** Ends the process; a seam for tests. */
  exit?: (code: number) => void;
  /** The whole shutdown is bounded, as in `runProjectDaemon`; a project whose stop never settles escapes only through this deadline. */
  deadlineMs?: number;
}

const HOST_SHUTDOWN_DEADLINE_MS = 15_000;
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"] as const;

export class Host {
  readonly id = randomUUID();
  private readonly projects = new Map<string, { project: Project; launched: Launched; ended: Promise<void> }>();
  private readonly attribution = new AsyncLocalStorage<string>();
  private readonly log: (line: string) => void;
  private readonly pending = new Set<string>();
  private closing: Promise<void> | undefined;
  private forced: ReturnType<typeof setTimeout> | undefined;
  private everAdded = false;
  private readonly finished: Promise<void>;
  private finish!: () => void;
  private removers: (() => void)[] = [];

  constructor(private readonly options: HostOptions) {
    this.log = options.log ?? (() => {});
    this.finished = new Promise<void>(resolve => { this.finish = resolve; });
  }

  /** Resolves when the host has no project left after it had one, or after `stopAll`. */
  get done(): Promise<void> { return this.finished; }
  get ids(): string[] { return [...this.projects.keys()]; }
  has(id: string): boolean { return this.projects.has(id); }

  /** The project the running code belongs to, through timers and promises it started; undefined outside any project. */
  currentProject(): string | undefined { return this.attribution.getStore(); }
  /** Run `fn` as part of project `id`, so an uncaught error in what it starts is attributed to that project. */
  within<T>(id: string, fn: () => T): T { return this.attribution.run(id, fn); }

  async add(project: Project, unattended = false): Promise<void> {
    if (this.closing) throw new Error("host is shutting down");
    if (this.projects.has(project.id) || this.pending.has(project.id)) throw new Error("project already runs in this host");
    this.pending.add(project.id); // reserve the id across the await
    let launched: Launched;
    let controlFailure: { error: unknown } | undefined;
    let laterLogged = false; // one line per project for throws after the first
    const stopForControlFailure = (error: unknown) => {
      const running = this.projects.get(project.id);
      if (running && running.launched === launched) {
        void this.stopFailedProject(project.id, error, "uncaught exception").catch(() => {});
      }
    };
    const runControlWebSocket = (callback: () => void) => this.within(project.id, () => {
      try { callback(); }
      catch (error) {
        if (controlFailure) {
          if (!laterLogged) { laterLogged = true; this.log(`project ${project.id}: later control WebSocket error after the first: ${error instanceof Error ? error.message : String(error)}`); }
          return;
        }
        // Bun may lose the async context when a WebSocket throw escapes into the process hook.
        controlFailure = { error };
        stopForControlFailure(error);
      }
    });
    try { launched = await this.within(project.id, () => this.options.launch(project, { unattended, hostId: this.id, runControlWebSocket })); }
    catch (error) { this.pending.delete(project.id); this.maybeFinish(); throw error; }
    finally { this.pending.delete(project.id); }
    this.everAdded = true;
    const ended = Promise.resolve(launched.daemon.stopped).then(() => {}, () => {}).then(() => {
      launched.release();
      if (this.projects.get(project.id)?.launched === launched) this.projects.delete(project.id);
      this.maybeFinish();
    });
    this.projects.set(project.id, { project, launched, ended });
    if (controlFailure) stopForControlFailure(controlFailure.error);
  }

  /** Stop one project, leaving the others serving. Removes its listener, timers and children through the daemon's own stop. */
  async stopProject(id: string): Promise<void> {
    const row = this.projects.get(id);
    if (!row) return;
    try { await row.launched.daemon.stop(); } catch (error) { this.log(`project ${id} did not stop cleanly: ${(error as Error).message}`); }
    await row.ended;
  }

  /** Stop every project in the order added, then end the host. The forced-exit timer applies to the whole shutdown. */
  stopAll(): Promise<void> {
    if (this.closing) return this.closing;
    this.armForcedExit();
    this.closing = (async () => {
      for (const id of [...this.projects.keys()]) await this.stopProject(id);
      this.uninstall();
      if (this.forced) clearTimeout(this.forced);
      this.finish();
    })();
    return this.closing;
  }

  private armForcedExit(): void {
    if (this.forced) return;
    const deadline = this.options.deadlineMs ?? HOST_SHUTDOWN_DEADLINE_MS;
    this.forced = setTimeout(() => {
      this.log(`host shutdown did not finish within ${deadline / 1000} s; exiting anyway`);
      (this.options.exit ?? process.exit)(1);
    }, deadline);
    this.forced.unref();
  }

  private maybeFinish(): void {
    if (this.everAdded && this.projects.size === 0 && this.pending.size === 0 && !this.closing) { this.uninstall(); this.finish(); }
  }

  private async stopFailedProject(id: string, error: unknown, kind: string): Promise<void> {
    this.log(`${kind} in project ${id}; stopping that project only: ${error instanceof Error ? error.message : String(error)}`);
    await this.stopProject(id);
  }

  /** An uncaught error: stops the project it belongs to, or, with no attribution, the host. */
  async handleUncaught(error: unknown, kind = "uncaught exception"): Promise<void> {
    const id = this.currentProject();
    if (id !== undefined && this.projects.has(id)) return this.stopFailedProject(id, error, kind);
    this.log(`${kind} outside any project; stopping the host: ${error instanceof Error ? error.message : String(error)}`);
    await this.stopAll();
  }

  /** The process-wide hooks belong to the host: signals stop everything in order, errors are attributed. */
  install(): void {
    const stop = () => { void this.stopAll().catch(error => this.log(`shutdown incomplete: ${(error as Error).message}`)); };
    for (const name of SIGNALS) { process.on(name, stop); this.removers.push(() => process.off(name, stop)); }
    const uncaught = (error: unknown) => { void this.handleUncaught(error).catch(() => {}); };
    const rejected = (error: unknown) => { void this.handleUncaught(error, "unhandled rejection").catch(() => {}); };
    process.on("uncaughtException", uncaught); this.removers.push(() => process.off("uncaughtException", uncaught));
    process.on("unhandledRejection", rejected); this.removers.push(() => process.off("unhandledRejection", rejected));
  }

  private uninstall(): void { for (const remove of this.removers.splice(0)) remove(); }
}

/** Where the host of a runtime listens: a socket in the owner-only hub home, named by a hash of the runtime root. */
export function hostSocketPath(runtimeRoot: string, home = hubHome()): string {
  return join(home, "hosts", `${createHash("sha256").update(runtimeRoot).digest("hex").slice(0, 16)}.sock`);
}

export type HostRequest = { op: "ping" } | { op: "add"; project: Project; unattended?: boolean };
export type HostReply = { ok: true; hostId: string; ids?: string[] } | { ok: false; error: string };

/**
 * Serve the host's requests on its socket. The directory is owner-only, so the file system is the authority. Call it only as the holder of the runtime's host claim
 * (`claimHostSocket`): the holder is the only process that may remove a stale socket file, so no second starter can unlink a live host's socket.
 */
export function serveHost(host: Host, runtimeRoot: string, home = hubHome(), admit: (project: Project) => Project = project => project, setMode = chmodSync): { path: string; server: Server; listening: Promise<void>; close(): void } {
  const path = hostSocketPath(runtimeRoot, home);
  ensureHostDirectory(home);
  rmSync(path, { force: true });
  let ready = false;
  const server = createServer(socket => {
    if (!ready) { socket.destroy(); return; }
    let buffer = "";
    socket.on("error", () => {});
    socket.on("data", chunk => {
      buffer += chunk.toString("utf8");
      if (buffer.length > 64 * 1024) { socket.destroy(); return; }
      const end = buffer.indexOf("\n");
      if (end < 0) return;
      const line = buffer.slice(0, end); buffer = "";
      void answer(host, line, admit).then(reply => socket.end(`${JSON.stringify(reply)}\n`));
    });
  });
  const listening = new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => {
      try {
        setMode(path, 0o600);
        const info = lstatSync(path);
        if (!info.isSocket() || info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o600) throw new Error("unexpected socket owner or mode");
        ready = true;
        resolve();
      } catch (cause) {
        server.close(() => {
          try { rmSync(path, { force: true }); }
          catch (error) { reject(error); return; }
          reject(new Error(`could not secure shared host socket ${path} at mode 0600. Check the hosts directory and retry`, { cause }));
        });
      }
    });
  });
  return { path, server, listening, close() { server.close(); rmSync(path, { force: true }); } };
}

async function answer(host: Host, line: string, admit: (project: Project) => Project): Promise<HostReply> {
  try {
    const request = JSON.parse(line) as HostRequest;
    if (request.op === "ping") return { ok: true, hostId: host.id, ids: host.ids };
    if (request.op === "add") { await host.add(admit(request.project), request.unattended === true); return { ok: true, hostId: host.id }; }
    return { ok: false, error: "unknown host request" };
  } catch (error) { return { ok: false, error: (error as Error).message }; }
}

/** Ask the host of a runtime; undefined when none answers. */
export function askHost(runtimeRoot: string, request: HostRequest, home = hubHome(), timeoutMs = 3000): Promise<HostReply | undefined> {
  const path = hostSocketPath(runtimeRoot, home);
  if (!existsSync(path)) return Promise.resolve(undefined);
  return new Promise(resolve => {
    let buffer = "", settled = false;
    const done = (value: HostReply | undefined) => { if (settled) return; settled = true; clearTimeout(timer); socket.destroy(); resolve(value); };
    const socket = connect(path, () => socket.write(`${JSON.stringify(request)}\n`));
    const timer = setTimeout(() => done(undefined), timeoutMs);
    socket.on("error", () => done(undefined));
    socket.on("data", chunk => {
      buffer += chunk.toString("utf8");
      const end = buffer.indexOf("\n");
      if (end < 0) return;
      try { done(JSON.parse(buffer.slice(0, end)) as HostReply); } catch { done(undefined); }
    });
    socket.on("close", () => done(undefined));
  });
}

export type HostSocket = { served: { close(): void } } | { served?: undefined; holderPid: number };

/**
 * One host per runtime root, claimed atomically in the registry. The winner serves; a loser gets the holder's pid and must join the host that answers or fail closed.
 * A project the client names is admitted only as the registry holds it (same root and state directory), as `startProject` requires.
 */
export async function claimHostSocket(host: Host, runtimeRoot: string, registry: Registry, home = hubHome()): Promise<HostSocket> {
  const claim = registry.claimHost(runtimeRoot, host.id, process.pid, processSignature(process.pid), home);
  if (!claim.claimed) return { holderPid: claim.holderPid };
  const admit = (project: Project): Project => {
    const row = registry.get(project.id);
    if (!row || row.root !== project.root || row.stateDir !== project.stateDir) throw new Error("project registration changed; refresh before starting");
    return row;
  };
  try {
    const server = serveHost(host, runtimeRoot, home, admit);
    await server.listening;
    return { served: { close() { server.close(); registry.releaseHost(runtimeRoot, host.id); } } };
  }
  catch (error) { registry.releaseHost(runtimeRoot, host.id); throw error; }
}
