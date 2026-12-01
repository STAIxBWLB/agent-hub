import { createHash } from "node:crypto";
import { closeSync, constants, copyFileSync, fstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { realPath } from "../../../src/hub/project.ts";
import { profile, sandboxAvailable } from "../../../src/local/sandbox.ts";
import { type Cause, type ProofContext, type ProofResult, type ProofResults } from "../types.ts";

// #1808: the `skills-list-shape` leg of codex-capabilities. `codex app-server` runs over stdio under the macOS seatbelt (src/local/sandbox.ts profile(), network false, plus
// `(deny network*)`) with CODEX_HOME, HOME and TMPDIR in a private folder. A launcher runs in the same process that becomes the candidate, tries a loopback connection to a listener
// the driver holds, and reports the result on a pipe the candidate never holds (codex-listing.py has the rule). Only a permission refusal counts; without the control the leg is not-run.
// Then `initialize`, `initialized` and `skills/list` are sent, no thread and no turn, and the answer is compared with the C0 receipt text. Written from the receipt and the existing
// proofs and tested only with fake executables: no real Codex was measured, and a real Codex may not start under this profile. The sandbox does not log denied network attempts.
// codex-appserver (#1808 T3) is the same candidate under the same sandbox and control; its leg `appserver-handshake` stops after the `initialize` answer.
const LEG_OF = { "codex-capabilities": "skills-list-shape", "codex-appserver": "appserver-handshake" } as const;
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
interface Driver { status: unknown; cause: unknown; version: unknown; promptsSent: unknown; shape: unknown; kind: unknown; groupGone: unknown; survivor: unknown; control: unknown }

/** One skills-list-shape leg. Never starts anything but the exact installed candidate under the sandbox and the private driver. */
export async function runCodexCapabilityProofs(context: ProofContext, sandboxExec = "/usr/bin/sandbox-exec"): Promise<ProofResults> {
  if (context.id !== "codex-capabilities" && context.id !== "codex-appserver") return {};
  const LEG = LEG_OF[context.id], mode = context.id === "codex-appserver" ? "handshake" : "listing";
  const fail = (cause: Cause, status: ProofResult["status"] = "fail"): ProofResults => ({ [LEG]: proof(status, cause) });
  const python = Bun.which("python3", { PATH: context.env.PATH ?? "" });
  if (!python) return fail("install-unavailable", "not-run");
  if (!sandboxAvailable() && sandboxExec === "/usr/bin/sandbox-exec") return fail("platform", "not-run");
  try {
    for (const key of ["HOME", "TMPDIR", "XDG_CONFIG_HOME", "AGENTHUB_HOME", "CODEX_HOME"]) {
      const value = context.env[key];
      if (!value || !isAbsolute(value) || !within(context.root, value)) return fail("input", "not-run");
    }
    if (realPath(context.env.HOME!) !== realPath(context.home)) return fail("input", "not-run");
    const command = context.artifact.command, binary = command[0];
    if (command.length !== 1 || !binary || !isAbsolute(binary) || !within(context.prefix, binary)) return fail("input", "not-run");
    if (context.artifact.method !== "npm-exact" || !/^sha512-[A-Za-z0-9+/]+={0,2}$/.test(context.artifact.integrity)) return fail("input", "not-run");
    const packageRoot = realPath(context.artifact.packageRoot);
    if (!within(context.prefix, packageRoot)) return fail("input", "not-run");
    const metadata = JSON.parse(read(join(packageRoot, "package.json"), context.limits.outputBytes).toString("utf8")) as { name?: unknown; version?: unknown };
    if (metadata.name !== "@openai/codex" || metadata.version !== context.version) return fail("integrity", "fail");
    const watched = [binary, join(packageRoot, "package.json")];
    const before = watched.map(file => digest(read(file, context.limits.artifactBytes)));
    // Layout: `work` is the only writable folder (the profile's cwd). The result, the driver input and the launcher copy stay outside it, where the candidate cannot write.
    const directory = join(context.root, "capabilities-codex");
    const work = join(directory, "work"), codexHome = join(work, "codex-home"), tmp = join(work, "tmp"), launcherDir = join(directory, "launcher");
    for (const dir of [directory, work, codexHome, tmp, launcherDir]) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const skillDir = join(codexHome, "skills", "probe-fixture");
    mkdirSync(skillDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(skillDir, "SKILL.md"), "---\nname: probe-fixture\ndescription: Fixture entry for the listing shape receipt.\n---\nFixture.\n", { mode: 0o600 });
    const launcher = join(launcherDir, "codex-sandbox-launcher.py");
    copyFileSync(here("codex-sandbox-launcher.py"), launcher);
    const nodePath = Bun.which("node", { PATH: context.env.PATH ?? "" });
    // Only what the candidate and the launcher need to run. profile() reads homedir(), which in the proof worker is the PRIVATE home (the worker's HOME, checked above), so its credential denies name
    // folders under that private home, not the person's real one. The profile starts from `(deny default)`, so the real home is unreadable EXCEPT the folders `readAllow` names: when Python, Node or the install prefix lies under the real home (they do on a developer Mac, and a CI tool cache can), those folders become readable and nothing else there does.
    const readAllow = [context.prefix, launcherDir, dirname(realPath(python)), ...(nodePath ? [dirname(realPath(nodePath))] : [])];
    const sandboxProfile = `${profile(work, false, readAllow)}\n(deny network*)`;
    const output = join(directory, "result.json"), config = join(directory, "input.json");
    const env: Record<string, string> = { PATH: context.env.PATH ?? "", HOME: join(work, "home"), CODEX_HOME: codexHome, TMPDIR: `${tmp}/`, NO_COLOR: "1", CI: "1" };
    mkdirSync(env.HOME!, { recursive: true, mode: 0o700 });
    writeFileSync(config, JSON.stringify({ root: directory, output, mode, version: context.version, sandboxExec, profile: sandboxProfile, python, launcher, argv: [binary, "app-server"], env, cwd: work, codexHome,
      maxBytes: context.limits.outputBytes, rpcSeconds: Math.max(1, Math.min(30, Math.floor(context.limits.legMs / 1000) - 14)) }), { flag: "wx", mode: 0o600 });
    const run = await context.run([python, "-I", here("codex-listing.py"), config], {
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
    if (!result || typeof result !== "object" || result.kind !== "codex" || result.version !== context.version || result.promptsSent !== 0) return fail("proof-failed");
    if (result.groupGone !== true || result.survivor !== false) return fail("cleanup");
    if (result.status === "not-run") return fail(result.cause === "platform" ? "platform" : "input", "not-run");
    if (result.status === "pass" && result.cause === "ok" && result.shape === "match" && run.exitCode === 0) return { [LEG]: proof("pass", "ok") };
    const cause = typeof result.cause === "string" && (FAILURE_CAUSES as readonly string[]).includes(result.cause) ? result.cause as Cause : "proof-failed";
    return fail(cause);
  } catch { return fail(context.signal.aborted ? "cancelled" : "proof-failed"); }
}
