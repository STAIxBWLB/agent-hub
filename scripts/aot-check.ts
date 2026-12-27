import { strict as assert } from "node:assert";
import { VERSION } from "../src/version.ts";
import { packageDigest, preserveRuntimePackage, stageCurrentRuntime } from "../src/cli/recovery-package.ts";
import { Registry } from "../src/hub/registry.ts";
import { recordProjectRuntime, readProjectRuntime } from "../src/hub/project-runtime.ts";
import { projectRuntimeFile } from "../src/hub/project-runtime-state.ts";
import { spawn } from "node:child_process";
import { text } from "node:stream/consumers";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { Board } from "../src/hub/board.ts";
import { ControlClient } from "../src/hub/control-client.ts";
import { captureInstructedRuntime, instructedRuntimeAllowed } from "../src/hub/instructed-runtime.ts";
import { realPath } from "../src/hub/project.ts";
import { JCODE_MCP_FILE, JCODE_MCP_NAME, jcodeMcpReady } from "../src/adapters/definitions/native-cli-jcode-mcp.ts";

const root = resolve(import.meta.dir, "..");
const source = join(root, "src/cli/main.js");
const workers = ["src/adapters/kimi-review-policy-worker.js", "src/hub/specs-status-worker.ts"];
const assets = ["templates", "package.json", "plugins", "scripts/check-docs.mjs", "src/ui/index.html", "node_modules/@staix/agent-mem"];
const [mode, output, ...extra] = process.argv.slice(2);
const illegal = extra.length || (mode === "--check" ? output !== undefined : mode !== "--build" || !output || !isAbsolute(output));
if (illegal) {
  console.error("usage: bun scripts/aot-check.ts --check | --build <absolute-executable-path>");
  process.exit(2);
}

