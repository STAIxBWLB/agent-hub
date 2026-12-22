import type { HostLaunchOptions } from "./host.ts";
import { waitForStartupReadiness, type StartupOwner } from "./startup-readiness.ts";
import { rotateTextLogAtStart } from "./log-rotation.ts";
import { resolveProjectRuntime, verifyProjectRuntime, recordProjectRuntime, confirmProjectRuntime, readProjectRuntimeForCaller, projectRuntimeRefusal, type ProjectRuntimeSelection } from "./project-runtime.ts";
import { scheduleRuntimeCapturePrune } from "./runtime-capture-prune.ts";
import { createProjectRuntimeAccess, type ProjectRuntimeAccess } from "./project-runtime-state.ts";
import { isDatabaseBusyReply, RecoveryDatabaseBusy } from "./recovery-error.ts";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync, writeSync } from "node:fs";
import { join, resolve } from "node:path";
import { createServer, type Server } from "node:net";
import { ControlClient, PROTOCOL, PROTOCOL_MIN, controlProtocolWindow, readControl } from "./control-client.ts";
import { negotiateProtocol, protocolWindow } from "./protocol-window.ts";
import { assertHubDbCompatible } from "./db-schema.ts";
import { verifyPackage, verifyRecoveryTarget } from "../cli/recovery-package.ts";
import { currentRuntimeRoot, isCompiledCli, selfCommand } from "../cli/self-command.ts";
import { VERSION } from "../version.ts";
import { terminalOpener } from "./terminal-open.ts";
import { Registry, type Project } from "./registry.ts";
import { CODEX_APP, CODEX_PROXY, CONTROL } from "./ports.ts";
import { assertLifecycleAvailable, readOperation, recoveryLock } from "./recovery-store.ts";
import { hubHome, realPath } from "./project.ts";
import { processLiveness, processSignature } from "../pi/process-signature.ts";

export type ProjectInspection = {
  failure?: { code: "database_busy" };
  state: "running" | "stopped" | "stopping" | "unavailable" | "incompatible" | "missing" | "starting";
  status?: any;
  error?: string;
};

/** A port or PID alone is never evidence that the selected project's hub is alive. */
export async function inspectProject(project: Project, timeoutMs = 3000, readerPeer?: string): Promise<ProjectInspection> {
  if (!existsSync(project.root)) return { state: "missing", error: "project directory is missing" };
  const control = readControl(project.stateDir);
  if (control) {
    if (processLiveness(control.pid, control.pidSignature) === "gone") return { state: "stopped" };
    const advertised = controlProtocolWindow(control);
    if ((control.protocol !== undefined || control.protocolMin !== undefined || control.protocolMax !== undefined)
      && (!advertised || negotiateProtocol(protocolWindow(PROTOCOL, PROTOCOL_MIN)!, advertised) === undefined)) {
      return { state: "incompatible", error: `hub protocol ${control.protocol}; stop with its matching CLI before upgrading` };
    }
    if ((control.projectId && control.projectId !== project.id) || control.cwd !== project.root) {
      return { state: "unavailable", error: "state directory belongs to a different project" };
    }
    let client: ControlClient | undefined;
    try {
      // Older manifests omit identity. Authenticate first, then require the full current contract.
      client = await ControlClient.connect(project.stateDir, { ...(readerPeer ? { role: "tools" as const, peer: readerPeer } : { role: "console" as const }), projectRoot: project.root,
        ...(control.projectId ? { projectId: project.id } : {}), ...(control.instanceId ? { instanceId: control.instanceId } : {}) }, timeoutMs);
      const response = await client.request({ t: "status" }, timeoutMs);
      if (isDatabaseBusyReply(response)) return { state: "unavailable", error: new RecoveryDatabaseBusy().message, failure: { code: "database_busy" } };
      if (!response.status || response.status.projectId !== project.id || !response.status.instanceId || response.status.cwd !== project.root) {
        return { state: "unavailable", error: "authenticated hub identity does not match registration" };
      }
      if (project.instanceId && project.instanceId !== response.status.instanceId && processLiveness(project.pid, project.pidSignature) !== "gone") {
        return { state: "unavailable", error: "daemon instance differs from the registry claim" };
      }
      return response.status.stopping
        ? { state: "stopping", status: response.status, error: "hub shutdown is pending; wait before starting it again" }
        : { state: "running", status: response.status };
    } catch (error) {
      return { state: (error as { code?: number }).code === 4426 ? "incompatible" : "unavailable", error: (error as Error).message };
    } finally { client?.close(); }
  }
  if (project.instanceId && processLiveness(project.pid, project.pidSignature) !== "gone") return { state: "starting", error: "daemon owns a startup or shutdown claim" };
  try {
    // Written only by daemons up to 0.12.20 (#226): an unsigned legacy record, read as those releases read it.
    const pid = Number(readFileSync(join(project.stateDir, "hub.pid"), "utf8").trim());
    if (processLiveness(pid) !== "gone") return { state: "unavailable", error: "state has a live or uncertain owner but no usable control connection" };
  } catch { /* no legacy PID file */ }
  return { state: "stopped" };
}

