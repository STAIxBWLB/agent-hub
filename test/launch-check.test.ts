import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildLaunch, claudeObservationHooks, runClaudeLaunch, sessionSettings } from "../src/cli/launch.ts";
import { PROTOCOL, stateDirFor } from "../src/hub/control-client.ts";
import { realPath } from "../src/hub/project.ts";
import { runClaudeEntry } from "../src/adapters/definitions/native-cli-entry-claude.ts";
import { previewClaude } from "../src/adapters/definitions/native-cli-preview-claude.ts";
import { START_HOOK_TIMEOUT_S, START_HOOK_TOTAL_MS, claudeArgvNextStep, printLaunchCheck, readLaunchCheck, startHookNotice, startHookShows, type StartHookReading } from "../src/cli/launch-check.ts";
import { classifyClaudeParentCommand } from "../src/adapters/claude-channel-evidence.ts";
import { expectedHubLink } from "../src/hub/hub-check.ts";
import { definitionOf } from "../src/adapters/registry.ts";
import { buildHubCheck, type HubCheck } from "../src/hub/hub-check.ts";
import { DEFAULT_CONFIG, startDaemon } from "../src/hub/daemon.ts";
import { ControlClient } from "../src/hub/control-client.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
/**
 * One deadline for a whole test (tests.md: no test above the gate's 20 s). Every child a test starts is killed at it, the wait for its exit and
 * output is bounded 2 s further, and a child that did not finish makes the test fail with that message: partial output is never judged.
 * 14 s + 2 s + server and daemon stops stay under the 20 s every process test sets.
 */
const TEST_MS = 20_000;
let deadlineAt = 0;
beforeEach(() => { deadlineAt = Date.now() + 14_000; });
async function runBounded(argv: string[], options: Parameters<typeof Bun.spawn>[1]): Promise<{ stdout: string; stderr: string; code: number | null }> {
  const child = Bun.spawn(argv, { ...options, stdout: "pipe", stderr: "pipe" } as never) as unknown as { stdout: ReadableStream; stderr: ReadableStream; exited: Promise<number>; kill: (signal: string) => void };
  let late = false;
  const kill = setTimeout(() => { late = true; child.kill("SIGKILL"); }, Math.max(0, deadlineAt - Date.now()));
  let stop: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<"late">(resolve => { stop = setTimeout(() => resolve("late"), Math.max(0, deadlineAt - Date.now()) + 2000); });
  try {
    const done = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    const result = await Promise.race([done, bound]);
    if (result === "late" || late) { child.kill("SIGKILL"); throw new Error("a child did not finish before the test deadline; its output is partial and is not judged"); }
    return { stdout: result[0], stderr: result[1], code: result[2] };
  } finally { clearTimeout(kill); if (stop) clearTimeout(stop); }
}
const scratch = () => { const dir = mkdtempSync(join(tmpdir(), "ahub-launch-check-")); dirs.push(dir); return dir; };
const check = (peers: Parameters<typeof buildHubCheck>[0]["peers"]): HubCheck => buildHubCheck({ version: "9.9.9", controlPort: 1, peers });
/** #1798: the check prints only when stderr is a terminal. Bun's test runner pipes stderr, so a test that wants the terminal case says so. */
function withStderrTty<T>(tty: boolean | undefined, run: () => T): T {
  const had = Object.getOwnPropertyDescriptor(process.stderr, "isTTY");
  Object.defineProperty(process.stderr, "isTTY", { value: tty, configurable: true, writable: true });
  try { return run(); } finally { if (had) Object.defineProperty(process.stderr, "isTTY", had); else delete (process.stderr as { isTTY?: boolean }).isTTY; }
}
/** A child that must see a terminal on stderr gets this preload (its stderr stays a pipe, so the test can read it). */
function ttyPreload(dir: string, streams: Array<"stderr" | "stdin" | "stdout"> = ["stderr"]): string {
  const file = join(dir, "stderr-tty.preload.ts");
  // Qwen's own gate also wants stdin and stdout to be terminals before it reaches the check. The check itself reads stderr alone.
  writeFileSync(file, `for (const stream of [${streams.map(name => `process.${name}`).join(", ")}]) Object.defineProperty(stream, "isTTY", { value: true, configurable: true });\n`);
  return file;
}
const okPush = { id: "claude", expected: "push" as const, attached: true, queued: 0 };

// ---- settings: opt-in, exact, never for the headless implementer -------------------------------------------------------------------------------
const FACTS = (dir: string, config: Parameters<typeof claudeObservationHooks>[0]) => claudeObservationHooks(config, { script: "/fixture/facts-hook.ts", stateDir: dir });

const checkEntry = (dir: string) => ({ matcher: "startup|resume", hooks: [{ type: "command", command: `AGENTHUB_STATE_DIR='${dir}' AGENTHUB_HOOK_PURPOSE='start-check' bun '/fixture/facts-hook.ts'`, timeout: START_HOOK_TIMEOUT_S }] });
const settingsFile = (launch: { args: string[] }) => JSON.parse(readFileSync(launch.args[launch.args.indexOf("--settings") + 1]!, "utf8"));

test("without the opt-in, session settings are exactly what they were", () => {
  const dir = scratch();
  const off = FACTS(dir, { coordination: "advisory" });
  expect(Object.keys(JSON.parse(sessionSettings(undefined, off)).hooks)).toEqual(["PreToolUse"]);
  expect(off.startCheck).toBeUndefined();
  const on = FACTS(dir, { coordination: "turn-free" });
  expect(Object.keys(JSON.parse(sessionSettings(undefined, on)).hooks).sort()).toEqual(["PostToolUse", "PreToolUse", "SessionStart", "Stop", "UserPromptSubmit"]);
});

test("opted in with observeNative off, the only new key is SessionStart and it holds only the check", () => {
  const dir = scratch();
  const facts = { ...FACTS(dir, { coordination: "advisory" }), startCheck: true };
  const hooks = JSON.parse(sessionSettings(undefined, facts)).hooks;
  expect(Object.keys(hooks).sort()).toEqual(["PreToolUse", "SessionStart"]);
  expect(hooks.SessionStart).toEqual([checkEntry(dir)]);
  expect(hooks.PreToolUse).toEqual(JSON.parse(sessionSettings(undefined, FACTS(dir, { coordination: "advisory" }))).hooks.PreToolUse);
  expect(START_HOOK_TOTAL_MS).toBeLessThan(START_HOOK_TIMEOUT_S * 1000 - 1000); // clearly below the entry's own timeout, process start included
});

