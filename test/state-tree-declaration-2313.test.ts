// #2313: a caller declares the tree it owns and a state base outside it, so no command resolved inside that tree writes state there. One case per acceptance item; each spawned run asserts the
// directory its own `cli-audit` row actually landed in.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchLineProject } from "../src/cli/launch-line-project.ts";
import { readOnlyExportProject } from "../src/cli/events-export-project.ts";
import { eventLog } from "../src/hub/events.ts";
import { channelProjectBase } from "../src/hub/channel-project-base.ts";
import { declaredStateDir, projectContext, realPath, STATE_BASE, STATE_TREE } from "../src/hub/project.ts";
import { idFor } from "../src/hub/project-id.ts";
import { Registry } from "../src/hub/registry.ts";

const CLI = join(import.meta.dir, "../src/cli/main.ts");
const BUN = process.execPath;

/** Only the host's own plumbing: the person's agent markers and AGENTHUB_* variables must not answer for the fixture. */
function cliEnv(home: string, declared: Record<string, string> = {}): NodeJS.ProcessEnv {
  const inherited: NodeJS.ProcessEnv = {};
  for (const key of ["PATH", "TMPDIR", "TMP", "TEMP", "LANG", "LC_ALL"]) {
    const value = process.env[key];
    if (value !== undefined) inherited[key] = value;
  }
  return { ...inherited, HOME: home, AGENTHUB_HOME: home, AGENTHUB_PEER_ID: "codex", ...declared };
}

/** The read-only export is person-only, so its runs carry no peer marker. */
function personEnv(home: string, declared: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env = cliEnv(home, declared);
  delete env.AGENTHUB_PEER_ID;
  return env;
}

async function runCli(cwd: string, env: NodeJS.ProcessEnv, args: string[]) {
  const child = Bun.spawn([BUN, CLI, ...args], { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, stdout, stderr };
}

async function runVersion(cwd: string, env: NodeJS.ProcessEnv) {
  return runCli(cwd, env, ["--version"]);
}

/** The rows one run left in `stateDir`, or none. */
function auditRows(stateDir: string): string[] {
  try { return readdirSync(join(stateDir, "cli-audit")); } catch { return []; }
}

/** Every path under `dir`, so a run that writes anywhere inside the tree changes this list. */
function listing(dir: string, prefix = ""): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(join(dir, prefix), { withFileTypes: true })) {
    const path = join(prefix, entry.name);
    out.push(entry.isDirectory() ? `${path}/` : path);
    if (entry.isDirectory()) out.push(...listing(dir, path));
  }
  return out.sort();
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "ahub-state-tree-"));
  const tree = join(root, "tree"), base = join(root, "base"), home = join(root, "home");
  mkdirSync(join(tree, "plain", "deep"), { recursive: true });
  mkdirSync(join(tree, "inner", ".agenthub"), { recursive: true });
  mkdirSync(join(tree, "inner", "deep"), { recursive: true });
  mkdirSync(join(tree, "subrepo"), { recursive: true });
  mkdirSync(base);
  mkdirSync(home);
  writeFileSync(join(tree, "inner", ".agenthub", "config.json"), "{}\n");
  expect(Bun.spawnSync(["git", "init", "-q", join(tree, "subrepo")]).exitCode).toBe(0);
  return { root, tree, base, home, declared: { [STATE_TREE]: tree, [STATE_BASE]: base } };
}

test("#2313 the tree root, an ordinary descendant and both nested roots keep their audit rows outside the tree", async () => {
  const { tree, base, home, declared } = fixture();
  const before = listing(tree);
  // Each cwd and the root `projectRoot` resolves for it: the tree itself, the descendant, the nested config and the nested Git root.
  const cases = [
    { cwd: tree, root: tree },
    { cwd: join(tree, "plain", "deep"), root: join(tree, "plain", "deep") },
    { cwd: join(tree, "inner", "deep"), root: join(tree, "inner") },
    { cwd: join(tree, "subrepo"), root: join(tree, "subrepo") },
  ];
  const landed: string[] = [];
  for (const { cwd, root } of cases) {
    const run = await runVersion(cwd, cliEnv(home, declared));
    expect(run.stderr).toBe("");
    expect(run.code).toBe(0);
    const stateDir = join(realPath(base), idFor(realPath(root)));
    expect(auditRows(stateDir)).toHaveLength(1);
    landed.push(stateDir);
  }
  // One directory per resolved root: no two roots share state, and nothing was written inside the tree.
  expect(new Set(landed).size).toBe(cases.length);
  expect(listing(tree)).toEqual(before);
});

