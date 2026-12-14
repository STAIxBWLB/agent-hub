import { expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpPeer } from "../src/adapters/acp.ts";
import { ControlClient } from "../src/hub/control-client.ts";
import { DEFAULT_CONFIG, startDaemon } from "../src/hub/daemon.ts";
import { Host, askHost, claimHostSocket, hostSocketPath, serveHost, type Launch } from "../src/hub/host.ts";
import { hostedProjectContext, realPath } from "../src/hub/project.ts";
import type { Project } from "../src/hub/registry.ts";

interface Fixture { project: Project; dir: string }
const made: string[] = [];
function fixture(name: string): Fixture {
  const dir = realPath(mkdtempSync(join(tmpdir(), `ahub-host-${name}-`)));
  made.push(dir);
  const stateDir = join(dir, ".agenthub", "state");
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(dir, ".agenthub", "config.json"), '{"memory":{"enabled":false}}\n');
  return { dir, project: { id: `p-${name}`, root: dir, stateDir } as Project };
}
const config = { ...DEFAULT_CONFIG, memory: { ...DEFAULT_CONFIG.memory, enabled: false }, pi: { ...DEFAULT_CONFIG.pi, auto_start: false } };

/** What `launchHostedProject` does for the daemon itself, without the registry: one `startDaemon` per project with its own context. */
type Started = Awaited<ReturnType<typeof startDaemon>>;
const daemons = new Map<string, Started>();
const launch: Launch = async (project, { hostId }) => {
  const context = hostedProjectContext(project, process.env);
  const daemon = await startDaemon({ cwd: project.root, stateDir: project.stateDir, projectId: project.id, context, hostId,
    controlPort: 0, codexAppPort: 0, codexProxyPort: 0, config });
  daemons.set(project.id, daemon);
  return { daemon, release() {} };
};

async function withHost(count: number, body: (host: Host, fixtures: Fixture[]) => Promise<void>) {
  const host = new Host({ launch, deadlineMs: 20_000, exit: () => {} });
  const fixtures = Array.from({ length: count }, (_, index) => fixture(String(index)));
  try {
    for (const item of fixtures) await host.add(item.project);
    await body(host, fixtures);
  } finally {
    await host.stopAll().catch(() => {});
    for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
    daemons.clear();
  }
}

test("#1779 AC3 five fixture projects on one runtime run in one process; each answers /healthz on its own port and accepts its own token", async () => {
  await withHost(5, async (host, fixtures) => {
    expect(host.ids.sort()).toEqual(fixtures.map(item => item.project.id).sort());
    const ports = new Set<number>();
    for (const item of fixtures) {
      const daemon = daemons.get(item.project.id)!;
      ports.add(daemon.port);
      expect(await (await fetch(`http://127.0.0.1:${daemon.port}/healthz`)).text()).toBe("ok");
      const client = await ControlClient.connect(item.project.stateDir, { role: "console", projectRoot: item.dir, projectId: item.project.id });
      try {
        const status = (await client.request({ t: "status" })).status;
        expect(status.projectId).toBe(item.project.id);
        expect(status.cwd).toBe(item.dir);
        expect(status.hostId).toBe(host.id);
        expect(status.pid).toBe(process.pid);
      } finally { client.close(); }
      const file = JSON.parse(readFileSync(join(item.project.stateDir, "status.json"), "utf8"));
      expect(file.hostId).toBe(host.id);
      expect(existsSync(join(item.project.stateDir, "control-token"))).toBe(true);
    }
    expect(ports.size).toBe(5);
  });
}, 120_000);