test("opted in with observeNative on, the observation entry is unchanged and the check is one separate entry", () => {
  const dir = scratch();
  const base = FACTS(dir, { coordination: "turn-free" });
  const facts = { ...base, startCheck: true };
  const hooks = JSON.parse(sessionSettings(undefined, facts)).hooks, plain = JSON.parse(sessionSettings(undefined, base)).hooks;
  expect(hooks.SessionStart).toEqual([...plain.SessionStart, checkEntry(dir)]);
  expect(hooks.SessionStart.filter((entry: { hooks: { command: string }[] }) => entry.hooks.some(hook => hook.command.includes("AGENTHUB_HOOK_PURPOSE='start-check'")))).toHaveLength(1);
  for (const event of ["PreToolUse", "PostToolUse", "Stop", "UserPromptSubmit"]) expect(hooks[event]).toEqual(plain[event]);
});

test("every settings path carries the check once and keeps the person's own hooks", () => {
  const dir = scratch();
  const own = { SessionStart: [{ matcher: "*", hooks: [{ type: "command", command: "echo mine" }] }] };
  const inline = JSON.stringify({ model: "x", hooks: own });
  const file = join(dir, "own-settings.json"); writeFileSync(file, inline);
  for (const unattended of [false, true]) for (const config of [{ coordination: "advisory" }, { coordination: "turn-free" }]) {
    const facts = { ...FACTS(dir, config), startCheck: true };
    const plainLaunch = buildLaunch("claude", [], { unattended, facts, statusLine: { script: "/fixture/tee.ts", stateDir: dir } });
    const defaults = settingsFile(plainLaunch);
    expect(JSON.stringify(defaults)).toContain("AGENTHUB_HOOK_PURPOSE='start-check'");
    expect(JSON.stringify(defaults).split("AGENTHUB_HOOK_PURPOSE='start-check'").length - 1).toBe(1);
    for (const args of [["--settings", inline], [`--settings=${file}`]]) {
      const merged = settingsFile(buildLaunch("claude", args, { unattended, facts, statusLine: { script: "/fixture/tee.ts", stateDir: dir } }));
      expect(merged.model).toBe("x");
      expect(merged.hooks.SessionStart[0]).toEqual(own.SessionStart[0]); // the person's own hook stays first
      expect(JSON.stringify(merged).split("AGENTHUB_HOOK_PURPOSE='start-check'").length - 1).toBe(1);
      expect(merged.hooks.PreToolUse).toBeDefined();
    }
    expect(statSync(plainLaunch.args[plainLaunch.args.indexOf("--settings") + 1]!).mode & 0o777).toBe(0o600);
  }
});

test("the headless implementer's settings never contain the check entry", () => {
  const dir = scratch();
  const settings = sessionSettings(undefined, { script: "/fixture/facts-hook.ts", stateDir: dir, purpose: "permission" });
  expect(settings).not.toContain("AGENTHUB_HOOK_PURPOSE='start-check'");
  expect(settings).not.toContain("SessionStart");
});

// ---- hook payloads and bounds ------------------------------------------------------------------------------------------------------------------
const reading = (check: HubCheck, thisLaunch?: boolean): StartHookReading => ({ hubCheck: check, ...(thisLaunch === undefined ? {} : { thisLaunch }) });
const never = () => new Promise<never>(() => {});

test("claude: OK only when this launch is verified and the row is OK in the same reading", async () => {
  const ok = await startHookNotice("claude", async () => reading(check([okPush]), true), 300);
  expect(ok.ok).toBe(true);
  expect(ok.line).toContain("✓");
  const missing = await startHookNotice("claude", async () => reading(check([okPush])), 300);
  expect([missing.ok, missing.line.includes("✓"), missing.line.includes("could not be verified")]).toEqual([false, false, true]);
  const degraded = await startHookNotice("claude", async () => reading(check([{ ...okPush, pullOnly: true, evidence: "launch-unverified", nextStep: "ahub claude" }]), true), 300);
  expect(degraded.ok).toBe(false);
  expect(degraded.line).toContain("next: ahub claude");
});

test("claude: a different launch ends pending within the limit, never OK, and a late attach is then verified", async () => {
  const started = Date.now();
  const stale = await startHookNotice("claude", async () => reading(check([okPush]), false), 600);
  expect(stale.ok).toBe(false);
  expect(stale.line).toContain("pending");
  expect(Date.now() - started).toBeLessThan(1500);
  let calls = 0;
  const late = await startHookNotice("claude", async () => reading(check([okPush]), ++calls > 2), 2000);
  expect(late.ok).toBe(true);
  expect(calls).toBeGreaterThan(2);
});

test("a hub that accepts and never replies costs at most the total bound, and the launch print and the hook still complete", async () => {
  const hung = Date.now();
  expect(await readLaunchCheck(never as never, 400)).toBeUndefined();
  expect(Date.now() - hung).toBeLessThan(1500);
  const hook = Date.now();
  const notice = await startHookNotice("claude", never as never, 500);
  expect(notice.ok).toBe(false);
  expect(notice.line).toContain("⚠");
  expect(Date.now() - hook).toBeLessThan(1500);
});

