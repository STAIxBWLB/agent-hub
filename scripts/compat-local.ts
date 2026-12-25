import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { detectCliIdentity } from "../src/cli/identity.ts";
import { loadConfig } from "../src/hub/config.ts";
import { realPath } from "../src/hub/project.ts";
import { installCompatArtifact } from "./compat-receipts/install.ts";
import { runBoundedReceiptCommand } from "./compat-receipts/runner.ts";
import type { CommandResult, InstalledArtifact, ManifestEntry, ReceiptCommand, ReceiptContext, ReceiptFetch } from "./compat-receipts/types.ts";

/**
 * #2473 E5: opt-in local account and desktop checks. One id and one exact version per run, off unless the person turned `compat_local.enabled` on in the machine-local config,
 * never from an agent shell, never scheduled. It runs in its own home, never a personal CLI home, says what it needs before it starts, and writes a local receipt without
 * account data. It changes no COMPAT row, writes no trust and never touches the disposable-runner refusal of scripts/compat-receipt.ts.
 */
export type LocalCause = "ok" | "step-failed" | "timeout" | "cleanup" | "install-failed";
export type LocalRefusal = "agent-shell" | "off" | "unknown-id" | "bad-version" | "not-isolatable" | "personal-home" | "bad-output" | "no-desktop" | "bad-agy";
export class LocalRefused extends Error { constructor(readonly refusal: LocalRefusal, message: string) { super(message); } }

interface LocalStep { name: string; /** argv after the executable */ args: string[]; modelCall: boolean; desktop: boolean; /** What a real answer looks like; the output itself is never kept. */ expect?: RegExp }
interface LocalCheck {
  /** What the person must be signed in to; a label, never an account name. */
  account: string;
  /** Environment variables that point the CLI at its state directory; each is given a folder under the isolated home. */
  stateVars: readonly string[];
  /** False when the CLI keeps its state outside HOME and these variables (a desktop app's own support folder): the check refuses instead of touching the person's. */
  isolatable: boolean;
  why?: string;
  /** True when no isolated run has been proven (as opposed to one known to reach the person's own state). */
  unproven?: true;
  steps: readonly LocalStep[];
}
const VERSION = (): LocalStep => ({ name: "version", args: ["--version"], modelCall: false, desktop: false });
export const LOCAL_CHECKS: Readonly<Record<string, LocalCheck>> = {
  "codex-review": { account: "a Codex account (ChatGPT sign-in or API key)", stateVars: ["CODEX_HOME"], isolatable: true,
    steps: [VERSION(), { name: "model-call", args: ["exec", "--skip-git-repo-check", "Reply with the single word OK."], modelCall: true, desktop: false, expect: /\bOK\b/ }] },
  "kimi-tui": { account: "a Kimi account", stateVars: ["KIMI_CODE_HOME"], isolatable: true,
    steps: [VERSION(), { name: "model-call", args: ["-p", "Reply with the single word OK."], modelCall: true, desktop: false, expect: /\bOK\b/ }] },
  "qwen-dual": { account: "a Qwen account", stateVars: ["QWEN_HOME", "QWEN_RUNTIME_DIR"], isolatable: true,
    steps: [VERSION(), { name: "model-call", args: ["-p", "Reply with the single word OK."], modelCall: true, desktop: false, expect: /\bOK\b/ }] },
  "agy": { account: "an Antigravity (agy) sign-in", stateVars: [], isolatable: false,
    why: "agy signs in through the native Keychain and OAuth, which a private HOME does not move, so a run would use the person's real sign-in; the account-free check is the owned controller under docs/verification/agy",
    steps: [VERSION(), { name: "desktop-window", args: ["--help"], modelCall: false, desktop: true }] },
  "orca-cli": { account: "an Orca desktop app session", stateVars: [], isolatable: false,
    unproven: true,
    why: "an isolated run is not proven yet: `orca serve` accepts ORCA_USER_DATA_PATH for a separate profile, but nobody has shown that such a run stays out of the login Keychain, and Orca has no exact-version install recipe; the check is tracked in #2521",
    steps: [VERSION(), { name: "desktop-status", args: ["status"], modelCall: false, desktop: true }] },
};

