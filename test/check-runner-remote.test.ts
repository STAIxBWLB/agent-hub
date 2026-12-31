import { afterEach, expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, writeFile, chmod, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { processTable } from "../src/hub/child-process.ts";
import { hubGitSync } from "../src/hub/git.ts";
import { realPath } from "../src/hub/project.ts";
import { createHash } from "node:crypto";
import { ContainerRunner, RemoteRunner, dependencyKey, dependencyManifest, dependencyVolume, KEEP_DEPENDENCY_VOLUMES, remoteRunnerTransport, remoteRunnerConfig, remoteDockerArgs, remoteArchiveArgs, type ContainerCommand, type RunnerOptions } from "../src/hub/check-runner.ts";
const remote = { host: "fixture@runner.reserved.invalid", image: "registry.reserved.invalid/check@sha256:" + "a".repeat(64), root: "/reserved/check-root" };
const cleanup: (() => unknown | Promise<unknown>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
async function fixture(options: Partial<RunnerOptions> = {}, failure?: string) {
  const root = realPath(await mkdtemp(join(tmpdir(), "ahub-remote-fixture-"))), project = join(root, "project"), calls: string[][] = [];
  await mkdir(project); cleanup.push(() => rm(root, { recursive: true, force: true }));
  const git = (...args: string[]) => { const result = hubGitSync(["-C", project, ...args], { encoding: "utf8" }); if (result.status !== 0) throw Error("fixture git failed"); return result.stdout.trim(); };
  git("init", "-q"); git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.invalid");
  await mkdir(join(project, "test/nested"), { recursive: true });
  await writeFile(join(project, "test/nested/example.test.ts"), "test('exact commit',()=>{});\n");
  await writeFile(join(project, "bun.lock"), "committed-lock\n"); await writeFile(join(project, "denied.txt"), "withheld");
  await writeFile(join(project, "executable.sh"), "#!/bin/sh\nexit 0\n"); await chmod(join(project, "executable.sh"), 0o755);
  git("add", "."); git("commit", "-qm", "test: synthetic source");
  await mkdir(join(project, "node_modules")); await writeFile(join(project, "node_modules/mac-only.bin"), "DO_NOT_COPY_MAC_DEPS");
  const archives: { container: string; data: Buffer }[] = [];
  const active = new Map<string, Record<string, string>>();
  // Fake Docker volumes: labels, a creation tick and whether the preparation marker was written into them.
  const volumes = new Map<string, { labels: Record<string, string>; created: number; ready: boolean }>();
  const mounts = new Map<string, string>();
  let tick = 0;
  const volumeOf = (args: string[]) => { const mount = args[args.indexOf("--mount") + 1]; return mount?.match(/src=([^,]+)/)?.[1]; };
  const command: ContainerCommand = async (args, opt) => {
    calls.push(args);
    if (failure === "ssh") throw Error(`${remote.host} ${remote.root} private SSH failure`);
    if (args[0] === "volume") {
      const labelValue = (name: string) => { const at = args.findIndex((value, i) => args[i - 1] === "--label" && value.startsWith(name + "=")); return at < 0 ? "" : args[at]!.slice(name.length + 1); };
      if (args[1] === "create") {
        if (failure === "volume-create") return { code: 1, stdout: "" };
        const name = args.at(-1)!; if (!volumes.has(name)) volumes.set(name, { labels: { "agenthub.deps.project": labelValue("agenthub.deps.project"), "agenthub.deps.key": labelValue("agenthub.deps.key") }, created: ++tick, ready: false });
        return { code: 0, stdout: name };
      }
      if (args[1] === "rm") { volumes.delete(args[2]!); return { code: 0, stdout: "" }; }
      if (args[1] === "ls") return { code: 0, stdout: [...volumes.keys()].join("\n") };
      if (args[1] === "inspect") {
        const names = args.slice(2, args.indexOf("--format")), format = args[args.indexOf("--format") + 1]!;
        const rows = names.filter(name => volumes.has(name)); if (!rows.length) return { code: 1, stdout: "" };
        return { code: 0, stdout: rows.map(name => { const v = volumes.get(name)!; return format.includes('"name"') ? JSON.stringify({ name, created: new Date(1_000_000 + v.created * 1000).toISOString(), project: v.labels["agenthub.deps.project"], key: v.labels["agenthub.deps.key"] }) : JSON.stringify({ project: v.labels["agenthub.deps.project"], key: v.labels["agenthub.deps.key"] }); }).join("\n") };
      }
    }
    if (args[0] === "version") return { code: failure === "docker" ? 1 : 0, stdout: JSON.stringify({ Version: "27.4.1", Os: "linux", Arch: "arm64" }) };
    if (args[0] === "image") return { code: 0, stdout: JSON.stringify({ digests: failure === "image" ? [] : [remote.image], arch: "amd64", os: "linux" }) };
    if (args[0] === "run") {
      const name = args[args.indexOf("--name") + 1]!, labels: Record<string, string> = {};
      for (let i = 0; i < args.length; i++) if (args[i] === "--label") { const value = args[i + 1]!, at = value.indexOf("="); labels[value.slice(0, at)] = value.slice(at + 1); }
      const volume = volumeOf(args); if (volume) mounts.set(name, volume);
      if (args.includes("--detach")) active.set(name, labels);
      else if (volume && args.includes("-e") && args.at(-1)?.includes("agenthub-deps-ready")) {
        const state = volumes.get(volume); return { code: state?.ready ? 0 : 2, stdout: "" };
      }
    }
    if (args[0] === "exec" && opt?.input) {
      const container = args[args.indexOf("65532:65532") + 1]!;
      archives.push({ container, data: Buffer.from(await new Response(opt.input).arrayBuffer()) });
    } else if (args[0] === "exec" && args.at(-1)?.includes("AHUB_REMOTE_READY")) return { code: failure === "probe" ? 1 : 0, stdout: JSON.stringify({ marker: "AHUB_REMOTE_READY", arch: failure === "arch" ? "arm64" : "x64", platform: "linux", bun: "1.4.2" }) };
    else if (args[0] === "exec" && args.at(-1)?.includes("agenthub-deps-ready")) { const volume = mounts.get(args[args.indexOf("--workdir") + 2]!); if (volume && volumes.has(volume)) volumes.get(volume)!.ready = failure !== "install-marker"; return { code: 0, stdout: "" }; }
    else if (args[0] === "exec" && args.includes("install")) return { code: failure === "install" ? 1 : 0, stdout: "" };
    else if (args[0] === "exec") { opt?.output?.(Buffer.from(`public output ${remote.host} ${remote.root} split ${remote.host.split("@").join(" ")}\n`)); return { code: 0, stdout: "" }; }
    if (args[0] === "rm" && (failure !== "cleanup" || args[1]!.startsWith("agenthub-check-probe-"))) active.delete(args[1]!);
    if (args[0] === "ps") {
      const nameFilter = args.find(value => value.startsWith("name=^/"))?.slice("name=^/".length, -1);
      const projectFilter = args.find(value => value.startsWith("label=agenthub.project="))?.slice("label=agenthub.project=".length);
      return { code: 0, stdout: [...active].filter(([name, labels]) => (!nameFilter || name === nameFilter) && (!projectFilter || labels["agenthub.project"] === projectFilter)).map(([name, labels]) => JSON.stringify({ id: name, project: labels["agenthub.project"] ?? "", hub: labels["agenthub.hub"] ?? "", run: labels["agenthub.run"] ?? "", probe: labels["agenthub.probe"] ?? "" })).join("\n") };
    }
    return { code: 0, stdout: "" };
  };
  const settings: RunnerOptions = { projectDir: project, stateDir: join(root, "state"), storageDir: join(root, "storage"), projectKey: "fixture", enabled: true, remote, isDenied: path => path === "denied.txt", signature: () => "fixture-signature", command, ...options };
  // Transport-only component: this intentionally does not grant production RemoteRunner dependency readiness.
  const runner = new ContainerRunner(settings, remoteRunnerTransport(settings));
  cleanup.push(() => runner.stopAll());
  return { root, project, git, runner, calls, command, settings, archives, volumes, archive: () => archives.findLast(entry => !entry.container.startsWith("agenthub-check-probe-"))?.data ?? Buffer.alloc(0), request: { task: 1, owner: "pi", generation: 2, updated: 3, ref: "HEAD", check: "test" as const, files: ["test/nested/example.test.ts"] } };
}

test("remote checks stream exact Git source with readable non-root modes and no Mac dependencies", async () => {
  const previous = process.umask(0o077);
  try {
    const f = await fixture(), head = f.git("rev-parse", "HEAD");
    await writeFile(join(f.project, "test/nested/example.test.ts"), "dirty-working-tree");
    await writeFile(join(f.project, "bun.lock"), "different-host-lock");
    const result = await f.runner.start(f.request).done;
    expect(result).toMatchObject({ sha: head, runner: "remote", image: "sha256:" + "a".repeat(64), dependency_files: 0, excluded: 1, exit: 0, platform: "linux/amd64 (remote docker 27.4.1)" });
    const archive = f.archive(); expect(archive.length).toBeGreaterThan(0);
    // Fixed first GNU header only, not an archive parser: normalized ownership cannot leak the Mac account.
    expect(Number.parseInt(archive.subarray(108, 116).toString().replaceAll(String.fromCharCode(0), "").trim(), 8)).toBe(65532);
    expect(Number.parseInt(archive.subarray(116, 124).toString().replaceAll(String.fromCharCode(0), "").trim(), 8)).toBe(65532);
    for (const name of [archive.subarray(265, 297).toString(), archive.subarray(297, 329).toString()]) expect(["", "check", "65532"]).toContain(name.replaceAll(String.fromCharCode(0), ""));
    for (const metadata of ["LIBARCHIVE.xattr", "SCHILY.xattr", "com.apple.", "._source-proof"]) expect(archive.includes(Buffer.from(metadata))).toBe(false);
    const listing = spawnSync("tar", ["-tvf", "-"], { input: archive, encoding: "utf8" });
    expect(listing.status).toBe(0); expect(listing.stdout).toMatch(/-rw-r--r--.*example\.test\.ts/); expect(listing.stdout).toMatch(/-rwxr-xr-x.*executable\.sh/);
    for (const line of listing.stdout.split("\n").filter(line => line.startsWith("d"))) expect(line.slice(0, 10)).toBe("drwxr-xr-x");
    expect(archive.includes(Buffer.from("exact commit"))).toBe(true); expect(archive.includes(Buffer.from("dirty-working-tree"))).toBe(false);
    expect(listing.stdout).not.toContain("node_modules"); expect(archive.includes(Buffer.from("DO_NOT_COPY_MAC_DEPS"))).toBe(false); expect(listing.stdout).not.toContain("denied.txt");
    const transfer = f.calls.find(args => args[0] === "exec" && args.includes("tar") && !args.some(value => value.startsWith("agenthub-check-probe-")))!;
    expect(transfer.slice(0, 4)).toEqual(["exec", "-i", "--user", "65532:65532"]); expect(transfer.slice(-6)).toEqual(["tar", "--no-same-owner", "-xf", "-", "-C", "/work"]);
    expect(f.calls.some(args => args[0] === "cp")).toBe(false);
    expect(JSON.stringify(result)).not.toContain(remote.host); expect(JSON.stringify(result)).not.toContain(remote.root); expect(result.tail).toContain("public output"); for (const part of remote.host.split("@")) expect(result.tail).not.toContain(part); expect(result.output_withheld).toBe(true);
    const output = await readFile(join(f.root, "storage/fixture", result.run, "output.log"), "utf8"); expect(output).not.toContain(remote.host); expect(output).not.toContain(remote.root);
    // The preparation container is the only place that installs, on the committed lockfile, never the Mac's.
    expect(f.calls.filter(args => args.includes("install"))).toEqual([["exec", "--user", "65532:65532", "--workdir", "/work", result.container, "bun", "install", "--frozen-lockfile"]]);
  } finally { process.umask(previous); }
});

const isCheckRun = (args: string[]) => args[0] === "run" && args.includes("--detach") && !args.some(value => value.startsWith("agenthub-check-probe-"));
const mountOf = (args: string[]) => args[args.indexOf("--mount") + 1]!;

test("remote check run is hardened, offline and mounts only the prepared lockfile-keyed volume read-only", async () => {
  const f = await fixture(), result = await f.runner.start(f.request).done;
  const args = f.calls.filter(isCheckRun).at(-1)!;
  for (const [flag, value] of [["--network", "none"], ["--user", "65532:65532"], ["--cap-drop", "ALL"], ["--security-opt", "no-new-privileges"], ["--cpus", "4"], ["--memory", "4g"], ["--pids-limit", "64"]]) expect(args[args.indexOf(flag!) + 1]).toBe(value!);
  expect(args).toContain("--read-only"); expect(args).toContain(remote.image);
  expect(args.filter((_, index) => args[index - 1] === "--tmpfs")).toEqual(expect.arrayContaining([expect.stringContaining("/work:"), expect.stringContaining("/home/check:"), expect.stringContaining("/tmp:")]));
  const lock = createHash("sha256").update("committed-lock\n").digest("hex");
  const key = dependencyKey({ lockfile: lock, manifest: createHash("sha256").digest("hex"), bun: "1.4.2", arch: "amd64", image: "sha256:" + "a".repeat(64) });
  expect(result.lockfile).toBe(lock);
  expect(mountOf(args)).toBe(`type=volume,src=${dependencyVolume("fixture", key)},dst=/work/node_modules,readonly`);
  expect(args.filter(value => value === "--mount")).toHaveLength(1);
  expect(args.some(arg => arg.startsWith("type=bind") || arg.includes(remote.root) || arg.includes(f.project))).toBe(false);
  expect(args).not.toContain("--env=BUN_INSTALL_CACHE_DIR"); expect(args.join(" ")).not.toContain("BUN_INSTALL_CACHE_DIR");
  expect(f.calls.find(args => args[0] === "exec" && args.includes("test"))?.slice(-3)).toEqual(["bun", "test", "test/nested/example.test.ts"]);
});

test("dependency volume names derive from lockfile, Bun version, architecture and image, per project", () => {
  const base = { lockfile: "l".repeat(64), manifest: "p".repeat(64), bun: "1.4.2", arch: "amd64", image: "sha256:" + "a".repeat(64) };
  const name = (key: string, project = "fixture") => dependencyVolume(project, key);
  const same = name(dependencyKey(base));
  expect(name(dependencyKey({ ...base }))).toBe(same);
  expect(same).toMatch(/^agenthub-check-deps-fixture-[a-f0-9]{32}$/);
  for (const change of [{ lockfile: "m".repeat(64) }, { manifest: "q".repeat(64) }, { bun: "1.4.3" }, { arch: "arm64" }, { image: "sha256:" + "b".repeat(64) }]) expect(name(dependencyKey({ ...base, ...change }))).not.toBe(same);
  expect(name(dependencyKey(base), "other")).not.toBe(same);
  // Fields cannot be shifted across a boundary to collide.
  expect(dependencyKey({ ...base, lockfile: "ab", bun: "c" })).not.toBe(dependencyKey({ ...base, lockfile: "a", bun: "bc" }));
});

async function commitFile(f: Awaited<ReturnType<typeof fixture>>, path: string, content: string) {
  await mkdir(join(f.project, path, ".."), { recursive: true }); await writeFile(join(f.project, path), content); f.git("add", path); f.git("commit", "-qm", `test: ${path}`);
}

test("install inputs beyond bun.lock decide reuse: a changed manifest or config prepares a new volume, an identical one reuses", async () => {
  const f = await fixture();
  await commitFile(f, "package.json", '{"dependencies":{"a":"1.0.0"}}');
  await f.runner.start(f.request).done; expect(f.volumes.size).toBe(1);
  const installs = () => f.calls.filter(args => args.includes("install")).length;
  const creates = () => f.calls.filter(args => args[0] === "volume" && args[1] === "create").length;
  expect(installs()).toBe(1);
  await f.runner.start(f.request).done; expect(f.volumes.size).toBe(1); expect(installs()).toBe(1); // same inputs: reused
  await commitFile(f, "package.json", '{"dependencies":{"a":"1.0.1"}}'); // same bun.lock, different manifest
  const result = await f.runner.start(f.request).done;
  expect(result.exit).toBe(0); expect(f.volumes.size).toBe(2); expect(installs()).toBe(2);
  for (const [path, content] of [["bunfig.toml", "[install]\n"], [".npmrc", "registry=x\n"], ["patches/a.patch", "p"], ["packages/w/package.json", "{}"]] as const) {
    const before = creates(); await commitFile(f, path, content); await f.runner.start(f.request).done;
    expect(creates()).toBe(before + 1);
  }
  // An unrelated source change does not.
  const settled = creates(); await commitFile(f, "src/unrelated.ts", "export {};"); await f.runner.start(f.request).done;
  expect(creates()).toBe(settled);
});

test("a root or workspace lifecycle script is refused before any volume, install or check, because its output depends on source outside the key", async () => {
  for (const [path, scripts] of [["package.json", { postinstall: "node gen.js" }], ["package.json", { prepare: "x" }], ["packages/w/package.json", { preinstall: "x" }], ["package.json", "bad"]] as const) {
    const f = await fixture(); await commitFile(f, path, JSON.stringify({ scripts }));
    const result = await f.runner.start(f.request).done;
    expect(result.error).toBe("remote dependencies unavailable"); expect(result.exit).toBeNull();
    expect(f.volumes.size).toBe(0);
    expect(f.calls.some(args => args.includes("install") || args[0] === "volume" && args[1] === "create" || args[0] === "exec" && args.includes("test"))).toBe(false);
  }
  // Ordinary scripts and a malformed manifest: ordinary scripts are fine, invalid JSON is refused.
  const ok = await fixture(); await commitFile(ok, "package.json", JSON.stringify({ scripts: { test: "bun test", build: "x" } }));
  expect((await ok.runner.start(ok.request).done).exit).toBe(0);
  const bad = await fixture(); await commitFile(bad, "package.json", "{not json");
  expect((await bad.runner.start(bad.request).done).error).toBe("remote dependencies unavailable");
});

test("a prepared volume is reused: the next run installs nothing, creates nothing and never gets a network", async () => {
  const f = await fixture();
  await f.runner.start(f.request).done;
  const before = f.calls.length; const result = await f.runner.start(f.request).done;
  expect(result.exit).toBe(0); expect(result.error).toBeUndefined();
  const second = f.calls.slice(before);
  expect(second.some(args => args.includes("install"))).toBe(false);
  expect(second.some(args => args[0] === "volume" && args[1] === "create")).toBe(false);
  for (const args of second.filter(args => args[0] === "run")) { expect(args[args.indexOf("--network") + 1]).toBe("none"); expect(mountOf(args)).toMatch(/,readonly$/); }
  expect(f.volumes.size).toBe(1);
});

test("only the single preparation container gets a network, and only that one mounts the volume writable", async () => {
  const f = await fixture(); await f.runner.start(f.request).done;
  const runs = f.calls.filter(args => args[0] === "run" && !args.some(value => value.startsWith("agenthub-check-probe-")));
  const networked = runs.filter(args => args[args.indexOf("--network") + 1] !== "none");
  expect(networked).toHaveLength(1); expect(networked[0]).toContain("--detach");
  expect(networked[0]![networked[0]!.indexOf("--network") + 1]).toBe("bridge");
  const writable = runs.filter(args => args.includes("--mount") && !mountOf(args).endsWith(",readonly"));
  expect(writable).toHaveLength(2); // ownership step and install step, same preparation
  for (const args of runs) { expect(args).not.toContain("--privileged"); expect(args.some(value => value.startsWith("type=bind"))).toBe(false); }
  // Install happens after the networked container exists and before any check exec.
  const order = f.calls.map(args => args[0] === "run" && args[args.indexOf("--network") + 1] === "bridge" ? "net" : args.includes("install") ? "install" : args[0] === "exec" && args.includes("test") ? "check" : "").filter(Boolean);
  expect(order).toEqual(["net", "install", "check"]);
});

test("a failed install leaves no volume behind and never runs the check", async () => {
  const f = await fixture({}, "install"), result = await f.runner.start(f.request).done;
  expect(result.error).toBe("remote dependencies unavailable"); expect(result.exit).toBeNull();
  expect(f.volumes.size).toBe(0);
  expect(f.calls.some(args => args[0] === "exec" && args.includes("test"))).toBe(false);
});

test("a volume whose marker was never written is discarded and reprepared, never repaired in place", async () => {
  const f = await fixture({}, "install-marker"), first = await f.runner.start(f.request).done;
  expect(first.error).toBe("remote dependencies unavailable"); expect(f.volumes.size).toBe(0);
});

test("a same-named volume owned by another project or key is refused, never mounted or removed", async () => {
  const f = await fixture(); await f.runner.start(f.request).done;
  const [name, volume] = [...f.volumes][0]!; volume.labels["agenthub.deps.project"] = "intruder";
  const before = f.calls.length, result = await f.runner.start(f.request).done;
  expect(result.error).toBe("remote dependencies unavailable");
  const calls = f.calls.slice(before);
  expect(calls.some(args => args[0] === "volume" && args[1] === "rm")).toBe(false);
  expect(calls.some(args => args[0] === "run" && args.some(value => value.includes(name)))).toBe(false);
  expect(f.volumes.has(name)).toBe(true);
});

test("a prepared volume that fails read-only verification is discarded and prepared again", async () => {
  const f = await fixture(); await f.runner.start(f.request).done;
  [...f.volumes.values()][0]!.ready = false;
  const before = f.calls.length, result = await f.runner.start(f.request).done;
  expect(result.exit).toBe(0);
  const calls = f.calls.slice(before);
  expect(calls.filter(args => args[0] === "volume" && args[1] === "rm").length).toBeGreaterThanOrEqual(1);
  expect(calls.filter(args => args.includes("install"))).toHaveLength(1);
});

test("old dependency volumes are pruned to the newest few of this project; the current one and other projects stay", async () => {
  const f = await fixture();
  for (let i = 1; i <= 5; i++) f.volumes.set(`agenthub-check-deps-fixture-${String(i).repeat(32)}`, { labels: { "agenthub.deps.project": "fixture", "agenthub.deps.key": String(i).repeat(64) }, created: i, ready: true });
  f.volumes.set(`agenthub-check-deps-other-${"9".repeat(32)}`, { labels: { "agenthub.deps.project": "other", "agenthub.deps.key": "k" }, created: 0, ready: true });
  f.volumes.set("unrelated-volume", { labels: { "agenthub.deps.project": "fixture", "agenthub.deps.key": "k" }, created: 0, ready: true });
  await f.runner.start(f.request).done;
  const mine = [...f.volumes.keys()].filter(name => /^agenthub-check-deps-fixture-[a-f0-9]{32}$/.test(name));
  expect(mine).toHaveLength(KEEP_DEPENDENCY_VOLUMES);
  expect(mine).toContain(`agenthub-check-deps-fixture-${"5".repeat(32)}`); expect(mine).toContain(`agenthub-check-deps-fixture-${"4".repeat(32)}`);
  expect(mine).not.toContain(`agenthub-check-deps-fixture-${"1".repeat(32)}`);
  expect(f.volumes.has(`agenthub-check-deps-other-${"9".repeat(32)}`)).toBe(true); expect(f.volumes.has("unrelated-volume")).toBe(true);
});

test("prune never counts or removes a volume whose key label is absent, malformed or inconsistent with its name", async () => {
  const f = await fixture();
  const name = (n: string) => `agenthub-check-deps-fixture-${n.repeat(32)}`;
  const seed = (n: string, labels: Record<string, string>, created: number) => f.volumes.set(name(n), { labels, created, ready: true });
  const mine = (n: string) => ({ "agenthub.deps.project": "fixture", "agenthub.deps.key": n.repeat(64) });
  seed("1", { "agenthub.deps.project": "fixture", "agenthub.deps.key": "" }, 1); // absent
  seed("2", { "agenthub.deps.project": "fixture", "agenthub.deps.key": "not-a-key" }, 2); // malformed
  seed("3", { "agenthub.deps.project": "fixture", "agenthub.deps.key": "a".repeat(64) }, 3); // well formed, but not this name's key
  seed("4", { "agenthub.deps.project": "intruder", "agenthub.deps.key": "4".repeat(64) }, 4); // another project's label
  for (const n of ["5", "6", "7", "8"]) seed(n, mine(n), 10 + Number(n));
  await f.runner.start(f.request).done;
  for (const n of ["1", "2", "3", "4"]) expect(f.volumes.has(name(n))).toBe(true);
  expect(f.calls.some(args => args[0] === "volume" && args[1] === "rm" && ["1", "2", "3", "4"].some(n => args[2] === name(n)))).toBe(false);
  // The valid ones still obey the bound: the current volume plus the newest others.
  const valid = [...f.volumes.keys()].filter(volume => ["5", "6", "7", "8"].some(n => volume === name(n)));
  expect(valid).toEqual([name("7"), name("8")].filter(volume => valid.includes(volume)));
  expect(valid).toHaveLength(KEEP_DEPENDENCY_VOLUMES - 1);
});

test("preparation and verification containers carry the run's own name and labels, so cleanup and the orphan sweep own them", async () => {
  const f = await fixture(), result = await f.runner.start(f.request).done;
  const runs = f.calls.filter(args => args[0] === "run" && !args.some(value => value.startsWith("agenthub-check-probe-")));
  expect(runs.length).toBeGreaterThanOrEqual(4);
  for (const args of runs) { expect(args[args.indexOf("--name") + 1]).toBe(result.container); expect(args).toContain(`agenthub.run=${result.run}`); expect(args).toContain("agenthub.project=fixture"); }
  expect(await Bun.file(join(f.project, ".git/ahub-heavy.lock")).exists()).toBe(false);
});

test("an unconfirmed cleanup between preparation steps stops the run before any install or check", async () => {
  const f = await fixture({}, "cleanup"), result = await f.runner.start(f.request).done;
  expect(result.exit).toBeNull();
  expect(f.calls.some(args => args[0] === "exec" && args.includes("test"))).toBe(false);
  expect(await Bun.file(join(f.project, ".git/ahub-heavy.lock/owner")).exists()).toBe(true);
});

for (const failure of ["ssh", "docker", "image", "probe", "arch"]) test(`remote readiness ${failure} failure is generic and never falls back`, async () => {
  const f = await fixture({}, failure);
  expect(await f.runner.available()).toMatchObject({ available: false, reason: "remote runner unavailable" });
  expect((await f.runner.start(f.request).done).error).toBe("remote runner unavailable");
  expect(f.calls.some(args => args[0] === "--version" || args[0] === "system" || args[0] === "run" && !args.some(value => value.startsWith("agenthub-check-probe-")))).toBe(false);
});

test("remote cleanup uncertainty retains the common heavy lease and refuses a passing receipt", async () => {
  const f = await fixture({}, "cleanup"), result = await f.runner.start(f.request).done;
  expect(result.exit).toBeNull(); expect(result.error).toContain("cleanup unconfirmed");
  expect(await Bun.file(join(f.project, ".git/ahub-heavy.lock/owner")).exists()).toBe(true);
  expect(f.calls.some(args => args[0] === "ps" && args.includes("--all"))).toBe(true);
});

test("remote SSH arguments quote shell metacharacters and reject unsafe machine-local config tokens", () => {
  const word = "test/a'file;echo BAD.test.ts", argv = remoteDockerArgs(remote.host, ["exec", "container", "bun", "test", word]);
  expect(argv.slice(0, 13)).toEqual(["-T", "-a", "-x", "-o", "ClearAllForwardings=yes", "-o", "PermitLocalCommand=no", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "--", remote.host]);
  const roundtrip = spawnSync("sh", ["-c", `set -- ${argv.at(-1)!.replace(/ 2>&1$/, "")}; printf '%s\\n' "$@"`], { encoding: "utf8" });
  expect(roundtrip.status).toBe(0); expect(roundtrip.stdout.trim().split("\n")).toEqual(["docker", "exec", "container", "bun", "test", word]);
  for (const update of [{ host: "-oProxyCommand=bad" }, { host: "host;bad" }, { root: "/tmp/../bad" }, { root: "/tmp/$(bad)" }, { image: "mutable:latest" }, { extra: "bad" }]) expect(() => remoteRunnerConfig({ ...remote, ...update })).toThrow("invalid remote runner configuration");
});

async function fakeSshFixture(f: Awaited<ReturnType<typeof fixture>>, mode: "failure" | "stderr" = "failure") {
  const bin = join(f.root, "fake-bin"); await mkdir(bin);
  const agentSocket = join(f.root, "synthetic-agent.sock"), proof = join(f.root, "ssh-proof"), keys = join(f.root, "ssh-env-keys");
  const active = join(f.root, "ssh-active"), volumes = join(f.root, "ssh-volume"), ready = join(f.root, "ssh-ready");
  const script = `#!/bin/sh
if [ "$1 $2 $3 $5 $7" = '-T -a -x ClearAllForwardings=yes PermitLocalCommand=no' ]; then printf '%s\\n' 'flags-protected' >> '${proof}'; else printf '%s\\n' 'flags-wrong' >> '${proof}'; fi
if [ "$SSH_AUTH_SOCK" = '${agentSocket}' ]; then printf '%s\\n' 'auth-retained' >> '${proof}'; else printf '%s\\n' 'auth-missing' >> '${proof}'; fi
/usr/bin/env | while IFS='=' read -r key value; do printf '%s\\n' "$key"; done >> '${keys}'
last=''
for arg in "$@"; do last="$arg"; done
# The fake executes only 'set --' on production-quoted Docker words, never Docker or SSH.
eval "set -- $last"
shift
if [ 'AHUB_FAKE_MODE' = 'stderr' ] && [ "$1" = exec ]; then
  case "$last" in
    *"'tar' "*) ;;
    *"'install'"*) exit 0 ;;
    *agenthub-deps-ready*) : > '${ready}'; exit 0 ;;
    *AHUB_REMOTE_READY*)
      case "$last" in *" 2>&1") printf '%s\\n' 'BENIGN_PROBE_WARNING' ;; *) printf '%s\\n' 'BENIGN_PROBE_WARNING' >&2 ;; esac
      printf '%s\\n' '{"marker":"AHUB_REMOTE_READY","arch":"x64","platform":"linux","bun":"1.4.2"}'; exit 0 ;;
    *)
      printf '%s\\n' 'PUBLIC_CHECK_OUTPUT'
      case "$last" in *" 2>&1") printf '%s\\n' 'CHECK_STDERR' ;; *) printf '%s\\n' 'CHECK_STDERR' >&2 ;; esac
      exit 0 ;;
  esac
fi
case "$1" in
  version) printf '%s\\n' '{"Version":"27.4.1-private-host","Os":"linux","Arch":"arm64"}' ;;
  image) printf '%s\\n' '{"digests":["${remote.image}"],"arch":"amd64","os":"linux"}' ;;
  volume)
    case "$2" in
      create) key=''; for arg in "$@"; do case "$arg" in agenthub.deps.key=*) key="\${arg#agenthub.deps.key=}" ;; esac; done
        printf '{"project":"fixture","key":"%s"}\\n' "$key" > '${volumes}' ;;
      inspect) if [ -f '${volumes}' ]; then /bin/cat '${volumes}'; else exit 1; fi ;;
      rm) rm -f '${volumes}' '${ready}' ;;
      ls) : ;;
    esac ;;
  run)
    case "$last" in *agenthub-deps-ready*) case "$last" in *"'--detach'"*) ;; *) if [ -f '${ready}' ]; then exit 0; else exit 2; fi ;; esac ;; esac
    while [ "$#" -gt 0 ]; do if [ "$1" = '--name' ]; then printf '%s' "$2" > '${active}'; fi; shift; done ;;
  exec)
    case "$last" in
      *"'tar' "*) /bin/cat >/dev/null ;;
      *"'install'"*) ;;
      *agenthub-deps-ready*) : > '${ready}' ;;
      *AHUB_REMOTE_READY*) printf '%s\\n' '{"marker":"AHUB_REMOTE_READY","arch":"x64","platform":"linux","bun":"1.4.2"}' ;;
      *) printf '%s\\n' '${remote.host} ${remote.root} transport stdout'; printf '%s\\n' 'SSH_PRIVATE_DIAGNOSTIC' >&2; exit 255 ;;
    esac ;;
  rm) : > '${active}' ;;
  ps)
    name=''; if [ -f '${active}' ]; then name=$(/bin/cat '${active}'); fi
    if [ -n "$name" ]; then
      probe=''; run="$name"
      case "$name" in agenthub-check-probe-*) probe="$name"; run='' ;; esac
      printf '{"id":"%s","project":"fixture","hub":"fixture","run":"%s","probe":"%s"}\\n' "$name" "$run" "$probe"
    fi ;;
esac
`;
  await writeFile(join(bin, "ssh"), script.replaceAll("AHUB_FAKE_MODE", mode), { mode: 0o755 });
  const before = process.env.PATH, previousSocket = process.env.SSH_AUTH_SOCK, previousPeer = process.env.AHUB_REMOTE_PEER_ONLY;
  process.env.PATH = `${bin}:${before ?? "/usr/bin:/bin"}`; process.env.SSH_AUTH_SOCK = agentSocket; process.env.AHUB_REMOTE_PEER_ONLY = "fixture-peer-only";
  cleanup.push(() => {
    if (before === undefined) delete process.env.PATH; else process.env.PATH = before;
    if (previousSocket === undefined) delete process.env.SSH_AUTH_SOCK; else process.env.SSH_AUTH_SOCK = previousSocket;
    if (previousPeer === undefined) delete process.env.AHUB_REMOTE_PEER_ONLY; else process.env.AHUB_REMOTE_PEER_ONLY = previousPeer;
  });
  const settings: RunnerOptions = { projectDir: f.project, stateDir: join(f.root, "ssh-state"), storageDir: join(f.root, "ssh-storage"), projectKey: "fixture", enabled: true, remote, isDenied: () => false, signature: () => "fixture-signature" };
  return { settings, proof, keys };
}

test("real SSH transport boundary with a fake executable drops exit-255 output and all SSH stderr", async () => {
  const f = await fixture(), { settings, proof, keys } = await fakeSshFixture(f);
  const runner = new ContainerRunner(settings, remoteRunnerTransport(settings));
  cleanup.push(() => runner.stopAll());
  expect(await runner.available()).toMatchObject({ available: true, platform: "linux/amd64 (remote docker 27.4.1)" });
  const result = await runner.start(f.request).done;
  expect(result).toMatchObject({ exit: null, error: "remote runner unavailable", output_bytes: 0, tail: "" });
  const text = JSON.stringify(result) + await readFile(join(f.root, "ssh-storage/fixture", result.run, "output.log"), "utf8");
  for (const hidden of [remote.host, remote.root, "SSH_PRIVATE_DIAGNOSTIC", "private-host", "transport stdout"]) expect(text).not.toContain(hidden);
  const observations = (await readFile(proof, "utf8")).trim().split("\n");
  expect(observations.length).toBeGreaterThan(0); expect(new Set(observations)).toEqual(new Set(["flags-protected", "auth-retained"]));
  const environmentKeys = new Set((await readFile(keys, "utf8")).trim().split("\n"));
  expect(environmentKeys.has("SSH_AUTH_SOCK")).toBe(true); expect(environmentKeys.has("AHUB_REMOTE_PEER_ONLY")).toBe(false);
  for (const key of environmentKeys) expect(["PATH", "HOME", "TMPDIR", "SSH_AUTH_SOCK", "PWD", "SHLVL", "_"]).toContain(key);
});

test("remote cancellation reaps the tar producer and confirms Docker cleanup before releasing its lease", async () => {
  const f = await fixture(); let enter!: () => void; const copying = new Promise<void>(resolve => { enter = resolve; });
  const command: ContainerCommand = async (args, opt) => {
    if (args[0] === "exec" && opt?.input && !args.some(value => value.startsWith("agenthub-check-probe-"))) {
      enter(); await new Promise<void>(resolve => { if (opt?.signal?.aborted) resolve(); else opt?.signal?.addEventListener("abort", () => resolve(), { once: true }); });
      return { code: 0, stdout: "late transfer success" };
    }
    return f.command(args, opt);
  };
  const settings: RunnerOptions = { projectDir: f.project, stateDir: join(f.root, "cancel-state"), storageDir: join(f.root, "cancel-storage"), projectKey: "fixture", remote, enabled: true, isDenied: () => false, signature: () => "fixture", command };
  const runner = new ContainerRunner(settings, remoteRunnerTransport(settings)); cleanup.push(() => runner.stopAll());
  const handle = runner.start(f.request); await copying; await runner.cancel(handle.run);
  const result = await handle.done;
  expect(result).toMatchObject({ cancelled: true, exit: null, error: "check stopped" });
  expect(f.calls.some(args => args[0] === "exec" && args.includes("test"))).toBe(false);
  expect(await Bun.file(join(f.project, ".git/ahub-heavy.lock")).exists()).toBe(false);
  const rows = processTable(); expect(rows).toBeDefined(); expect(rows!.some(row => row.command.includes(f.root) && /\btar\b/.test(row.command))).toBe(false);
}, 5000);

test("cancelled remote readiness still performs independent bounded probe cleanup", async () => {
  const f = await fixture(); let enter!: () => void; const probing = new Promise<void>(resolve => { enter = resolve; });
  const cleanupSignals: unknown[] = [];
  const command: ContainerCommand = async (args, opt) => {
    if (args[0] === "run" && args.some(value => value.startsWith("agenthub-check-probe-"))) {
      await f.command(args, opt);
      enter(); await new Promise<void>(resolve => { if (opt?.signal?.aborted) resolve(); else opt?.signal?.addEventListener("abort", () => resolve(), { once: true }); });
      return { code: 0, stdout: "late probe success" };
    }
    if (["kill", "rm", "ps"].includes(args[0]!)) cleanupSignals.push(opt?.signal);
    return f.command(args, opt);
  };
  const runner = new RemoteRunner({ projectDir: f.project, stateDir: join(f.root, "probe-state"), storageDir: join(f.root, "probe-storage"), projectKey: "fixture", remote, enabled: true, isDenied: () => false, signature: () => "fixture", command }); cleanup.push(() => runner.stopAll());
  const abort = new AbortController(), state = runner.available(abort.signal); await probing; abort.abort();
  expect((await state).available).toBe(false); expect(cleanupSignals).toEqual([undefined, undefined, undefined, undefined]);
  const inventories = f.calls.filter(args => args[0] === "ps");
  expect(inventories).toHaveLength(2); expect(inventories[0]).toContain("label=agenthub.project=fixture");
  for (const args of inventories) expect(args.some(value => value.startsWith("name=^/agenthub-check-probe-"))).toBe(true);
});

test("production RemoteRunner prepares its own dependencies, then runs the check against them", async () => {
  const f = await fixture(), runner = new RemoteRunner(f.settings); cleanup.push(() => runner.stopAll());
  expect(await runner.available()).toMatchObject({ available: true, platform: "linux/amd64 (remote docker 27.4.1)" });
  const result = await runner.start(f.request).done;
  expect(result).toMatchObject({ exit: 0, runner: "remote" });
  expect(f.volumes.size).toBe(1);
  expect(f.calls.filter(isCheckRun).some(args => mountOf(args).endsWith(",readonly"))).toBe(true);
});

test("production RemoteRunner refuses to run, not to guess, when the volume cannot be created", async () => {
  const f = await fixture({}, "volume-create"), runner = new RemoteRunner(f.settings); cleanup.push(() => runner.stopAll());
  const result = await runner.start(f.request).done;
  expect(result.error).toBe("remote dependencies unavailable");
  expect(f.calls.some(args => args[0] === "exec" && args.includes("test"))).toBe(false);
  expect(f.calls.some(args => args.includes("install"))).toBe(false);
});

test("snapshot refusals retain their source reason instead of being rewritten as SSH failures", async () => {
  const f = await fixture();
  await symlink("executable.sh", join(f.project, "linked")); f.git("add", "linked");
  // A real symlink tree entry is enough; no traversal or remote check command can happen.
  f.git("commit", "-qm", "test: symlink snapshot refusal");
  const result = await f.runner.start(f.request).done;
  expect(result.error).toBe("source has a symlink or submodule");
  expect(f.calls.some(args => args[0] === "run" && !args.some(value => value.startsWith("agenthub-check-probe-")))).toBe(false);
});

test("cached transport readiness plus a disappearing host executable still finalizes the receipt and retains unknown cleanup lease", async () => {
  const f = await fixture(), { settings } = await fakeSshFixture(f), transport = remoteRunnerTransport(settings);
  const execute = transport.command, stablePath = process.env.PATH;
  let revoke = false;
  transport.command = async (args, opts) => {
    if (revoke && args[0] === "run" && !args.some(value => value.startsWith("agenthub-check-probe-"))) process.env.PATH = join(f.root, "missing-host-tools");
    return execute(args, opts);
  };
  const runner = new ContainerRunner(settings, transport); cleanup.push(() => runner.stopAll());
  try {
    expect((await runner.available()).available).toBe(true); revoke = true;
    const handle = runner.start(f.request), result = await handle.done;
    expect(result).toMatchObject({ status: "finished", exit: null, error: "container cleanup unconfirmed; heavy slot retained" });
    expect(runner.activeRun).toBeUndefined(); expect((await runner.result(handle.run))?.status).toBe("finished");
    expect(await Bun.file(join(f.project, ".git/ahub-heavy.lock/owner")).exists()).toBe(true);
  } finally { if (stablePath === undefined) delete process.env.PATH; else process.env.PATH = stablePath; }
}, 5000);

test("remote Docker inventories are project-scoped structured labels, so comma label values are preserved", async () => {
  const f = await fixture(), transport = remoteRunnerTransport(f.settings);
  expect(transport.listArgs).toContain("label=agenthub.project=fixture"); expect(transport.listArgs).toContain("--no-trunc");
  const format = transport.listArgs.at(-1)!;
  expect(format).toContain('.Label "agenthub.project"'); expect(format).toContain('.Label "agenthub.hub"'); expect(format).not.toContain(".Labels");
  const hub = "123:signature,unrelated=value";
  expect(transport.list(JSON.stringify({ id: "fixture", project: "fixture", hub, run: "run", probe: "" }))).toEqual([{ id: "fixture", labels: { "agenthub.project": "fixture", "agenthub.hub": hub, "agenthub.run": "run", "agenthub.probe": "" } }]);
});

test("remote component start failure after cached readiness stays generic and finalizes after scoped cleanup", async () => {
  const f = await fixture(); let failedStarts = 0;
  const settings: RunnerOptions = { ...f.settings, command: async (args, opt) => {
    if (args[0] === "run" && !args.some(value => value.startsWith("agenthub-check-probe-"))) {
      failedStarts++; return { code: 125, stdout: `${remote.host} ${remote.root} private daemon failure` };
    }
    return f.command(args, opt);
  } };
  const runner = new ContainerRunner(settings, remoteRunnerTransport(settings)); cleanup.push(() => runner.stopAll());
  expect((await runner.available()).available).toBe(true);
  const result = await runner.start(f.request).done;
  expect(failedStarts).toBe(1); expect(result).toMatchObject({ status: "finished", exit: null, error: "remote runner unavailable", tail: "" });
  expect(f.calls.some(args => args[0] === "exec" && args.includes("test"))).toBe(false);
  expect(await Bun.file(join(f.project, ".git/ahub-heavy.lock/owner")).exists()).toBe(false);
  for (const hidden of [remote.host, remote.root, "private daemon failure", "container start failed"]) expect(JSON.stringify(result)).not.toContain(hidden);
});

test("Darwin archive selection ignores a GNU tar ahead on PATH while Linux keeps the host tool guard", async () => {
  const f = await fixture(), bin = join(f.root, "gnu-first"); await mkdir(bin);
  await writeFile(join(bin, "tar"), "#!/bin/sh\nexit 64\n", { mode: 0o755 });
  const previous = process.env.PATH;
  try {
    process.env.PATH = bin + ":" + (previous ?? "/usr/bin:/bin");
    const darwin = remoteArchiveArgs(f.project, f.project, "darwin");
    expect(darwin[0]).toBe("/usr/bin/tar"); expect(darwin).toContain("--disable-copyfile");
    expect(remoteArchiveArgs(f.project, f.project, "linux")[0]).toBe(join(bin, "tar"));
    if (process.platform === "darwin") expect((await f.runner.start(f.request).done).exit).toBe(0);
    const peerBin = join(f.project, "bin"); await mkdir(peerBin);
    await writeFile(join(peerBin, "tar"), "#!/bin/sh\nexit 64\n", { mode: 0o755 });
    process.env.PATH = peerBin + ":" + bin;
    expect(() => remoteArchiveArgs(f.project, f.project, "linux")).toThrow("tar unavailable");
    expect(remoteArchiveArgs(f.project, f.project, "darwin")[0]).toBe("/usr/bin/tar");
  } finally { if (previous === undefined) delete process.env.PATH; else process.env.PATH = previous; }
});

test("probe stderr stays out of JSON while actual check stderr reaches screened output", async () => {
  const f = await fixture(), { settings } = await fakeSshFixture(f, "stderr");
  const runner = new ContainerRunner(settings, remoteRunnerTransport(settings)); cleanup.push(() => runner.stopAll());
  expect((await runner.available()).available).toBe(true);
  const result = await runner.start(f.request).done;
  expect(result.exit).toBe(0); expect(result.tail).toContain("PUBLIC_CHECK_OUTPUT"); expect(result.tail).toContain("CHECK_STDERR");
  expect(JSON.stringify(result)).not.toContain("BENIGN_PROBE_WARNING");
  const exec = ["exec", "container", "bun", "-e", "probe"];
  expect(remoteDockerArgs(remote.host, exec).at(-1)).not.toEndWith(" 2>&1");
  expect(remoteDockerArgs(remote.host, exec, true).at(-1)).toEndWith(" 2>&1");
});

test("sweep leaves exact bounded probes to expire but still reports malformed and unknown run owners", async () => {
  const f = await fixture(), probe = "11111111-1111-4111-8111-111111111111", calls: string[][] = [];
  const rows = [
    { id: "agenthub-check-probe-" + probe, project: "fixture", probe, hub: "", run: "" },
    { id: "agenthub-check-probe-bad", project: "fixture", probe: "bad", hub: "", run: "" },
    { id: "agenthub-check-probe-22222222-2222-4222-8222-222222222222", project: "fixture", probe, hub: "", run: "" },
    { id: "agenthub-check-probe-33333333-3333-4333-8333-333333333333", project: "fixture", probe: "33333333-3333-4333-8333-333333333333", hub: "", run: probe },
    { id: "agenthub-check-" + probe, project: "fixture", probe: "", hub: "", run: probe },
  ];
  let current = rows[0]!;
  const settings: RunnerOptions = { ...f.settings, command: async (args, opts) => {
    calls.push(args);
    if (args[0] === "ps") return { code: 0, stdout: JSON.stringify(current) };
    return f.command(args, opts);
  } };
  const runner = new ContainerRunner(settings, remoteRunnerTransport(settings)); cleanup.push(() => runner.stopAll());
  for (const row of rows) {
    current = row;
    const unknown = await runner.sweep();
    expect(unknown).toHaveLength(row === rows[0] ? 0 : 1);
    if (!row.probe) expect(unknown[0]).toContain("agenthub-check-" + probe);
  }
  expect(calls.some(args => args[0] === "kill" || args[0] === "rm")).toBe(false);
});

// #2505 T2: a remote run's identity and the disposition of its receipt, judged on saved sanitized launch and completion fixtures. Nothing here launches a run or names a real host or account.
import { runCheck, checkOutcome } from "../src/hub/checks.ts";
import type { RunReceipt } from "../src/hub/check-runner.ts";
import { attemptCost, commandDigest, filesDigest, judgeRun, nativeConsumption, type CurrentBinding, type RunCompletion, type RunIdentity, type RunPreflight } from "../src/hub/check-receipt-identity.ts";
const hex = (ch: string, n = 64) => ch.repeat(n);
const IDENTITY: RunIdentity = {
  repo: "example/project", task: 7, goalRevision: 2, owner: "peer-a", generation: 3, attempt: 1, base: hex("b", 40), head: hex("c", 40), tree: hex("d", 40),
  lockfile: hex("e"), contract: hex("f"), verifier: "bun-test", files: filesDigest(["test/a.test.ts"]), command: commandDigest(["bun", "test", "test/a.test.ts"]), image: `registry.reserved.invalid/check@sha256:${hex("a")}`,
};
const preflight = (over: Partial<RunPreflight> = {}): RunPreflight => ({ run: "run-1", identity: IDENTITY, environment: "env-host-1", authorization: "grant-1", outcome: "ready", ...over });
const completion = (exit: number | null, over: Partial<RunCompletion> = {}): RunCompletion => ({ identity: IDENTITY, environment: "env-host-1", authorization: "grant-1", execution: { run: "run-1", exit, timedOut: false, cancelled: false, interrupted: false }, ...over });
const current = (over: Partial<CurrentBinding> = {}): CurrentBinding => ({ identity: IDENTITY, cancelled: false, ...over });
const frozen = <T>(value: T): T => { if (value && typeof value === "object") { Object.freeze(value); for (const inner of Object.values(value)) frozen(inner); } return value; };
const judge = (c: RunCompletion | undefined, p: RunPreflight | undefined = preflight(), cur = current()) => judgeRun(frozen({ preflight: p, completion: c, current: cur }));

test("identical plans with exit 0 and exit 7 never credit each other, and one run's completion never pairs with another's launch", () => {
  expect(judge(completion(0))).toMatchObject({ disposition: "ran", admission: { admitted: true } });
  expect(judge(completion(7))).toMatchObject({ disposition: "ran", admission: { admitted: false, reason: "nonzero-exit" } });
  const foreign = completion(0, { execution: { run: "run-2", exit: 0, timedOut: false, cancelled: false, interrupted: false } });
  expect(judge(foreign)).toMatchObject({ disposition: "contradictory", admission: { admitted: false } });
});

test("a change of any one of command, checkout, image, goal, owner or attempt makes the receipt unusable", () => {
  const changes: [keyof RunIdentity, string | number, string][] = [
    ["command", commandDigest(["bun", "test", "other"]), "unusable"], ["head", hex("9", 40), "unusable"], ["tree", hex("8", 40), "unusable"], ["image", `registry.reserved.invalid/check@sha256:${hex("7")}`, "unusable"],
    ["goalRevision", 3, "late"], ["owner", "peer-b", "late"], ["attempt", 2, "late"], ["generation", 4, "late"],
    ["repo", "example/other", "unusable"], ["base", hex("6", 40), "unusable"], ["lockfile", hex("5"), "unusable"], ["contract", hex("4"), "unusable"], ["verifier", "equality-grid", "unusable"], ["files", filesDigest(["test/b.test.ts"]), "unusable"], ["task", 8, "late"],
  ];
  for (const [field, value, disposition] of changes) {
    const result = judge(completion(0), preflight(), current({ identity: { ...IDENTITY, [field]: value } }));
    expect(result.disposition, field).toBe(disposition as never);
    expect(result.admission.admitted, field).toBe(false);
    expect(result.changed, field).toEqual([field]);
  }
});

for (const [name, binding] of [
  ["cancelled", current({ cancelled: true })],
  ["identity changed", current({ identity: { ...IDENTITY, head: hex("d", 40) } })],
] as const) {
  test(`another run's exit 75 cannot waive an attempt when ${name} (#2507)`, () => {
    const other = completion(75, { execution: { ...completion(75).execution!, run: "run-2" } });
    const result = judge(other, preflight(), binding);
    expect(result.admission.admitted).toBe(false);
    expect(attemptCost(result)).toBe(1);
    expect(result.deferred).toBeUndefined();
  });
}

test("a deferral consumes no corrective attempt, and a mismatch before launch is not a command that exited 78", () => {
  const deferred = judge(undefined, preflight({ outcome: "deferred" }));
  const mismatch = judge(undefined, preflight({ outcome: "mismatch" }));
  const ran78 = judge(completion(78));
  expect([deferred.disposition, mismatch.disposition, ran78.disposition]).toEqual(["deferred", "prelaunch-mismatch", "ran"]);
  expect([attemptCost(deferred), attemptCost(mismatch), attemptCost(ran78)]).toEqual([0, 0, 1]);
  for (const result of [deferred, mismatch, ran78]) expect(result.admission.admitted).toBe(false);
  // a completion that follows a deferral contradicts it
  expect(judge(completion(0), preflight({ outcome: "deferred" })).disposition).toBe("contradictory");
});

test("a deferral costs no attempt even when it arrives late or under another identity, and a stale command that did run keeps its cost", () => {
  const exit75 = completion(75), exit78 = completion(78);
  const changes: [string, CurrentBinding][] = [["cancelled", current({ cancelled: true })]];
  for (const field of Object.keys(IDENTITY) as (keyof RunIdentity)[]) changes.push([field, current({ identity: { ...IDENTITY, [field]: typeof IDENTITY[field] === "number" ? (IDENTITY[field] as number) + 1 : hex("1", 64) } })]);
  for (const [name, binding] of changes) {
    const deferral = judge(exit75, preflight(), binding), ran = judge(exit78, preflight(), binding);
    expect(deferral.admission.admitted, name).toBe(false);
    expect(["late", "unusable"], name).toContain(deferral.disposition);
    expect(deferral.deferred, name).toBe(true);
    expect(attemptCost(deferral), name).toBe(0);
    expect(ran.deferred, name).toBeUndefined();
    expect(attemptCost(ran), name).toBe(1);   // a stale receipt of a command that did run keeps its cost
  }
  // a deferral that carries a stop flag is not a deferral
  expect(attemptCost(judge(completion(75, { execution: { run: "run-1", exit: 75, timedOut: false, cancelled: true, interrupted: false } })))).toBe(1);
});

test("missing, lost, cancelled, timed-out and contradictory results never pass", () => {
  const flags = (over: object) => completion(null, { execution: { run: "run-1", exit: null, timedOut: false, cancelled: false, interrupted: false, ...over } });
  const rows: [string, ReturnType<typeof judge>, string][] = [
    ["no completion", judge(undefined), "missing"], ["nothing at all", judgeRun({ current: current() }), "incomplete"],
    ["no execution record", judge(completion(0, { execution: undefined })), "lost"], ["exit unknown", judge(flags({})), "lost"], ["interrupted", judge(flags({ interrupted: true })), "lost"],
    ["cancelled", judge(flags({ cancelled: true })), "cancelled"], ["timed out", judge(flags({ timedOut: true })), "timed-out"],
    ["exit 0 and cancelled", judge(completion(0, { execution: { run: "run-1", exit: 0, timedOut: false, cancelled: true, interrupted: false } })), "contradictory"],
    ["exit 0 and timed out", judge(completion(0, { execution: { run: "run-1", exit: 0, timedOut: true, cancelled: false, interrupted: false } })), "contradictory"],
    ["exit 0 and interrupted", judge(completion(0, { execution: { run: "run-1", exit: 0, timedOut: false, cancelled: false, interrupted: true } })), "contradictory"],
    ["fractional exit", judge(completion(0.5)), "lost"],
  ];
  for (const [name, result, disposition] of rows) { expect(result.disposition, name).toBe(disposition as never); expect(result.admission.admitted, name).toBe(false); }
});

test("a receipt that arrives after cancellation or reassignment is rejected as late, even when the command exited 0", () => {
  expect(judge(completion(0), preflight(), current({ cancelled: true }))).toMatchObject({ disposition: "late", admission: { admitted: false, reason: "cancelled-before-receipt" } });
  const reassigned = judge(completion(0), preflight(), current({ identity: { ...IDENTITY, owner: "peer-b", generation: 4 } }));
  expect(reassigned).toMatchObject({ disposition: "late", admission: { admitted: false } });
});

test("an identity field blank, missing or of the wrong type on either side is incomplete, never equal: every field, expected only, observed only and both", () => {
  const numbers = ["task", "goalRevision", "generation", "attempt"];
  const bad = (field: string) => numbers.includes(field) ? [undefined, -1, 1.5, "1", Number.NaN] : [undefined, "", "   ", 7];
  for (const field of Object.keys(IDENTITY)) for (const value of bad(field)) {
    const broken = { ...IDENTITY, [field]: value } as RunIdentity;
    const cases: [string, ReturnType<typeof judge>][] = [
      ["expected only", judge(completion(0), preflight(), current({ identity: broken }))],
      ["observed completion only", judge(completion(0, { identity: broken }), preflight(), current())],
      ["observed preflight only", judge(completion(0), preflight({ identity: broken }), current())],
      ["both", judge(completion(0, { identity: broken }), preflight({ identity: broken }), current({ identity: broken }))],
    ];
    for (const [where, result] of cases) {
      expect(result.disposition, `${field}=${String(value)} ${where}`).toBe("incomplete");
      expect(result.admission.admitted, `${field} ${where}`).toBe(false);
      expect(result.unbound, `${field} ${where}`).toContain(field);
    }
  }
  // a command that is not a digest is unbound too: raw arguments are never an identity
  expect(judge(completion(0), preflight(), current({ identity: { ...IDENTITY, command: "bun test --token=secret" } })).disposition).toBe("incomplete");
});

test("environment identity, actual execution and authorization are separate: a shared environment id proves nothing, and each is required", () => {
  // the same environment id under opposite exits: only the execution differs, and only exit 0 is admitted
  expect([judge(completion(0)).admission.admitted, judge(completion(7)).admission.admitted]).toEqual([true, false]);
  for (const field of ["environment", "authorization"] as const) for (const value of ["", "  ", undefined]) {
    expect(judge(completion(0, { [field]: value })).disposition, field).toBe("incomplete");
    expect(judge(completion(0), preflight({ [field]: value })).disposition, field).toBe("incomplete");
  }
  expect(judge(completion(0), preflight({ run: "" })).disposition).toBe("incomplete");
  // a completion from another environment, or under another grant, is refused even at exit 0; the reason names the field and never its value
  const otherEnv = judge(completion(0, { environment: "env-host-2" })), otherGrant = judge(completion(0, { authorization: "grant-2" }));
  expect(otherEnv).toMatchObject({ disposition: "contradictory", admission: { admitted: false, reason: "environment-differs" } });
  expect(otherGrant).toMatchObject({ disposition: "contradictory", admission: { admitted: false, reason: "authorization-differs" } });
  expect(JSON.stringify([otherEnv, otherGrant])).not.toMatch(/env-host-|grant-/);
  expect(attemptCost(otherEnv)).toBe(1);
});

test("the judgment keeps no raw argument, the digests are stable and one-way, and the input is never mutated", () => {
  const digest = commandDigest(["bun", "test", "--token=secret-value"]);
  expect(digest).toMatch(/^[0-9a-f]{64}$/); expect(digest).toBe(commandDigest(["bun", "test", "--token=secret-value"]));
  expect(commandDigest(["bun", "test"])).not.toBe(commandDigest(["bun test"]));
  expect(filesDigest(undefined)).toMatch(/^[0-9a-f]{64}$/); expect(filesDigest(["b", "a"])).toBe(filesDigest(["a", "b"]));
  const result = judge(completion(0), preflight(), current({ identity: { ...IDENTITY, command: digest }, }));
  expect(JSON.stringify(result)).not.toContain("secret-value");
});

test("a stored receipt without identity stays readable and is reported incomplete, never guessed", () => {
  const legacy = { task: 7, owner: "peer-a", generation: 3, updated: 1, ref: "HEAD", check: "test", run: "run-1", sha: hex("c", 40), tree: hex("d", 40), lockfile: hex("e"), runner: "remote", image: IDENTITY.image, exit: 0, status: "finished" } as const;
  const result = nativeConsumption(legacy);
  expect(result).toMatchObject({ disposition: "ran", admitted: false, reason: "identity-incomplete" });
  expect(result.unbound).toEqual(expect.arrayContaining(["goalRevision", "attempt", "command", "contract", "verifier", "files", "base", "repo"]));
  expect(result.unbound).not.toContain("head");
  expect(nativeConsumption({})).toMatchObject({ disposition: "missing", admitted: false });
  expect(nativeConsumption({ ...legacy, status: "stale" }).disposition).toBe("late");
  expect(nativeConsumption({ ...legacy, exit: 75 }).disposition).toBe("deferred");
  // a stale exit-75 receipt is late and still nothing ran: no attempt is charged; a stale command that did run is not marked
  expect(nativeConsumption({ ...legacy, status: "stale", exit: 75 })).toMatchObject({ disposition: "late", deferred: true });
  expect(nativeConsumption({ ...legacy, status: "stale", exit: 78 }).deferred).toBeUndefined();
  expect(nativeConsumption({ ...legacy, status: "stale", exit: 75, cancelled: true }).deferred).toBeUndefined();
  expect(nativeConsumption({ ...legacy, exit: 75 }).deferred).toBeUndefined();
  expect(nativeConsumption({ ...legacy, exit: 78 }).disposition).toBe("ran");
  expect(nativeConsumption({ ...legacy, exit: 0, cancelled: true }).disposition).toBe("contradictory");
  expect(nativeConsumption({ ...legacy, exit: null, timed_out: true }).disposition).toBe("timed-out");
});

test("consumer: a finished check reports its disposition apart from its exit, exit 75 is a deferral and exit 78 a command result", async () => {
  const outcomes: [number | null, string][] = [[0, "ran"], [7, "ran"], [78, "ran"], [75, "deferred"], [null, "lost"]];
  expect(outcomes.map(([code]) => checkOutcome({ code, timedOut: false }))).toEqual(outcomes.map(([, disposition]) => disposition) as never);
  expect(checkOutcome({ code: null, timedOut: true })).toBe("timed-out");
  expect(checkOutcome({ code: null, timedOut: false, interrupted: true })).toBe("lost");
  expect(await runCheck("exit 78", process.cwd(), 5000)).toEqual({ code: 78, timedOut: false, tail: "" });   // the existing result keeps its shape and meaning
  expect(checkOutcome(await runCheck("exit 75", process.cwd(), 5000))).toBe("deferred");
  expect(checkOutcome(await runCheck("exit 78", process.cwd(), 5000))).toBe("ran");
});

test("consumer: a native remote receipt is handed on with its disposition, reads as identity incomplete, and the stored receipt and its exit are unchanged", async () => {
  for (const [code, disposition] of [[0, "ran"], [7, "ran"], [78, "ran"], [75, "deferred"]] as const) {
    const delivered: RunReceipt[] = [];
    const base = await fixture();
    const settings = { ...base.settings, onResult: (receipt: RunReceipt) => { delivered.push(receipt); }, command: async (args: string[], opt?: Parameters<ContainerCommand>[1]) => {
      const result = await base.command(args, opt);
      const isCheck = args[0] === "exec" && !opt?.input && !args.includes("install") && !args.at(-1)?.includes("AHUB_REMOTE_READY") && !args.at(-1)?.includes("agenthub-deps-ready");
      return isCheck ? { code, stdout: "" } : result;
    } };
    const runner = new ContainerRunner(settings, remoteRunnerTransport(settings)); cleanup.push(() => runner.stopAll());
    const stored = await runner.start(base.request).done;
    expect(stored.exit, String(code)).toBe(code);
    expect(stored.consumption).toBeUndefined();
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatchObject({ exit: code, consumption: { disposition, admitted: false, reason: "identity-incomplete" } });
    expect(delivered[0]!.consumption!.unbound).toEqual(expect.arrayContaining(["goalRevision", "attempt", "command"]));
    expect(JSON.stringify(delivered[0]!.consumption)).not.toContain(remote.host);
    expect(await runner.result(stored.run)).toEqual(stored);
  }
});
