import { spawn } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { RecoveryAuthorityError } from "../hub/recovery-refusal.ts";
import { conductorOperation } from "../hub/operational-authority.ts";
import { realPath } from "../hub/project.ts";
import { readProjectRuntime } from "../hub/project-runtime-state.ts";
import { registeredProjects } from "../hub/registry.ts";
import { shellQuote } from "../primitives.ts";
import { displayVersion, VERSION } from "../version.ts";
import { verifyPackage } from "./recovery-package.ts";
import { bunCommand, isCompiledCli } from "./self-command.ts";
import { stableBunRuntime, stablePackageRoot } from "./install-paths.ts";

const pkg = "node_modules/@staix/agent-hub";

// Suite store-layout-v1 proves identity and layout inside a private store, not integrity against
// a same-user writer. compiled_sha256 covers the archive and tree_sha256 has no public algorithm.
export function resolveCoordinator(executable: string): string | undefined {
  try {
    const file = realPath(executable);
    if (!lstatSync(file).isFile()) return;
    for (let root = dirname(file); root !== dirname(root); root = dirname(root)) {
      if (basename(root) !== VERSION) continue;
      const store = dirname(dirname(dirname(root)));
      if (join(store, "pkgs", "ahub", VERSION) !== root) continue;
      const owner = lstatSync(store);
      if (!owner.isDirectory() || owner.uid !== process.getuid?.() || (owner.mode & 0o7777) !== 0o700) return;
      const receipt = join(root, ".suite.json"), stat = lstatSync(receipt);
      if (!stat.isFile() || stat.size > 64 * 1024) return;
      const data = JSON.parse(readFileSync(receipt, "utf8"));
      if (data?.source !== "@staix/agent-hub" || data.version !== VERSION ||
          data.binaries?.ahub !== relative(root, file) || data.resolved_versions?.[pkg] !== VERSION) return;
      const target = join(root, pkg);
      if (!lstatSync(target).isDirectory() || realPath(target) !== target) return;
      verifyPackage(target, VERSION, { dependencyRoot: root });
      return join(target, "src/cli/main.js");
    }
  } catch { return; }
}

export function npmSetup(daemonVersion?: unknown): string {
  const running = displayVersion(daemonVersion);
  const target = running && Bun.semver.order(running, VERSION) > 0 ? running : VERSION;
  return `bun x --package @staix/agent-hub@${target} ahub setup`;
}

/** Resolve the same npm entry and PATH spellings that delegated setup uses, without starting it. */
export function setupInspection(daemonVersion?: unknown, executable = isCompiledCli ? process.execPath : undefined):
  { repair: string; coordinator?: { root: string; runtime: string } } {
  if (!executable) return { repair: "ahub setup" };
  const bun = bunCommand();
  const entry = bun && process.env.AGENTHUB_SUITE_COORDINATOR !== "1" && resolveCoordinator(executable);
  if (!bun || !entry) return { repair: npmSetup(daemonVersion) };
  return { repair: "ahub setup", coordinator: {
    root: stablePackageRoot(dirname(dirname(dirname(entry)))), runtime: stableBunRuntime({ runtime: bun }),
  } };
}

export function setupRepair(daemonVersion?: unknown, executable = isCompiledCli ? process.execPath : undefined): string {
  return setupInspection(daemonVersion, executable).repair;
}

export function packageRestart(projectRoot: string): boolean {
  const project = registeredProjects().find(p => p.root === projectRoot);
  const runtime = project && readProjectRuntime(project);
  return !!runtime && !runtime.executable && runtime.version === VERSION;
}

// "prove" only routes an exact apply to the existing conductor gate. It grants no authority.
export function compiledRestartRoute(projectRoot: string, role: "tools" | "console", liveTest: boolean, args: readonly string[], conductorPeer?: string): string | undefined {
  if (role === "console" || liveTest) return;
  try {
    if (!packageRestart(projectRoot)) return;
  } catch { return; } // Leave an unreadable record to the existing authority and runtime checks.
  if (args[0] === "--dry-run" && (args.length === 1 || (args.length === 2 && args[1] === "--json"))) return "delegate";
  if (conductorPeer && conductorOperation("restart", args) === "restart") return "prove";
  const preview = args.includes("--dry-run") || (args.includes("--json") && !args.includes("--yes"));
  const action = preview ? "preview a restart" : "restart";
  const detail = !preview && args.includes("--yes") ? " A conductor recovery needs the npm package proof." : "";
  return `An agent cannot ${action} through the compiled CLI for this npm runtime.${detail} Run in your own terminal outside the agent session:\ncd ${shellQuote(projectRoot)} && ahub restart${preview ? " --dry-run" : ""}`;
}

export async function requireLifecycleTarget(root: string): Promise<void> {
  // Version warnings and help also read this module. Load the adapter registry only for a handover.
  const { readRecoveryTargetFeatures } = await import("../hub/recovery-policy.ts");
  if (!readRecoveryTargetFeatures(root).includes("conductor_project_lifecycle")) throw new RecoveryAuthorityError("target-feature");
}

export async function delegateUpgrade(executable: string, argv: string[], invokedFrom: string, conductorPeer?: string): Promise<number> {
  const bun = bunCommand();
  if (!bun) throw new Error("Bun is missing from PATH; install Bun");
  if (process.env.AGENTHUB_SUITE_COORDINATOR === "1") throw new Error("refusing repeated compiled CLI delegation");
  const entry = resolveCoordinator(executable);
  if (!entry) throw new Error("this compiled CLI has no trusted matching Suite npm coordinator");
  if (conductorPeer) await requireLifecycleTarget(dirname(dirname(dirname(entry))));
  return runCoordinator(bun, entry, argv, invokedFrom, "AGENTHUB_SUITE_COORDINATOR");
}

export async function runCoordinator(bun: string, entry: string, argv: readonly string[], invokedFrom: string,
  marker: "AGENTHUB_SUITE_COORDINATOR" | "AGENTHUB_UPGRADE_HANDOVER"): Promise<number> {
  // The foreground child receives terminal SIGINT too. Keep waiting until it returns the terminal.
  const wait = () => {};
  process.on("SIGINT", wait);
  try {
    return await new Promise<number>((resolve, reject) => {
      // main has already entered the selected root. Resolve raw selectors from the original
      // directory and prevent its Bun preloads and dotenv from running before the verified entry.
      const child = spawn(bun, ["--config=/dev/null", "--no-env-file", entry, ...argv], {
        cwd: invokedFrom, stdio: "inherit", env: { ...process.env, [marker]: "1" },
      });
      child.once("error", reject);
      child.once("close", status => resolve(status ?? 1));
    });
  } finally { process.off("SIGINT", wait); }
}
