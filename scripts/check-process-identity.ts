import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

/**
 * #1779 T2: daemon code takes its project identity from the explicit project context (`startDaemon`), never from the process. This check fails on a
 * `process.cwd()` or an `AGENTHUB_STATE_DIR` / `AGENTHUB_PROJECT_DIR` read in `src/hub` that is not on the list below. Every entry names the exact line text and says which side it runs on.
 */
export interface Allowed { file: string; text: string; side: "cli" | "shared"; reason: string; }

export const ALLOWED: readonly Allowed[] = [
  { file: "src/hub/channel-project-base.ts", text: "env.AGENTHUB_STATE_DIR?.trim(), declared", side: "cli", reason: "the Claude plugin resolves which project it joins before any daemon exists" },
  { file: "src/hub/lifecycle.ts", text: "AGENTHUB_STATE_DIR: project.stateDir", side: "cli", reason: "the CLI starts the daemon child and gives it the variables for the project it resolved" },
  { file: "src/hub/manager.ts", text: '"AGENTHUB_STATE_DIR", "AGENTHUB_PROJECT_DIR", "AGENTHUB_UNATTENDED"', side: "cli", reason: "removes inherited identity from the environment of a child the CLI starts" },
  { file: "src/hub/project-move.ts", text: "join(process.cwd(), oldRef)", side: "cli", reason: "`ahub project move` resolves its command-line argument against the shell's folder" },
  { file: "src/hub/project-move.ts", text: "`${process.cwd()}/${newRoot}`", side: "cli", reason: "`ahub project move` resolves its command-line argument against the shell's folder" },
  { file: "src/hub/project.ts", text: "const override = env.AGENTHUB_STATE_DIR?.trim();", side: "shared", reason: "project resolution takes an explicit env argument; the CLI and the plugin pass the process, the daemon passes its context" },
  { file: "src/hub/project.ts", text: "const declared = env.AGENTHUB_PROJECT_DIR?.trim();", side: "shared", reason: "same resolution, explicit env argument" },
  { file: "src/hub/project.ts", text: "export function projectChildEnv", side: "shared", reason: "declares the child variables the context writes" },
  { file: "src/hub/project.ts", text: "AGENTHUB_STATE_DIR: context.stateDir", side: "shared", reason: "the one place that writes the child variables, from the context" },
  { file: "src/hub/runtime-capture-prune.ts", text: '"AGENTHUB_STATE_DIR", "AGENTHUB_PROJECT_DIR", "AGENTHUB_PEER_ID"', side: "shared", reason: "a list of names to strip from a child environment; it reads no value" },
  { file: "src/hub/sdlc.ts", text: "cwd ?? process.cwd()", side: "cli", reason: "the daemon always passes its project folder; only `ahub init` calls without one, from the shell's folder" },
  { file: "src/hub/spec-read.ts", text: "opts.projectDir ?? process.cwd()", side: "cli", reason: "the daemon always passes `projectDir`; only fixtures and the CLI omit it" },
  { file: "src/hub/tooling.ts", text: "src.cwd ?? process.cwd()", side: "cli", reason: "the daemon passes `cwd`; the CLI benchmark and release admission pass their own" },
];

const READ = /process\.cwd\(\)|AGENTHUB_STATE_DIR|AGENTHUB_PROJECT_DIR/;
const comment = (line: string) => /^\s*(\/\/|\/\*|\*)/.test(line);

function* files(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* files(path);
    else if (entry.isFile() && entry.name.endsWith(".ts")) yield path;
  }
}

/** Violations as `file:line`, relative to `root`. */
export function findProcessIdentityReads(root: string, allowed: readonly Allowed[] = ALLOWED, dir = "src/hub"): string[] {
  const found: string[] = [];
  for (const path of files(join(root, dir))) {
    const file = relative(root, path).split("\\").join("/");
    readFileSync(path, "utf8").split("\n").forEach((line, index) => {
      if (!READ.test(line) || comment(line)) return;
      if (allowed.some(item => item.file === file && line.includes(item.text))) return;
      found.push(`${file}:${index + 1}`);
    });
  }
  return found;
}

/** An allow-list entry that matches no line is stale: the list may only shrink with the code. */
export function staleAllowed(root: string, allowed: readonly Allowed[] = ALLOWED): string[] {
  return allowed.filter(item => !readFileSync(join(root, item.file), "utf8").split("\n").some(line => line.includes(item.text))).map(item => `${item.file}: ${item.text}`);
}

if (import.meta.main) {
  const bad = findProcessIdentityReads(process.cwd()), stale = staleAllowed(process.cwd());
  for (const item of bad) console.error(`process identity: ${item} reads the process for the project; take it from the project context or add an allow-list entry with a reason`);
  for (const item of stale) console.error(`process identity: stale allow-list entry ${item}`);
  if (bad.length || stale.length) process.exit(1);
  console.log(`process identity: OK (${ALLOWED.length} allowed sites)`);
}
