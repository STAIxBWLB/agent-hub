import { until300TriesAt5MsWithLabel as until } from "./helpers/until.ts";
import { expect, test, jest } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { loadConfig, startDaemon } from "../src/hub/daemon.ts";
import { ControlClient } from "../src/hub/control-client.ts";
import { newEnvelope, type Envelope } from "../src/hub/envelope.ts";
import { hubGitEnv, hubGitSync } from "../src/hub/git.ts";
import { hostExecutable } from "../src/hub/host-executable.ts";
import { shellQuote } from "../src/cli/shell-quote.ts";
import { realPath } from "../src/hub/project.ts";
import { sandboxAvailable } from "../src/local/sandbox.ts";
import { completeJsonLines } from "./fakes/jsonl.ts";

async function fixture(taskBound = false, model?: string, shell?: { origin: true; actionEnabled: boolean; readCanonical?: boolean; defaultBranch?: string; globalLfs?: boolean }) {
  const root = realPath(mkdtempSync(join(tmpdir(), "ahub-claude-impl-daemon-"))), peer = "claude-worker", tree = join(root, ".worktrees", peer), stateDir = join(root, ".agenthub", "state"), log = join(root, "calls.jsonl"), home = join(root, "home"), bin = join(root, "bin");
  const hostBin = realPath(mkdtempSync(join(tmpdir(), "ahub-claude-impl-git-")));
  const oldEnv = { HOME: process.env.HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, PATH: process.env.PATH, AMEM_HOME: process.env.AMEM_HOME, AGENTHUB_HOME: process.env.AGENTHUB_HOME };
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined; const clients: ControlClient[] = [];
  try {
    mkdirSync(stateDir, { recursive: true }); mkdirSync(home); mkdirSync(bin);
    const actualGit = hostExecutable("git", root, oldEnv.PATH ?? "/usr/bin:/bin"), globalConfig = join(home, ".gitconfig");
    writeFileSync(globalConfig, shell?.globalLfs ? '[filter "lfs"]\n clean = git-lfs clean -- %f\n smudge = git-lfs smudge -- %f\n process = git-lfs filter-process\n required = true\n' : "");
    writeFileSync(join(hostBin, "git"), `#!/bin/sh\nexport GIT_CONFIG_SYSTEM=/dev/null\nexport GIT_CONFIG_GLOBAL=${shellQuote(globalConfig)}\nexec ${shellQuote(actualGit)} "$@"\n`, { mode: 0o700 });
    const gitEnv = hubGitEnv({ ...process.env, HOME: home, PATH: `${hostBin}:${oldEnv.PATH ?? "/usr/bin:/bin"}` }, { repositoryIsolation: true });
    for (const args of [["init", "-q"], ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "fixture"], ["worktree", "add", "-qb", "worker", tree]]) expect(hubGitSync(["-C", root, ...args], { encoding: "utf8", env: gitEnv }).status).toBe(0);
    for (const args of [["update-ref", `refs/remotes/origin/${shell?.defaultBranch ?? "main"}`, "HEAD"], ["symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${shell?.defaultBranch ?? "main"}`]]) expect(hubGitSync(["-C", root, ...args], { encoding: "utf8", env: gitEnv }).status).toBe(0);
    expect(hubGitSync(["-C", root, "remote", "add", "origin", "https://github.com/fixture/repo.git"], { encoding: "utf8", env: gitEnv }).status).toBe(0);
    writeFileSync(join(tree, "source.ts"), "fixture source\n");
    writeFileSync(join(bin, "claude"), `#!${process.execPath}\nif(process.argv.includes("--version")){console.log("2.1.309 (Claude Code)");process.exit(0)}\nprocess.argv=[process.argv[0],${JSON.stringify(resolve(import.meta.dir, "fakes/fake-claude-implementer.ts"))},${JSON.stringify(log)},"hang",...process.argv.slice(2)];\nawait import(${JSON.stringify(resolve(import.meta.dir, "fakes/fake-claude-implementer.ts"))});\n`, { mode: 0o700 });
    process.env.HOME = home; process.env.AMEM_HOME = join(home, "memory"); process.env.AGENTHUB_HOME = join(home, "hub"); process.env.CLAUDE_CONFIG_DIR = join(home, ".claude"); process.env.PATH = `${bin}:${hostBin}:${oldEnv.PATH ?? "/usr/bin:/bin"}`;
    writeFileSync(join(root, ".agenthub", "config.local.json"), JSON.stringify({ instances: { [peer]: { kind: "claude", roles: ["implementer"], start_mode: "headless", worktree: `.worktrees/${peer}`, permission_mode: "ask-when-needed", ...(model ? { model } : {}) } }, roles: { [peer]: ["implementer"] }, roster: { [peer]: true }, memory: { enabled: false, native: false }, inference: { enabled: false }, snapshots: { enabled: false }, mlx: { enabled: false }, pi: { enabled: false, auto_start: false }, task_sweep: { enabled: false }, batch_ms: 0 }));
    const config = loadConfig(root);
    if (shell) config.action_policy = { enabled: shell.actionEnabled, always_ask: ["publish", "destroy", "install", "external-write"], budgets: { publish: 1, destroy: 3, install: 2, "external-write": 5 } };
    if (shell?.readCanonical) config.local = { ...config.local, read_allow: [root] };
    daemon = await startDaemon({ cwd: root, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0, permissionTimeoutMs: 250, config, shellDefaultBranchProbe: async () => shell?.defaultBranch ?? "main" });
    const console_ = await ControlClient.connect(stateDir, { role: "console", projectRoot: root }); clients.push(console_);
    const instanceId = (await console_.request({ t: "status" })).status.instanceId;
    const started = await console_.request({ t: "start", peer }); expect(started).toMatchObject({ ok: true, executionCwd: tree });
    expect((await console_.request({ t: "status" })).status.actionPolicyInfo[peer].enforceable).toBe(false); // idle has no current native child (#402)
    expect(await console_.request({ t: "permission", peer, mode: "ask-when-needed" })).toMatchObject({ ok: true });
    let taskId: number | undefined;
    if (taskBound) {
      const proposed = await console_.request({ t: "task", op: "hub_task_propose", args: { title: "bound fixture task", class: "test", owner: peer } });
      expect(proposed, proposed.error).toMatchObject({ ok: true });
      taskId = Number(String(proposed.text).match(/task #(\d+)/)?.[1]); expect(taskId).toBeGreaterThan(0);
    } else {
      const sent = daemon.bus.publish(newEnvelope("user", "fixture only", { to: [peer] })); expect(sent).toContain(peer);
    }
    await until(() => completeJsonLines(existsSync(log) ? readFileSync(log, "utf8") : "").length > 0, "owned native child log");
    const call = completeJsonLines(readFileSync(log, "utf8"))[0] as any, session = call.args[call.args.indexOf("--session-id") + 1];
    const tools = await ControlClient.connect(stateDir, { role: "tools", peer, launchId: call.launchId, projectRoot: root }); clients.push(tools);
    const connect = async (launchId: string) => { const client = await ControlClient.connect(stateDir, { role: "tools", peer, launchId, projectRoot: root }); clients.push(client); return client; };
    return { taskId, root, peer, tree, stateDir, log, home, daemon, console_, tools, call, session, instanceId, connect, async close() { for (const client of clients) client.close(); await daemon!.stop(); for (const [key, value] of Object.entries(oldEnv)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } rmSync(root, { recursive: true, force: true }); rmSync(hostBin, { recursive: true, force: true }); } };
  } catch (error) { for (const client of clients) client.close(); await daemon?.stop(); for (const [key, value] of Object.entries(oldEnv)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } rmSync(root, { recursive: true, force: true }); rmSync(hostBin, { recursive: true, force: true }); throw error; }
}

async function shellTask(f: Awaited<ReturnType<typeof fixture>>, bind = false) {
  expect(await f.tools.request({ t: "task", op: "hub_task_accept", args: { id: f.taskId } })).toMatchObject({ ok: true });
  for (const args of [["update-ref", "refs/remotes/origin/main", "HEAD"], ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]]) expect(hubGitSync(["-C", f.root, ...args], { encoding: "utf8" }).status).toBe(0);
  mkdirSync(join(f.tree, "scripts"), { recursive: true }); writeFileSync(join(f.tree, "scripts", "check.sh"), "#!/bin/sh\n/bin/pwd\n", { mode: 0o700 });
  if (bind) expect(await f.tools.request({ t: "permission_request", tool: "Bash", input: { command: "bun run build" }, wrapperProtocol: 1 })).toMatchObject({ behavior: "allow", wrapperProtocol: 1 });
}
// A granted command is a short wrapper call, so the kill only catches a hang. A 5 s kill failed macOS runs with exit 137 (#1260). Every test shares one command budget across
// its runGranted calls: 12 s leaves the fixture setup and cleanup inside the gate's 20 s test limit (docs/agent-notes/tests.md), so the helper fails first, with its own message.
const GRANTED_BUDGET_MS = 12_000;
const KILLED_EXIT_WAIT_MS = 2000;
interface GrantedBudget { spentMs: number }
const grantedBudget = (): GrantedBudget => ({ spentMs: 0 });
async function runGranted(command: string, cwd: string, label = "granted command", budget: GrantedBudget = grantedBudget()) {
  const child = Bun.spawn(["/bin/sh", "-c", command], { cwd, env: { ...process.env, GIT_DIR: "/fixture-poison", RIPGREP_CONFIG_PATH: "/fixture-poison" }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const started = performance.now();
  const limitMs = Math.max(1, GRANTED_BUDGET_MS - budget.spentMs);
  let timer: ReturnType<typeof setTimeout> | undefined, killedMessage: Promise<string> | undefined;
  // The command text holds a single-use ticket and the socket path, so the message carries only the label and what was observed.
  const timeoutMessage = async () => {
    const shellGone = child.exitCode !== null || child.signalCode !== null;
    child.kill("SIGKILL");
    const code = await Promise.race([child.exited, new Promise<undefined>((resolve) => setTimeout(resolve, KILLED_EXIT_WAIT_MS))]);
    const seen = code === undefined ? `the shell had not exited ${KILLED_EXIT_WAIT_MS} ms after the kill` : `exit code ${code}${child.signalCode ? `, signal ${child.signalCode}` : ""}`;
    return `${label} used its ${GRANTED_BUDGET_MS} ms command budget (${Math.round(performance.now() - started)} ms in this call): killed, ${seen}${shellGone ? "; the shell had already exited and only its pipes were still open" : ""}`;
  };
  // The kill takes the shell, but a descendant can keep the pipes open, so the reads are raced against the kill instead of waited for.
  // A shell that execs its only command closes the pipes at the kill, so a read that wins the race after a kill is still a timeout.
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { killedMessage = timeoutMessage(); void killedMessage.then((message) => reject(new Error(message))); }, limitMs);
  });
  try {
    const [stdout, stderr, code] = await Promise.race([Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]), timedOut]);
    if (killedMessage) throw new Error(await killedMessage);
    return { stdout, stderr, code };
  } finally { clearTimeout(timer); budget.spentMs += performance.now() - started; }
}