function build(file: string) {
  const result = Bun.spawnSync([process.execPath, "build", "--compile", "--aot", "--no-compile-autoload-dotenv", "--no-compile-autoload-bunfig",
    source, ...workers.map(worker => join(root, worker)),
    ...assets.flatMap(asset => ["--asset", asset]), "--outfile", file], { cwd: root, stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) {
    process.stderr.write(result.stderr);
    throw new Error(`ahead-of-time build exited ${result.exitCode}`);
  }
}

type CliResult = { code: number | null; out: string; err: string };
const command = (argv: string[], cwd: string, env: Record<string, string>, input?: string): CliResult => {
  const result = Bun.spawnSync(argv, { cwd, env, stdin: input === undefined ? "ignore" : Buffer.from(input), stdout: "pipe", stderr: "pipe", timeout: 60_000 });
  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
};

function success(label: string, result: CliResult): CliResult {
  if (result.code !== 0) throw new Error(`${label} exited ${result.code}\n${result.err}${result.out}`);
  return result;
}

async function checkHostShellSupervisor(binary: string, project: string, home: string): Promise<void> {
  const owner = spawn(binary, ["__host-shell-supervisor"], {
    cwd: home, env: { HOME: home }, detached: true, stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"],
  });
  const exited = new Promise<void>((resolve, reject) => {
    owner.once("error", reject);
    owner.once("close", () => resolve());
  });
  // Do not release stdin until the target has returned its status and both output streams closed.
  const timeout = setTimeout(() => owner.stdin!.end(), 5_000);
  try {
    const descriptor = owner.stdio[4]!;
    descriptor.on("error", () => {}); // Older binaries decline the entry and close all pipes.
    owner.stdin!.on("error", () => {});
    if (!("end" in descriptor)) throw new Error("host-shell descriptor pipe is not writable");
    descriptor.end(JSON.stringify({
      root: project, executable: "/bin/sh",
      argv: ["-c", 'printf "%s|%s" "$PWD" "$AOT_FIXTURE"; printf stderr >&2; exit 23'],
      env: { AOT_FIXTURE: "grant-value" },
    }));
    const status = owner.stdio[3]!;
    if (!("read" in status)) throw new Error("host-shell status pipe is not readable");
    const [out, err, code] = await Promise.all([text(owner.stdout!), text(owner.stderr!), text(status)]);
    if (out !== project + "|grant-value" || err !== "stderr" || code !== "23\n" || owner.exitCode !== null || owner.signalCode !== null)
      throw new Error(`relocated host-shell supervisor did not preserve cwd, env, output or group ownership: ${JSON.stringify({ out, err, code })}`);
  } finally {
    clearTimeout(timeout);
    owner.stdin!.end();
    await exited;
  }
}

async function checkBuiltinAcp(control: ControlClient, receipt: string, runtime: string, compiled: boolean): Promise<void> {
  const started = await control.request({ t: "start", peer: "kimi", args: { mode: "headless" } }, 20_000);
  if (!started.ok) throw new Error(`cannot start the fake built-in Kimi ACP peer: ${started.error}`);
  const request = readFileSync(receipt, "utf8").trim().split("\n").map(line => JSON.parse(line)).find(message => message.method === "session/new");
  const registration = request?.params.mcpServers.find((server: { name: string }) => server.name === "agent-hub");
  const expected = compiled ? [runtime, "mcp-server"] : ["bun", "run", join(runtime, "plugins/agent-hub/server.js")];
  const actual = [registration?.command, ...(registration?.args ?? [])];
  if (!isDeepStrictEqual(actual, expected))
    throw new Error(`built-in ACP MCP argv differs: ${JSON.stringify(actual)} vs ${JSON.stringify(expected)}`);
  if (!registration.env.some(({ name, value }: { name: string; value: string }) => name === "AGENTHUB_PEER_ID" && value === "kimi")
    || !registration.env.some(({ name, value }: { name: string; value: string }) => name === "AGENTHUB_DELIVERY_ONLY" && value === "true"))
    throw new Error("built-in ACP registration lost the peer identity");
}

async function checkInstructedChild(binary: string, project: string, env: Record<string, string>): Promise<void> {
  const runtime = captureInstructedRuntime(binary);
  if (!runtime || !instructedRuntimeAllowed(runtime.root, [project]) || instructedRuntimeAllowed(runtime.root, [runtime.root]))
    throw new Error("the retained executable did not keep the instructed runtime's write-root fence");
  const argv = [...runtime.command, "results", "--json"];
  const childEnv = { ...env, AGENTHUB_INSTRUCTED_IPC: "1" };
  const disconnected = command(argv, project, childEnv);
  if (disconnected.code === 0 || !disconnected.err.includes("inherited control channel unavailable"))
    throw new Error("the instructed child accepted a launch without IPC");
  const calls: string[] = [];
  const results = [{ id: "inherited-ipc-fixture" }];
  const child = Bun.spawn(argv, {
    cwd: project, env: childEnv, stdin: "ignore", stdout: "pipe", stderr: "pipe", serialization: "json", timeout: 6000,
    ipc(message, subprocess) {
      const { t, rid, role, projectId, instanceId, projectRoot, v } = message;
      calls.push(t);
      if (t === "hello" && role === "console" && projectRoot === project) {
        subprocess.send({ t: "welcome", rid, ok: true, projectId, instanceId, cwd: project, protocol: v });
      } else if (t === "results") {
        subprocess.send({ rid, ok: true, results });
      } else subprocess.disconnect();
    },
  });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  success("instructed child", { code, out, err });
  if (!isDeepStrictEqual(calls, ["hello", "results"]) || !isDeepStrictEqual(JSON.parse(out), results))
    throw new Error("the relocated child did not obtain its read result over inherited IPC");
}

function codexFixture(file: string, expected: string, receipt: string): void {
  const fake = pathToFileURL(join(root, "src/adapters/conformance/fakes/codex-bin.ts")).href;
  writeFileSync(file, String.raw`#!${process.execPath}
import { writeFileSync } from "node:fs";

process.on("uncaughtException", error => {
  writeFileSync(${JSON.stringify(receipt)}, String(error));
  process.exit(1);
});
const words = process.argv.slice(2);
if (words[0] === "--version") {
  console.log("codex-cli 0.177.3");
  process.exit(0);
}
function setting(key) {
  const prefix = "mcp_servers.agent-hub." + key + "=";
  const value = words.find(word => word.startsWith(prefix));
  if (!value) throw new Error("Missing MCP setting " + key);
  return Bun.TOML.parse("value = " + value.slice(prefix.length)).value;
}
const exe = setting("command");
const args = setting("args");
if (exe !== ${JSON.stringify(expected)} || JSON.stringify(args) !== '["mcp-server"]')
  throw new Error("Codex did not receive the retained executable's MCP argv");
const proc = Bun.spawn([exe, ...args], {
  env: { ...process.env, ...setting("env") }, stdin: "pipe", stdout: "pipe", stderr: "inherit",
});
const reader = proc.stdout.getReader();
const decoder = new TextDecoder();
let buffer = "";
async function request(id, method, params) {
  proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  proc.stdin.flush();
  for (;;) {
    const boundary = buffer.indexOf("\n");
    if (boundary >= 0) {
      const line = JSON.parse(buffer.slice(0, boundary));
      buffer = buffer.slice(boundary + 1);
      if (line.id === id) return line.result;
      continue;
    }
    const { value, done } = await reader.read();
    if (done) throw new Error("MCP closed before replying to " + method);
    buffer += decoder.decode(value, { stream: true });
  }
}
const timer = setTimeout(() => proc.kill(), 5000);
try {
  const init = await request(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "compiled fixture", version: "1" } });
  if (init?.serverInfo?.name !== "agent-hub") throw new Error("wrong MCP server");
  const listed = await request(2, "tools/call", { name: "hub_task_list", arguments: {} });
  if (listed?.isError || !listed?.content?.[0]?.text.includes("parity round trip"))
    throw new Error("the spawned peer did not read this daemon's board: " + JSON.stringify(listed));
  writeFileSync(${JSON.stringify(receipt)}, "MCP tool reached its daemon");
} finally {
  clearTimeout(timer);
  proc.stdin.end();
  proc.kill();
  await proc.exited;
}
await import(${JSON.stringify(fake)});
`, { mode: 0o700 });
}

async function fixture(dir: string, cli: string[], compiled: boolean, compiledCaller?: string) {
  const home = join(dir, "home"), project = join(dir, "project"), tmp = join(dir, "tmp");
  for (const directory of [home, project, tmp]) mkdirSync(directory, { recursive: true });
  const env = { PATH: "/usr/bin:/bin", HOME: home, AGENTHUB_HOME: join(home, "hub"), AMEM_HOME: join(home, "mem"),
    TMPDIR: tmp, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", NO_COLOR: "1" };
  success("git init", command(["git", "init", "-q"], project, env));
  const call = (args: string[], input?: string, caller: Record<string, string> = {}) => command([...cli, ...args], project, { ...env, ...caller }, input);
  const check = (args: string[]) => success(args.join(" "), call(args));
  const normalize = (text: string) => text
    .replaceAll(cli.map(part => part.includes(" ") ? `'${part}'` : part).join(" "), "<self>")
    .replaceAll(dir, "<fixture>").replace(/p_[0-9a-f]{24}/g, "<project-id>")
    .replace(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/g, "<uuid>")
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g, "<timestamp>");
  const result: Record<string, unknown> = {};
  const record = (label: string, { code, out, err }: CliResult) => { result[label] = { code, out: normalize(out), err: normalize(err) }; };
  record("version", check(["--version"]));
  record("help", check(["--help"]));
  record("init", check(["init", "--no-specs"]));
  const specRoot = join(project, "docs", "design");
  mkdirSync(specRoot, { recursive: true });
  writeFileSync(join(specRoot, "fixture.md"), "---\nid: parity\ntype: goal\ntitle: Parity\nstatus: active\npaths: [docs/design]\n---\n\nFixture.\n");
  const codex = join(dir, "codex"), mcpReceipt = join(dir, "codex-mcp"), acpReceipt = join(dir, "acp-requests");
  const kimiFixture = join(root, "src/adapters/conformance/fakes/acp-server.ts");
  writeFileSync(join(project, ".agenthub/config.json"), JSON.stringify({
    peers: { kimi: { start_mode: "headless" } },
    kimi_cmd: [process.execPath, kimiFixture, "--record-protocol", acpReceipt],
    memory: { enabled: false }, inference: { enabled: false }, specs: { enabled: true, review: "report", roots: ["docs/design"], stamps_file: "" }, ...(compiled ? { codex_bin: codex } : {}),
  }));
  try {
    check(["up"]);
    record("propose", check(["task", "propose", "--class", "test", "parity round trip"]));
    const list = check(["board", "--json"]);
    if (!list.out.includes("parity round trip")) throw new Error("the proposed task is missing from the board");
    const shown = check(["task", "show", "1", "--json"]);
    if (!shown.out.includes("parity round trip")) throw new Error("the proposed task cannot be read");
    for (const [label, row] of [["list", list], ["show", shown]] as const) {
      result[label] = JSON.parse(normalize(row.out), (key, value: unknown) =>
        ["created", "updated", "createdAt", "updatedAt", "at", "age", "ageMs", "queuedAt", "nextAt"].includes(key) && typeof value === "number" ? 0 : value);
    }
    record("launch-line", check(["launch-line", "codex", "--json", "--exec", "self", "--", "--no-alt-screen"]));
    const state = join(project, ".agenthub/state");
    const board = new Board(join(state, "hub.db"));
    try {
      const task = board.propose("kimi", { title: "parity path owner", class: "implement", refs: { paths: ["claimed.ts"] } });
      board.update(task.id, "hub", "assigned", { owner: "kimi" });
    } finally { board.close(); }
    writeFileSync(join(project, "claimed.ts"), "");
    symlinkSync("claimed.ts", join(project, "alias.ts"));
    for (const [name, file] of [["claimed", "claimed.ts"], ["alias", "alias.ts"], ["unclaimed", "README.md"]] as const) {
      for (const fromClaude of [false, true]) {
        const input = JSON.stringify({ tool_name: "Edit", tool_input: { file_path: join(project, file) }, cwd: project });
        const hook = success(`hook ${name}`, call(["check-path", "--hook"], input, fromClaude ? { CLAUDECODE: "1" } : {}));
        if (Boolean(hook.out) !== (name !== "unclaimed")) throw new Error(`hook ${name} returned the wrong advisory decision`);
        record(`hook ${name} / ${fromClaude ? "Claude" : "console"}`, hook);
      }
    }
    record("malformed hook input", success("hook invalid JSON", call(["check-path", "--hook"], "not json")));
    const status = JSON.parse(check(["status", "--json"]).out);
    if (status.cwd !== project || !status.version || !status.instanceId) throw new Error("status lacks this running daemon's identity");
    if (status.specs?.specCount !== 1 || status.specsUnavailable)
      throw new Error(`status did not read the fixture spec through its worker: ${JSON.stringify(status.specsUnavailable)}`);
    result.status = { specCount: status.specs.specCount, version: status.version, cwd: normalize(status.cwd), protocol: status.protocol, roster: status.roster, stopping: status.stopping };
    if (!compiled && compiledCaller) {
      // #2495: the real compiled executable configures this isolated project against this package daemon (no mcpExecutable in status).
      if (JSON.parse(check(["status", "--json"]).out).mcpExecutable !== undefined) throw new Error("the package daemon advertised an MCP executable");
      command([...cli, "roster", "add", "jcode", "--yes"], project, env); // the preflight text is advice here: no jcode is installed
      const file = join(project, JCODE_MCP_FILE);
      // The start that follows the write may fail without a real jcode; only the project file is judged.
      // Negative control: the fixture PATH has no Bun, so the compiled executable refuses and writes nothing.
      const refused = command([compiledCaller, "jcode", "--mode", "headless"], project, env);
      if (existsSync(file) || refused.code === 0 || !refused.err.includes("Bun was not found")) throw new Error("the compiled executable did not refuse a package daemon without Bun: " + refused.err);
      const launched = command([compiledCaller, "jcode", "--mode", "headless"], project, { ...env, PATH: `${dirname(process.execPath)}:${env.PATH}` });
      if (!existsSync(file)) throw new Error(`the compiled executable wrote no jcode entry (exit ${launched.code}): ${launched.err}${launched.out}`);
      const written = JSON.parse(readFileSync(file, "utf8")).mcpServers?.[JCODE_MCP_NAME] ?? JSON.parse(readFileSync(file, "utf8")).servers?.[JCODE_MCP_NAME];
      if (written?.command !== "bun" || written.args?.[0] !== "run" || String(written.args?.[1]).includes("$bunfs"))
        throw new Error("the compiled executable wrote a non-package entry for a package daemon: " + JSON.stringify(written));
      if (!jcodeMcpReady(project, state, JSON.parse(check(["status", "--json"]).out).pluginBundle))
        throw new Error("the package daemon's own ready check rejects the entry the compiled executable wrote: " + JSON.stringify(written));
    }
    if (!compiled) {
      const control = await ControlClient.connect(state, { role: "console", projectRoot: project });
      try {
        const { entries } = JSON.parse(check(["releases", "list", "--json"]).out) as {
          entries: { path: string; kind: string; referencedBy: string[] }[];
        };
        const retained = entries.find(entry => entry.kind === "capture" && entry.referencedBy.includes("project " + project));
        if (!retained) throw new Error("release inventory did not report the JIT daemon's retained package");
        await checkBuiltinAcp(control, acpReceipt, retained.path, false);
      } finally { control.close(); }
    }
    if (compiled) {
      const plan = JSON.parse(check(["restart", "--dry-run", "--json"]).out);
      if (plan.blockers.length || plan.projects.length !== 1 || plan.projects[0].blockers.length || !plan.sourceExecutable)
        throw new Error(`compiled restart could not plan the retained runtime: ${JSON.stringify(plan)}`);
      const inventory = JSON.parse(check(["releases", "list", "--json"]).out) as {
        complete: boolean; cause?: string; entries: { path: string; kind: string; removable: boolean; referencedBy: string[] }[];
      };
      const retained = inventory.entries.find(entry => entry.path === plan.sourceRoot);
      if (!inventory.complete || retained?.kind !== "capture" || retained.removable || !retained.referencedBy.includes("project " + project))
        throw new Error("release inventory did not protect the running compiled project: " + (inventory.cause ?? "retained executable not reported"));
      restart(check);
      const restarted = JSON.parse(check(["status", "--json"]).out);
      if (restarted.instanceId === status.instanceId || restarted.mcpExecutable !== plan.sourceRoot)
        throw new Error("restart kept the former daemon instance or did not run the recorded executable");
      if (restarted.mcpServing !== true || typeof restarted.mcpSocket !== "string")
        throw new Error("the relocated daemon did not advertise an MCP socket");
      codexFixture(codex, restarted.mcpExecutable, mcpReceipt);
      const control = await ControlClient.connect(state, { role: "console", projectRoot: project });
      try {
        await checkBuiltinAcp(control, acpReceipt, restarted.mcpExecutable, true);
        await checkHostShellSupervisor(restarted.mcpExecutable, project, home);
        await checkInstructedChild(restarted.mcpExecutable, project, env);
        const started = await control.request({ t: "start", peer: "codex", args: { mode: "tui" } }, 20_000);
        if (!started.ok) {
          const detail = await Bun.file(mcpReceipt).text().catch(() => "");
          throw new Error(`cannot start the fake Codex app-server: ${started.error}${detail ? ` (${detail})` : ""}`);
        }
        if (readFileSync(mcpReceipt, "utf8") !== "MCP tool reached its daemon")
          throw new Error("the Codex app-server did not verify its MCP registration");
      } finally {
        control.close();
      }
      const refused = call(["check-path", "--compile"]);
      if (refused.code !== 1 || refused.out || !refused.err.includes("this executable is already compiled") || !refused.err.includes("ahub check-path --hook"))
        throw new Error("compiled check-path --compile did not name its reason and remedy");
      mkdirSync(join(dir, "bin-with-bun"));
      symlinkSync(process.execPath, join(dir, "bin-with-bun/bun"));
      const upgrade = call(["upgrade", "--dry-run"], undefined, { PATH: join(dir, "bin-with-bun") });
      if (upgrade.code !== 1 || upgrade.out || !upgrade.err.includes("no trusted matching Suite npm coordinator") || !upgrade.err.includes("asuite update ahub") || !upgrade.err.includes("bun x --package @staix/agent-hub@"))
        throw new Error("compiled upgrade did not name its reason and remedy");
      const setup = call(["setup", "--yes"]);
      if (setup.code !== 1 || setup.out || !setup.err.includes("package tree") || !setup.err.includes("npm CLI"))
        throw new Error("compiled full setup did not refuse before the source-dependent setup steps");
      check(["down"]);
      const backup = plan.sourceRoot + ".backup";
      renameSync(plan.sourceRoot, backup);
      try {
        const missing = call(["up"]);
        if (missing.code !== 1 || !missing.err.includes("restore the exact executable")
          || !missing.err.includes(plan.sourceRoot) || !missing.err.includes(plan.sourceDigest))
          throw new Error("compiled startup did not identify how to restore its missing capture: " + missing.err);
        check(["reset", "--all"]); // The archive alternative is a preview until the person approves it.
      } finally {
        renameSync(backup, plan.sourceRoot);
      }
      check(["up"]);
      if (JSON.parse(check(["status", "--json"]).out).mcpExecutable !== plan.sourceRoot)
        throw new Error("restoring the exact executable did not recover the recorded runtime");
    }
  } finally {
    success("down", call(["down"]));
  }
  if (call(["status", "--json"]).code === 0) throw new Error("daemon still answers after down");
  return result;
}

function restart(check: (args: string[]) => CliResult) {
  const operation = JSON.parse(check(["restart", "--yes", "--json"]).out);
  const until = Date.now() + 30_000;
  let progress: { phase?: string; error?: string } = {};
  while (Date.now() < until) {
    progress = JSON.parse(check(["recovery", "status", operation.id, "--json"]).out);
    if (["completed", "blocked", "cancelled"].includes(progress.phase ?? "")) break;
    Bun.sleepSync(200);
  }
  if (progress.phase !== "completed")
    throw new Error(`restart did not complete: ${JSON.stringify(progress)}`);
}

if (mode === "--build") build(output!);
else {
  // The private hub directory must fit the macOS Unix-socket path limit after canonicalization.
  const work = realPath(mkdtempSync("/tmp/ahub-aot-check-"));
  try {
    const producer = join(work, "producer"), consumer = join(work, "consumer");
    mkdirSync(producer); mkdirSync(consumer);
    const binary = join(consumer, "ahub");
    build(join(producer, "ahub"));
    renameSync(join(producer, "ahub"), binary);
    rmSync(producer, { recursive: true });
    const jit = await fixture(join(work, "jit"), [process.execPath, source], false, binary);
    const aot = await fixture(join(work, "aot"), [binary], true);
    for (const [name, expected] of Object.entries(jit)) {
      if (!isDeepStrictEqual(aot[name], expected))
        throw new Error(`${name} differs\nJIT ${JSON.stringify(expected)}\nAOT ${JSON.stringify(aot[name])}`);
    }
    await suiteUpgrade(work, binary);
    console.log(`aot-check: ${Object.keys(jit).length} equivalent outcomes, relocated Codex MCP, compiled jcode entry for a package daemon, built-in ACP registration, host-shell supervisor and instructed IPC verified, daemon stopped and compiled-only refusals reported as documented`);
  } finally { rmSync(work, { recursive: true, force: true }); }
}

// Exercise the packaged CLI and real restart runner offline. Only registry metadata and
// the prefilled release cache are fixtures. Use the same hoisted layout as release.yml.
async function suiteUpgrade(work: string, binary: string) {
  const home = join(work, "u"), hub = join(home, "h"), bin = join(home, "bin"), store = join(home, "store");
  const version = join(store, "pkgs/ahub", VERSION), pkg = "node_modules/@staix/agent-hub";
  const executable = join(version, "compiled/ahub"), receipt = join(version, ".suite.json");
  const integrity = "sha512-" + Buffer.alloc(64).toString("base64");
  const env = { HOME: home, TMPDIR: home, AGENTHUB_HOME: hub, AMEM_HOME: join(home, "mem"),
    PATH: bin + ":/usr/bin:/bin", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", NO_COLOR: "1" };
  mkdirSync(bin, { recursive: true });
  mkdirSync(hub);
  mkdirSync(store, { mode: 0o700 });
  symlinkSync(process.execPath, join(bin, "bun"));
  writeFileSync(join(bin, "npm"), `#!/bin/sh
echo '${JSON.stringify({ version: VERSION, "dist.integrity": integrity })}'
`, { mode: 0o755 });
  mkdirSync(join(version, "compiled"), { recursive: true });
  renameSync(binary, executable);
  writeFileSync(receipt, JSON.stringify({ source: "@staix/agent-hub", version: VERSION,
    binaries: { ahub: "compiled/ahub" }, resolved_versions: { [pkg]: VERSION } }));
  const digest = packageDigest(root);
  for (const install of [version, join(hub, "releases", VERSION, "registry")]) {
    const target = join(install, pkg);
    mkdirSync(join(install, "node_modules/@staix"), { recursive: true });
    preserveRuntimePackage(root, target, digest);
    renameSync(join(target, "node_modules/@staix"), join(install, "deps"));
    for (const name of readdirSync(join(install, "deps")))
      renameSync(join(install, "deps", name), join(install, "node_modules/@staix", name));
    if (install !== version) writeFileSync(join(install, "verified.json"), JSON.stringify({ digest, integrity }));
  }
  const old = join(home, "old"), previous = "0.69.0";
  preserveRuntimePackage(root, old, digest);
  for (const name of ["package.json", "plugins/agent-hub/.claude-plugin/plugin.json"]) {
    const file = join(old, name);
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), version: previous }));
  }
  const db = new Registry(join(hub, "registry.db"));
  const projects = ["two/one", "two"].map(name => {
    const dir = join(home, name);
    mkdirSync(join(dir, ".agenthub/state"), { recursive: true });
    success("git init", command(["git", "init", "-q"], dir, env));
    writeFileSync(join(dir, ".agenthub/config.json"), JSON.stringify({ memory: { enabled: false }, inference: { enabled: false },
      roles: { claude: ["conductor", "planner"] }, roster: { claude: true, codex: false } }));
    const project = db.register(dir);
    recordProjectRuntime(project, { ...stageCurrentRuntime(old, previous, hub, db), kind: "restart" }, null, db);
    return project;
  });
  db.close();
  const project = projects[0]!, other = projects[1]!;
  const snapshot = () => projects.map(p => readFileSync(projectRuntimeFile(p), "utf8"));
  const nested = join(project.root, "sub");
  mkdirSync(nested);
  const relativeCall = (cwd: string, args: string[]) => {
    const result = command([executable, ...args], cwd, env);
    return JSON.parse(success(args.join(" "), result).out);
  };
  const before = snapshot();
  const call = (args: string[], extra = {}) => command([executable, ...args], project.root, { ...env, ...extra });
  const check = (args: string[]) => success(args.join(" "), call(args));
  const args = ["--project", project.id, "upgrade", "--to", VERSION, "--json"];
  const preview = ["restart", "--dry-run", "--json"];
  assert.match(call(preview).err, /does not record a compiled runtime/);
  const noBun = { PATH: "/usr/bin:/bin" };
  assert.match(call(args, noBun).err, /Bun is missing/);
  const all = call(["upgrade", "--all-stopped", "--to", "1.2.3", "--yes"], noBun);
  assert.equal(all.code, 1);
  assert.ok(all.err.includes("ahub upgrade --all-stopped --to 1.2.3 --dry-run"));
  assert.ok(!all.err.includes("--project") && !all.err.includes("--yes"));
  assert.match(call(args, { AGENTHUB_SUITE_COORDINATOR: "1" }).err, /repeated compiled CLI delegation/);
  assert.notEqual(call([...args, "--yes"], { AGENTHUB_PEER_ID: "claude" }).code, 0);
  assert.notEqual(call(["--live-test", ...args, "--yes"], { AGENTHUB_PEER_ID: "codex" }).code, 0);
  const plan = JSON.parse(check([...args, "--dry-run"]).out);
  assert.equal(plan.rows.length, 1);
  assert.equal(plan.rows[0].project.id, project.id);
  assert.equal(plan.rows[0].from, previous);
  assert.equal(plan.version, VERSION);
  assert.deepEqual(snapshot(), before);
  const dry = ["--to", VERSION, "--json", "--dry-run"];
  assert.equal(relativeCall(other.root, ["upgrade", "--project", "one", ...dry]).rows[0].project.id, project.id);
  assert.equal(relativeCall(nested, ["--project", "..", "upgrade", ...dry]).rows[0].project.id, project.id);
  assert.deepEqual(snapshot(), before);
  const applied = relativeCall(nested, ["upgrade", "--project", "..", "--to", VERSION, "--json", "--yes"]);
  assert.equal(applied.results[0].id, project.id);
  assert.equal(applied.results[0].outcome, "retargeted");
  assert.equal(readProjectRuntime(project)?.version, VERSION);
  assert.equal(readFileSync(projectRuntimeFile(other), "utf8"), before[1]);
  assert.notEqual(call(["status", "--json"]).code, 0);
  check(["up"]);
  try {
    const status = () => JSON.parse(check(["status", "--json"]).out);
    const running = status(), started = snapshot();
    assert.equal(running.version, VERSION);
    const agent = { AGENTHUB_PEER_ID: "claude" };
    assert.notEqual(call([...preview, "--yes"], agent).code, 0);
    const agentPlan = JSON.parse(success("agent restart preview", call(preview, agent)).out);
    assert.equal(agentPlan.projects[0].source.instanceId, running.instanceId);
    assert.match(success("agent restart preview", call(["restart", "--dry-run"], agent)).out, /restart to/);
    assert.deepEqual(snapshot(), started);
    // #2531: the compiled CLI passes this to the npm coordinator, whose hub refuses a caller without an attested session.
    const unproven = call(["restart", "--yes", "--json"], agent);
    assert.notEqual(unproven.code, 0);
    assert.match(unproven.err, /conductor recovery authority unavailable.*\[cause: attestation\]/);
    assert.deepEqual(snapshot(), started);
    assert.equal(status().instanceId, running.instanceId);
    assert.notEqual(call(["--live-test", ...preview]).code, 0);
    renameSync(receipt, receipt + ".missing");
    const missing = call(preview);
    assert.match(missing.err, /no trusted matching Suite npm coordinator/);
    assert.ok(missing.err.includes(`--project '${project.root}' restart --dry-run`));
    assert.ok(!missing.err.includes("ahub upgrade"));
    renameSync(receipt + ".missing", receipt);
    const restartPlan = JSON.parse(check(preview).out);
    const selected = relativeCall(nested, ["--project", "..", ...preview]);
    assert.equal(selected.projects[0].source.instanceId, running.instanceId);
    assert.deepEqual(restartPlan.blockers, []);
    assert.equal(restartPlan.projects[0].source.instanceId, running.instanceId);
    assert.deepEqual(snapshot(), started);
    restart(check);
    const after = status();
    assert.equal(after.version, VERSION);
    assert.notEqual(after.instanceId, running.instanceId);
    await suiteSetup(executable, project.root, env, join(version, pkg), receipt, previous);
  } finally { check(["down"]); }
  console.log(`aot-check: Suite package selection ${previous} to ${VERSION}, compiled up and package restart passed`);
}