test("#2313 a root outside the declared tree ignores the declaration and keeps its own project state", async () => {
  const { root: fixtureRoot, base, home, declared } = fixture();
  const outside = join(fixtureRoot, "outside", "deep");
  mkdirSync(outside, { recursive: true });
  const run = await runVersion(outside, cliEnv(home, declared));
  expect(run.stderr).toBe("");
  expect(run.code).toBe(0);
  expect(auditRows(join(realPath(outside), ".agenthub", "state"))).toHaveLength(1);
  expect(readdirSync(realPath(base))).toEqual([]);
});

test("#2313 without the declaration behaviour is unchanged, including the linked-worktree ownership proof", async () => {
  const { tree, home } = fixture();
  const run = await runVersion(join(tree, "inner", "deep"), cliEnv(home));
  expect(run.stderr).toBe("");
  expect(auditRows(join(realPath(join(tree, "inner")), ".agenthub", "state"))).toHaveLength(1);

  // The main checkout's own state is not the worktree's: the marker names the main root, so the pair is not inherited here.
  const parent = mkdtempSync(join(tmpdir(), "ahub-state-tree-parent-"));
  expect(Bun.spawnSync(["git", "init", "-q", parent]).exitCode).toBe(0);
  for (const [key, value] of [["user.email", "test@example.com"], ["user.name", "Test"]] as const) expect(Bun.spawnSync(["git", "-C", parent, "config", key, value]).exitCode).toBe(0);
  writeFileSync(join(parent, "README"), "root\n");
  expect(Bun.spawnSync(["git", "-C", parent, "add", "README"]).exitCode).toBe(0);
  expect(Bun.spawnSync(["git", "-C", parent, "commit", "-qm", "init"]).exitCode).toBe(0);
  const mainState = join(parent, ".agenthub", "state");
  mkdirSync(mainState, { recursive: true });
  writeFileSync(join(mainState, "project.json"), JSON.stringify({ root: realPath(parent) }));
  const worktree = join(mkdtempSync(join(tmpdir(), "ahub-state-tree-worktree-")), "branch");
  expect(Bun.spawnSync(["git", "-C", parent, "worktree", "add", "-q", "-b", "branch", worktree]).exitCode).toBe(0);
  const own = join(realPath(worktree), ".agenthub", "state");
  const pair = { AGENTHUB_STATE_DIR: mainState, AGENTHUB_PROJECT_DIR: realPath(parent) };
  expect(projectContext(worktree, pair).stateDir).toBe(own);
  // A valid declaration elsewhere changes neither the proof nor the answer for a root outside its tree.
  expect(projectContext(worktree, { ...pair, [STATE_TREE]: join(parent, ".agenthub"), [STATE_BASE]: mkdtempSync(join(tmpdir(), "ahub-state-tree-base-")) }).stateDir).toBe(own);
});

test("#2313 both --project selector forms honour the declaration, including an already registered root", async () => {
  const { tree, base, home, declared } = fixture();
  const root = realPath(tree);
  // The registry row names this root's own state directory; the declaration outranks it for either selector form.
  const registeredState = new Registry(join(home, "registry.db")).register(root).stateDir;
  const stateDir = join(realPath(base), idFor(root));
  for (const selector of [idFor(root), root]) {
    const run = await runCli(tree, cliEnv(home, declared), ["--project", selector, "--version"]);
    expect(run.code).toBe(0);
    expect(run.stderr).toBe("");
  }
  expect(auditRows(stateDir)).toHaveLength(2);
  expect(auditRows(registeredState)).toEqual([]);
});

test("#2313 an explicit --project path with no declaration keeps the legacy pair out of the answer", async () => {
  const { root: fixtureRoot, home } = fixture();
  const project = join(fixtureRoot, "project");
  // A pair that is valid for this very root (`ahub init` with a custom runtime directory), which is the one this arm
  // never consulted: the merge base passed `{}`, so the explicit path used the root's own state.
  const custom = join(fixtureRoot, "custom-state");
  mkdirSync(project, { recursive: true });
  mkdirSync(custom, { recursive: true });
  writeFileSync(join(custom, "project.json"), JSON.stringify({ root: realPath(project) }));
  const run = await runCli(fixtureRoot, cliEnv(home, { AGENTHUB_STATE_DIR: custom, AGENTHUB_PROJECT_DIR: realPath(project) }), ["--project", project, "--version"]);
  expect(run.code).toBe(0);
  expect(auditRows(join(realPath(project), ".agenthub", "state"))).toHaveLength(1);
  expect(auditRows(custom)).toEqual([]);
});