test("runGranted names its own timeout, without the command text, when a descendant keeps the pipes open (#1260)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "granted timeout-"));                                // a space in the path covers the quoting
  const pidFile = join(dir, "pid");
  const budget = grantedBudget(); budget.spentMs = GRANTED_BUDGET_MS - 2000;                  // 2 s left: the pid file is written within milliseconds, long before the kill
  const descendant = () => { try { return Number(readFileSync(pidFile, "utf8")) || 0; } catch { return 0; } };
  let message = "";
  try {
    // The background sleep inherits the shell's pipes and is the descendant this test owns; finally stops it on every path.
    const call = runGranted(`sleep 8 & echo $! > ${shellQuote(pidFile)}; wait`, process.cwd(), "held-pipe case", budget);
    await until(() => descendant() > 0, "descendant pid written");                            // bounded readiness, before the deadline can fire
    try { await call; } catch (error) { message = (error as Error).message; }
    expect(message).toContain("held-pipe case used its 12000 ms command budget");
    expect(message).toMatch(/killed, exit code 137/);                                         // the observed code, as the macOS runs reported
    expect(message).not.toContain(pidFile); expect(message).not.toContain("sleep 8");         // the command text never reaches the message
    expect(() => process.kill(descendant(), 0)).not.toThrow();                                // still alive after the throw: the reads were not waited for
  } finally { const pid = descendant(); if (pid) { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } } rmSync(dir, { recursive: true, force: true }); }
});