function recordingHub(dir: string, status: unknown) {
  const requests: string[] = [];
  const server = Bun.serve<{}>({ hostname: "127.0.0.1", port: 0, fetch(req, s) { return s.upgrade(req, { data: {} }) ? undefined : new Response("no"); },
    websocket: { message(ws, data) {
      const msg = JSON.parse(String(data));
      requests.push(msg.t);
      if (msg.t === "hello") ws.send(JSON.stringify({ rid: msg.rid, t: "welcome", ok: true, projectId: "p1", instanceId: "i1", cwd: dir, protocol: PROTOCOL, features: [] }));
      else if (msg.t === "status" && status !== "silent") ws.send(JSON.stringify({ rid: msg.rid, ok: true, status }));
      else if (msg.t !== "status") ws.send(JSON.stringify({ rid: msg.rid, ok: true }));
    } } });
  writeFileSync(join(dir, "control-token"), "fixture-token\n");
  writeFileSync(join(dir, "status.json"), JSON.stringify({ controlPort: server.port, protocol: PROTOCOL, projectId: "p1", instanceId: "i1", cwd: dir }));
  return { requests, stop: () => server.stop(true) };
}
const FACTS_HOOK = join(import.meta.dir, "../src/cli/facts-hook.ts");
async function runHook(dir: string, input: string, purpose: string | undefined) {
  const env: Record<string, string> = { PATH: process.env.PATH ?? "", HOME: dir, AGENTHUB_HOME: join(dir, "hub-home"), AGENTHUB_STATE_DIR: dir, AGENTHUB_PEER_ID: "claude", AGENTHUB_LAUNCH_ID: "launch-1" };
  if (purpose !== undefined) env.AGENTHUB_HOOK_PURPOSE = purpose;
  const run = await runBounded([process.execPath, FACTS_HOOK], { env, stdin: new Blob([input]) });
  return { out: run.stdout, code: run.code };
}

test("the real facts-hook with the start-check purpose prints one document for startup and resume, nothing for clear and compact, and sends no facts", async () => {
  expect([startHookShows("startup"), startHookShows("resume"), startHookShows("clear"), startHookShows("compact"), startHookShows(undefined)]).toEqual([true, true, false, false, false]);
  const dir = scratch();
  const hub = recordingHub(dir, { hubCheck: check([okPush]), thisLaunch: true });
  try {
    for (const source of ["clear", "compact"]) expect(await runHook(dir, JSON.stringify({ source }), "start-check")).toEqual({ out: "", code: 0 });
    expect(await runHook(dir, "not json", "start-check")).toEqual({ out: "", code: 0 });
    for (const source of ["startup", "resume"]) {
      const shown = await runHook(dir, JSON.stringify({ source }), "start-check");
      expect(shown.code).toBe(0);
      expect(shown.out.trim().split("\n")).toHaveLength(1);
      const document = JSON.parse(shown.out);
      expect(document.hookSpecificOutput.hookEventName).toBe("SessionStart");
      expect(document.systemMessage).toContain("✓ claude: push");
    }
    expect(new Set(hub.requests)).toEqual(new Set(["hello", "status"]));
  } finally { hub.stop(); }
});

test("start-check with no hub: one warning document within the hook timeout", async () => {
  const none = scratch();
  const started = Date.now();
  const missing = await runHook(none, JSON.stringify({ source: "startup" }), "start-check");
  expect(missing.code).toBe(0);
  expect(Date.now() - started).toBeLessThan(START_HOOK_TIMEOUT_S * 1000 - 500);
  expect(JSON.parse(missing.out).systemMessage).toContain("⚠");
  expect(JSON.parse(missing.out).hookSpecificOutput.additionalContext).toContain("next: ahub status");
}, TEST_MS);

test("start-check with a hub that never replies: one warning document within the hook timeout", async () => {
  const silentDir = scratch();
  const silent = recordingHub(silentDir, "silent");
  try {
    const t = Date.now();
    const shown = await runHook(silentDir, JSON.stringify({ source: "startup" }), "start-check");
    expect(Date.now() - t).toBeLessThan(START_HOOK_TIMEOUT_S * 1000 - 500);
    expect(shown.code).toBe(0);
    expect(JSON.parse(shown.out).systemMessage).toContain("⚠");
    expect(JSON.parse(shown.out).systemMessage).not.toContain("✓");
  } finally { silent.stop(); }
}, TEST_MS);

test("an unknown hook purpose never selects the check", async () => {
  const other = scratch();
  const hub = recordingHub(other, { hubCheck: check([okPush]) });
  try {
    for (const purpose of [undefined, "", "start-check ", "START-CHECK", "facts", "idle", "permission"]) {
      const result = await runHook(other, JSON.stringify({ source: "startup", hook_event_name: "SessionStart" }), purpose);
      expect(result.code).toBe(0);
      expect(result.out).not.toContain("Hub check");
    }
  } finally { hub.stop(); }
}, TEST_MS);

test("start-check lines are cleaned: an escape sequence, a carriage return and a line break from the daemon add no code and no extra line", async () => {
  const dir = scratch();
  const dirty = check([{ id: "claude", expected: "push", attached: true, queued: 0, nextStep: "ahub claude\r\nforged: line\x1b[31m" }]);
  const row = dirty.peers[0]!;
  row.ok = false; row.observed = "detached"; row.cause = "cause\x1b]0;title\x07\rmore\nlines";
  const hub = recordingHub(dir, { hubCheck: dirty, thisLaunch: true });
  try {
    const shown = await runHook(dir, JSON.stringify({ source: "startup" }), "start-check");
    const document = JSON.parse(shown.out);
    for (const text of [document.systemMessage, ...document.hookSpecificOutput.additionalContext.split("\n")]) {
      expect(text).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
      expect(text).not.toContain("\n");
    }
    expect(document.systemMessage).not.toContain("\r");
    expect(document.hookSpecificOutput.additionalContext.split("\n")).toHaveLength(1);
  } finally { hub.stop(); }
});