/** Probe the full stride's used ports before publishing a daemon; close only our own probes. */
async function available(base: number): Promise<boolean> {
  const servers: Server[] = [];
  try {
    for (const offset of [CONTROL, CODEX_APP, CODEX_PROXY]) {
      const server = createServer();
      servers.push(server);
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(base + offset, "127.0.0.1", () => resolve());
      });
    }
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") return false;
    throw error;
  } finally {
    await Promise.all(servers.map((server) => new Promise<void>((resolve) => {
      if (!server.listening) return resolve();
      server.close(() => resolve());
    })));
  }
}

/** The signals the project daemon stops on (see `runProjectDaemon`). */
export const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"] as const;

function startupRuntime(project: Project, env: NodeJS.ProcessEnv, registry: Registry, access: ProjectRuntimeAccess): ProjectRuntimeSelection & { check(): string } {
  const sourceRoot = currentRuntimeRoot(resolve(import.meta.dir, "../..")), id = env.AGENTHUB_RECOVERY_OPERATION;
  if (id && recoveryLock(undefined, project.root) === id) {
    const op = readOperation<{ targetRoot?: string; targetDigest?: string; plan: { sourceExecutable?: ProjectRuntimeSelection["executable"]; kind: "restart" | "upgrade"; version: string; projects: { project: Project }[] } }>(id);
    if (!op.targetRoot || !op.targetDigest || op.plan.version !== VERSION || realPath(op.targetRoot) !== realPath(sourceRoot)
      || !op.plan.projects.some(row => row.project.id === project.id && row.project.root === project.root && row.project.stateDir === project.stateDir))
      throw new Error("recovery startup does not match its retained target runtime");
    if (op.plan.sourceExecutable || isCompiledCli) {
      const saved = readProjectRuntimeForCaller(project, VERSION, access);
      if (!isCompiledCli || !op.plan.sourceExecutable || op.plan.kind !== "restart" || !saved?.executable
        || saved.root !== sourceRoot || saved.digest !== op.targetDigest || saved.version !== VERSION
        || saved.executable.mode !== op.plan.sourceExecutable.mode || saved.executable.size !== op.plan.sourceExecutable.size)
        throw new Error("compiled restart does not match the recorded executable; inspect ahub recovery status before retrying");
      return { ...saved, check: () => verifyProjectRuntime(saved).digest };
    }
    // Authority binds this exact target path. Do not re-stage it at a different, byte-identical path.
    return { root: sourceRoot, digest: op.targetDigest, version: VERSION, kind: op.plan.kind, check: () => verifyRecoveryTarget(op.plan.kind, sourceRoot, VERSION) };
  }
  const retained = resolveProjectRuntime(project, VERSION, sourceRoot, registry, access);
  return { ...retained, check: () => verifyProjectRuntime(retained).digest };
}

function requireInvokingRuntime(runtime: ProjectRuntimeSelection): void {
  const root = currentRuntimeRoot(resolve(import.meta.dir, "../.."));
  if (realPath(root) !== runtime.root || Boolean(runtime.executable) !== isCompiledCli
    || (!runtime.executable && verifyPackage(root, VERSION) !== runtime.digest))
    throw projectRuntimeRefusal(runtime.version, "start with ahub up so the recorded runtime is used");
  if (runtime.executable) verifyProjectRuntime(runtime);
}

function startupCommand(runtime: ProjectRuntimeSelection, args: string[]): [string, ...string[]] {
  if (runtime.executable) return [runtime.root, ...args];
  const entry = join(runtime.root, "src/cli/main.ts");
  if (!isCompiledCli) return selfCommand(args, entry);
  const bun = Bun.which("bun");
  if (!bun) throw new Error("this project retains a Bun package runtime; install Bun or start it with the npm ahub CLI");
  return [bun, entry, ...args];
}