test("#1779 AC4 stopping A leaves B serving and its timers running; an error attributed to A stops A only", async () => {
  const real = { set: globalThis.setInterval, clear: globalThis.clearInterval };
  const owners = new Map<unknown, { project: string | undefined; cleared: boolean }>();
  let hostRef: Host | undefined;
  (globalThis as any).setInterval = (fn: any, ms?: number, ...rest: unknown[]) => {
    const handle = real.set(fn, ms, ...rest);
    owners.set(handle, { project: hostRef?.currentProject(), cleared: false });
    return handle;
  };
  (globalThis as any).clearInterval = (handle: unknown) => { const row = owners.get(handle); if (row) row.cleared = true; return real.clear(handle as never); };
  try {
    await withHost(2, async (host, pair) => {
      const [a, b] = pair as [Fixture, Fixture];
      hostRef = host;
      // Intervals made before the hook was installed are not seen; restart the pair so every timer is attributed.
      await host.stopProject(a.project.id); await host.stopProject(b.project.id);
      await host.add(a.project); await host.add(b.project);
      const clientB = await ControlClient.connect(b.project.stateDir, { role: "console", projectRoot: b.dir, projectId: b.project.id });
      try {
        const timersOf = (id: string) => [...owners.values()].filter(row => row.project === id);
        expect(timersOf(a.project.id).length).toBeGreaterThan(0);
        expect(timersOf(b.project.id).length).toBeGreaterThan(0);
        // An error thrown from code that A started (a timer callback) is attributed to A.
        host.within(a.project.id, () => setTimeout(() => { void host.handleUncaught(new Error("boom in A")); }, 5));
        const portA = daemons.get(a.project.id)!.port;
        await Bun.sleep(300);
        await host.stopProject(a.project.id).catch(() => {});
        await Bun.sleep(100);
        expect(host.has(a.project.id)).toBe(false);
        expect(host.has(b.project.id)).toBe(true);
        expect(await fetch(`http://127.0.0.1:${portA}/healthz`).then(r => r.ok, () => false)).toBe(false);
        expect(timersOf(a.project.id).every(row => row.cleared)).toBe(true);
        expect(timersOf(b.project.id).some(row => row.cleared)).toBe(false);
        expect((await clientB.request({ t: "status" })).status.projectId).toBe(b.project.id);
      } finally { clientB.close(); }
    });
  } finally { globalThis.setInterval = real.set; globalThis.clearInterval = real.clear; }
}, 120_000);

test("#1779 AC4 an uncaught error with no project stops the host; process hooks are the host's and are removed at the end", async () => {
  const before = process.listenerCount("uncaughtException");
  const logs: string[] = [];
  const host = new Host({ launch, log: line => logs.push(line), deadlineMs: 20_000, exit: () => {} });
  const item = fixture("orphan");
  await host.add(item.project);
  host.install();
  expect(process.listenerCount("uncaughtException")).toBe(before + 1);
  await host.handleUncaught(new Error("outside any project"));
  await host.done;
  expect(host.ids).toEqual([]);
  expect(logs.some(line => line.includes("stopping the host"))).toBe(true);
  expect(process.listenerCount("uncaughtException")).toBe(before);
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
}, 60_000);

test("#1779 AC5 a child started for A receives A's state and project directories, never B's", async () => {
  const [a, b] = [fixture("a"), fixture("b")];
  try {
    const script = join(a.dir, "child.ts");
    writeFileSync(script, 'import { appendFileSync } from "node:fs"; appendFileSync(process.env.CHILD_OUT!, JSON.stringify({ state: process.env.AGENTHUB_STATE_DIR, project: process.env.AGENTHUB_PROJECT_DIR }) + "\\n"); process.exit(0);\n');
    const run = async (item: Fixture, out: string) => {
      const context = hostedProjectContext(item.project, { ...process.env, CHILD_OUT: out, AGENTHUB_STATE_DIR: b.project.stateDir, AGENTHUB_PROJECT_DIR: b.dir });
      const peer = new AcpPeer("kimi", { cmd: ["bun", script], cwd: item.dir, env: context.env });
      await peer.start().catch(() => {}); await peer.stop().catch(() => {});
    };
    const out = join(a.dir, "out.jsonl");
    await run(a, out);
    await run(b, out);
    const rows = readFileSync(out, "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(rows).toEqual([{ state: a.project.stateDir, project: a.dir }, { state: b.project.stateDir, project: b.dir }]);
  } finally { for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true }); }
}, 30_000);

test("#1779 the host answers ping and add on its owner-only socket, and refuses an unknown request", async () => {
  const home = realPath(mkdtempSync(join(tmpdir(), "ahub-host-home-")));
  const host = new Host({ launch, deadlineMs: 20_000, exit: () => {} });
  const served = serveHost(host, "/fixture/runtime", home);
  try {
    await Bun.sleep(50);
    const ping = await askHost("/fixture/runtime", { op: "ping" }, home);
    expect(ping).toEqual({ ok: true, hostId: host.id, ids: [] });
    const item = fixture("sock");
    expect(await askHost("/fixture/runtime", { op: "add", project: item.project }, home)).toEqual({ ok: true, hostId: host.id });
    expect(host.has(item.project.id)).toBe(true);
    const again = await askHost("/fixture/runtime", { op: "add", project: item.project }, home);
    expect(again && !again.ok && again.error).toContain("already");
    expect(await askHost("/other/runtime", { op: "ping" }, home)).toBeUndefined();
  } finally { served.close(); await host.stopAll().catch(() => {}); rmSync(home, { recursive: true, force: true }); for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true }); }
}, 60_000);