// ---- the Claude argv next step depends on the cause --------------------------------------------------------------------------------------------
const CHANNEL = "--dangerously-load-development-channels server:agent-hub";
/** The rejected position comes from the real classifier on the real flattened command, never from a made-up number. */
function classified(command: string): { position: number | undefined; advice: string } {
  let position: number | undefined;
  expect(classifyClaudeParentCommand(command, at => { position = at; })).toBe("launch-unverified");
  return { position, advice: claudeArgvNextStep(command, position) };
}
const WORKAROUND = "--session-id";
test("the failing-argv advice names the rejected token's cause and prints only a fixed name", () => {
  const cases: Array<{ command: string; position: number | undefined; says: string[]; never: string[]; session: boolean }> = [
    { command: `claude ${CHANNEL} -p`, position: 3, says: ["-p runs Claude without its channel"], never: [], session: false },
    { command: `claude ${CHANNEL} -pSECRET`, position: 3, says: ["-p runs Claude without its channel"], never: ["SECRET"], session: false },
    { command: `claude ${CHANNEL} --print=SECRET`, position: 3, says: ["--print runs Claude"], never: ["SECRET"], session: false },
    { command: `claude ${CHANNEL} --output-format=SECRET`, position: 3, says: ["--output-format runs Claude"], never: ["SECRET"], session: false },
    { command: `claude ${CHANNEL} --output-format json`, position: 3, says: ["--output-format runs Claude"], never: [], session: false },
    { command: `claude ${CHANNEL} --background`, position: 3, says: ["--background runs Claude"], never: [], session: false },
    { command: `claude ${CHANNEL} ${CHANNEL}`, position: 3, says: ["--dangerously-load-development-channels runs Claude"], never: [], session: false },
    { command: `claude ${CHANNEL} --dangerously-load-development-channels=SECRET`, position: 3, says: ["--dangerously-load-development-channels runs Claude"], never: ["SECRET"], session: false },
    { command: `claude ${CHANNEL} fix the daemon now`, position: 5, says: ["daemon runs Claude", "without the prompt and type it in the session"], never: ["fix", "now"], session: false },
    { command: `claude ${CHANNEL} write -p to a file`, position: 4, says: ["-p runs Claude", "without the prompt and type it in the session"], never: ["write", "file"], session: false },
    { command: `claude --session-id abc ${CHANNEL} -- -p`, position: 1, says: [WORKAROUND, "#1798"], never: ["-p runs"], session: true },
    { command: `claude ${CHANNEL} ${CHANNEL} -- -p`, position: 3, says: ["--dangerously-load-development-channels runs Claude"], never: ["-p runs"], session: false },
    { command: `claude other-flag ${CHANNEL}`, position: 1, says: [WORKAROUND, "#1798"], never: [], session: true },
    { command: `claude ${CHANNEL} PROMPTWORD\nSECRET`, position: undefined, says: ["Shorten the arguments"], never: ["PROMPTWORD", "SECRET"], session: false },
    { command: `claude ${CHANNEL} ${"x".repeat(4100)}`, position: undefined, says: ["Shorten the arguments"], never: ["xxxx"], session: false },
  ];
  for (const item of cases) {
    const { position, advice } = classified(item.command);
    expect(position).toBe(item.position);
    for (const text of item.says) expect(advice).toContain(text);
    for (const text of item.never) expect(advice).not.toContain(text);
    expect(advice.includes(WORKAROUND)).toBe(item.session);
  }
  // A token that matches no fixed name is never printed.
  expect(claudeArgvNextStep(`claude ${CHANNEL} unknownSECRET`, 3)).not.toContain("SECRET");
  expect(claudeArgvNextStep(`claude ${CHANNEL} unknownSECRET`, 3)).not.toContain(WORKAROUND);
  expect(claudeArgvNextStep("claude", undefined)).toContain("Shorten the arguments");
});

test("the real ahub claude with --print=SECRET names the cause and never prints SECRET", async () => {
  const run = await launchClaude(["--print=SECRET"], "ok");
  expect(run.stderr).toContain("Hub check failed for Claude channel (launch-unverified at argv[");
  expect(run.stderr).toContain("--print runs Claude without its channel");
  expect(run.stderr).not.toContain(WORKAROUND);
  expect(run.stderr).not.toContain("SECRET"); // the fake claude prints only FAKE-STARTED; the capture file is not output
  expect(run.stdout).not.toContain("SECRET");
}, TEST_MS);

// ---- the real CLI, a fixture hub and a harmless fake `claude` ------------------------------------------------------------------------------------
// The older entry tests replace runClaudeLaunch, so only these prove the check is printed. Each fails if the entry's `beforeSpawn` or the main.ts `connectOnce` wiring is removed.
type HubMode = "ok" | "never-welcome" | "never-status";
function fixtureHub(dir: string, mode: HubMode) {
  const statusRequests: unknown[] = [];
  let connections = 0;
  const server = Bun.serve<{}>({ hostname: "127.0.0.1", port: 0, fetch(req, s) { connections++; return s.upgrade(req, { data: {} }) ? undefined : new Response("no"); },
    websocket: { message(ws, data) {
      const msg = JSON.parse(String(data));
      if (msg.t === "hello") { if (mode !== "never-welcome") ws.send(JSON.stringify({ rid: msg.rid, t: "welcome", ok: true, projectId: "p1", instanceId: "i1", cwd: dir, protocol: PROTOCOL, features: [] })); return; }
      if (msg.t === "status") { statusRequests.push(msg); if (mode === "ok") ws.send(JSON.stringify({ rid: msg.rid, ok: true, status: { hubCheck: check([{ id: "claude", expected: "push", attached: false, queued: 0 }]) } })); return; }
      ws.send(JSON.stringify({ rid: msg.rid, ok: true }));
    } } });
  const stateDir = stateDirFor(dir);
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, "control-token"), "fixture-token\n");
  writeFileSync(join(stateDir, "status.json"), JSON.stringify({ controlPort: server.port, protocol: PROTOCOL, projectId: "p1", instanceId: "i1", cwd: dir }));
  return { statusRequests, connections: () => connections, stop: () => server.stop(true) };
}
async function launchClaude(args: string[], mode: HubMode | "none", config?: object, preview = false, tty = true) {
  const dir = realPath(scratch());
  mkdirSync(join(dir, ".agenthub"), { recursive: true });
  if (config) writeFileSync(join(dir, ".agenthub/config.json"), JSON.stringify(config));
  const hub = mode === "none" ? undefined : fixtureHub(dir, mode);
  const bin = join(dir, "bin"), capture = join(dir, "capture.json");
  mkdirSync(bin);
  writeFileSync(join(bin, "claude"), `#!${process.execPath}\nimport { readFileSync, writeFileSync } from "node:fs";\nconst given = process.argv.slice(2); const at = given.indexOf("--settings"); let settings; try { settings = at >= 0 ? JSON.parse(readFileSync(given[at + 1], "utf8")) : undefined; } catch {}\nwriteFileSync(${JSON.stringify(capture)}, JSON.stringify({ settings, args: given, env: Object.keys(process.env).filter(name => name.startsWith("AGENTHUB_")).sort(), at: Date.now() }));\nconsole.error("FAKE-STARTED"); console.log("FAKE-OUT"); process.exit(7);\n`);
  chmodSync(join(bin, "claude"), 0o755);
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined && !key.startsWith("AGENTHUB_") && !key.startsWith("ORCA_") && !["CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID"].includes(key)) env[key] = value;
  Object.assign(env, { PATH: `${bin}:${process.env.PATH}`, HOME: join(dir, "home"), AGENTHUB_HOME: join(dir, "hub-home"), AMEM_HOME: join(dir, "amem"), CLAUDE_CONFIG_DIR: join(dir, "claude-config"), CODEX_HOME: join(dir, "codex") });
  const started = Date.now();
  let stdout: string, stderr: string, code: number | null;
  try { ({ stdout, stderr, code } = await runBounded([process.execPath, ...(tty ? ["--preload", ttyPreload(dir)] : []), join(import.meta.dir, "../src/cli/main.ts"), "--project", dir, "claude", ...(preview ? ["--print-command"] : []), ...args], { cwd: dir, env, stdin: "ignore" })); }
  finally { hub?.stop(); }
  const took = Date.now() - started;
  const seen = existsSync(capture) ? JSON.parse(readFileSync(capture, "utf8")) as { args: string[]; env: string[]; at: number; settings?: { hooks?: Record<string, unknown> } } : undefined;
  const statusRequests = hub?.statusRequests.length ?? 0;
  const connections = hub?.connections() ?? 0;
  return { stdout, stderr, code, took, seen, statusRequests, connections, dir };
}
/** The settings file and the generated session id differ on every launch; everything else must match. */
const stable = (args: string[] | undefined) => args?.map((arg, i, all) => /claude-settings-.*\.json$/.test(arg) ? "<settings>" : all[i - 1] === "--session-id" ? "<id>" : arg);
const CHECK_HEADER = "Hub check (agent-hub 9.9.9, control port 1)";