/** Called only in the detached daemon process. A competing starter exits without touching state. */
export async function runProjectDaemon(project: Project, unattended = false): Promise<void> {
  assertLifecycleAvailable(project.root);
  assertHubDbCompatible(join(project.stateDir, "hub.db"));
  const registry = new Registry();
  const instanceId = randomUUID();
  let claimed = false;
  let daemon: Awaited<ReturnType<typeof import("./daemon.ts").startDaemon>> | undefined;
  // ponytail: shutdown is bounded as a whole, not per peer; a peer whose stop never settles
  // escapes only through this process-level deadline (issue #56). 15 s leaves the amem
  // SessionEnd capture row each peer's stop() awaits (`Capture.end`) its chance. Upgrade path: per-peer stop deadlines.
  const SHUTDOWN_DEADLINE_MS = 15_000;
  let forcedExit: ReturnType<typeof setTimeout> | undefined;
  const onShutdownStart = () => {
    if (forcedExit) return;
    forcedExit = setTimeout(() => {
      console.error(`hub shutdown did not finish within ${SHUTDOWN_DEADLINE_MS / 1000} s; exiting anyway`);
      process.exit(1);
    }, SHUTDOWN_DEADLINE_MS);
    forcedExit.unref();
  };
  try {
    const runtimeAccess = createProjectRuntimeAccess(project);
    const before = await inspectProject(registry.get(project.id) ?? project);
    if (before.state === "running" || before.state === "starting") return;
    if (before.state !== "stopped") throw new Error(before.error ?? before.state);
    const { startDaemon } = await import("./daemon.ts");
    claimed = registry.claim(project.id, instanceId, process.pid, processSignature(process.pid));
    if (!claimed) return;
    registry.runtimeCaptureLocked(() => {
      const runtime = startupRuntime(project, process.env, registry, runtimeAccess);
      // Direct internal daemon entry must not bypass the selected runtime. Normal up already spawned its verified capture.
      requireInvokingRuntime(runtime);
      recordProjectRuntime(project, runtime, instanceId, registry, runtimeAccess);
    });
    let base = registry.get(project.id)!.basePort;
    for (let attempt = 0; attempt < 100; attempt++) {
      if (await available(base)) {
        try {
          daemon = await startDaemon({ cwd: project.root, stateDir: project.stateDir, projectId: project.id, instanceId, mcpHome: hubHome(), mcpServe: true, arevReview: true,
            controlPort: base + CONTROL, codexAppPort: base + CODEX_APP, codexProxyPort: base + CODEX_PROXY,
            unattended, onShutdownStart, agentDrift: true,
            // #269: the real terminal providers belong to the running product; a daemon built without them opens nothing.
            terminal: (template) => terminalOpener({ template, cwd: project.root, stateDir: project.stateDir }) });
          break;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
        }
      }
      base = registry.reallocate(project.id, instanceId);
    }
    if (!daemon) throw new Error("no free hub port range after 100 attempts");
    const stop = () => { void daemon!.stop().catch((error) => console.error(`shutdown incomplete: ${(error as Error).message}`)); };
    // Every signal the hub exits on goes through stop(), never the default action: a default action ends the process with no `exit` event and no stop(), so memory sync's git (which
    // agent-mem 0.7.0 runs in its own process group, stopped only through the daemon's `syncStop` signal) would outlive the hub holding the memory repository. SIGHUP is a closing
    // terminal, SIGQUIT is Ctrl-\; a handler also keeps SIGQUIT from its default core dump (agent-mem #435: Bun honours it, and a core file of the whole image delays the exit).
    for (const name of STOP_SIGNALS) process.on(name, stop);
    try { await daemon.stopped; }
    finally { if (forcedExit) clearTimeout(forcedExit); for (const name of STOP_SIGNALS) process.off(name, stop); }
  } finally {
    if (claimed) registry.release(project.id, instanceId);
    registry.close();
  }
}

/**
 * #1779 T3a: the daemon half of `runProjectDaemon`, for a host process that owns the signals and the forced exit.
 * ponytail: it mirrors `runProjectDaemon`'s claim, runtime check and port loop so the default one-process path stays byte-identical; fold the two once shared mode is the default (T5).
 */