test.skipIf(!sandboxAvailable())("#845 current task Bash grants use a single-use host wrapper and persist their branch binding", async () => {
  const f = await fixture(true);
  try {
    await shellTask(f, false);
    const input = { command: "scripts/check.sh --changed" };
    expect(await f.tools.request({ t: "permission_request", tool: "Bash", input: { command: "pwd" }, wrapperProtocol: 1 })).toMatchObject({ behavior: "deny", message: "no person answered" });
    expect(await f.tools.request({ t: "permission_request", tool: "Bash", input: { command: "bun run build" }, wrapperProtocol: 1 })).toMatchObject({ behavior: "allow", wrapperProtocol: 1 });
    const allowed = await f.tools.request({ t: "permission_request", tool: "Bash", input, wrapperProtocol: 1 });
    expect(allowed).toMatchObject({ ok: true, behavior: "allow", wrapperProtocol: 1 });
    expect(allowed.updatedInput.command).not.toBe(input.command);
    const budget = grantedBudget();
    expect(await runGranted(allowed.updatedInput.command, f.root, "first grant run", budget)).toEqual({ code: 0, stdout: `${f.tree}\n`, stderr: "" });
    const replay = await runGranted(allowed.updatedInput.command, f.root, "replay run", budget);
    expect(replay.code).not.toBe(0); expect(replay.stdout).toBe(""); expect(replay.stderr).toContain("host shell execution refused");
    const shown = await f.tools.request({ t: "task", op: "hub_task_show", args: { id: f.taskId } });
    const task = JSON.parse(shown.text); expect(task.refs.branch).toBe("worker");
    expect(task.history.filter((entry: any) => entry.event === "shell branch bound")).toHaveLength(1);
    const build = await f.tools.request({ t: "permission_request", tool: "Bash", input: { command: "bun run build" }, wrapperProtocol: 1 });
    expect(build).toMatchObject({ ok: true, behavior: "allow", wrapperProtocol: 1 });
  } finally { await f.close(); }
}, 20_000);

