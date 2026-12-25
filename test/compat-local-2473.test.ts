import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { COMPAT, readTrust } from "../src/adapters/compat.ts";
import { loadConfig } from "../src/hub/config.ts";
import { realPath } from "../src/hub/project.ts";
import { createHash } from "node:crypto";
import { gitProject } from "./fakes/git-project.ts";
import { hubGitSync } from "../src/hub/git.ts";
import type { ManifestEntry, ReceiptFetch } from "../scripts/compat-receipts/types.ts";
import { LOCAL_CHECKS, LocalRefused, runCompatLocal, type LocalInput, type LocalPorts } from "../scripts/compat-local.ts";

// #2473 E5: fixture CLIs only. No real account, model call or desktop action runs here.
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const MARKER = "ACCOUNT-MARKER-7f3a9c";

const answer = JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "OK" } }) + "\n" + JSON.stringify({ type: "turn.completed" });
const fixtureRun: NonNullable<LocalPorts["run"]> = async (argv, options) => {
  expect(options.ownedMarker).toBe(dirname(options.env.AGENTHUB_HOME!) + "/");
  expect(options.ownedMarker).toContain("/ahub-compat-receipt-");
  expect(argv.slice(0, 2)).toEqual(["/usr/bin/sandbox-exec", "-p"]);
  expect(argv[2]).toContain("(deny default)");
  expect(argv[2]).toContain("(deny file-read* file-write* process-exec");
  // Only the synthetic shell file is executed by this test double.
  const command = argv.slice(3);
  if (!command[0] || !readFileSync(command[0], "utf8").startsWith("#!/bin/sh")) throw new Error("fixture CLI required");
  const result = Bun.spawnSync(command, { cwd: options.cwd, env: options.env, timeout: 2000 });
  return { exitCode: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString(), timedOut: false, ownedStopConfirmed: true, processCleanup: "proven", processCleanupReason: "fixture" };
};

function fixture(script?: string) {
  const root = realPath(mkdtempSync(join(tmpdir(), "ahub-compat-local-test-"))); roots.push(root);
  const person = join(root, "person"), out = join(root, "out"), isolatedBase = join(root, "isolated");
  mkdirSync(person, { recursive: true });
  const cli = join(root, "fake-cli");
  writeFileSync(cli, script ?? `#!/bin/sh
echo "$HOME $CODEX_HOME $PATH" >> "$HOME/seen.txt"
case "$1" in --version) echo "9.8.7";; *) echo "${MARKER} signed in as someone@example.com" >&2; echo '${answer}'; esac
`, { mode: 0o700 });
  const said: string[] = [];
  const env: NodeJS.ProcessEnv = { HOME: person, PATH: process.env.PATH, AGENTHUB_LOCAL_CHECK_HOME: isolatedBase };
  const ports: LocalPorts = { env, run: fixtureRun, scanRoot: async () => false, sandboxAvailable: () => true, enabled: () => true, say: line => said.push(line), personalHomes: [join(person, ".codex")],
    install: async () => ({ method: "fixture", integrity: "sha256:fixture", packageRoot: root, command: [cli] }) };
  const input: LocalInput = { id: "codex-review", version: "9.8.7", out, confirm: true };
  return { root, person, out, isolatedBase, cli, said, env, ports, input, home: join(isolatedBase, "codex-review") };
}
const refusal = async (promise: Promise<unknown>): Promise<string> => { try { await promise; } catch (error) { if (error instanceof LocalRefused) return error.refusal; throw error; } return "none"; };

test("it is off by default: the config default is off, and nothing is created while it is off", async () => {
  const f = fixture(), dir = join(f.root, "project"); mkdirSync(dir);
  expect(loadConfig(dir).compat_local.enabled).toBe(false);
  expect(await refusal(runCompatLocal(f.input, { ...f.ports, enabled: () => false }))).toBe("off");
  expect(existsSync(f.out)).toBe(false); expect(existsSync(f.isolatedBase)).toBe(false); expect(f.said).toEqual([]);
});