test("the real ahub claude prints the check on stderr, before the agent starts, and leaves stdout alone", async () => {
  const run = await launchClaude([], "ok");
  expect(run.code).toBe(7);
  expect(run.stdout).toBe("FAKE-OUT\n");
  expect(run.stderr.split(CHECK_HEADER).length).toBe(2); // the version header, exactly once
  expect(run.stderr).toContain(`${CHECK_HEADER}\n  claude: starting, expected link push, 0 queued; check again after it starts: ahub status\n`); // the fixture row is offline: no earlier-state line
  expect(run.stderr).not.toContain("✓");
  expect(run.stderr.indexOf(CHECK_HEADER)).toBeLessThan(run.stderr.indexOf("FAKE-STARTED"));
  expect(run.statusRequests).toBe(1);
  const bare = await launchClaude([], "never-status"); // same control path, no readable check: only the printing differs
  expect(stable(run.seen?.args)).toEqual(stable(bare.seen?.args));
  expect(run.seen?.env).toEqual(bare.seen?.env);
  expect(bare.code).toBe(7);
}, TEST_MS);

test("a displaced channel flag prints one argv warning, then the check, then the agent starts with the same arguments", async () => {
  const run = await launchClaude(["-p", "hello"], "ok");
  const failed = run.stderr.indexOf("Hub check failed for Claude channel");
  expect(failed).toBeGreaterThanOrEqual(0);
  expect(run.stderr.split("Hub check failed for Claude channel").length).toBe(2);
  expect(failed).toBeLessThan(run.stderr.indexOf(CHECK_HEADER));
  expect(run.stderr.indexOf(CHECK_HEADER)).toBeLessThan(run.stderr.indexOf("FAKE-STARTED"));
  const bare = await launchClaude(["-p", "hello"], "never-status");
  expect(stable(run.seen?.args)).toEqual(stable(bare.seen?.args));
  expect(run.code).toBe(bare.code);
}, TEST_MS);

for (const mode of ["none", "never-welcome", "never-status"] as const) {
  test(`hub state ${mode}: one warning, and the agent still starts within the bound`, async () => {
    const run = await launchClaude([], mode);
    expect(run.seen).toBeDefined();
    expect(run.code).toBe(7);
    expect(run.stderr).toContain("Hub check: ⚠ the hub check could not be read from the hub; next: ahub status");
    expect(run.stderr).not.toContain("✓");
    expect(run.stderr.indexOf("could not be read")).toBeLessThan(run.stderr.indexOf("FAKE-STARTED"));
    expect(run.took).toBeLessThan(15_000); // 3 s check plus a slow machine's start-up; the 15 s retry loop of a normal launch connect is not used
    expect(run.stderr).not.toContain("hub busy");
  }, TEST_MS);
}

test("a connection that opens after the deadline is closed at once and no status request is sent", async () => {
  let closed = 0, requests = 0;
  const started = Date.now();
  const result = await readLaunchCheck(() => new Promise(resolve => setTimeout(() => resolve({ request: async () => { requests++; return undefined; }, close: () => { closed++; } }), 400)), 150);
  expect(result).toBeUndefined();
  expect(Date.now() - started).toBeLessThan(1500);
  await Bun.sleep(600);
  expect(requests).toBe(0);
  expect(closed).toBe(1);
});

test("an open client is closed at the deadline and the request is given only the time that is left", async () => {
  let closed = 0, seen: number | undefined;
  const result = await readLaunchCheck(async () => ({ request: (_msg, timeoutMs) => { seen = timeoutMs; return never(); }, close: () => { closed++; } }), 200);
  expect(result).toBeUndefined();
  expect(seen).toBeLessThanOrEqual(200);
  expect(closed).toBe(1);
});