export interface LocalInput { id: string; version: string; out: string; /** True once the person has read what the run needs and agreed. */ confirm: boolean; cwd?: string; home?: string;
  /** agy only: a scratch copy of the binary and its expected sha256, for the account-free controller. */ agy?: { binary: string; sha256: string } }
export interface LocalPorts {
  env?: NodeJS.ProcessEnv;
  enabled?: () => boolean;
  install?: (context: ReceiptContext, entry: ManifestEntry, fetcher: ReceiptFetch) => Promise<InstalledArtifact>;
  run?: ReceiptCommand;
  fetch?: ReceiptFetch;
  say?: (line: string) => void;
  entry?: ManifestEntry;
  /** Folders of the person's own CLIs, which the isolated home must never be or sit inside. */
  personalHomes?: readonly string[];
  hasDesktop?: () => boolean;
  stepMs?: number;
  /** The checkout holding docs/verification/agy; tests point it at a fixture. */ repoRoot?: string;
}
export interface LocalReceipt {
  schema: 1; kind: "local-compat"; id: string; version: string; generatedAt: string;
  status: "pass" | "fail" | "not-started";
  modelCalls: number; desktop: boolean;
  steps: { name: string; status: "pass" | "fail" | "not-run"; cause: LocalCause | "desktop-required"; exitCode?: number }[];
  /** This receipt changes no COMPAT row and records no trust; it is local evidence only. */
  trust: "none"; compatChanged: false;
}

const PERSONAL = [".codex", ".kimi", ".kimi-code", ".kimi-cli", ".qwen", ".claude", ".agy", ".gemini", ".config/orca", ".config/kimi", ".config/qwen", ".config/codex", ".local/share/kimi", ".local/share/kimi-code", ".local/share/qwen", ".cache/kimi", ".orca", "Library/Application Support/Orca", "Library/Application Support/Kimi", "Library/Application Support/Antigravity"];
const STATE_VARS = ["CODEX_HOME", "KIMI_CODE_HOME", "QWEN_HOME", "QWEN_RUNTIME_DIR", "CLAUDE_CONFIG_DIR", "AGENTHUB_HOME", "AMEM_HOME"];
const inside = (parent: string, child: string): boolean => { const rel = relative(parent, child); return rel === "" || (rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel)); };
/** The exact version as a whole token: 1.2.3 is not 1.2.30, v1.2.3 or 1.2.3-rc.1. */
const versionToken = (version: string): RegExp => new RegExp(`(?<![0-9A-Za-z.+-])v?${version.replace(/[.+*?^${}()|[\]\\]/g, "\\$&")}(?![0-9A-Za-z+-]|\\.[0-9])`);
const exactVersion = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

/** realPath of the deepest existing ancestor with the rest appended, so a folder that does not exist yet can still be judged without creating it. */
function looseReal(path: string): string {
  let existing = path; const rest: string[] = [];
  while (!existsSync(existing) && dirname(existing) !== existing) { rest.unshift(existing.slice(dirname(existing).length + 1)); existing = dirname(existing); }
  return join(realPath(existing), ...rest);
}
/** The person's own CLI homes: the isolated home may not be one of them or sit inside one. The person's HOME itself is only refused as an exact match. */
function personalHomes(env: NodeJS.ProcessEnv): { within: string[]; exact: string[] } {
  const base = env.HOME ?? homedir();
  return { exact: [looseReal(base)], within: [...PERSONAL.map(name => looseReal(join(base, name))), ...STATE_VARS.flatMap(key => env[key] ? [looseReal(env[key]!)] : [])] };
}

