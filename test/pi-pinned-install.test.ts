import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COMPAT, piCommand } from "../src/adapters/compat.ts";
import { piInstallReceiptLines } from "../src/cli/agents.ts";
import { ControlClient, PROTOCOL } from "../src/hub/control-client.ts";
import { shellQuote } from "../src/cli/shell-quote.ts";
import { processSignature } from "../src/pi/process-signature.ts";
import { DEFAULT_CONFIG, startDaemon } from "../src/hub/daemon.ts";
import { Registry } from "../src/hub/registry.ts";
import { realPath } from "../src/hub/project.ts";
import { installPinnedPi } from "../src/pi/install.ts";
import { PI_PACKAGE, piInstallRoot, readPiPin } from "../src/pi/pin.ts";
import { gitProject } from "./fakes/git-project.ts";

async function fakePinnedArchive(version: string, traceFile?: string) {
  const manifest = JSON.stringify({ name: PI_PACKAGE, version, bin: { pi: "cli.js" } });
  const traceLine = traceFile
    ? `const { appendFileSync } = await import("node:fs"); appendFileSync(${JSON.stringify(traceFile)}, ${JSON.stringify(version + "\n")});`
    : "";
  const cli = `#!${process.execPath}
if (process.argv.includes("--version")) {
  console.log(${JSON.stringify(version)});
  process.exit(0);
}
${traceLine}
await import(${JSON.stringify(join(import.meta.dir, "fakes/pi-rpc.ts"))});`;
  const data = Buffer.from(await new Bun.Archive({
    "package/package.json": manifest,
    "package/cli.js": cli,
  }, { compress: "gzip" }).bytes());
  const integrity = "sha512-" + createHash("sha512").update(data).digest("base64");
  const tarball = `https://registry.npmjs.org/pi-fixture-${version}.tgz`;
  const fetchArtifact = (digest: string) => (async (url: string | URL | Request) =>
    String(url) === tarball
      ? new Response(new Uint8Array(data))
      : Response.json({ name: PI_PACKAGE, version, dist: { tarball, integrity: digest } })) as typeof fetch;
  let installs = 0;
  const install = async (prefix: string) => {
    installs++;
    const pkg = join(prefix, "node_modules", PI_PACKAGE);
    mkdirSync(pkg, { recursive: true });
    mkdirSync(join(prefix, "node_modules", ".bin"));
    writeFileSync(join(pkg, "package.json"), manifest);
    writeFileSync(join(pkg, "cli.js"), cli, { mode: 0o755 });
    symlinkSync(join("..", PI_PACKAGE, "cli.js"), join(prefix, "node_modules", ".bin", "pi"));
  };
  return { integrity, fetchArtifact, install, getInstalls: () => installs, data, tarball };
}