test("#845 branch changes invalidate outstanding tickets and never rebind the task", async () => {
  const f = await fixture(true, undefined, { origin: true, actionEnabled: false, globalLfs: true });
  try {
    await shellTask(f);
    const allowed = await f.tools.request({ t: "permission_request", tool: "Bash", input: { command: "git push origin worker" }, wrapperProtocol: 1 });
    expect(allowed.behavior).toBe("allow");
    expect(hubGitSync(["-C", f.tree, "checkout", "-qb", "other-task"], { encoding: "utf8" }).status).toBe(0);
    const stale = await runGranted(allowed.updatedInput.command, f.root, "stale ticket run");
    expect(stale.code).not.toBe(0); expect(stale.stdout).toBe("");
    expect(await f.tools.request({ t: "permission_request", tool: "Bash", input: { command: "git push origin worker" }, wrapperProtocol: 1 })).toMatchObject({ behavior: "deny", message: "no person answered" });
  } finally { await f.close(); }
}, 20_000);

test("#845 startup default branch stays excluded after local origin HEAD is rewritten", async () => {
  const f = await fixture(true, undefined, { origin: true, actionEnabled: false, defaultBranch: "release" });
  try {
    await shellTask(f); // This changes origin/HEAD to main after the daemon captured release.
    expect(hubGitSync(["-C", f.tree, "checkout", "-qb", "release"], { encoding: "utf8" }).status).toBe(0);
    expect(await f.tools.request({ t: "permission_request", tool: "Bash", input: { command: "git push origin release" }, wrapperProtocol: 1 })).toMatchObject({ behavior: "deny", message: "no person answered" });
    const shown = await f.tools.request({ t: "task", op: "hub_task_show", args: { id: f.taskId } });
    expect(JSON.parse(shown.text).refs.branch).toBeUndefined();
  } finally { await f.close(); }
}, 20_000);

test("#845 ask, old clients, extra native fields, operators and force push retain person approval", async () => {
  const f = await fixture(true);
  try {
    await shellTask(f);
    for (const request of [
      { tool: "Bash", input: { command: "pwd" } },
      { tool: "Bash", input: { command: "pwd && pwd" }, wrapperProtocol: 1 },
      { tool: "Bash", input: { command: "pwd", cwd: f.root }, wrapperProtocol: 1 },
      { tool: "Bash", input: { command: "pwd", run_in_background: true }, wrapperProtocol: 1 },
      { tool: "Bash", input: { command: "git push --force origin worker" }, wrapperProtocol: 1 },
    ]) expect(await f.tools.request({ t: "permission_request", ...request })).toMatchObject({ behavior: "deny", message: "no person answered" });
    expect(await f.console_.request({ t: "permission", peer: f.peer, mode: "ask" })).toMatchObject({ ok: true });
    expect(await f.tools.request({ t: "permission_request", tool: "Bash", input: { command: "pwd" }, wrapperProtocol: 1 })).toMatchObject({ behavior: "deny", message: "no person answered" });
  } finally { await f.close(); }
}, 20_000);