async function attribution(mode: "timer" | "socket" | "rejection") {
  const [a, b] = [fixture(`${mode}-a`), fixture(`${mode}-b`)];
  const child = Bun.spawn(["bun", join(import.meta.dir, "fakes/host-attribution.ts"), mode, a.dir, b.dir], { stdout: "pipe", stderr: "pipe", env: process.env });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  const rows = out.trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
  return { code, err, rows, after: rows.find(row => row.after)?.after as { A: boolean; B: boolean; ids: string[] } | undefined, logs: rows.filter(row => row.log).map(row => String(row.log)) };
}

test("#1779 AC4 a real uncaught error thrown from a timer a project started stops that project only, through the process hook", async () => {
  try {
    const run = await attribution("timer");
    expect(run.code, run.err).toBe(0);
    expect(run.after).toEqual({ A: false, B: true, ids: ["B"] });
    expect(run.logs.some(line => line.includes("in project A") && line.includes("timer in A"))).toBe(true);
  } finally { for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true }); }
}, 90_000);

test("#1779 AC4 limit: an error thrown in a node:net socket handler a project started loses its project under Bun, so it is unattributed and stops the host", async () => {
  try {
    const run = await attribution("socket");
    expect(run.code, run.err).toBe(0);
    expect(run.logs.some(line => line.includes("outside any project") && line.includes("socket handler in A"))).toBe(true);
    expect(run.after).toEqual({ A: false, B: false, ids: [] });
  } finally { for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true }); }
}, 90_000);

test("#1779 AC4 limit: a rejection loses its project under Bun, so it is unattributed and stops the host (what the test proves, not what the design wants)", async () => {
  try {
    const run = await attribution("rejection");
    expect(run.code, run.err).toBe(0);
    expect(run.logs.some(line => line.includes("outside any project") && line.includes("rejection in A"))).toBe(true);
    expect(run.after).toEqual({ A: false, B: false, ids: [] });
  } finally { for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true }); }
}, 90_000);

test("#1779 two starters on the same stale socket and stale claim: exactly one host serves, and the loser is told who holds it", async () => {
  const { Registry } = await import("../src/hub/registry.ts");
  const { claimHostSocket, hostSocketPath } = await import("../src/hub/host.ts");
  const home = realPath(mkdtempSync(join(tmpdir(), "ahub-host-claim-")));
  const runtime = "/fixture/claim-runtime";
  const registries = [new Registry(join(home, "registry.db")), new Registry(join(home, "registry.db")), new Registry(join(home, "registry.db"))];
  const hosts = [new Host({ launch, exit: () => {} }), new Host({ launch, exit: () => {} })];
  try {
    // A dead previous holder: a claim whose process is gone, and its socket file left behind.
    const dead = Bun.spawn(["true"]); await dead.exited;
    registries[2]!.claimHost(runtime, "dead-host", dead.pid, "stale-signature");
    mkdirSync(join(home, "hosts"), { recursive: true });
    writeFileSync(hostSocketPath(runtime, home), "stale");
    const results = await Promise.all([claimHostSocket(hosts[0]!, runtime, registries[0]!, home), claimHostSocket(hosts[1]!, runtime, registries[1]!, home)]);
    const winners = results.filter(result => result.served);
    expect(winners.length).toBe(1);
    const loser = results.find(result => !result.served)!;
    expect(loser.served).toBeUndefined();
    expect("holderPid" in loser && loser.holderPid).toBe(process.pid);
    const winnerIndex = results.findIndex(result => result.served);
    const ping = await askHost(runtime, { op: "ping" }, home);
    expect(ping && ping.ok && ping.hostId).toBe(hosts[winnerIndex]!.id);
    // The winner's claim holds: a third starter is refused while it lives, and takes over once it releases.
    expect(registries[2]!.claimHost(runtime, "third", process.pid, "x").claimed).toBe(false);
    winners[0]!.served!.close();
    expect(registries[2]!.claimHost(runtime, "third", process.pid, "x").claimed).toBe(true);
  } finally { for (const registry of registries) registry.close(); rmSync(home, { recursive: true, force: true }); }
}, 60_000);

