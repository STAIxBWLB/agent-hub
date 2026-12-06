import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COMPAT, piCommand } from "../src/adapters/compat.ts";
import { DEFAULT_CONFIG, startDaemon } from "../src/hub/daemon.ts";
import { realPath } from "../src/hub/project.ts";
import { installPinnedPi } from "../src/pi/install.ts";
import { PI_PACKAGE, piInstallRoot, readPiPin } from "../src/pi/pin.ts";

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