// All inventories and writes stay under the synthetic Suite home.
async function suiteSetup(executable: string, project: string, env: Record<string, string>, target: string, receipt: string, previous: string) {
  const home = env.HOME!, bin = join(home, "setup-bin"), profile = join(home, ".claude");
  mkdirSync(bin);
  mkdirSync(profile, { recursive: true });
  const isolated = { ...env, CLAUDE_CONFIG_DIR: profile, CODEX_HOME: join(home, ".codex"), PATH: bin + ":" + env.PATH };
  const log = join(home, "claude-calls"), state = join(home, "plugin-list");
  const listing = (version: string) => JSON.stringify([{ id: "agent-hub@agent-hub", scope: "user", version }]);
  writeFileSync(state, listing(previous));
  writeFileSync(join(bin, "amem"), '#!/bin/sh\necho "{}"\n', { mode: 0o755 });
  writeFileSync(join(bin, "claude"), `#!/bin/sh
echo "$*" >> "$HOME/claude-calls"
case "$*" in
  "plugin marketplace list --json") echo '${JSON.stringify([{ name: "agent-hub", path: target }])}' ;;
  "plugin list --json") cat "$HOME/plugin-list" ;;
  "plugin uninstall agent-hub@agent-hub --scope user") echo '[]' > "$HOME/plugin-list" ;;
  "plugin install agent-hub@agent-hub --scope user") echo '${listing(VERSION)}' > "$HOME/plugin-list" ;;
  "--version") echo "2.1.332" ;;
  *) exit 17 ;;
esac
`, { mode: 0o755 });
  const call = (args: string[], extra = {}) => command([executable, ...args], project, { ...isolated, ...extra });
  const setup = ["setup", "--yes"];
  const noBun = { PATH: bin + ":/usr/bin:/bin" };
  const fallback = `bun x --package @staix/agent-hub@${VERSION} ahub setup`;
  const missing = call(setup, noBun);
  assert.equal(missing.code, 1);
  assert.match(missing.err, /Bun is missing/);
  assert.ok(missing.err.includes(fallback) && missing.err.includes("asuite sync"));
  assert.match(call(setup, { AGENTHUB_SUITE_COORDINATOR: "1" }).err, /repeated compiled CLI delegation/);
  assert.notEqual(call(setup, { AGENTHUB_PEER_ID: "codex" }).code, 0);
  assert.notEqual(call(["--live-test", ...setup], { AGENTHUB_PEER_ID: "codex" }).code, 0);
  assert.equal(call(["setup", "--invalid"], noBun).code, 2);
  renameSync(receipt, receipt + ".missing");
  const untrusted = call(setup);
  assert.match(untrusted.err, /no trusted matching/);
  assert.ok(untrusted.err.includes(fallback));
  assert.ok(!existsSync(log));
  assert.deepEqual(readdirSync(profile), []);
  const doctor = () => {
    const result = call(["doctor", "--json"]);
    const rows: { name: string; level: string; detail: string }[] = JSON.parse(result.out);
    return rows.filter(row => row.name === "claude plugin" || row.name === "plugin versus daemon");
  };
  const unavailable = doctor();
  assert.equal(unavailable.length, 2);
  assert.ok(unavailable.every(row => row.detail.includes(fallback)));
  renameSync(receipt + ".missing", receipt);
  const versions = () => {
    const script = `import { installedVersions, consoleVersions } from ${JSON.stringify(join(root, "src/cli/console-versions.ts"))};
      const v = await installedVersions(${JSON.stringify(target)});
      console.log(JSON.stringify(consoleVersions("${VERSION}", "${VERSION}", v.global, v.plugin)));`;
    return JSON.parse(success("console inventory", command([process.execPath, "-e", script], project, isolated)).out);
  };
  assert.ok(versions().older.includes("plugin"));
  assert.ok(doctor().some(row => row.level === "warn" && row.detail.includes("run ahub setup")));
  assert.equal(readFileSync(state, "utf8"), listing(previous));
  // Inherit a real terminal through the compiled parent. Only the synthetic profile is selected.
  let output = "", prompted = false, answered = -1;
  const child = Bun.spawn([executable, "--project", "..", "setup", "--agents", "none"], {
    cwd: join(project, "sub"), env: isolated, terminal: {
      data(terminal, bytes) {
        output += new TextDecoder().decode(bytes);
        // Readline can append a cursor-position sequence in the same chunk or the next one.
        const prompt = output.lastIndexOf("[y/N] ");
        if (prompt > answered) {
          answered = prompt;
          if (output.includes("Install the hub plugin and project-neutral hook")) prompted = true;
          terminal.write("y\n");
        }
      },
    },
  });
  const timer = setTimeout(() => child.kill(), 60_000);
  try { assert.equal(await child.exited, 0, output); }
  finally { clearTimeout(timer); child.terminal?.close(); }
  assert.ok(prompted, output);
  assert.match(output, /Agents ahub up starts: none/, output);
  const refreshed = versions();
  assert.equal(refreshed.plugin, VERSION);
  assert.ok(!refreshed.older.includes("plugin"));
  assert.deepEqual(doctor().map(row => row.level), ["ok"]);
  // #2566: the installed default is also inspected when another profile is selected.
  const active = join(home, "selected-profile");
  mkdirSync(active, { mode: 0o700 });
  writeFileSync(join(active, "settings.json"), readFileSync(join(profile, "settings.json")), { mode: 0o600 });
  const snapshot = () => [active, profile].map(dir => {
    const file = join(dir, "settings.json"), info = statSync(file);
    return [readdirSync(dir).sort(), statSync(dir).mode, info.mode, info.ino, info.mtimeMs, readFileSync(file, "utf8")];
  });
  const before = snapshot();
  const inspect = (cli: string[]) => {
    const result = command([...cli, "doctor", "--json"], project, { ...isolated, CLAUDE_CONFIG_DIR: active });
    const rows: { name: string; level: string; detail: string }[] = JSON.parse(result.out);
    assert.equal(result.code, rows.some(row => row.level === "fail") ? 1 : 0);
    assert.deepEqual(snapshot(), before);
    return rows.filter(row => row.name.startsWith("Claude profile hook:"));
  };
  const npmRows = inspect([process.execPath, join(target, "src/cli/main.js")]);
  assert.equal(npmRows.length, 2);
  assert.ok(npmRows.every(row => row.level === "ok" && !row.detail.includes("setup")));
  assert.deepEqual(inspect([executable]), npmRows);
  renameSync(receipt, receipt + ".missing");
  try { assert.deepEqual(inspect([executable]).map(row => row.level), ["warn", "warn"]); }
  finally { renameSync(receipt + ".missing", receipt); }
  assert.deepEqual(readFileSync(log, "utf8").split("\n").filter(line => /^plugin (uninstall|install) /.test(line)),
    ["plugin uninstall agent-hub@agent-hub --scope user", "plugin install agent-hub@agent-hub --scope user"]);
  success("compiled setup undo", call([...setup, "--undo"], noBun));
  success("compiled policy", call([...setup, "--action-policy-enabled", "false"], noBun));
  console.log(`aot-check: isolated Suite setup refreshed user plugin ${previous} to ${VERSION}, doctor and console agree`);
}