test("a callback that throws prints the unavailable warning and Claude still starts; without a callback there is no added wait", async () => {
  const dir = scratch();
  const script = join(dir, "fake");
  writeFileSync(script, `#!${process.execPath}\nconsole.log("RAN");\n`);
  chmodSync(script, 0o755);
  const launch = { cmd: script, args: [] } as unknown as Parameters<typeof runClaudeLaunch>[0];
  const warned = spyOn(console, "error").mockImplementation(() => {});
  try {
    const result = await runClaudeLaunch(launch, { cwd: dir, env: { PATH: process.env.PATH ?? "" }, stateDir: dir, beforeSpawn: () => { throw new Error("boom"); } });
    expect(result.status).toBe(0);
    expect(warned.mock.calls.flat().join("\n")).toContain("the Hub check could not run before the launch");
    warned.mockClear();
    expect((await runClaudeLaunch(launch, { cwd: dir, env: { PATH: process.env.PATH ?? "" }, stateDir: dir })).status).toBe(0);
    expect(warned).not.toHaveBeenCalled();
  } finally { warned.mockRestore(); }
});

// ---- the pre-launch lines: neutral, never a mark, never the command that is already running --------------------------------------------------------
const PUSH_DEFINITION = { transport: "channel", attach: undefined } as never;
const PULL_DEFINITION = { transport: "ws-pull", attach: undefined } as never;
function printed(snapshot: unknown, peer: string, definition: unknown = PUSH_DEFINITION, tty: boolean | "unset" = true): string[] {
  const out: string[] = [];
  const spy = spyOn(console, "error").mockImplementation((line?: unknown) => { out.push(String(line)); });
  try { withStderrTty(tty === "unset" ? undefined : tty, () => printLaunchCheck(snapshot as never, peer, definition as never, "tui")); } finally { spy.mockRestore(); }
  return out;
}
const rowFor = (id: string, expected: "push" | "pull", attached: boolean, queued: number, extra: Record<string, unknown> = {}) => ({ id, expected, attached, queued, ...extra });
const HEADER = "Hub check (agent-hub 9.9.9, control port 1)";

test("pre-launch: an offline row, with and without queued items, is one neutral line with the expected link and ahub status", () => {
  for (const queued of [0, 3]) {
    const lines = printed({ hubCheck: check([rowFor("claude", "push", false, queued, { nextStep: "ahub claude" })]) }, "claude");
    expect(lines).toEqual([HEADER, `  claude: starting, expected link push, ${queued} queued; check again after it starts: ahub status`]);
  }
});

test("pre-launch: no row says the queue is unknown and takes the expected link from the shared rule for the definition", () => {
  expect(printed({ hubCheck: check([]) }, "claude")).toEqual([HEADER, "  claude: starting, expected link push, queue unknown; check again after it starts: ahub status"]);
  expect(printed({ hubCheck: check([]) }, "agy", PULL_DEFINITION)).toEqual([HEADER, "  agy: starting, expected link pull, queue unknown; check again after it starts: ahub status"]);
});

test("pre-launch: an earlier session's state is labelled as the state before this launch and never shows its mark or its next step", () => {
  const cases: Array<[string, Record<string, unknown>, string]> = [
    ["attached and OK", { attached: true }, "state before this launch: push"],
    ["tools-only", { attached: true, pullOnly: true, evidence: "inherited-marker", nextStep: "ahub claude" }, "state before this launch: tools-only, tools-only link (evidence: inherited-marker); messages wait for hub_inbox"],
    ["pending", { attached: false, starting: true, nextStep: "ahub claude" }, "state before this launch: pending, started, not attached yet"],
  ];
  for (const [, extra, expected] of cases) {
    const lines = printed({ hubCheck: check([rowFor("claude", "push", false, 0, extra)]) }, "claude");
    expect(lines).toEqual([HEADER, "  claude: starting, expected link push, 0 queued; check again after it starts: ahub status", `  ${expected}`]);
    for (const line of lines) { expect(line).not.toContain("✓"); expect(line).not.toContain("⚠"); expect(line).not.toContain("ahub claude"); }
  }
  const refused = check([rowFor("claude", "push", false, 2)]);
  refused.peers[0]!.observed = "refused"; refused.peers[0]!.ok = false; refused.peers[0]!.cause = "the start was refused"; refused.peers[0]!.nextStep = "ahub claude";
  const lines = printed({ hubCheck: refused }, "claude");
  expect(lines[2]).toBe("  state before this launch: refused, the start was refused");
  expect(lines.join("\n")).not.toContain("⚠");
});

test("pre-launch: a push peer, a pull peer and a named instance each get their own row and expected link", () => {
  const snapshot = { hubCheck: check([rowFor("claude", "push", false, 1), rowFor("agy", "pull", false, 0), rowFor("claude-2", "push", false, 4)]) };
  expect(printed(snapshot, "claude")[1]).toContain("claude: starting, expected link push, 1 queued");
  expect(printed(snapshot, "agy", PULL_DEFINITION)[1]).toContain("agy: starting, expected link pull, 0 queued");
  expect(printed(snapshot, "claude-2")[1]).toContain("claude-2: starting, expected link push, 4 queued");
});

test("pre-launch: a real status snapshot, with its own peers map beside hubCheck, still prints the check and never the unavailable warning", () => {
  const snapshot = { peers: { claude: { state: "offline" } }, version: "9.9.9", hubCheck: check([rowFor("claude", "push", false, 1)]) };
  expect(printed(snapshot, "claude")).toEqual([HEADER, "  claude: starting, expected link push, 1 queued; check again after it starts: ahub status"]);
  expect(printed({ peers: { claude: {} } }, "claude")).toEqual(["Hub check: ⚠ the hub check could not be read from the hub; next: ahub status"]);
});

test("pre-launch: a failed read or a snapshot with no check is the only warning, with its next step", () => {
  for (const snapshot of [undefined, {}, { hubCheck: undefined }]) {
    expect(printed(snapshot, "claude")).toEqual(["Hub check: ⚠ the hub check could not be read from the hub; next: ahub status"]);
  }
});

test("pre-launch: an escape sequence, a carriage return and a line break from the daemon add no code and no extra line", () => {
  const dirty = check([rowFor("claude", "push", false, 0)]);
  dirty.peers[0]!.observed = "refused"; dirty.peers[0]!.cause = "bad\x1b[31m\r\nforged: line\x1b]0;t\x07";
  const lines = printed({ hubCheck: dirty }, "claude");
  expect(lines).toHaveLength(3);
  for (const line of lines) { expect(line).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/); expect(line).not.toContain("\n"); }
});