export async function launchHostedProject(project: Project, opts: HostLaunchOptions & { env: NodeJS.ProcessEnv }): Promise<{ daemon: Awaited<ReturnType<typeof import("./daemon.ts").startDaemon>>; release(): void }> {
  assertLifecycleAvailable(project.root);
  assertHubDbCompatible(join(project.stateDir, "hub.db"));
  const registry = new Registry();
  const instanceId = randomUUID();
  let claimed = false;
  try {
    const runtimeAccess = createProjectRuntimeAccess(project);
    const before = await inspectProject(registry.get(project.id) ?? project);
    if (before.state === "running" || before.state === "starting") throw new Error(`project is already ${before.state}`);
    if (before.state !== "stopped") throw new Error(before.error ?? before.state);
    const { startDaemon } = await import("./daemon.ts");
    const { hostedProjectContext } = await import("./project.ts");
    claimed = registry.claim(project.id, instanceId, process.pid, processSignature(process.pid));
    if (!claimed) throw new Error("project is claimed by another daemon");
    registry.runtimeCaptureLocked(() => {
      const runtime = startupRuntime(project, opts.env, registry, runtimeAccess);
      requireInvokingRuntime(runtime);
      recordProjectRuntime(project, runtime, instanceId, registry, runtimeAccess);
    });
    // The children of this project get its own state and project directories, never the host's or another project's.
    const context = hostedProjectContext({ root: project.root, stateDir: project.stateDir }, opts.env);
    let base = registry.get(project.id)!.basePort;
    let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
    for (let attempt = 0; attempt < 100; attempt++) {
      if (await available(base)) {
        try {
          daemon = await startDaemon({ cwd: project.root, stateDir: project.stateDir, projectId: project.id, instanceId, mcpHome: hubHome(), mcpServe: true, arevReview: true, context, hostId: opts.hostId, runControlWebSocket: opts.runControlWebSocket,
            controlPort: base + CONTROL, codexAppPort: base + CODEX_APP, codexProxyPort: base + CODEX_PROXY,
            unattended: opts.unattended, agentDrift: true,
            terminal: (template) => terminalOpener({ template, cwd: project.root, stateDir: project.stateDir }) });
          break;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
        }
      }
      base = registry.reallocate(project.id, instanceId);
    }
    if (!daemon) throw new Error("no free hub port range after 100 attempts");
    const held = { done: false };
    return { daemon, release() { if (held.done) return; held.done = true; if (claimed) registry.release(project.id, instanceId); registry.close(); } };
  } catch (error) {
    if (claimed) registry.release(project.id, instanceId);
    registry.close();
    throw error;
  }
}

/** `host.shared` from the project's own configuration; unreadable or absent reads as off. */
async function hostSharedConfigured(root: string): Promise<boolean> {
  try { return (await import("./config.ts")).loadConfig(root).host.shared === true; } catch { return false; }
}

/** Ask the host of `runtimeRoot` to add the project, or start that host with the project. Returns the host process only when this call started it. */
async function joinOrStartHost(project: Project, runtime: ProjectRuntimeSelection, env: NodeJS.ProcessEnv, unattended: boolean, failed: () => void): Promise<ChildProcess | undefined> {
  const runtimeRoot = runtime.root;
  const { askHost } = await import("./host.ts");
  if (await askHost(runtimeRoot, { op: "ping" })) {
    const reply = await askHost(runtimeRoot, { op: "add", project, unattended });
    if (!reply?.ok) throw new Error(reply && !reply.ok ? reply.error : "the host of this runtime did not answer");
    return undefined;
  }
  const log = openSync(join(project.stateDir, "hub.log"), "a");
  try {
    const [command, ...args] = startupCommand(runtime, ["--project", project.root, "host", "--runtime", runtimeRoot, "--add-current", ...(unattended ? ["--unattended"] : [])]);
    const child = spawn(command, args, {
      cwd: project.root, detached: true, stdio: ["ignore", log, log], env: { ...env, AGENTHUB_UNATTENDED: unattended ? "1" : "0" },
    });
    child.on("error", failed);
    child.unref();
    return child;
  } finally { closeSync(log); }
}