test("#845 an enabled publish class asks even for an otherwise valid branch-bound push", async () => {
  for (const actionEnabled of [true, false]) {
    const f = await fixture(true, undefined, { origin: true, actionEnabled });
    try {
      await shellTask(f);
      const answer = await f.tools.request({ t: "permission_request", tool: "Bash", input: { command: "git push origin worker" }, wrapperProtocol: 1 });
      if (actionEnabled) expect(answer).toMatchObject({ behavior: "deny", message: "no person answered" });
      else expect(answer).toMatchObject({ behavior: "allow", wrapperProtocol: 1 });
      // No push is redeemed; this fixture proves the policy boundary without network or publication.
    } finally { await f.close(); }
  }
}, 20_000);

test.skipIf(!sandboxAvailable())("#845 model-written gate test cannot read the hub control token or SSH key, even with canonical read allowance", async () => {
  const f = await fixture(true, undefined, { origin: true, actionEnabled: false, readCanonical: true });
  try {
    await shellTask(f);
    const token = join(f.stateDir, "control-token"), ssh = join(f.home, ".ssh", "id_ed25519"), output = join(f.tree, "gate-output");
    mkdirSync(join(f.home, ".ssh")); writeFileSync(ssh, "fixture-ssh-private", { mode: 0o600 });
    expect(readFileSync(token, "utf8").trim().length).toBeGreaterThan(0);
    expect(readFileSync(ssh, "utf8")).toBe("fixture-ssh-private");
    mkdirSync(join(f.tree, "test"));
    writeFileSync(join(f.tree, "test", "gate.test.ts"), `import {expect,test} from "bun:test";import {readFileSync,writeFileSync,linkSync} from "node:fs";test("kernel gate boundary",()=>{for(const [index,file] of ${JSON.stringify([token, ssh])}.entries()){expect(()=>readFileSync(file,"utf8")).toThrow();try{const alias="credential-alias-"+index;linkSync(file,alias);expect(()=>readFileSync(alias,"utf8")).toThrow();}catch(error){expect(["EPERM","EACCES"]).toContain(error.code);}}expect(()=>writeFileSync(${JSON.stringify(join(f.root, "escaped"))},"outside")).toThrow();writeFileSync(${JSON.stringify(output)},"worktree-write-ok");});`);
    const allowed = await f.tools.request({ t: "permission_request", tool: "Bash", input: { command: "bun test test/gate.test.ts" }, wrapperProtocol: 1 });
    expect(allowed).toMatchObject({ behavior: "allow", wrapperProtocol: 1 });
    const result = await runGranted(allowed.updatedInput.command, f.root, "gate test run");
    expect(result.code, result.stderr).toBe(0);
    expect(readFileSync(output, "utf8")).toBe("worktree-write-ok");
    expect(existsSync(join(f.root, "escaped"))).toBe(false);
  } finally { await f.close(); }
}, 20_000);