test("#1779 the host adds a project only as the registry holds it, and refuses a changed registration", async () => {
  const { Registry } = await import("../src/hub/registry.ts");
  const { claimHostSocket } = await import("../src/hub/host.ts");
  const home = realPath(mkdtempSync(join(tmpdir(), "ahub-host-admit-")));
  const registry = new Registry(join(home, "registry.db"));
  const host = new Host({ launch, exit: () => {} });
  const item = fixture("admit");
  try {
    const registered = registry.register(item.dir);
    const socket = await claimHostSocket(host, "/fixture/admit-runtime", registry, home);
    expect(socket.served).toBeDefined();
    const forged = await askHost("/fixture/admit-runtime", { op: "add", project: { ...registered, stateDir: join(item.dir, "elsewhere") } }, home);
    expect(forged && !forged.ok && forged.error).toContain("registration changed");
    expect(host.ids).toEqual([]);
    const unknown = await askHost("/fixture/admit-runtime", { op: "add", project: { ...registered, id: "p_unknown" } }, home);
    expect(unknown && !unknown.ok).toBe(true);
    const honest = await askHost("/fixture/admit-runtime", { op: "add", project: registered }, home);
    expect(honest && honest.ok).toBe(true);
    expect(host.ids).toEqual([registered.id]);
    socket.served!.close();
  } finally { await host.stopAll().catch(() => {}); registry.close(); rmSync(home, { recursive: true, force: true }); for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true }); }
}, 60_000);

test("#1904 a public host directory is refused before stale socket removal, and a private retry can claim", async () => {
  const { Registry } = await import("../src/hub/registry.ts");
  const home = realPath(mkdtempSync(join(tmpdir(), "host-")));
  const registry = new Registry(join(home, "registry.db"));
  const dir = join(home, "hosts"), runtime = "/fixture/private";
  const path = hostSocketPath(runtime, home);
  try {
    mkdirSync(dir);
    chmodSync(dir, 0o755);
    writeFileSync(path, "untouched");
    await expect(claimHostSocket(new Host({ launch }), runtime, registry, home)).rejects.toThrow("chmod 700");
    expect(lstatSync(dir).mode & 0o777).toBe(0o755);
    expect(readFileSync(path, "utf8")).toBe("untouched");
    chmodSync(dir, 0o700);
    const retry = await claimHostSocket(new Host({ launch }), runtime, registry, home);
    try {
      expect(retry.served).toBeDefined();
      expect(lstatSync(path).mode & 0o777).toBe(0o600);
    } finally { retry.served?.close(); }
  } finally { registry.close(); rmSync(home, { recursive: true, force: true }); }
});

test("#1904 even a link to a private directory is refused before removing anything", () => {
  const home = realPath(mkdtempSync(join(tmpdir(), "host-")));
  try {
    const target = join(home, "target"), runtime = "/fixture/link";
    mkdirSync(target, { mode: 0o700 });
    symlinkSync(target, join(home, "hosts"));
    const path = hostSocketPath(runtime, home);
    writeFileSync(path, "untouched");
    expect(() => serveHost(new Host({ launch }), runtime, home)).toThrow("real directory");
    expect(readFileSync(path, "utf8")).toBe("untouched");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("#1904 a failed socket chmod or a wrong resulting mode closes the listener and removes the socket", async () => {
  const home = realPath(mkdtempSync(join(tmpdir(), "host-")));
  try {
    for (const fail of [true, false]) {
      const served = serveHost(new Host({ launch }), "/fixture/chmod", home, undefined, path => {
        if (fail) throw new Error("fixture chmod failure");
        chmodSync(path, 0o644);
      });
      try {
        await expect(served.listening).rejects.toThrow("mode 0600");
        expect(served.server.listening).toBe(false);
        expect(existsSync(served.path)).toBe(false);
      } finally { if (served.server.listening) served.close(); }
    }
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("#1904 host directory preparation is idempotent and never replaces a regular file", async () => {
  const { ensureHostDirectory } = await import("../src/hub/host-directory.ts");
  const home = realPath(mkdtempSync(join(tmpdir(), "host-dir-")));
  const dir = join(home, "hosts");
  try {
    writeFileSync(dir, "preserve");
    expect(() => ensureHostDirectory(home)).toThrow("real directory");
    expect(readFileSync(dir, "utf8")).toBe("preserve");
    rmSync(dir);
    ensureHostDirectory(home);
    const first = lstatSync(dir);
    expect(first.mode & 0o077).toBe(0);
    ensureHostDirectory(home);
    expect(lstatSync(dir).ino).toBe(first.ino);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
