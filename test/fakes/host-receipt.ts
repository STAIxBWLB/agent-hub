import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ServerWebSocket, WebSocketHandler } from "bun";
import { DEFAULT_CONFIG, startDaemon, type DaemonOptions } from "../../src/hub/daemon.ts";
import { Host, type Launch } from "../../src/hub/host.ts";
import { hostedProjectContext } from "../../src/hub/project.ts";
import type { Project } from "../../src/hub/registry.ts";
import { VERSION } from "../../src/version.ts";

const [mode, root, countText] = process.argv.slice(2) as [string, string, string];
const publish = (file: string, data: unknown) => Bun.write(join(root, file), JSON.stringify(data));
const config = { ...DEFAULT_CONFIG, memory: { ...DEFAULT_CONFIG.memory, enabled: false },
  inference: { ...DEFAULT_CONFIG.inference, enabled: false }, snapshots: { ...DEFAULT_CONFIG.snapshots, enabled: false },
  pi: { ...DEFAULT_CONFIG.pi, enabled: false, auto_start: false }, mlx: { ...DEFAULT_CONFIG.mlx, enabled: false },
  approvals: { ...DEFAULT_CONFIG.approvals, notify: false } };
const projects = Array.from({ length: Number(countText) }, (_, index) => {
  const id = index === 0 ? "B" : index === 1 ? "A" : `P${index}`;
  const cwd = join(root, id), stateDir = join(cwd, ".agenthub", "state");
  mkdirSync(stateDir, { recursive: true });
  return { id, root: cwd, stateDir } as Project;
});
const daemons = new Map<string, Awaited<ReturnType<typeof startDaemon>>>();
const logs: string[] = [];

async function launchDaemon(project: Project, options: Partial<DaemonOptions> = {}) {
  const daemon = await startDaemon({ cwd: project.root, stateDir: project.stateDir, projectId: project.id,
    controlPort: 0, codexAppPort: 0, codexProxyPort: 0, config, configWatch: false, ...options });
  daemons.set(project.id, daemon);
  return daemon;
}

async function holdStartup() {
  const started = Date.now(), deadline = performance.now() + 5000;
  await publish("phase-start.json", { at: started });
  if (mode === "delay") {
    await Bun.sleep(Math.max(0, deadline - performance.now()));
  } else {
    while (performance.now() < deadline) {
      const chunk = Math.min(deadline, performance.now() + 40);
      while (performance.now() < chunk) { /* bounded synchronous startup work */ }
      await Bun.sleep(0);
    }
  }
  await publish("phase-end.json", { at: Date.now() });
  return "main";
}

/** Trigger a throw at A's real Bun server callback boundary after normal console authentication. */
async function launchWithCallbackFault(project: Project, options: Partial<DaemonOptions>) {
  const serve = Bun.serve;
  let wrapped = false;
  Bun.serve = ((arg: Parameters<typeof Bun.serve>[0]) => {
    if (wrapped || !arg.websocket) return serve(arg);
    wrapped = true;
    const websocket = arg.websocket as WebSocketHandler<{ authed?: boolean }>;
    const fetch = arg.fetch!, message = websocket.message;
    if (!message) throw new Error("host receipt requires a control message handler");
    // Keep the handler object identity: the daemon's in-process MCP link calls this same object.
    websocket.message = (socket: ServerWebSocket<{ authed?: boolean }>, value) => {
      const request = String(value);
      const fault = mode === "control-ws" ? '"host-receipt-fault"' : mode === "mcp" ? '"t":"status"' : undefined;
      if (!fault || !socket.data.authed || !request.includes(fault)) return message(socket, value);
      const faulty = new Proxy(socket, {
        get(_target, key) {
          if (key === "data") throw new Error(`host receipt ${mode} fault in A`);
          return Reflect.get(socket, key, socket);
        },
      });
      return message(faulty, value);
    };
    return serve({ ...arg,
      fetch(req, server) {
        if (mode === "fetch" && new URL(req.url).pathname === "/host-receipt-fault") {
          throw new Error("host receipt fetch fault in A");
        }
        return fetch.call(server, req, server);
      },
    } as Parameters<typeof Bun.serve>[0]);
  }) as typeof Bun.serve;
  try { return await launchDaemon(project, options); }
  finally { Bun.serve = serve; }
}

const launch: Launch = async (project, { hostId, runControlWebSocket }) => {
  const options = { context: hostedProjectContext(project, process.env), hostId, runControlWebSocket };
  if (project.id === "A" && (mode === "delay" || mode === "chunked")) {
    await Bun.$`git -C ${project.root} init -q`.quiet();
    await Bun.$`git -C ${project.root} remote add origin https://github.com/fixture/repo.git`.quiet();
    const peer = "claude-worker";
    return { daemon: await launchDaemon(project, { ...options, shellDefaultBranchProbe: holdStartup, config: {
      ...config, roles: { ...config.roles, [peer]: ["implementer"] }, roster: { ...config.roster, [peer]: true },
      instances: { [peer]: { kind: "claude", start_mode: "headless", roles: ["implementer"], worktree: ".worktrees/worker" } },
    } }), release() {} };
  }
  const daemon = project.id === "A" && (mode === "fetch" || mode === "control-ws" || mode === "mcp")
    ? await launchWithCallbackFault(project, mode === "mcp" ? { ...options, mcpServe: true, mcpHome: process.env.AGENTHUB_HOME } : options) : await launchDaemon(project, options);
  return { daemon, release() {} };
};

async function waitForGo(host: Host) {
  let finished = false;
  void host.done.then(() => { finished = true; });
  while (!finished && !(await Bun.file(join(root, "go")).exists())) await Bun.sleep(5);
}

if (mode === "standalone") {
  const daemon = await launchDaemon(projects[0]!);
  const stop = () => { void daemon.stop(); };
  process.on("SIGTERM", stop);
  await publish("ready.json", { pid: process.pid, version: VERSION, bun: Bun.version });
  await daemon.stopped;
} else {
  const host = new Host({ launch, log: text => logs.push(text), exit: code => process.exit(code) });
  host.install();
  await host.add(projects[0]!);
  if (mode === "delay" || mode === "chunked") {
    await publish("ready.json", { pid: process.pid, hostId: host.id, version: VERSION, bun: Bun.version });
    await waitForGo(host);
    await host.add(projects[1]!);
  } else {
    for (const project of projects.slice(1)) await host.add(project);
    await publish("ready.json", { pid: process.pid, hostId: host.id, version: VERSION, bun: Bun.version });
  }
  if (mode === "fetch" || mode === "control-ws" || mode === "mcp") {
    await waitForGo(host);
    if (mode !== "fetch") while (host.has("A")) await Bun.sleep(5);
    await publish("outcome.json", { running: host.ids.slice().sort(), logs });
  }
  await host.done;
}