test("#2258 Pi install scopes every action to the selected project and checks its running release", async () => {
  const home = realPath(mkdtempSync(join(tmpdir(), "pi-receipt-")));
  const a = join(home, "A"), b = join(home, "B's project"), state = join(b, ".agenthub/state");
  const runtime = join(home, "runtime/plugins/agent-hub"), pluginBundle = join(runtime, "server.js");
  const local = join(b, ".agenthub/config.local.json"), shared = join(b, ".agenthub/config.json");
  const override = JSON.stringify({ pi: { cmd: ["pi-override"] } });
  const version = [...COMPAT.pi.verified].sort(Bun.semver.order).at(-1)!;
  const prefix = "ahub --project " + shellQuote(b);
  const status = { cwd: b, instanceId: "fixture", version: "0.62.0", pluginBundle, retainedConfig: [] as { key: string }[] };
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0,
    fetch(req, server) { if (server.upgrade(req)) return; return new Response("unexpected"); },
    websocket: { message(sock, raw) {
      const { t, rid } = JSON.parse(String(raw));
      sock.send(JSON.stringify(t === "hello"
        ? { t: "welcome", rid, ok: true, cwd: b, projectId: "fixture", instanceId: status.instanceId, protocol: PROTOCOL, features: [] }
        : t === "status" ? { t, rid, status } : { t: "reply", rid, ok: false }));
    } } });
  try {
    mkdirSync(join(a, ".agenthub"), { recursive: true });
    mkdirSync(state, { recursive: true });
    gitProject(a);
    gitProject(b);
    writeFileSync(join(a, ".agenthub/config.local.json"), override);
    mkdirSync(runtime, { recursive: true });
    writeFileSync(pluginBundle, "");
    const table = (verified: string[], release = status.version) => writeFileSync(join(runtime, "compat.json"),
      JSON.stringify({ schemaVersion: 1, release, entries: { pi: { verified, gate: "contract" } } }));
    writeFileSync(join(state, "control-token"), "fixture-token");
    writeFileSync(join(state, "status.json"), JSON.stringify({ ...status, controlPort: server.port, protocol: PROTOCOL,
      projectId: "fixture", pid: process.pid, pidSignature: processSignature(process.pid) }));

    // The CLI rechecks the registry artifact even for an existing install. Serve only the fixture in its process.
    const archive = await fakePinnedArchive(version);
    await installPinnedPi(version, { home, install: archive.install, fetch: archive.fetchArtifact(archive.integrity) });
    const preload = join(home, "registry.js");
    writeFileSync(preload, `globalThis.fetch = async url => String(url) === ${JSON.stringify(archive.tarball)}
      ? new Response(Buffer.from("${archive.data.toString("base64")}", "base64"))
      : Response.json(${JSON.stringify({ name: PI_PACKAGE, version, dist: { tarball: archive.tarball, integrity: archive.integrity } })});`);
    const install = async (selector = b, expectedPrefix = prefix) => {
      const child = Bun.spawn([process.execPath, "--preload", preload, join(import.meta.dir, "../src/cli/main.ts"),
        ...(selector ? ["--project", selector] : []), "agents", "install", "pi", version], { cwd: selector ? a : b, stdout: "pipe", stderr: "pipe", stdin: "ignore",
        env: { HOME: home, AGENTHUB_HOME: home, AMEM_HOME: home, PATH: "/usr/bin:/bin", NO_COLOR: "1" } });
      const [exit, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      expect(exit, err).toBe(0);
      expect(out).toContain(`Pi ${version} pinned`);
      expect(out.replaceAll(expectedPrefix, "")).not.toMatch(/\bahub (?:pi|settings|upgrade|--project)\b/);
      return out;
    };
    table(["1.9.1"]);
    const older = await install();
    expect(older).toContain("does not verify");
    expect(older.split(prefix).length).toBe(2);
    expect(older).toContain(prefix + " upgrade");
    expect(older).not.toContain("No hub restart");
    table([version], "0.99.0");
    expect(await install()).toContain("unconfirmed");
    table([version]);
    expect(await install()).toContain("No hub restart is needed; the next Pi start (" + prefix + " pi)");
    writeFileSync(local, override);
    expect(await install()).toContain(prefix + " settings edit config.local.json remove pi.cmd");
    writeFileSync(shared, override);
    const both = await install();
    expect(both).toContain("config.json");
    expect(both).toContain("config.local.json");
    expect(both).toContain(prefix + " settings reload");
    rmSync(local);
    const sharedOnly = await install();
    expect(sharedOnly).toContain("config.json");
    expect(sharedOnly).not.toContain("config.local.json");
    expect(Bun.spawnSync(["git", "add", ".agenthub/config.json"], { cwd: b }).exitCode).toBe(0);
    expect(await install()).toContain("No hub restart is needed");
    status.retainedConfig = [{ key: "pi.cmd" }];
    const retained = await install();
    expect(retained).toContain("unconfirmed");
    expect(retained).toContain(prefix + " settings reload");
    status.retainedConfig = [];
    writeFileSync(local, "{");
    const unreadable = await install();
    expect(unreadable).toContain("unconfirmed");
    expect(unreadable).toContain(prefix + " settings reload");
    rmSync(local);
    rmSync(join(state, "status.json"));
    const offline = await install();
    expect(offline).toContain("unconfirmed");
    expect(offline).not.toContain("No hub restart");

    // Exercise a real status reply (no "ok" flag), project-id selection, and the unqualified form.
    const registry = new Registry(join(home, "registry.db"));
    let projectId: string;
    try { projectId = registry.register(b, state).id; } finally { registry.close(); }
    const previousHome = process.env.AGENTHUB_HOME;
    process.env.AGENTHUB_HOME = home;
    try {
      const daemon = await startDaemon({ cwd: b, stateDir: state, projectId, controlPort: 0, codexAppPort: 0, codexProxyPort: 0,
        configWatch: false, agentDrift: false, config: { ...DEFAULT_CONFIG, memory: { ...DEFAULT_CONFIG.memory, enabled: false } } });
      try {
        const scoped = "ahub --project " + projectId;
        expect(await install(projectId, scoped)).toContain("No hub restart is needed; the next Pi start (" + scoped + " pi)");
        expect(await install("", "ahub")).toContain("No hub restart is needed; the next Pi start (ahub pi)");
      } finally { await daemon.stop(); }
    } finally {
      if (previousHome === undefined) delete process.env.AGENTHUB_HOME; else process.env.AGENTHUB_HOME = previousHome;
    }
  } finally { server.stop(true); rmSync(home, { recursive: true, force: true }); }
}, 30_000);