/** Everything refused before anything runs, in the order a person fixes it. */
function refuse(input: LocalInput, ports: LocalPorts, env: NodeJS.ProcessEnv): { check: LocalCheck; home: string } {
  if (detectCliIdentity(env).role !== "console") throw new LocalRefused("agent-shell", "this check uses a person's account and is run only from a person's own terminal, never from an agent shell");
  const enabled = ports.enabled ?? (() => loadConfig(input.cwd ?? process.cwd()).compat_local.enabled === true);
  if (!enabled()) throw new LocalRefused("off", "local compatibility checks are off; the person turns them on with compat_local.enabled in the machine-local .agenthub/config.local.json");
  const check = Object.hasOwn(LOCAL_CHECKS, input.id) ? LOCAL_CHECKS[input.id] : undefined;
  if (!check) throw new LocalRefused("unknown-id", `unknown check id; the local checks are ${Object.keys(LOCAL_CHECKS).join(", ")}`);
  if (!exactVersion.test(input.version)) throw new LocalRefused("bad-version", "give one exact version such as 1.2.3, not a range or a tag");
  if (input.agy && input.id !== "agy") throw new LocalRefused("bad-agy", "the binary copy and its sha256 are for agy only");
  if (!check.isolatable && !(input.id === "agy" && input.agy)) throw new LocalRefused("not-isolatable", `${input.id} ${check.unproven ? "has no isolated check yet" : "cannot be isolated from the person's own state"}: ${check.why ?? "its state is outside HOME"}`);
  const home = input.home ?? join(env.AGENTHUB_LOCAL_CHECK_HOME ?? join(env.HOME ?? homedir(), ".agenthub-compat-local"), input.id);
  const resolved = looseReal(home), mine = ports.personalHomes ? { within: [...ports.personalHomes], exact: [] } : personalHomes(env);
  if (mine.exact.includes(resolved) || mine.within.some(personal => inside(personal, resolved))) throw new LocalRefused("personal-home", `the isolated home ${resolved} is, or sits inside, one of the person's own CLI homes; choose another folder`);
  return { check, home: resolved };
}