test("a machine-local config turns it on, and an agent shell cannot use it even then", async () => {
  const f = fixture(), dir = join(f.root, "project"); mkdirSync(join(dir, ".agenthub"), { recursive: true });
  const first = await runCompatLocal({ ...f.input, confirm: false, cwd: dir }, { ...f.ports, enabled: undefined }).catch(error => error as LocalRefused);
  expect((first as LocalRefused).refusal).toBe("off");                                            // the project config says nothing: off
  gitProject(dir);
  const local = join(dir, ".agenthub/config.local.json");
  const preview = () => runCompatLocal({ ...f.input, confirm: false, cwd: dir }, { ...f.ports, enabled: undefined });
  const optIn = { compat_local: { enabled: true } };
  writeFileSync(local, JSON.stringify(optIn));
  expect((await preview()).status).toBe("not-started");
  const account = join(f.home, "codex_home");
  mkdirSync(account, { recursive: true });
  writeFileSync(local, JSON.stringify({ ...optIn, accounts: { team: { kind: "codex", home: account } } }));
  expect(await refusal(preview())).toBe("personal-home");
  rmSync(f.isolatedBase, { recursive: true });
  writeFileSync(local, JSON.stringify(optIn));
  expect(hubGitSync(["-C", dir, "add", "-f", ".agenthub/config.local.json"], { encoding: "utf8" }).status).toBe(0);
  expect(await refusal(preview())).toBe("off");
  for (const marker of [{ AGENTHUB_PEER_ID: "claude" }, { CLAUDECODE: "1" }, { CODEX_THREAD_ID: "t-1" }]) {
    expect(await refusal(runCompatLocal(f.input, { ...f.ports, env: { ...f.env, ...marker } }))).toBe("agent-shell");
  }
  expect(existsSync(f.out)).toBe(false); expect(existsSync(f.isolatedBase)).toBe(false);
});

test("it refuses an isolated home that is, or sits inside, a personal CLI home, and an id it cannot isolate", async () => {
  const f = fixture();
  expect(await refusal(runCompatLocal({ ...f.input, home: join(f.person, ".codex") }, f.ports))).toBe("personal-home");
  expect(await refusal(runCompatLocal({ ...f.input, home: join(f.person, ".codex", "nested", "deeper") }, f.ports))).toBe("personal-home");
  expect(await refusal(runCompatLocal({ ...f.input, home: f.person }, { ...f.ports, personalHomes: undefined }))).toBe("personal-home");   // the person's HOME itself
  expect(await refusal(runCompatLocal({ ...f.input, home: join(f.person, ".codex", "x") }, { ...f.ports, personalHomes: undefined }))).toBe("personal-home");
  for (const id of ["agy", "orca-cli", "kimi-tui", "qwen-dual"]) {
    const error = await runCompatLocal({ ...f.input, id }, f.ports).catch(caught => caught as LocalRefused);
    expect((error as LocalRefused).refusal).toBe("not-isolatable");
    expect((error as LocalRefused).message).toContain(id === "agy" ? "cannot be isolated" : "#2521");
    if (id === "orca-cli") expect((error as LocalRefused).message).not.toContain("cannot be isolated");
  }
  expect(await refusal(runCompatLocal({ ...f.input, id: "pi" }, f.ports))).toBe("unknown-id");
  for (const version of ["^1.2.3", "latest", "1.2", "", "1.2.3+build"]) expect(await refusal(runCompatLocal({ ...f.input, version }, f.ports))).toBe("bad-version");
  expect(existsSync(f.out)).toBe(false);
});

test("a missing sandbox refuses before any install or probe, and an echoed prompt is not an answer", async () => {
  const f = fixture();
  for (const id of ["codex-review", "agy"]) {
    const input = { ...f.input, id, ...(id === "agy" ? { agy: { binary: f.cli, sha256: "a".repeat(64) } } : {}) };
    expect(await refusal(runCompatLocal(input, { ...f.ports, sandboxAvailable: () => false }))).toBe("no-sandbox");
  }
  expect(await refusal(runCompatLocal({ ...f.input, id: "agy", version: "1.2.3-beta", confirm: false }, f.ports))).toBe("bad-version");
  expect(existsSync(f.out)).toBe(false);
  const echo = fixture(`#!/bin/sh
case "$1" in --version) echo "9.8.7";; *) echo "$*"; esac
`);
  expect((await runCompatLocal(echo.input, echo.ports)).status).toBe("fail");
});

test("it says the account and the number of model calls before it starts, and starts nothing without a yes", async () => {
  const f = fixture();
  const receipt = await runCompatLocal({ ...f.input, confirm: false }, f.ports);
  expect(receipt.status).toBe("not-started");
  expect(f.said.join("\n")).toContain("Codex account"); expect(f.said.join("\n")).toContain("1 model call");
  expect(f.said.join("\n")).toContain(f.home);                                                      // where the signed-in state lives, and how to delete it
  expect(f.said.join("\n")).toContain("rm -r");
  expect(existsSync(f.out)).toBe(false); expect(existsSync(f.home)).toBe(false);
  expect(LOCAL_CHECKS["codex-review"]!.steps.filter(step => step.modelCall)).toHaveLength(1);
});