// A real wrapper that reuses its own status read, with an earlier session attached: one status request before start, the check before the start request, no mark.
test("the real ahub codex prints the neutral line from the one status it already reads, even while an earlier session is attached", async () => {
  const dir = realPath(scratch());
  mkdirSync(join(dir, ".agenthub"), { recursive: true });
  const requests: string[] = [];
  const server = Bun.serve<{}>({ hostname: "127.0.0.1", port: 0, fetch(req, s) { return s.upgrade(req, { data: {} }) ? undefined : new Response("no"); },
    websocket: { message(ws, data) {
      const msg = JSON.parse(String(data));
      requests.push(msg.t);
      if (msg.t === "hello") ws.send(JSON.stringify({ rid: msg.rid, t: "welcome", ok: true, projectId: "p1", instanceId: "i1", cwd: dir, protocol: PROTOCOL, features: [] }));
      else if (msg.t === "status") ws.send(JSON.stringify({ rid: msg.rid, ok: true, status: { hubCheck: check([rowFor("codex", "push", true, 2, { evidence: "reported" })]) } }));
      else ws.send(JSON.stringify({ rid: msg.rid, ok: false, error: "fixture stops the launch here" }));
    } } });
  const stateDir = stateDirFor(dir);
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, "control-token"), "fixture-token\n");
  writeFileSync(join(stateDir, "status.json"), JSON.stringify({ controlPort: server.port, protocol: PROTOCOL, projectId: "p1", instanceId: "i1", cwd: dir }));
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined && !key.startsWith("AGENTHUB_") && !key.startsWith("ORCA_") && !["CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID"].includes(key)) env[key] = value;
  Object.assign(env, { HOME: join(dir, "home"), AGENTHUB_HOME: join(dir, "hub-home"), AMEM_HOME: join(dir, "amem"), CLAUDE_CONFIG_DIR: join(dir, "claude-config"), CODEX_HOME: join(dir, "codex") });
  try {
    const { stdout, stderr } = await runBounded([process.execPath, "--preload", ttyPreload(dir), join(import.meta.dir, "../src/cli/main.ts"), "--project", dir, "codex"], { cwd: dir, env, stdin: "ignore" });
    expect(stdout).toBe("");
    expect(stderr).toContain("codex: starting, expected link push, 2 queued; check again after it starts: ahub status");
    expect(stderr).toContain("state before this launch: push");
    expect(stderr).not.toContain("✓");
    expect(requests.filter(type => type === "status")).toHaveLength(1);
    expect(requests.indexOf("status")).toBeLessThan(requests.indexOf("start"));
  } finally { server.stop(true); }
}, TEST_MS);

// ---- #1798 ruling: the check appears only when stderr is a terminal ------------------------------------------------------------------------------
test("claude with stderr piped: nothing from the check, and no connection at all", async () => {
  const quiet = await launchClaude([], "ok", undefined, false, false);
  expect(quiet.code).toBe(7);
  expect(quiet.stderr).not.toContain("Hub check");
  expect(quiet.stderr).not.toContain("starting, expected link");
  expect(quiet.stderr).toContain("FAKE-STARTED");
  expect(quiet.connections).toBe(0);
  expect(quiet.statusRequests).toBe(0);
}, TEST_MS);

test("claude with stderr piped: the #1800 argv warning still prints, once, and nothing connects", async () => {
  const warned = await launchClaude(["-p", "hello"], "ok", undefined, false, false);
  expect(warned.stderr.split("Hub check failed for Claude channel").length).toBe(2); // the #1800 warning is unconditional
  expect(warned.stderr).not.toContain(CHECK_HEADER);
  expect(warned.connections).toBe(0);
}, TEST_MS);

test("the same launch on a terminal does connect and prints the check", async () => {
  const shown = await launchClaude(["-p", "hello"], "ok", undefined, false, true);
  expect(shown.connections).toBeGreaterThan(0);
  expect(shown.stderr).toContain(CHECK_HEADER);
}, TEST_MS);

test("every wrapper prints exactly its line on a terminal and nothing when stderr is not one", () => {
  const snapshot = { peers: { x: {} }, hubCheck: check([rowFor("claude", "push", false, 1)]) };
  for (const [peer, definition, line] of [
    ["claude", PUSH_DEFINITION, "claude: starting, expected link push, 1 queued; check again after it starts: ahub status"],
    ["agy", PULL_DEFINITION, "agy: starting, expected link pull, queue unknown; check again after it starts: ahub status"],
  ] as const) {
    expect(printed(snapshot, peer, definition, true)[1]).toBe(`  ${line}`);
    for (const tty of [false, "unset"] as const) {
      expect(printed(snapshot, peer, definition, tty)).toEqual([]);
      expect(printed(undefined, peer, definition, tty)).toEqual([]); // the unreadable-check warning is part of the same output
    }
  }
});