test("an exact verified Pi can be installed and adopted, and integrity failures preserve selection", async () => {
  const home = realPath(mkdtempSync(join(tmpdir(), "pi-install-")));
  const ordered = [...COMPAT.pi.verified].sort(Bun.semver.order);
  const version = ordered[0]!, newest = ordered.at(-1)!;
  const manifest = JSON.stringify({ name: PI_PACKAGE, version, bin: { pi: "cli.js" } });
  const cli = `#!${process.execPath}
if (process.argv.includes("--version")) {
  console.log(${JSON.stringify(version)});
  process.exit(0);
}
await import(${JSON.stringify(join(import.meta.dir, "fakes/pi-rpc.ts"))});`;
  const data = Buffer.from(await new Bun.Archive({
    "package/package.json": manifest,
    "package/cli.js": cli,
  }, { compress: "gzip" }).bytes());
  const integrity = "sha512-" + createHash("sha512").update(data).digest("base64");
  const tarball = "https://registry.npmjs.org/pi-fixture.tgz";
  const fetchArtifact = (digest: string) => (async (url: string | URL | Request) =>
    String(url) === tarball
      ? new Response(new Uint8Array(data))
      : Response.json({ name: PI_PACKAGE, version, dist: { tarball, integrity: digest } })) as typeof fetch;
  let installs = 0;
  const install = async (prefix: string) => {
    installs++;
    const pkg = join(prefix, "node_modules", PI_PACKAGE);
    mkdirSync(pkg, { recursive: true });
    mkdirSync(join(prefix, "node_modules", ".bin"));
    writeFileSync(join(pkg, "package.json"), manifest);
    writeFileSync(join(pkg, "cli.js"), cli, { mode: 0o755 });
    symlinkSync(join("..", PI_PACKAGE, "cli.js"), join(prefix, "node_modules", ".bin", "pi"));
  };
  const root = piInstallRoot(home);
  const record = join(root, "current.json");
  try {
    const opts = { home, install, fetch: fetchArtifact(integrity) };
    await expect(installPinnedPi("latest", opts)).rejects.toMatchObject({ causeCode: "input" });
    await expect(installPinnedPi(version, { ...opts, fetch: fetchArtifact("sha512-AAAA") })).rejects.toMatchObject({ causeCode: "integrity" });
    expect(existsSync(record)).toBe(false);
    const selected = await installPinnedPi(version, opts);
    expect(readPiPin(COMPAT.pi.verified, home)).toEqual(selected);
    expect(piCommand(["pi", "--explicit"])).toEqual(["pi", "--explicit"]);
    expect(await installPinnedPi(version, opts)).toEqual(selected);
    expect(installs).toBe(1);

    const bin = join(home, "bin"), project = join(home, "project"), stateDir = join(project, "state");
    mkdirSync(bin);
    mkdirSync(project);
    writeFileSync(join(bin, "pi"), "#!/bin/sh\n[ -z \"$GITHUB_TOKEN\" ] || exit 1\nprintf '9.9.9\\n'\n", { mode: 0o755 });
    const env = { HOME: home, AGENTHUB_HOME: home, AMEM_HOME: home, PATH: `${bin}:/usr/bin:/bin`,
      AGENTHUB_STATE_DIR: stateDir, AGENTHUB_PROJECT_DIR: project, AGENTHUB_OMNIROUTE_URL: "http://127.0.0.1:9/v1", GITHUB_TOKEN: "test-token" };
    const run = (args: string[], overrides = {}) => Bun.spawnSync(
      [process.execPath, join(import.meta.dir, "../src/cli/main.ts"), ...args], { cwd: project, env: { ...env, ...overrides } });
    const previousHome = process.env.AGENTHUB_HOME;
    process.env.AGENTHUB_HOME = home;
    try {
      const daemon = await startDaemon({ cwd: project, stateDir, projectId: "pi-pin", instanceId: "pi-pin",
        controlPort: 0, codexAppPort: 0, codexProxyPort: 0, snapshotClock: () => 0,
        config: { ...DEFAULT_CONFIG, memory: { ...DEFAULT_CONFIG.memory, enabled: false },
          pi: { ...DEFAULT_CONFIG.pi, enabled: true },
          peers: { ...DEFAULT_CONFIG.peers, pi: { ...DEFAULT_CONFIG.peers.pi, start_mode: "headless" } } } });
      try {
        // The daemon handles the CLI request on this test's event loop.
        const launch = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli/main.ts"), "pi", "--headless"],
          { cwd: project, env, stdout: "pipe", stderr: "pipe" });
        const [exit, out, err] = await Promise.all([launch.exited, new Response(launch.stdout).text(), new Response(launch.stderr).text()]);
        expect({ exit, error: exit === 0 ? "" : out + err }).toEqual({ exit: 0, error: "" });
        expect(daemon.bus.stateOf("pi")).toBe("idle");
      } finally { await daemon.stop(); }
    } finally {
      if (previousHome === undefined) delete process.env.AGENTHUB_HOME;
      else process.env.AGENTHUB_HOME = previousHome;
    }
    const agents = run(["agents", "--json"]);
    expect(agents.exitCode).toBe(0);
    expect(JSON.parse(agents.stdout.toString()).find((row: { id: string }) => row.id === "pi"))
      .toMatchObject({ executable: selected.command, version, state: "verified" });
    const doctor = run(["doctor", "--json"]);
    const rows = JSON.parse(doctor.stdout.toString());
    expect(rows).toContainEqual(expect.objectContaining({ name: "Pi install", detail: `PATH Pi 9.9.9, hub-pinned Pi ${version}, newest verified ${newest}` }));
    expect(rows).toContainEqual(expect.objectContaining({ name: "Pi install command", detail: `ahub agents install pi ${newest}` }));
    expect(run(["agents", "install", "pi", version], { AGENTHUB_PEER_ID: "codex" }).exitCode).not.toBe(0);
    const prior = readFileSync(record, "utf8");
    writeFileSync(join(root, version, "node_modules", PI_PACKAGE, "cli.js"), "different");
    await expect(installPinnedPi(version, opts)).rejects.toMatchObject({ causeCode: "integrity" });
    expect(readFileSync(record, "utf8")).toBe(prior);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("piInstallReceiptLines reports no-restart adoption and warns when pi.cmd overrides the pin", () => {
  const pinned = { version: COMPAT.pi.verified.at(-1)!, command: "/hub/agents/pi/current/bin/pi" };
  expect(piInstallReceiptLines(pinned, false)).toEqual([
    `Pi ${pinned.version} pinned at ${pinned.command}`,
    "No hub restart is needed; the next Pi start (ahub pi) uses this pin.",
  ]);
  expect(piInstallReceiptLines(pinned, true)).toEqual([
    `Pi ${pinned.version} pinned at ${pinned.command}`,
    "This project sets pi.cmd, which overrides the hub pin. To use the hub pin without restarting the hub, run: ahub settings edit config.local.json remove pi.cmd",
  ]);
});

test("installing a pinned Pi or removing explicit pi.cmd applies on the next Pi start without restarting the hub", async () => {
  const home = realPath(mkdtempSync(join(tmpdir(), "pi-live-pin-")));
  const ordered = [...COMPAT.pi.verified].sort(Bun.semver.order);
  const older = ordered[0]!, newest = ordered.at(-1)!;
  const trace = join(home, "launch-trace.txt");
  const bin = join(home, "bin"), project = join(home, "project-no-cmd"), stateDir = join(project, ".agenthub/state");
  mkdirSync(bin);
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(bin, "pi"), "#!/bin/sh\nprintf '9.9.9\\n'\n", { mode: 0o755 });
  const env = { HOME: home, AGENTHUB_HOME: home, AMEM_HOME: home, PATH: `${bin}:/usr/bin:/bin`,
    AGENTHUB_STATE_DIR: stateDir, AGENTHUB_PROJECT_DIR: project, AGENTHUB_OMNIROUTE_URL: "http://127.0.0.1:9/v1" };
  const cli = (cwd: string, overrides: Record<string, string> = {}) => {
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli/main.ts"), "pi", "--headless"],
      { cwd, env: { ...env, ...overrides }, stdout: "pipe", stderr: "pipe" });
    return Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
      .then(([exit, out, err]) => ({ exit, text: out + err }));
  };
  const previousHome = process.env.AGENTHUB_HOME, previousPath = process.env.PATH;
  process.env.AGENTHUB_HOME = home;
  process.env.PATH = env.PATH;
  try {
    // 1. Daemon started with no pin and unverified PATH pi; install newest pin live without restarting the hub.
    const daemon = await startDaemon({ cwd: project, stateDir, projectId: "pi-live-pin", instanceId: "pi-live-pin",
      controlPort: 0, codexAppPort: 0, codexProxyPort: 0, snapshotClock: () => 0, configWatch: false, agentDrift: false,
      config: { ...DEFAULT_CONFIG, memory: { ...DEFAULT_CONFIG.memory, enabled: false },
        pi: { ...DEFAULT_CONFIG.pi, enabled: true },
        peers: { ...DEFAULT_CONFIG.peers, pi: { ...DEFAULT_CONFIG.peers.pi, start_mode: "headless" } } } });
    try {
      const before = await cli(project);
      expect(before.exit).not.toBe(0);
      expect(before.text).toContain("ahub agents trust pi 9.9.9");

      const archive = await fakePinnedArchive(newest, trace);
      await installPinnedPi(newest, { home, install: archive.install, fetch: archive.fetchArtifact(archive.integrity) });

      const after = await cli(project);
      expect(after).toEqual({ exit: 0, text: expect.any(String) });
      expect(daemon.bus.stateOf("pi")).toBe("idle");
      expect(readFileSync(trace, "utf8").trim().split("\n")).toEqual([newest]);
    } finally { await daemon.stop(); }

    // 2. Daemon started with explicit pi.cmd pointing to older verified Pi; removing pi.cmd live switches to newest pin without hub restart.
    const project2 = join(home, "project-with-cmd"), stateDir2 = join(project2, ".agenthub/state");
    mkdirSync(stateDir2, { recursive: true });
    gitProject(project2);
    const olderScript = join(home, "older-pi.ts");
    writeFileSync(olderScript, `import { appendFileSync } from "node:fs";
if (process.argv.includes("--version")) { console.log(${JSON.stringify(older)}); process.exit(0); }
appendFileSync(${JSON.stringify(trace)}, ${JSON.stringify(older + "\n")});
await import(${JSON.stringify(join(import.meta.dir, "fakes/pi-rpc.ts"))});`);
    writeFileSync(join(project2, ".agenthub/config.local.json"), JSON.stringify({
      memory: { enabled: false },
      pi: { enabled: true, cmd: [process.execPath, olderScript] },
      peers: { pi: { start_mode: "headless" } },
    }, null, 2));
    const daemon2 = await startDaemon({ cwd: project2, stateDir: stateDir2, projectId: "pi-live-cmd", instanceId: "pi-live-cmd",
      controlPort: 0, codexAppPort: 0, codexProxyPort: 0, snapshotClock: () => 0, configWatch: false, agentDrift: false });
    const consoleClient = await ControlClient.connect(stateDir2, { role: "console" });
    try {
      const firstLaunch = await cli(project2, { AGENTHUB_STATE_DIR: stateDir2, AGENTHUB_PROJECT_DIR: project2 });
      expect(firstLaunch.exit).toBe(0);
      expect(readFileSync(trace, "utf8").trim().split("\n")).toEqual([newest, older]);

      expect((await consoleClient.request({ t: "peer_stop", peer: "pi" })).ok).toBe(true);
      const view = await consoleClient.request({ t: "config_edit_get" });
      const removed = await consoleClient.request({
        t: "config_edit_apply",
        edit: { file: "config.local.json", revision: view.revisions["config.local.json"], set: [{ path: ["pi", "cmd"], value: null }] },
        confirm: "pi.cmd",
      });
      expect(removed.ok).toBe(true);
      expect(removed.restartPending).not.toContain("pi.cmd");

      const secondLaunch = await cli(project2, { AGENTHUB_STATE_DIR: stateDir2, AGENTHUB_PROJECT_DIR: project2 });
      expect(secondLaunch.exit).toBe(0);
      expect(readFileSync(trace, "utf8").trim().split("\n")).toEqual([newest, older, newest]);
    } finally { consoleClient.close(); await daemon2.stop(); }
  } finally {
    if (previousHome === undefined) delete process.env.AGENTHUB_HOME; else process.env.AGENTHUB_HOME = previousHome;
    if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath;
    rmSync(home, { recursive: true, force: true });
  }
});