test("a run uses only its own home, writes a receipt without account data, and changes no COMPAT row and no trust", async () => {
  const f = fixture();
  const compatBefore = JSON.stringify(COMPAT), trustBefore = JSON.stringify(readTrust()), personBefore = readdirSync(f.person);
  const receipt = await runCompatLocal(f.input, f.ports);
  expect(receipt).toMatchObject({ status: "pass", trust: "none", compatChanged: false, modelCalls: 1 });
  expect(receipt.steps.map(step => [step.name, step.status])).toEqual([["version", "pass"], ["model-call", "pass"]]);
  const seen = readFileSync(join(f.home, "seen.txt"), "utf8");
  expect(seen).toContain(f.home); expect(seen).toContain(join(f.home, "codex_home"));                // HOME and the CLI's state variable are inside the isolated home
  expect(seen).not.toContain(f.person + " ");
  expect(seen).toMatch(/\/tools:/);                                                                 // node and bun are reachable for a CLI that needs them
  const written = readFileSync(join(f.out, "local-receipt.json"), "utf8");
  for (const text of [written, JSON.stringify(receipt)]) { expect(text).not.toContain(MARKER); expect(text).not.toContain("someone@example.com"); expect(text).not.toContain(f.home); }
  expect(statSync(join(f.out, "local-receipt.json")).mode & 0o777).toBe(0o600);
  expect(JSON.stringify(COMPAT)).toBe(compatBefore); expect(JSON.stringify(readTrust())).toBe(trustBefore);
  expect(readdirSync(f.person)).toEqual(personBefore);                                               // the person's own home gained nothing
});

test("a reparented helper or missing final inventory invalidates the local receipt", async () => {
  for (const outcome of [true, undefined, "throw"] as const) {
    const f = fixture();
    const markers: string[] = [];
    const receipt = await runCompatLocal(f.input, { ...f.ports,
      run: (argv, options) => { markers.push(options.ownedMarker!); return fixtureRun(argv, options); },
      scanRoot: async root => {
        markers.push(root + "/");
        if (outcome === "throw") throw new Error(MARKER);
        return outcome;
      },
    });
    expect(markers).toHaveLength(3);
    expect(new Set(markers).size).toBe(1);
    expect(receipt.status).toBe("fail");
    expect(receipt.steps.map(step => step.cause)).toEqual(["cleanup", "cleanup"]);
    expect(JSON.parse(readFileSync(join(f.out, "local-receipt.json"), "utf8"))).toEqual(receipt);
  }
});

test("a wrong version stops the run before any model call and records a failure", async () => {
  const f = fixture(`#!/bin/sh\necho "1.0.0"\n`);
  const receipt = await runCompatLocal(f.input, f.ports);
  expect(receipt.status).toBe("fail");
  expect(receipt.steps.map(step => step.status)).toEqual(["fail", "not-run"]);
});

test("a failed install still leaves a receipt that names no output", async () => {
  const f = fixture();
  const receipt = await runCompatLocal(f.input, { ...f.ports, install: async () => { throw new Error(`secret ${MARKER}`); } });
  expect(receipt.status).toBe("fail"); expect(receipt.steps.every(step => step.cause === "install-failed")).toBe(true);
  expect(readFileSync(join(f.out, "local-receipt.json"), "utf8")).not.toContain(MARKER);
});

test("an output folder that already exists is refused, so a receipt never overwrites anything", async () => {
  const f = fixture(); mkdirSync(f.out);
  expect(await refusal(runCompatLocal(f.input, f.ports))).toBe("bad-output");
});

test("a version that merely contains the asked one, and a model call that exits 0 without an answer, do not pass", async () => {
  for (const [script, expected] of [[`#!/bin/sh\necho "9.8.70"\n`, ["fail", "not-run"]], [`#!/bin/sh\ncase "$1" in --version) echo "9.8.7";; *) echo "something else"; esac\n`, ["pass", "fail"]]] as const) {
    const f = fixture(script), receipt = await runCompatLocal(f.input, f.ports);
    expect(receipt.status).toBe("fail"); expect(receipt.steps.map(step => step.status)).toEqual([...expected]);
  }
  const ok = fixture(`#!/bin/sh\ncase "$1" in --version) echo "codex-cli v9.8.7 (build 3)";; *) echo '${answer}'; esac\n`);
  expect((await runCompatLocal(ok.input, ok.ports)).status).toBe("pass");                          // a whole-token match inside a longer line still passes
});