export async function startProject(project: Project, options: { unattended?: boolean; env?: NodeJS.ProcessEnv; liveTest?: boolean; current?: () => void; starting?: (pid: number) => void } = {}): Promise<any> {
  options.current?.();
  assertLifecycleAvailable(project.root);
  const registry = new Registry();
  try {
    const current = registry.get(project.id);
    if (!current || current.root !== project.root || current.stateDir !== project.stateDir) throw new Error("project registration changed; refresh before starting");
    const runtimeAccess = createProjectRuntimeAccess(current);
    const admitRunningRuntime = () => {
      const fresh = registry.get(project.id);
      if (!fresh || fresh.root !== project.root || fresh.stateDir !== project.stateDir) throw new Error("project registration changed; refresh before starting");
      readProjectRuntimeForCaller(fresh, VERSION, runtimeAccess);
    };
    const before = await inspectProject(current);
    options.current?.();
    if (before.state === "running") { admitRunningRuntime(); return before.status; }
    if (before.state !== "stopped" && before.state !== "starting") throw new Error(before.error ?? before.state);
    if (!existsSync(join(project.root, ".agenthub", "config.json"))) throw new Error("project is not initialized; run ahub init there first");
    let launchedRuntime: ProjectRuntimeSelection | undefined;
    let startupChild: ChildProcess | undefined, startupSignature: string | undefined, launchFailed = false;
    if (before.state === "stopped") {
      const launchEnv = { ...(options.env ?? process.env) };
      // Expired operation ids must not make an ordinary startup load a retired snapshot.
      if (launchEnv.AGENTHUB_RECOVERY_OPERATION !== recoveryLock(undefined, project.root)) delete launchEnv.AGENTHUB_RECOVERY_OPERATION;
      // #1779 T3a: a project that opts in runs in the host of its runtime, unless it starts under a recovery operation or a live test, which stay isolated.
      const shared = launchEnv.AGENTHUB_RECOVERY_OPERATION === undefined && !options.liveTest && await hostSharedConfigured(project.root);
      let sharedRuntime: ProjectRuntimeSelection | undefined;
      registry.runtimeCaptureLocked(() => {
        const claim = registry.get(project.id);
        if (!claim || claim.root !== project.root || claim.stateDir !== project.stateDir) throw new Error("project registration changed; refresh before starting");
        // A competing starter owns readiness now. Never replace its selection or create a second native start.
        if (claim.instanceId && processLiveness(claim.pid, claim.pidSignature) !== "gone") return;
        const runtime = startupRuntime(project, launchEnv, registry, runtimeAccess);
        options.current?.();
        assertLifecycleAvailable(project.root);
        if (runtime.check() !== runtime.digest) throw new Error("staged startup runtime changed");
        // The selected runtime's own preflight decides schema compatibility; an older invoking CLI cannot preflight for it.
        recordProjectRuntime(project, runtime, null, registry, runtimeAccess);
        launchedRuntime = runtime;
        mkdirSync(project.stateDir, { recursive: true });
        const marker = join(project.stateDir, "project.json");
        const temporary = `${marker}.${randomUUID()}.tmp`;
        writeFileSync(temporary, JSON.stringify({ root: project.root, projectId: project.id }), { mode: 0o600 });
        renameSync(temporary, marker);
        let rotationNote = "";
        try { rotateTextLogAtStart(join(project.stateDir, "hub.log")); } // #1546: no daemon holds it open yet, so an oversized log is moved aside before the new one opens it
        catch (error) { rotationNote = `${new Date().toISOString()} hub.log rotation failed: ${(error as Error).message.slice(0, 160)}\n`; }
        if (shared) { sharedRuntime = runtime; return; } // the host runs the daemon; nothing is spawned for this project
        const log = openSync(join(project.stateDir, "hub.log"), "a");
        if (rotationNote) try { writeSync(log, rotationNote); } catch { /* the note is advisory */ }
        try {
          options.current?.();
          const [command, ...args] = startupCommand(runtime, ["--project", project.root, ...(options.liveTest ? ["--live-test"] : []), "daemon",
            ...(options.unattended ? ["--unattended"] : [])]);
          const child = spawn(command, args, {
            cwd: project.root, detached: true, stdio: ["ignore", log, log],
            env: { ...launchEnv, AGENTHUB_STATE_DIR: project.stateDir, AGENTHUB_PROJECT_DIR: project.root,
              AGENTHUB_UNATTENDED: options.unattended ? "1" : "0" },
          });
          startupChild = child;
          child.on("error", () => { launchFailed = true; }); // The bound child is observed by the readiness wait, never stopped on timeout.
          child.unref();
        } finally { closeSync(log); }
      });
      if (sharedRuntime) startupChild = await joinOrStartHost(project, sharedRuntime, launchEnv, options.unattended === true, () => { launchFailed = true; });
    }
    const startupOwner = (): StartupOwner => {
      if (!startupChild) return undefined; // A competing starter owns this claim; join without claiming its child.
      const claim = registry.get(project.id);
      if (!claim || claim.root !== project.root || claim.stateDir !== project.stateDir) throw new Error("project registration changed; refresh before starting");
      const claimed = claim.instanceId !== null;
      if (claimed && claim.pid !== startupChild.pid) return undefined;
      if (launchFailed || startupChild.exitCode !== null || startupChild.signalCode !== null || startupChild.pid === undefined) return { state: "gone" };
      // A still-unreaped owned child cannot have its PID reused. Capture the full identity once it is observable.
      startupSignature ??= processSignature(startupChild.pid);
      if (!startupSignature || claimed && claim.pidSignature !== startupSignature) return { state: "unknown" };
      const state = processLiveness(startupChild.pid, startupSignature);
      const fresh = registry.get(project.id);
      if (!fresh || fresh.root !== project.root || fresh.stateDir !== project.stateDir || fresh.instanceId !== claim.instanceId || fresh.pid !== claim.pid || fresh.pidSignature !== claim.pidSignature) return undefined;
      if (startupChild.exitCode !== null || startupChild.signalCode !== null || state === "gone") return { state: "gone" };
      return state === "live" ? { state: "live", pid: startupChild.pid } : { state: "unknown" };
    };
    return await waitForStartupReadiness<any>({
      now: () => performance.now(), sleep: ms => Bun.sleep(ms), current: () => { options.current?.(); }, owner: startupOwner,
      inspect: timeoutMs => inspectProject(registry.get(project.id) ?? project, timeoutMs),
      starting: options.starting,
      confirm: status => {
        options.current?.();
        admitRunningRuntime();
        if (launchedRuntime) confirmProjectRuntime(project, launchedRuntime, status, registry, runtimeAccess);
        // Unknown references defer maintenance; cache cleanup never changes a confirmed startup outcome.
        try { scheduleRuntimeCapturePrune(); } catch { /* retain captures on unreadable inventory or cleanup failure */ }
      },
    });
  } finally { registry.close(); }
}

