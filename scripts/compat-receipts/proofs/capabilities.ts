import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { realPath } from "../../../src/hub/project.ts";
import { type Cause, type ProofContext, type ProofResult, type ProofResults } from "../types.ts";

// #1808: the `listing-shape` legs of kimi-capabilities and qwen-capabilities. The candidate is started as an ACP agent with a fixture model, one session is opened, no
// prompt is sent, and the `available_commands_update` of that session is compared with the shape the C0 receipt recorded (capabilities-acp.py holds the comparison and
// lists each difference that fails). This module only prepares the private fixture, runs the driver through the bounded command port and maps its result file.
// kimi-acp (#1808 T3) is the same candidate and rules with one difference: its leg `acp-handshake` stops after `initialize` and `session/new` and compares no listing.
const LEG_OF = { "kimi-capabilities": "listing-shape", "qwen-capabilities": "listing-shape", "kimi-acp": "acp-handshake" } as const;
const NODE_GUARD = { kimi: "kimi-loopback-only.cjs", qwen: "qwen-network.cjs" } as const;
const AGENT = { kimi: "Kimi Code CLI", qwen: "qwen-code" } as const;
const PACKAGE = { kimi: undefined, qwen: "@qwen-code/qwen-code" } as const;
const FAILURE_CAUSES: readonly Cause[] = ["proof-failed", "timeout", "cancelled", "cleanup"];
const proof = (status: ProofResult["status"], cause: Cause): ProofResult => ({ status, cause });
const here = (name: string) => fileURLToPath(new URL(`./${name}`, import.meta.url));
const within = (root: string, value: string): boolean => {
  const suffix = relative(realPath(root), realPath(value));
  return suffix !== ".." && !suffix.startsWith("../") && !isAbsolute(suffix);
};
function read(file: string, maximum: number): Buffer {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try { const info = fstatSync(fd); if (!info.isFile() || info.size > maximum) throw new Error("invalid file"); return readFileSync(fd); }
  finally { closeSync(fd); }
}
const digest = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
interface Driver { status: unknown; cause: unknown; marker: unknown; networkAttempts: unknown; startupDenials: unknown; groupGone: unknown; survivor: unknown; version: unknown; promptsSent: unknown; shape: unknown; kind: unknown; counts: unknown }