test("the install runs in a home inside its own root, and the signed-in home is used only by the steps", async () => {
  const f = fixture(); let seen: { root: string; home: string } | undefined;
  await runCompatLocal(f.input, { ...f.ports, install: async context => { seen = { root: context.root, home: context.home }; return { method: "fixture", integrity: "sha256:fixture", packageRoot: f.root, command: [f.cli] }; } });
  expect(seen!.home.startsWith(seen!.root + "/")).toBe(true); expect(seen!.home).not.toBe(f.home);
});

test("a state folder that is a link into a personal home is refused, and Kimi's own default folders count as personal", async () => {
  const f = fixture(); mkdirSync(f.home, { recursive: true }); mkdirSync(join(f.person, ".codex"));
  symlinkSync(join(f.person, ".codex"), join(f.home, "codex_home"));
  const error = await runCompatLocal(f.input, f.ports).catch(caught => caught as LocalRefused);
  expect((error as LocalRefused).refusal).toBe("personal-home");
  expect(existsSync(join(f.out, "local-receipt.json"))).toBe(false);
  const g = fixture();
  for (const folder of [".kimi", ".kimi-code", ".config/kimi", ".local/share/kimi-code"]) {
    expect(await refusal(runCompatLocal({ ...g.input, id: "kimi-tui", home: join(g.person, folder, "iso") }, { ...g.ports, personalHomes: undefined }))).toBe("personal-home");
  }
});

test("a prerelease is not the asked version, a dotted child name stays inside, and the preview names each state folder", async () => {
  const pre = fixture(`#!/bin/sh\ncase "$1" in --version) echo "9.8.7-beta.1";; *) echo OK; esac\n`);
  expect((await runCompatLocal(pre.input, pre.ports)).status).toBe("fail");
  const f = fixture(), said: string[] = [];
  await runCompatLocal(f.input, { ...f.ports, say: line => said.push(line) });
  expect(said.some(line => line.includes(`CODEX_HOME=${join(f.home, "codex_home")}`))).toBe(true);
  const dotted = fixture(), odd = join(dotted.person, "..x");
  mkdirSync(odd, { recursive: true });
  expect((await runCompatLocal({ ...dotted.input, home: join(odd, "iso") }, dotted.ports)).status).toBe("pass");
});

test("the real installer runs with its home inside the run root, then the check steps use the signed-in home", async () => {
  const f = fixture(), data = Buffer.from("package"), integrity = `sha512-${createHash("sha512").update(data).digest("base64")}`;
  const bin = join(f.person, "fnm/bin"), npm = join(f.person, "fnm/lib/node_modules/npm");
  mkdirSync(bin, { recursive: true }); mkdirSync(join(npm, "bin"), { recursive: true });
  for (const file of [join(bin, "node"), join(npm, "bin/npm-cli.js")]) writeFileSync(file, "#!/bin/sh\nexit 99\n", { mode: 0o700 });
  symlinkSync(join(npm, "bin/npm-cli.js"), join(bin, "npm"));
  f.env.PATH = bin;
  const entry: ManifestEntry = { receipt: "fixture", runnerOS: ["linux"], nativePlatform: "fixture", autoAdmit: false, install: { method: "npm-exact", package: "@openai/codex" }, legs: [] };
  const fetcher = (async (url: any) => String(url).endsWith("/9.8.7")
    ? Response.json({ name: "@openai/codex", version: "9.8.7", dist: { integrity, tarball: "https://registry.npmjs.org/codex.tgz" } })
    : new Response(data)) as ReceiptFetch;
  let installHome = "", prefix = "";
  const run: LocalPorts["run"] = async (argv, options) => {
    if (argv[3] !== "npm") return fixtureRun(argv, options);
    expect(argv.slice(0, 2)).toEqual(["/usr/bin/sandbox-exec", "-p"]);
    expect(argv[2]).toContain(`(subpath "${npm}")`);
    expect(argv[2]).toContain(`(subpath "${join(bin, "node")}")`);
    expect(argv[2]).not.toContain(`(subpath "${bin}")`);
    expect(options.ownedMarker).toBe(dirname(options.env.HOME!) + "/");
    expect(options.env.AGENTHUB_HOME).toBe(join(dirname(options.env.HOME!), "hub"));
    expect(options.env.npm_config_ignore_scripts).toBe("true");
    expect(argv[2]).toContain(`(subpath "${f.home}")`); // denied in the install profile
    expect(argv[2]!.split("\n").at(-1)).toContain("(deny file-read*");
    installHome = options.env.HOME ?? ""; prefix = argv.find(item => item.endsWith("/prefix")) ?? "";
    const target = join(prefix, "node_modules", "@openai", "codex");
    mkdirSync(target, { recursive: true }); mkdirSync(join(prefix, "node_modules", ".bin"));
    writeFileSync(join(target, "package.json"), JSON.stringify({ name: "@openai/codex", version: "9.8.7", bin: { codex: "cli.js" } }));
    writeFileSync(join(target, "cli.js"), readFileSync(f.cli), { mode: 0o700 });
    symlinkSync("../@openai/codex/cli.js", join(prefix, "node_modules", ".bin", "codex"));
    return { exitCode: 0, stdout: "", stderr: "", timedOut: false, ownedStopConfirmed: true, processCleanup: "proven", processCleanupReason: "fixture" };
  };
  const { install: _replaced, ...ports } = f.ports;
  const receipt = await runCompatLocal(f.input, { ...ports, entry, fetch: fetcher, run });
  expect(receipt.status).toBe("pass");
  expect(installHome.startsWith(prefix.replace(/\/prefix$/, "/home"))).toBe(true); expect(installHome).not.toBe(f.home);
});