// Every wrapper against the status a real daemon answers (its own `peers` map beside `hubCheck`), on a terminal and with stderr piped.
async function realStatus(): Promise<unknown> {
  const dir = realPath(scratch());
  const daemon = await startDaemon({ cwd: dir, stateDir: dir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0, config: { ...DEFAULT_CONFIG, roster: { codex: true, kimi: true, jcode: true, pi: true, qwen: true, agy: true }, batch_ms: 0, memory: { ...DEFAULT_CONFIG.memory, enabled: false }, inference: { ...DEFAULT_CONFIG.inference, enabled: false } } });
  try {
    const client = await ControlClient.connect(dir, { role: "console" });
    try { return (await client.request({ t: "status" })).status; } finally { client.close(); }
  } finally { await daemon.stop(); }
}
async function wrapperRun(peer: string, args: string[], status: unknown, tty: boolean) {
  const streams: Array<"stderr" | "stdin" | "stdout"> = [...(tty ? ["stderr" as const] : []), ...(peer === "qwen" ? ["stdin" as const, "stdout" as const] : [])];
  const dir = realPath(scratch());
  mkdirSync(join(dir, ".agenthub"), { recursive: true });
  const requests: string[] = [];
  const server = Bun.serve<{}>({ hostname: "127.0.0.1", port: 0, fetch(req, s) { return s.upgrade(req, { data: {} }) ? undefined : new Response("no"); },
    websocket: { message(ws, data) {
      const msg = JSON.parse(String(data));
      requests.push(msg.t);
      if (msg.t === "hello") ws.send(JSON.stringify({ rid: msg.rid, t: "welcome", ok: true, projectId: "p1", instanceId: "i1", cwd: dir, protocol: PROTOCOL, features: ["native_hook_launch"] }));
      else if (msg.t === "status") ws.send(JSON.stringify({ rid: msg.rid, ok: true, status }));
      else ws.send(JSON.stringify({ rid: msg.rid, ok: false, error: "fixture stops the launch here" }));
    } } });
  const stateDir = stateDirFor(dir);
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, "control-token"), "fixture-token\n");
  writeFileSync(join(stateDir, "status.json"), JSON.stringify({ controlPort: server.port, protocol: PROTOCOL, projectId: "p1", instanceId: "i1", cwd: dir }));
  const bin = join(dir, "bin"); mkdirSync(bin);
  for (const name of ["agy", "kimi", "jcode", "pi", "qwen"]) { writeFileSync(join(bin, name), `#!/bin/sh\necho "${name === "agy" ? "1.4.12" : `${name} 1.0.0`}"\n`); chmodSync(join(bin, name), 0o755); }
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined && !key.startsWith("AGENTHUB_") && !key.startsWith("ORCA_") && !["CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID"].includes(key)) env[key] = value;
  Object.assign(env, { PATH: `${bin}:${process.env.PATH}`, HOME: join(dir, "home"), AGENTHUB_HOME: join(dir, "hub-home"), AMEM_HOME: join(dir, "amem"), CLAUDE_CONFIG_DIR: join(dir, "claude-config"), CODEX_HOME: join(dir, "codex") });
  try {
    const { stdout, stderr } = await runBounded([process.execPath, ...(streams.length ? ["--preload", ttyPreload(dir, streams)] : []), join(import.meta.dir, "../src/cli/main.ts"), "--project", dir, peer, ...args], { cwd: dir, env, stdin: "ignore" });
    return { stdout, stderr, requests };
  } finally { server.stop(true); }
}
const WRAPPERS = [["codex", []], ["kimi", ["--mode", "tui"]], ["jcode", ["--mode", "tui"]], ["pi", ["--mode", "tui"]], ["qwen", ["--mode", "tui"]], ["agy", []]] as const;
// One test per wrapper (a daemon start, a terminal run and a piped run each), so every test fits the gate's 20 s on a slow runner.
for (const [peer, args] of WRAPPERS) {
  test(`the real ahub ${peer} prints its whole line from a real daemon's status on a terminal, and nothing when stderr is piped`, async () => {
    const real = await realStatus() as { peers?: unknown; hubCheck?: HubCheck };
    expect(real.peers).toBeDefined(); // the shape that hid the first bug: a peers map next to hubCheck
    expect(real.hubCheck).toBeDefined();
    const on = await wrapperRun(peer, [...args], real, true);
  const off = await wrapperRun(peer, [...args], real, false);
  // The whole output, from the daemon's own row (never from the printed line): header once, the neutral line, and the earlier state only when the row is not offline.
  // A peer the daemon has no row for (never started) takes its link from the shared rule for its definition and its queue is unknown.
  const found = real.hubCheck!.peers.find(item => item.id === peer);
  const row = found ?? { expected: expectedHubLink(definitionOf(peer), "tui"), queued: undefined, observed: "offline" };
  const header = `Hub check (agent-hub ${real.hubCheck!.version}, control port ${real.hubCheck!.controlPort})`;
  const queue = typeof row.queued === "number" ? `${row.queued} queued` : "queue unknown";
  const lines = [header, `  ${peer}: starting, expected link ${row.expected}, ${queue}; check again after it starts: ahub status`];
  if (row.observed !== "offline") lines.push(`  state before this launch: ${row.observed}`);
  const mine = on.stderr.split("\n").filter(line => line.startsWith("Hub check") || line.startsWith("  ")).join("\n");
  if (!on.stderr.includes(lines[1]!)) throw new Error(`${peer} printed no check on a terminal (requests ${on.requests.join(",")}): ${on.stderr.slice(0, 400)}`);
  expect(on.stderr.split(header).length).toBe(2); // the header appears exactly once
  expect(on.stderr).toContain(lines.join("\n"));
  expect(mine).toContain(lines.join("\n"));
  expect(on.stderr).not.toContain("could not be read");
  expect(on.stdout).not.toContain("starting, expected link");
  expect(off.stderr).not.toContain("Hub check");
  expect(off.stderr).not.toContain("starting, expected link");
  }, TEST_MS);
}

for (const config of [{ coordination: "advisory" }, { coordination: "turn-free" }]) {
  test(`a real interactive launch and its --print-command preview carry the same hooks, with the session-start check (${config.coordination})`, async () => {
    const real = await launchClaude([], "never-status", config);
    const hooks = real.seen?.settings?.hooks as Record<string, Array<{ matcher?: string; hooks: Array<{ command: string }> }>> | undefined;
    expect(hooks?.SessionStart?.filter(entry => entry.matcher === "startup|resume")).toHaveLength(1);
    const preview = await launchClaude([], "none", config, true);
    expect(preview.code).toBe(0);
    const shown = JSON.parse(preview.stdout) as { settings?: string };
    const previewHooks = (typeof shown.settings === "string" ? JSON.parse(shown.settings) : shown.settings as never)?.hooks;
    // Only the project directory differs between the two scratch projects; the hook commands name its state directory.
    const normalize = (value: unknown, dir: string) => JSON.parse(JSON.stringify(value).split(dir).join("<project>").split(stateDirFor(dir)).join("<state>"));
    expect(normalize(previewHooks, preview.dir)).toEqual(normalize(hooks, real.dir));
  }, TEST_MS);
}