/** Whether `instanceId` still holds the project's registry claim, counted as held while its process may be alive. */
function claimHeld(id: string, instanceId: string): boolean {
  const registry = new Registry();
  try {
    const row = registry.get(id);
    return row?.instanceId === instanceId && (row.pid === null || processLiveness(row.pid, row.pidSignature) !== "gone");
  } finally { registry.close(); }
}

export async function stopProject(project: Project, expectedInstance?: string): Promise<void> {
  assertLifecycleAvailable(project.root);
  const inspection = await inspectProject(project);
  if (inspection.state === "stopped") return;
  if (inspection.state !== "running" && inspection.state !== "stopping") throw new Error(inspection.error ?? "hub ownership is not verified; not stopping it");
  const instanceId = inspection.status.instanceId as string;
  if (expectedInstance && expectedInstance !== instanceId) throw new Error("hub restarted; refresh before stopping");
  const client = await ControlClient.connect(project.stateDir, { role: "console", projectId: project.id, projectRoot: project.root, instanceId });
  try {
    const result = await client.request({ t: "kill", instanceId }, 3000);
    if (!result.ok) throw new Error(result.error ?? "hub did not acknowledge shutdown");
  } finally { client.close(); }
  await awaitStopped(project, instanceId);
}

/** After a verified stop request: wait until that instance's manifest and registry claim are gone. */
export async function awaitStopped(project: Project, instanceId: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const current = readControl(project.stateDir);
    // The daemon removes its manifest only after owned children stop; its process releases the registry claim just
    // after that. Until then `projects remove` refuses and `up` reads the project as starting, so wait for both.
    if (!current && !claimHeld(project.id, instanceId)) return;
    if (current && current.instanceId !== instanceId) throw new Error("a new hub instance started; it was not stopped");
    await Bun.sleep(100);
  }
  throw new Error("shutdown is still pending; state and ownership were retained");
}