test("the agy producer requires a real denial even when the fixture home has no settings", () => {
  const f = fixture(), root = join(f.root, "owned");
  mkdirSync(root, { mode: 0o700 });
  // Load the controller in its own process because it validates its environment on import.
  const env = { TASK801_WT: dirname(import.meta.dir), TASK801_REAL_HOME: f.person, TASK801_ROOT: root,
    TASK801_BUN: process.execPath, TASK801_AGY: f.cli, TASK801_VERSION: "1.5.21", TASK801_EXECUTE: "root-approved",
    TASK801_EXPECTED_SHA256: "a".repeat(64), AGY_CLI_DISABLE_AUTO_UPDATE: "1", HOME: root, TMPDIR: root,
    XDG_CONFIG_HOME: root, XDG_CACHE_HOME: root, XDG_DATA_HOME: root, XDG_STATE_HOME: root,
    AGENTHUB_HOME: root, AGENTHUB_STATE_DIR: root, AGENTHUB_PROJECT_DIR: root, AMEM_HOME: root };
  const code = `
    const { guardPolicy } = await import(process.env.TASK801_WT + "/docs/verification/agy/runtime.ts");
    const probe = async message => guardPolicy("fixture", process.cwd(), {}, async argv => {
      if (argv[0] === "/usr/bin/true") return { code: 0 };
      if (argv[2].includes("O_RDONLY") && argv[3] !== process.env.TASK801_REAL_HOME) throw Error("wrong control");
      return { code: 1, stderr: message };
    });
    if (!(await probe("Operation not permitted")).realHomeReadDenied) throw Error("no denial");
    if (await probe("No such file or directory").then(() => true, () => false)) throw Error("accepted ENOENT");
  `;
  const child = Bun.spawnSync([process.execPath, "--no-install", "-e", code], { cwd: root, env, timeout: 5000 });
  expect(child.stderr.toString()).toBe("");
  expect(child.exitCode).toBe(0);
  expect(readdirSync(f.person)).toEqual([]);
});