export async function runCompatLocal(input: LocalInput, ports: LocalPorts = {}): Promise<LocalReceipt> {
  const env = ports.env ?? process.env, say = ports.say ?? (() => {});
  const { check, home } = refuse(input, ports, env);
  if (input.id === "agy") return runAgy(input, ports, env, say);
  const modelCalls = check.steps.filter(step => step.modelCall).length, desktop = check.steps.some(step => step.desktop);
  // Said before anything starts: the account, the number of model calls and where the signed-in state lives and how to remove it.
  say(`${input.id} ${input.version} needs ${check.account}, ${modelCalls} model call${modelCalls === 1 ? "" : "s"}${desktop ? " and a visible desktop session" : ""}.`);
  say(`Its own home, with whatever you sign in to, is ${home}; delete it with rm -r to forget the sign-in. Your own CLI homes are not used.`);
  // The exact folders the run uses, from the same mapping, so a sign-in lands where the check looks.
  for (const key of check.stateVars) say(`Sign in with ${key}=${join(home, key.toLowerCase())}`);
  const empty = (status: LocalReceipt["status"]): LocalReceipt => ({ schema: 1, kind: "local-compat", id: input.id, version: input.version, generatedAt: new Date().toISOString(), status, modelCalls, desktop,
    steps: check.steps.map(step => ({ name: step.name, status: "not-run", cause: "ok" })), trust: "none", compatChanged: false });
  if (!input.confirm) return empty("not-started");
  const out = realPathOutput(input.out);
  const manifest = JSON.parse(readFileSync(fileURLToPath(new URL("./compat-receipts/manifest.json", import.meta.url)), "utf8")) as { entries: Record<string, ManifestEntry> };
  const entry = ports.entry ?? manifest.entries[input.id];
  if (!entry) throw new LocalRefused("unknown-id", "no install recipe for this id");
  const root = realPath(mkdtempSync(join(tmpdir(), "ahub-compat-local-")));
  const prefix = join(root, "prefix"), cwd = join(root, "project"), installHome = join(root, "home"), tools = join(root, "tools");
  for (const folder of [prefix, cwd, installHome, tools]) mkdirSync(folder, { mode: 0o700 });
  // The install helper keeps its home inside its own root, so the install runs in a throwaway home; only the check steps use the signed-in one.
  for (const name of ["bun", "node", "npm", "python3"]) {
    const target = name === "bun" ? process.execPath : Bun.which(name, { PATH: env.PATH });
    if (target && isAbsolute(target)) symlinkSync(target, join(tools, name));
  }
  const isolated: NodeJS.ProcessEnv = { PATH: `${tools}:/usr/bin:/bin`, LANG: "C", LC_ALL: "C", TZ: "UTC", TERM: "dumb", HOME: home };
  const controller = new AbortController(), run = ports.run ?? runBoundedReceiptCommand, stepMs = ports.stepMs ?? 120_000;
  const receipt = empty("pass");
  try {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const mine = ports.personalHomes ? { within: [...ports.personalHomes], exact: [] as string[] } : personalHomes(env), realHome = realPath(home);
    for (const key of check.stateVars) {
      const folder = join(home, key.toLowerCase());
      // A state folder that is a link, or resolves outside the isolated home or into a personal one, would run the check on the person's own sign-in.
      if (existsSync(folder) && lstatSync(folder).isSymbolicLink()) throw new LocalRefused("personal-home", `${key}'s folder under the isolated home is a link; remove it so the check cannot reach a personal home`);
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      const real = realPath(folder);
      if (!inside(realHome, real) || mine.exact.includes(real) || mine.within.some(personal => inside(personal, real))) throw new LocalRefused("personal-home", `${key}'s folder resolves outside the isolated home`);
      isolated[key] = real;
    }
    const context: ReceiptContext = { id: input.id as never, version: input.version, root, home: installHome, prefix, cwd, env: isolated, signal: controller.signal, run,
      limits: { totalMs: 10 * 60_000, installMs: 3 * 60_000, legMs: stepMs, outputBytes: 64 * 1024, artifactBytes: 512 * 1024 * 1024, expandedBytes: 1024 * 1024 * 1024, archiveEntries: 20_000 } };
    let artifact: InstalledArtifact | undefined;
    try { artifact = await (ports.install ?? installCompatArtifact)(context, entry, ports.fetch ?? fetch); }
    catch { receipt.status = "fail"; for (const step of receipt.steps) { step.status = "not-run"; step.cause = "install-failed"; } }
    const executable = artifact?.command[0];
    for (const [index, step] of executable ? check.steps.entries() : []) {
      const row = receipt.steps[index]!;
      if (step.desktop && !(ports.hasDesktop ?? (() => process.platform === "darwin" && !!process.stdin.isTTY))()) { row.status = "not-run"; row.cause = "desktop-required"; receipt.status = "fail"; continue; }
      const result: CommandResult = await run([executable!, ...step.args], { cwd, env: isolated, signal: controller.signal, timeoutMs: stepMs, maxBytes: 64 * 1024 });
      // Only the exit code and a closed cause are kept: nothing the CLI printed (an answer, an account name, a path) reaches the receipt.
      if (result.exitCode !== undefined && result.exitCode !== null) row.exitCode = result.exitCode;
      const passed = result.exitCode === 0 && !result.timedOut && result.ownedStopConfirmed && (step.name !== "version" || versionToken(input.version).test(result.stdout)) && (!step.expect || step.expect.test(result.stdout));
      row.status = passed ? "pass" : "fail"; row.cause = passed ? "ok" : result.timedOut ? "timeout" : !result.ownedStopConfirmed ? "cleanup" : "step-failed";
      if (!passed) receipt.status = "fail";
      if (!passed && step.name === "version") break;                                        // the wrong version makes every later step meaningless
    }
    receipt.generatedAt = new Date().toISOString();
    writeFileSync(join(out, "local-receipt.json"), JSON.stringify(receipt, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    return receipt;
  } finally { controller.abort(); rmSync(root, { recursive: true, force: true }); }
}

const AGY_PROBE = "docs/verification/agy/run-probe.py";
/** agy through the repository's own account-free controller: no sign-in, no model call, and nothing it prints is kept. It does not cover the signed-in TUI. */
async function runAgy(input: LocalInput, ports: LocalPorts, env: NodeJS.ProcessEnv, say: (line: string) => void): Promise<LocalReceipt> {
  const { binary, sha256 } = input.agy!;
  const repo = ports.repoRoot ?? fileURLToPath(new URL("..", import.meta.url));
  if (!isAbsolute(binary) || !/^[0-9a-f]{64}$/.test(sha256)) throw new LocalRefused("bad-agy", "give the absolute path of a scratch copy of agy and its 64-digit sha256");
  const info = lstatSync(binary, { throwIfNoEntry: false });
  if (!info || info.isSymbolicLink() || !info.isFile()) throw new LocalRefused("bad-agy", "the agy copy must be a regular file, not a link");
  if (realPath(binary) === looseReal(join(env.HOME ?? homedir(), ".local/bin/agy"))) throw new LocalRefused("bad-agy", "that is the installed agy; pass a scratch copy of it");
  if (!existsSync(join(repo, ".git")) || !existsSync(join(repo, AGY_PROBE))) throw new LocalRefused("bad-agy", "the agy controller needs a git checkout of the repository; run this from one");
  say(`agy ${input.version} runs the account-free controller: no account, 0 model calls, binary ${binary}. It does not cover the signed-in TUI.`);
  const receipt: LocalReceipt = { schema: 1, kind: "local-compat", id: "agy", version: input.version, generatedAt: new Date().toISOString(), status: "pass", modelCalls: 0, desktop: false,
    steps: [{ name: "account-free-cli", status: "not-run", cause: "ok" }], trust: "none", compatChanged: false };
  if (!input.confirm) { receipt.status = "not-started"; return receipt; }
  const out = realPathOutput(input.out), results = mkdtempSync(join(realPath(tmpdir()), "ahub-agy-results-"));
  try {
    if (inside(realPath(repo), realPath(results))) throw new LocalRefused("bad-output", "the controller's results folder must be outside the repository");
    // The controller bounds itself at 95 s; ours is longer so a cleanup in progress is not cut off.
    const result = await (ports.run ?? runBoundedReceiptCommand)(["python3", join(repo, AGY_PROBE), "--leg", "cli", "--bun", process.execPath, "--agy", binary, "--expected-sha256", sha256, "--version", input.version, "--results-dir", results, "--execute"],
      { cwd: repo, env: { PATH: "/usr/bin:/bin", LANG: "C", LC_ALL: "C" }, signal: new AbortController().signal, timeoutMs: ports.stepMs ?? 300_000, maxBytes: 64 * 1024 });
    const row = receipt.steps[0]!, passed = result.exitCode === 0 && !result.timedOut && result.ownedStopConfirmed;
    if (result.exitCode !== null && result.exitCode !== undefined) row.exitCode = result.exitCode;
    row.status = passed ? "pass" : "fail"; row.cause = passed ? "ok" : result.timedOut ? "timeout" : !result.ownedStopConfirmed ? "cleanup" : "step-failed";
    receipt.status = passed ? "pass" : "fail"; receipt.generatedAt = new Date().toISOString();
    writeFileSync(join(out, "local-receipt.json"), JSON.stringify(receipt, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    return receipt;
  } finally { rmSync(results, { recursive: true, force: true }); }
}

/** The output folder must be new, owned and absolute, so a receipt never overwrites anything. */
function realPathOutput(out: string): string {
  if (!isAbsolute(out)) throw new LocalRefused("bad-output", "give --out as an absolute folder that does not exist yet");
  if (existsSync(out) || lstatSync(out, { throwIfNoEntry: false })) throw new LocalRefused("bad-output", "the --out folder already exists; choose a new one");
  mkdirSync(out, { recursive: true, mode: 0o700 });
  return realPath(out);
}

if (import.meta.main) {
  const [id, version, ...rest] = process.argv.slice(2);
  const outAt = rest.indexOf("--out"), confirm = rest.includes("--yes"), agyAt = rest.indexOf("--agy"), shaAt = rest.indexOf("--agy-sha256");
  const out = outAt >= 0 ? rest[outAt + 1] : undefined;
  const agy = agyAt >= 0 && shaAt >= 0 && rest[agyAt + 1] && rest[shaAt + 1] ? { binary: rest[agyAt + 1]!, sha256: rest[shaAt + 1]! } : undefined;
  const taken = new Set([outAt, outAt + 1, ...(agy ? [agyAt, agyAt + 1, shaAt, shaAt + 1] : [])]);
  if (!id || !version || !out || rest.some((arg, at) => !taken.has(at) && arg !== "--yes")) {
    console.error("Next: bun scripts/compat-local.ts <id> <version> --out <new absolute folder> [--yes] (agy also takes --agy <scratch copy> --agy-sha256 <64 hex>). Without --yes it only says what the run needs."); process.exitCode = 2;
  } else try {
    const receipt = await runCompatLocal({ id, version, out, confirm, ...(agy ? { agy } : {}) }, { say: line => console.log(line) });
    if (receipt.status === "not-started") { console.log("Nothing was started. Next: run the same command with --yes to start."); process.exitCode = 3; }
    else { console.log(JSON.stringify(receipt)); process.exitCode = receipt.status === "pass" ? 0 : 1; }
  } catch (error) {
    console.error(error instanceof LocalRefused ? `Refused (${error.refusal}): ${error.message}.` : "The local check could not run; nothing was recorded."); process.exitCode = 2;
  }
}