/** One listing-shape leg. Never starts anything but the exact installed candidate and the private driver; never reads a real home, account or network. */
export async function runCapabilityProofs(context: ProofContext): Promise<ProofResults> {
  const kind = context.id === "kimi-capabilities" || context.id === "kimi-acp" ? "kimi" : context.id === "qwen-capabilities" ? "qwen" : undefined;
  if (!kind) return {};
  const LEG = LEG_OF[context.id as keyof typeof LEG_OF], mode = context.id === "kimi-acp" ? "handshake" : "listing";
  const fail = (cause: Cause, status: ProofResult["status"] = "fail"): ProofResults => ({ [LEG]: proof(status, cause) });
  const node = Bun.which("node", { PATH: context.env.PATH ?? "" }), python = Bun.which("python3", { PATH: context.env.PATH ?? "" });
  if (!node || !python) return fail("install-unavailable", "not-run");
  try {
    for (const key of ["HOME", "TMPDIR", "XDG_CONFIG_HOME", "AGENTHUB_HOME"]) {
      const value = context.env[key];
      if (!value || !isAbsolute(value) || !within(context.root, value)) return fail("input", "not-run");
    }
    if (realPath(context.env.HOME!) !== realPath(context.home)) return fail("input", "not-run");
    const command = context.artifact.command, binary = command[0];
    if (command.length !== 1 || !binary || !isAbsolute(binary) || !within(context.prefix, binary)) return fail("input", "not-run");
    // The candidate identity is the exact artifact the harness installed and bound to its checksum, never a name found on PATH.
    let watched: string[] = [binary];
    let argv: string[];
    if (kind === "qwen") {
      const packageRoot = realPath(context.artifact.packageRoot), cli = join(packageRoot, "cli-entry.js");
      if (context.artifact.method !== "npm-exact" || !/^sha512-[A-Za-z0-9+/]+={0,2}$/.test(context.artifact.integrity) || !within(context.prefix, packageRoot)
        || realPath(binary) !== realPath(cli)) return fail("input", "not-run");
      const metadata = JSON.parse(read(join(packageRoot, "package.json"), context.limits.outputBytes).toString("utf8")) as { name?: unknown; version?: unknown };
      if (metadata.name !== PACKAGE.qwen || metadata.version !== context.version) return fail("integrity", "fail");
      watched = [cli, join(packageRoot, "package.json")];
      // C0 leg 1b needs both bundled skills and the private fixture. Bare mode suppresses them (#2466).
      argv = [node, cli, "--acp", "--advisor", "off", "--auth-type", "openai", "--model", "fixture-model", "--openai-base-url", "http://127.0.0.1:9/v1", "--telemetry=false"];
    } else {
      if (context.artifact.method !== "github-release-asset-checksum" || !/^sha256:[a-f0-9]{64}$/.test(context.artifact.integrity)) return fail("input", "not-run");
      argv = [binary, "acp"];
    }
    const before = watched.map(file => digest(read(file, context.limits.artifactBytes)));
    const directory = join(context.root, `capabilities-${kind}`);
    const home = join(directory, "home"), cwd = join(directory, "cwd"), tmp = join(directory, "tmp"), tool = join(directory, "tool");
    for (const dir of [directory, home, cwd, tmp, tool, join(home, ".config")]) mkdirSync(dir, { recursive: true, mode: 0o700 });
    // One fixture user skill, the only entry the comparison expects beyond the recorded builtins. It is plain data and carries no instruction for a model.
    const skillDir = join(kind === "kimi" ? tool : home, "skills", "probe-fixture");
    mkdirSync(skillDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(skillDir, "SKILL.md"), "---\nname: probe-fixture\ndescription: Fixture entry for the listing shape receipt.\n---\nFixture.\n", { mode: 0o600 });
    const marker = join(directory, "guard-marker.log"), network = join(directory, "network.log"), output = join(directory, "result.json"), config = join(directory, "input.json");
    const preload = `--require ${JSON.stringify(here(NODE_GUARD[kind]))} --require ${JSON.stringify(here("capability-guard-marker.cjs"))}`;
    const env: Record<string, string> = kind === "kimi"
      ? { PATH: context.env.PATH ?? "", HOME: home, KIMI_CODE_HOME: tool, TMPDIR: `${tmp}/`, XDG_CONFIG_HOME: join(home, ".config"), KIMI_CODE_NO_AUTO_UPDATE: "1", KIMI_CLI_NO_AUTO_UPDATE: "1",
        KIMI_MODEL_NAME: "fixture-model", KIMI_MODEL_API_KEY: "fixture-not-a-key", KIMI_MODEL_PROVIDER_TYPE: "openai", KIMI_MODEL_BASE_URL: "http://127.0.0.1:9/v1",
        NODE_OPTIONS: preload, PROBE_NETWORK_LOG: network, PROBE_GUARD_MARKER: marker, NO_COLOR: "1", CI: "1" }
      : { PATH: context.env.PATH ?? "", HOME: home, QWEN_HOME: home, QWEN_RUNTIME_DIR: home, TMPDIR: realPath(tmp), XDG_RUNTIME_DIR: realPath(tmp), XDG_CONFIG_HOME: join(home, ".config"), OPENAI_API_KEY: "fixture-not-a-real-key",
        NODE_OPTIONS: preload, PROBE_NETWORK_LOG: network, PROBE_GUARD_MARKER: marker, NO_COLOR: "1", CI: "1" };
    writeFileSync(config, JSON.stringify({ root: directory, marker, network, output, kind, mode, version: context.version, agentName: AGENT[kind], argv, env, cwd,
      maxBytes: context.limits.outputBytes, rpcSeconds: Math.max(1, Math.min(30, Math.floor(context.limits.legMs / 1000) - 14)) }), { flag: "wx", mode: 0o600 });
    const run = await context.run([python, "-I", here("capabilities-acp.py"), config], {
      cwd: context.cwd, env: { PATH: context.env.PATH ?? "", HOME: context.home, TMPDIR: context.env.TMPDIR ?? tmp, LANG: "C", LC_ALL: "C" }, signal: context.signal,
      timeoutMs: context.limits.legMs, maxBytes: context.limits.outputBytes,
    });
    if (!run.ownedStopConfirmed || run.survivorDetected) return fail("cleanup");
    if (context.signal.aborted) return fail("cancelled");
    if (run.timedOut) return fail("timeout");
    const after = watched.map(file => digest(read(file, context.limits.artifactBytes)));
    if (before.some((hash, index) => hash !== after[index])) return fail("integrity");
    let result: Partial<Driver>;
    try { result = JSON.parse(read(output, context.limits.outputBytes).toString("utf8")) as Partial<Driver>; } catch { return fail("proof-failed"); }
    if (!result || typeof result !== "object" || result.kind !== kind || result.version !== context.version || result.promptsSent !== 0) return fail("proof-failed");
    if (result.status === "not-run") return result.cause === "input" && result.marker === false ? fail("input", "not-run") : fail("proof-failed");
    const cause = typeof result.cause === "string" && (FAILURE_CAUSES as readonly string[]).includes(result.cause) ? result.cause as Cause : "proof-failed";
    // A pass needs every observation, so a driver that says pass while the marker, the network log or the group disagrees is a failure.
    const clean = result.networkAttempts === 0 && (kind !== "qwen" || result.startupDenials === 7);
    if (result.status === "pass" && result.cause === "ok" && result.shape === "match" && result.marker === true && clean && result.groupGone === true && result.survivor === false && run.exitCode === 0) return { [LEG]: proof("pass", "ok") };
    return fail(result.groupGone === false || result.survivor === true ? "cleanup" : cause);
  } catch { return fail(context.signal.aborted ? "cancelled" : "proof-failed"); }
}