test("#2313 the read-only export reads the declared state directory and writes nothing into the tree", async () => {
  const { tree, base, home, declared } = fixture();
  const root = realPath(join(tree, "inner")), stateDir = join(realPath(base), idFor(root)), cwd = join(tree, "inner", "deep");
  mkdirSync(stateDir, { recursive: true });
  expect(eventLog(join(stateDir, "events.jsonl"))({ type: "tokens", peer: "claude", n: 1 })).toBe(true);
  // The export resolves the same per-root directory its audit row lands in, and the root's own state without the declaration.
  expect(readOnlyExportProject(cwd, declared).file).toBe(join(stateDir, "events.jsonl"));
  expect(readOnlyExportProject(cwd, {}).file).toBe(join(root, ".agenthub", "state", "events.jsonl"));
  const before = listing(tree);
  const run = await runCli(cwd, personEnv(home, declared), ["export", "--format", "jsonl", "--read-only"]);
  expect(run.stderr).toBe("");
  expect(run.code).toBe(0);
  const lines = run.stdout.trim().split("\n").map(line => JSON.parse(line) as Record<string, unknown>);
  expect(lines).toHaveLength(2);
  expect(lines[1]).toMatchObject({ schema: "agent-hub.events-export/v1", exported: 1, complete: true });
  expect(listing(tree)).toEqual(before);
});

test("#2313 a launch line resolved inside the tree takes the declared state, and the registered row's without it", () => {
  const { tree, base, home, declared } = fixture();
  const root = realPath(tree);
  // The row names this root's own state directory, which a launch line handed the companion must not keep using.
  const registeredState = new Registry(join(home, "registry.db")).register(root).stateDir;
  const env = { AGENTHUB_HOME: home, ...declared }, wanted = { root, stateDir: join(realPath(base), idFor(root)) };
  expect(launchLineProject(root, env)).toEqual(wanted);
  expect(launchLineProject(idFor(root), env)).toEqual(wanted);
  // Without the declaration the row answers as it always did, which is what every caller outside a declared tree keeps seeing.
  expect(launchLineProject(root, { AGENTHUB_HOME: home }).stateDir).toBe(registeredState);
  // A root no registry row names is still refused, declaration or not: the declaration picks a state directory, not a project.
  expect(() => launchLineProject(join(tree, "plain", "deep"), env)).toThrow(/not a registered hub project/);
});

test("#2313 a channel process inside the tree keeps its own hub and never joins the caller's", () => {
  const { root: fixtureRoot, tree, base, home } = fixture();
  const caller = join(home, "elsewhere");
  mkdirSync(caller, { recursive: true });
  const callerState = join(home, "caller-state");
  mkdirSync(callerState, { recursive: true });
  writeFileSync(join(callerState, "project.json"), JSON.stringify({ root: realPath(caller) }));
  const env = { AGENTHUB_STATE_DIR: callerState, AGENTHUB_PROJECT_DIR: realPath(caller), [STATE_TREE]: tree, [STATE_BASE]: base };
  const inner = realPath(join(tree, "inner"));
  expect(channelProjectBase(join(tree, "inner", "deep"), env)).toEqual({ root: inner, stateDir: join(realPath(base), idFor(inner)), inherited: false });
  // Outside the tree the declaration does not apply, so the caller's pair is judged as it always was: a session of the caller's hub.
  mkdirSync(join(fixtureRoot, "outside"), { recursive: true });
  const outside = channelProjectBase(join(fixtureRoot, "outside"), env);
  expect(outside?.stateDir).toBe(realPath(callerState));
  expect(outside?.session).toBeDefined();
});