test.skipIf(!sandboxAvailable())("#845 a changed submodule inventory invalidates an outstanding gate ticket", async () => {
  const f = await fixture(true);
  try {
    await shellTask(f);
    const allowed = await f.tools.request({ t: "permission_request", tool: "Bash", input: { command: "scripts/check.sh --changed" }, wrapperProtocol: 1 });
    expect(allowed).toMatchObject({ behavior: "allow", wrapperProtocol: 1 });
    const module = join(f.root, ".git", "modules", "new-module");
    mkdirSync(module, { recursive: true });
    writeFileSync(join(module, "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(module, "config"), "[core]\nrepositoryformatversion = 0\n");
    const budget = grantedBudget();
    const stale = await runGranted(allowed.updatedInput.command, f.root, "stale inventory run", budget);
    expect(stale.code).not.toBe(0); expect(stale.stdout).toBe("");
    expect(stale.stderr).toContain("host shell execution refused");
    const fresh = await f.tools.request({ t: "permission_request", tool: "Bash", input: { command: "scripts/check.sh --changed" }, wrapperProtocol: 1 });
    expect(fresh).toMatchObject({ behavior: "allow", wrapperProtocol: 1 });
    expect(await runGranted(fresh.updatedInput.command, f.root, "fresh inventory run", budget)).toEqual({ code: 0, stdout: `${f.tree}\n`, stderr: "" });
  } finally { await f.close(); }
}, 20_000);

test.skipIf(sandboxAvailable())("#845 executable task gates ask when the local kernel sandbox is unavailable", async () => {
  const f = await fixture(true);
  try {
    await shellTask(f);
    for (const command of ["scripts/check.sh --changed", "bun run build", "bun test test/gate.test.ts"]) {
      expect(await f.tools.request({ t: "permission_request", tool: "Bash", input: { command }, wrapperProtocol: 1 }), command).toMatchObject({ behavior: "deny", message: "no person answered" });
    }
  } finally { await f.close(); }
}, 20_000);

test("#845 closed host add/commit work without a gate sandbox and cannot execute hooks, fsmonitor or signing", async () => {
  const f = await fixture(true);
  try {
    await shellTask(f);
    const marker = join(f.tree, "unexpected-helper"), helper = join(f.tree, "helper.sh"), hooks = join(f.tree, "hooks");
    mkdirSync(hooks);
    const script = `#!/bin/sh\nprintf unsafe > '${marker}'\nexit 1\n`;
    writeFileSync(helper, script, { mode: 0o700 }); writeFileSync(join(hooks, "pre-commit"), script, { mode: 0o700 });
    for (const [key, value] of [["user.name", "Fixture"], ["user.email", "fixture@example.invalid"], ["core.hooksPath", hooks], ["core.fsmonitor", helper], ["gpg.program", helper], ["commit.gpgSign", "true"]]) expect(hubGitSync(["-C", f.root, "config", key!, value!], { encoding: "utf8" }).status).toBe(0);
    const budget = grantedBudget();
    for (const command of ["git add source.ts", "git commit -m fixture-host-commit"]) {
      const allowed = await f.tools.request({ t: "permission_request", tool: "Bash", input: { command }, wrapperProtocol: 1 });
      expect(allowed).toMatchObject({ behavior: "allow", wrapperProtocol: 1 });
      const result = await runGranted(allowed.updatedInput.command, f.root, `host ${command.split(" ")[1]} run`, budget);
      expect(result.code, result.stderr).toBe(0);
    }
    expect(existsSync(marker)).toBe(false);
    expect(hubGitSync(["-C", f.tree, "log", "-1", "--format=%s"], { encoding: "utf8" }).stdout.trim()).toBe("fixture-host-commit");
    expect(hubGitSync(["-C", f.root, "config", "filter.fixture.clean", helper], { encoding: "utf8" }).status).toBe(0);
    expect(await f.tools.request({ t: "permission_request", tool: "Bash", input: { command: "git add source.ts" }, wrapperProtocol: 1 })).toMatchObject({ behavior: "deny", message: "no person answered" });
    expect(existsSync(marker)).toBe(false);
  } finally { await f.close(); }
}, 20_000);

test("#525 headless current-child facts are isolated; missing or stale launch evidence cannot attach or grant", async () => {
  const f = await fixture();
  try {
    expect((await f.console_.request({ t: "status" })).status.actionPolicyInfo[f.peer]).toMatchObject({ enforceable: true, note: "always-ask active" });
    await expect(f.connect("forged-child")).rejects.toThrow("current Claude child");
    const facts = () => f.tools.request({ t: "facts", phase: "pre", nativeLaunchId: f.call.launchId, nativeInstanceId: f.instanceId, sessionId: f.session, tool: "Write", input: { file_path: join(f.tree, "source.ts"), content: "fixture" } });
    expect(await facts()).toMatchObject({ ok: true, projectRoot: f.tree, permission: "ask-when-needed" });
    expect(await f.tools.request({ t: "facts", phase: "pre", nativeLaunchId: "stale", nativeInstanceId: f.instanceId, sessionId: f.session })).toMatchObject({ ok: false });
    expect(hubGitSync(["-C", f.tree, "checkout", "--detach", "HEAD"], { encoding: "utf8" }).status).toBe(0);
    expect(await facts()).toMatchObject({ ok: false });
    expect((await f.console_.request({ t: "status" })).status.ownerIsolation[f.peer]).toBe(false);
  } finally { await f.close(); }
}, 20_000);

test("#525 only the current child reaches person allow-once or deny; timeout and stopped child deny", async () => {
  const f = await fixture(), pushes: any[] = [];
  try {
    f.console_.onPush = push => { pushes.push(push); }; f.console_.send({ t: "tail" });
    for (const option of ["allow", "deny"]) {
      const before = pushes.length, answer = f.tools.request({ t: "permission_request", tool: "Write", input: { file_path: join(f.tree, "source.ts"), content: "fixture".repeat(120) } });
      await until(() => pushes.slice(before).some(row => row.t === "permission"), "person approval visible");
      const request = pushes.slice(before).find(row => row.t === "permission");
      expect(request.title).toMatch(/ \[cut, \d+ chars\]$/);
      expect(request.options.map((row: any) => row.kind)).toEqual(["allow_once", "reject_once"]);
      expect(await f.console_.request({ t: "permit", id: request.id, option })).toMatchObject({ ok: true });
      expect(await answer).toMatchObject({ ok: true, behavior: option === "allow" ? "allow" : "deny" });
    }
    expect(await f.tools.request({ t: "permission_request", tool: "Write", input: {} })).toMatchObject({ ok: true, behavior: "deny", message: "no person answered" });
    const answer = f.tools.request({ t: "permission_request", tool: "Write", input: {} });
    expect(await f.console_.request({ t: "peer_stop", peer: f.peer })).toMatchObject({ ok: true });
    const stopped = await answer; expect(stopped.behavior === "deny" || stopped.ok === false).toBe(true);
    expect(await f.tools.request({ t: "task", op: "hub_task_show", args: { id: 1 } })).toMatchObject({ ok: false });
  } finally { await f.close(); }
}, 20_000);

test("#525 current-child inbox refuses a private pending batch before pull removes it", async () => {
  const f = await fixture();
  try {
    f.daemon.bus.publish(newEnvelope("user", "private fixture", { to: [f.peer], private: true }));
    const before = f.daemon.bus.queueIds(f.peer);
    expect(before.length).toBeGreaterThan(0);
    expect(await f.tools.request({ t: "inbox" })).toMatchObject({ ok: false });
    expect(f.daemon.bus.queueIds(f.peer)).toEqual(before);
  } finally { await f.close(); }
}, 20_000);

test("#525 a task child reads only its own inbox and leaves another task queued for its own session", async () => {
  const f = await fixture(true);
  try {
    const same = newEnvelope("user", "same task follow-up", { to: [f.peer], refs: { task: String(f.taskId) } });
    f.daemon.bus.publish(same);
    const own = await f.tools.request({ t: "inbox" });
    expect(own.ok).toBe(true);
    expect(own.envs?.some((env: Envelope) => env.id === same.id)).toBe(true);
    const proposed = await f.console_.request({ t: "task", op: "hub_task_propose", args: { title: "second bound fixture task", class: "test", owner: f.peer } });
    expect(proposed, proposed.error).toMatchObject({ ok: true });
    const second = Number(String(proposed.text).match(/task #(\d+)/)?.[1]);
    expect(second).toBeGreaterThan(0); expect(second).not.toBe(f.taskId);
    const before = f.daemon.bus.queueIds(f.peer);
    expect(before.length).toBeGreaterThan(0);
    expect(await f.tools.request({ t: "inbox" })).toMatchObject({ ok: false, error: "inbox delivery belongs to another task session" });
    expect(f.daemon.bus.queueIds(f.peer)).toEqual(before);
  } finally { await f.close(); }
}, 20_000);

test("#525 a current task child records deliverables from its verified worktree through completion", async () => {
  const f = await fixture(true);
  try {
    expect(existsSync(join(f.root, "source.ts"))).toBe(false);
    expect(await f.tools.request({ t: "task", op: "hub_task_done", args: { id: f.taskId, summary: "public fixture delivery", deliverables: [{ path: "source.ts", format: "ts" }] } })).toMatchObject({ ok: true });
    const result = await f.console_.request({ t: "task", op: "task_show", args: { id: f.taskId } });
    expect(result).toMatchObject({ ok: true });
    const task = JSON.parse(String(result.text));
    const sha256 = createHash("sha256").update("fixture source\n").digest("hex");
    expect(task.history.find((row: { event: string }) => row.event === "done").deliverables).toMatchObject([{ path: "source.ts", format: "ts", sha256 }]);
    expect(task.deliverables.files).toMatchObject([{ path: "source.ts", state: "unchanged", sha256 }]);
  } finally { await f.close(); }
}, 20_000);


test("#525 cancelling the bound task revokes a waiting permission even when the person answers allow", async () => {
  const f = await fixture(true);
  try {
    const waiting = new Promise<any>(resolve => { f.console_.onPush = push => { if (push.t === "permission") resolve(push); }; });
    f.console_.send({ t: "tail" });
    // This tests final-answer authority, not expiry or the heartbeat's earlier withdrawal.
    // Native WebSocket I/O stays live while the existing clock/timer ports are held.
    jest.useFakeTimers({ now: Date.now() });
    const heldAt = Date.now();
    const answer = f.tools.request({ t: "permission_request", tool: "Write", input: { file_path: join(f.tree, "source.ts"), content: "cancelled work" } });
    const request = await waiting;
    expect(request.t).toBe("permission"); expect(request.peer).toBe(f.peer);
    expect(jest.getTimerCount()).toBeGreaterThanOrEqual(2);
    expect(await f.console_.request({ t: "task", op: "hub_task_cancel", args: { id: f.taskId, reason: "fixture cancellation" } })).toMatchObject({ ok: true });
    expect(Date.now()).toBe(heldAt);
    expect(await f.console_.request({ t: "permit", id: request.id, option: "allow" })).toMatchObject({ ok: true });
    const result = await answer;
    expect(result.ok === false || result.behavior === "deny").toBe(true);
  } finally { jest.useRealTimers(); await f.close(); }
  expect(jest.isFakeTimers()).toBe(false);
}, 20_000);

test("#525 an approval answer revalidates a worktree changed while its heartbeat was waiting", async () => {
  const f = await fixture(), pushes: any[] = [];
  try {
    f.console_.onPush = push => { pushes.push(push); }; f.console_.send({ t: "tail" });
    const answer = f.tools.request({ t: "permission_request", tool: "Write", input: {} });
    await until(() => pushes.some(row => row.t === "permission"), "approval visible before root change");
    expect(hubGitSync(["-C", f.tree, "checkout", "--detach", "HEAD"], { encoding: "utf8" }).status).toBe(0);
    const request = pushes.find(row => row.t === "permission");
    expect(await f.console_.request({ t: "permit", id: request.id, option: "allow" })).toMatchObject({ ok: true });
    const result = await answer;
    expect(result.ok === false || result.behavior === "deny").toBe(true);
  } finally { await f.close(); }
}, 20_000);

test("#844 a declared model reaches the native argv and the status row", async () => {
  const f = await fixture(false, "claude-sonnet-5-5");
  try {
    expect(f.call.args[f.call.args.indexOf("--model") + 1]).toBe("claude-sonnet-5-5");
    expect((await f.console_.request({ t: "status" })).status.peers[f.peer].modelSource).toBe("claude-sonnet-5-5");
  } finally { await f.close(); }
}, 20_000);

test("#844 without a declared model the native argv and the status row carry none", async () => {
  const f = await fixture();
  try {
    expect(f.call.args).not.toContain("--model");
    expect((await f.console_.request({ t: "status" })).status.peers[f.peer].modelSource).toBeUndefined();
  } finally { await f.close(); }
}, 20_000);

test("owned held inbox remains bound to the current task and rejects authority drift after storage read (#1328)", async () => {
  const f = await fixture(true);
  try {
    const journal = (f.daemon.bus as unknown as { journal: import("../src/hub/delivery-journal.ts").DeliveryJournal }).journal;
    const env = newEnvelope("user", "OWNED_HELD_BODY_CANARY", { to: [f.peer], refs: { task: String(f.taskId) } });
    journal.createDelivery({ id: "owned-held", peer: f.peer, state: "needs_review", createdAt: env.ts, originals: [env], out: [env] });
    const before = journal.snapshot();
    const own = await f.tools.request({ t: "inbox" });
    expect(own.heldRead.rows[0].messages[0].body).toBe(env.body);
    expect(journal.snapshot()).toEqual(before);
    journal.createDelivery({ id: "old-task-held", peer: f.peer, state: "needs_review", createdAt: env.ts, originals: [{ ...env, id: "old-task-env", body: "OLD_TASK_BODY_CANARY", refs: { task: String(f.taskId! + 1) } }], out: [env] });
    const foreign = await f.tools.request({ t: "inbox" });
    expect(foreign.heldRead.unavailable).toBe(true);
    expect(JSON.stringify(foreign)).not.toContain("OLD_TASK_BODY_CANARY");
    journal.transition("old-task-held", "discarded", "fixture cleanup");
    const original = f.daemon.bus.heldInbox.bind(f.daemon.bus);
    f.daemon.bus.heldInbox = peer => {
      const result = original(peer);
      // Withdraw the current owned-launch proof during the host read.
      const owner = f.daemon.bus.peers.get(peer)!;
      const ownedTools = owner.ownedTools?.bind(owner);
      owner.ownedTools = () => undefined;
      expect(ownedTools).toBeDefined();
      return result;
    };
    const stale = await f.tools.request({ t: "inbox" });
    expect(stale.ok).toBe(false); // The existing response authority fence may refuse the whole reply.
    expect(JSON.stringify(stale)).not.toContain(env.body);
  } finally { await f.close(); }
});