test("agy runs only through the account-free controller, with its own binary copy, and keeps nothing it prints", async () => {
  const f = fixture(), repo = join(f.root, "repo"), copy = join(f.root, "agy-copy"), sha = "a".repeat(64);
  mkdirSync(join(repo, ".git"), { recursive: true }); mkdirSync(join(repo, "docs/verification/agy"), { recursive: true });
  writeFileSync(join(repo, "docs/verification/agy/run-probe.py"), "#"); writeFileSync(copy, "bin", { mode: 0o700 });
  const agy = { binary: copy, sha256: sha }, base = { ...f.input, id: "agy", version: "1.5.21" };
  const seen: string[][] = [];
  const run = (exitCode: number, help = 0): LocalPorts["run"] => async argv => {
    seen.push([...argv]);
    const flags = (names: string) => Object.fromEntries(names.split(" ").map(name => [name, true]));
    const ok = { code: 0, cleanup: true }, unknown = { code: 2, cleanup: true };
    writeFileSync(join(argv[argv.indexOf("--results-dir") + 1]!, "cli-surface.json"), JSON.stringify({
      nativeSha256: sha, cleanupConfirmed: true, realConfigUnchanged: true, temporaryRootRemoved: true,
      profileGuards: { trueExit: 0, realHomeReadDenied: true, binaryWriteOpenDenied: true, network: "none" },
      version: { ...ok, observedVersion: base.version }, help: { ...ok, code: help }, mcpList: ok, mcpNoServers: true,
      acp: unknown, new: unknown, expectedUnknownFlags: flags("acp new"),
      requiredFlags: flags("--continue --conversation --disable-slash-commands --input-format --output-format --print --prompt-interactive --project --remote-control --sandbox"),
      subcommands: { code: 0, present: flags("agent agents changelog help install mcp mic-serve models plugin plugins remote-control update acp") },
    }));
    return { exitCode, stdout: MARKER, stderr: MARKER, timedOut: false, ownedStopConfirmed: true, processCleanup: "proven", processCleanupReason: "fixture" }; };
  expect(await refusal(runCompatLocal(base, { ...f.ports, repoRoot: repo }))).toBe("not-isolatable");                      // no copy and sha: still refused
  expect(await refusal(runCompatLocal({ ...f.input, agy }, { ...f.ports, repoRoot: repo }))).toBe("bad-agy");                // other ids refuse the arguments
  expect(await refusal(runCompatLocal({ ...base, agy: { binary: copy, sha256: "xyz" } }, { ...f.ports, repoRoot: repo }))).toBe("bad-agy");
  symlinkSync(copy, join(f.root, "agy-link"));
  expect(await refusal(runCompatLocal({ ...base, agy: { binary: join(f.root, "agy-link"), sha256: sha } }, { ...f.ports, repoRoot: repo }))).toBe("bad-agy");
  const installed = join(f.person, ".local/bin/agy"); mkdirSync(join(f.person, ".local/bin"), { recursive: true }); writeFileSync(installed, "bin");
  expect(await refusal(runCompatLocal({ ...base, agy: { binary: installed, sha256: sha } }, { ...f.ports, repoRoot: repo }))).toBe("bad-agy");
  expect(await refusal(runCompatLocal({ ...base, agy }, { ...f.ports, repoRoot: join(f.root, "no-checkout") }))).toBe("bad-agy");
  expect(seen).toEqual([]);
  const preview = await runCompatLocal({ ...base, agy, confirm: false }, { ...f.ports, repoRoot: repo, run: run(0) });
  expect(preview.status).toBe("not-started"); expect(seen).toEqual([]); expect(existsSync(f.out)).toBe(false);
  const passed = await runCompatLocal(base as LocalInput & { agy: typeof agy }, { ...f.ports, repoRoot: repo, run: run(0) }).catch(() => undefined);
  expect(passed).toBeUndefined();                                                                                        // base has no agy arguments
  const ok = await runCompatLocal({ ...base, agy }, { ...f.ports, repoRoot: repo, run: run(0) });
  expect(ok.status).toBe("pass"); expect(ok.modelCalls).toBe(0);
  const argv = seen[0]!;
  expect(argv.slice(0, 1)).toEqual(["python3"]); expect(argv).toContain("--execute"); expect(argv[argv.indexOf("--leg") + 1]).toBe("cli");
  expect(argv[argv.indexOf("--agy") + 1]).toBe(copy); expect(argv[argv.indexOf("--expected-sha256") + 1]).toBe(sha); expect(argv[argv.indexOf("--version") + 1]).toBe("1.5.21");
  expect(readFileSync(join(f.out, "local-receipt.json"), "utf8")).not.toContain(MARKER);
  const failedHelp = await runCompatLocal({ ...base, out: join(f.root, "negative"), agy }, { ...f.ports, repoRoot: repo, run: run(0, 1) });
  expect(failedHelp.status).toBe("fail");
  const g = fixture(); mkdirSync(join(repo, "x"), { recursive: true });
  const bad = await runCompatLocal({ ...base, out: g.out, agy }, { ...g.ports, repoRoot: repo, run: run(1) });
  expect(bad.status).toBe("fail"); expect(bad.steps[0]).toMatchObject({ status: "fail", cause: "step-failed", exitCode: 1 });
});