test("#2313 a malformed declaration is refused with a diagnostic naming the variable", async () => {
  const { root: fixtureRoot, tree, base, home } = fixture();
  const file = join(fixtureRoot, "not-a-directory");
  writeFileSync(file, "x\n");
  const cases: [Record<string, string>, RegExp][] = [
    [{ [STATE_TREE]: tree }, /AGENTHUB_STATE_BASE is unset or empty/],
    [{ [STATE_BASE]: base }, /AGENTHUB_STATE_TREE is unset or empty/],
    [{ [STATE_TREE]: tree, [STATE_BASE]: "" }, /AGENTHUB_STATE_BASE is unset or empty/],
    [{ [STATE_TREE]: tree, [STATE_BASE]: join(fixtureRoot, "missing") }, /AGENTHUB_STATE_BASE .* cannot be resolved/],
    [{ [STATE_TREE]: file, [STATE_BASE]: base }, /AGENTHUB_STATE_TREE .* is not a directory/],
    [{ [STATE_TREE]: tree, [STATE_BASE]: join(tree, "plain") }, /AGENTHUB_STATE_BASE .* lies inside it/],
    [{ [STATE_TREE]: tree, [STATE_BASE]: tree }, /AGENTHUB_STATE_BASE .* is the tree AGENTHUB_STATE_TREE/],
    [{ [STATE_TREE]: "tree", [STATE_BASE]: base }, /AGENTHUB_STATE_TREE tree is not an absolute path/],
    [{ [STATE_TREE]: tree, [STATE_BASE]: "base" }, /AGENTHUB_STATE_BASE base is not an absolute path/],
  ];
  for (const [declared, diagnostic] of cases) expect(() => declaredStateDir(tree, declared)).toThrow(diagnostic);

  const before = listing(tree);
  const run = await runVersion(tree, cliEnv(home, { [STATE_TREE]: tree, [STATE_BASE]: join(tree, "plain") }));
  expect(run.stdout).toBe("");
  expect(run.stderr).toContain("ahub: AGENTHUB_STATE_BASE");
  expect(run.code).not.toBe(0);
  // A relative pair would answer differently in the daemon `ahub up` respawns with the project root as its cwd.
  const relative = await runVersion(tree, cliEnv(home, { [STATE_TREE]: ".", [STATE_BASE]: "../base" }));
  expect(relative.stderr).toContain("ahub: AGENTHUB_STATE_TREE . is not an absolute path");
  expect(relative.code).not.toBe(0);
  // The read-only export resolves state too, so it refuses the same pair with the same line instead of the checkout diagnostic.
  const exporting = await runCli(tree, personEnv(home, { [STATE_TREE]: tree, [STATE_BASE]: join(tree, "plain") }), ["export", "--format", "jsonl", "--read-only"]);
  expect(exporting.stdout).toBe("");
  expect(exporting.stderr).toContain("ahub: AGENTHUB_STATE_BASE");
  expect(exporting.code).not.toBe(0);
  expect(listing(tree)).toEqual(before);
});

test("#2313 a symbolic link left at the derived per-root directory is refused instead of followed", async () => {
  const { tree, base, home, declared } = fixture();
  const root = realPath(join(tree, "inner"));
  const stateDir = join(realPath(base), idFor(root));
  mkdirSync(join(tree, "elsewhere"), { recursive: true });
  symlinkSync(join(tree, "elsewhere"), stateDir);
  expect(() => declaredStateDir(root, declared)).toThrow(/is a symbolic link/);
  const before = listing(tree);
  const run = await runVersion(join(tree, "inner"), cliEnv(home, declared));
  expect(run.stderr).toContain("ahub: AGENTHUB_STATE_BASE");
  expect(run.code).not.toBe(0);
  expect(listing(tree)).toEqual(before);
  expect(auditRows(join(tree, "elsewhere"))).toEqual([]);
});

test.skipIf(typeof process.getuid !== "function" || process.getuid() === 0)("#2313 a tree or base owned by another user is refused", () => {
  const { base } = fixture();
  // `/usr` is root-owned and a directory on both platforms the gate runs on; a non-root caller never owns it.
  expect(() => declaredStateDir("/usr", { [STATE_TREE]: "/usr", [STATE_BASE]: base })).toThrow(/AGENTHUB_STATE_TREE \/usr is not owned by this user/);
  expect(() => declaredStateDir("/usr", { [STATE_TREE]: base, [STATE_BASE]: "/usr" })).toThrow(/AGENTHUB_STATE_BASE \/usr is not owned by this user/);
});

test("#2313 docs name the interface and the first version that supports it", () => {
  const doc = readFileSync(join(import.meta.dir, "../docs/quickstart.md"), "utf8");
  expect(doc).toContain("AGENTHUB_STATE_TREE");
  expect(doc).toContain("AGENTHUB_STATE_BASE");
  expect(doc).toMatch(/0\.67\.0/);
  // Every user-facing feature records whether it runs here and what measures it.
  expect(readFileSync(join(import.meta.dir, "../docs/dogfood.md"), "utf8")).toContain("State tree declaration (`AGENTHUB_STATE_TREE`, `AGENTHUB_STATE_BASE`; #2313)");
});
