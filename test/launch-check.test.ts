import { afterEach, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildLaunch, claudeObservationHooks, runClaudeLaunch, sessionSettings } from "../src/cli/launch.ts";
import { PROTOCOL, stateDirFor } from "../src/hub/control-client.ts";
import { realPath } from "../src/hub/project.ts";
import { runClaudeEntry } from "../src/adapters/definitions/native-cli-entry-claude.ts";
import { previewClaude } from "../src/adapters/definitions/native-cli-preview-claude.ts";
import { START_HOOK_TIMEOUT_S, START_HOOK_TOTAL_MS, claudeArgvNextStep, printLaunchCheck, readLaunchCheck, startHookNotice, startHookShows, type StartHookReading } from "../src/cli/launch-check.ts";
import { buildHubCheck, type HubCheck } from "../src/hub/hub-check.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const scratch = () => { const dir = mkdtempSync(join(tmpdir(), "ahub-launch-check-")); dirs.push(dir); return dir; };
const check = (peers: Parameters<typeof buildHubCheck>[0]["peers"]): HubCheck => buildHubCheck({ version: "9.9.9", controlPort: 1, peers });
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
  const child = Bun.spawn([process.execPath, FACTS_HOOK], { env, stdin: new Blob([input]), stdout: "pipe", stderr: "pipe" });
  const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return { out, code };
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

test("start-check: no hub and a hub that never replies still give one warning document within the hook timeout, and an unknown purpose never selects the check", async () => {
  const none = scratch();
  const started = Date.now();
  const missing = await runHook(none, JSON.stringify({ source: "startup" }), "start-check");
  expect(missing.code).toBe(0);
  expect(Date.now() - started).toBeLessThan(START_HOOK_TIMEOUT_S * 1000 - 500);
  expect(JSON.parse(missing.out).systemMessage).toContain("⚠");
  expect(JSON.parse(missing.out).hookSpecificOutput.additionalContext).toContain("next: ahub status");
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
  const other = scratch();
  const hub = recordingHub(other, { hubCheck: check([okPush]) });
  try {
    for (const purpose of [undefined, "", "start-check ", "START-CHECK", "facts", "idle", "permission"]) {
      const result = await runHook(other, JSON.stringify({ source: "startup", hook_event_name: "SessionStart" }), purpose);
      expect(result.code).toBe(0);
      expect(result.out).not.toContain("Hub check");
    }
  } finally { hub.stop(); }
}, 60_000);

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
test("the failing-argv advice names the cause", () => {
  expect(claudeArgvNextStep(["-p", "hi"], 4)).toContain("-p runs Claude without its channel");
  expect(claudeArgvNextStep(["--print=x"], 4)).toContain("--print");
  expect(claudeArgvNextStep(["--output-format", "json"], 4)).toContain("--output-format");
  expect(claudeArgvNextStep([], undefined)).toContain("Shorten the arguments");
  expect(claudeArgvNextStep(["--model", "x"], 1)).toContain("--session-id");
});

// ---- the real CLI, a fixture hub and a harmless fake `claude` ------------------------------------------------------------------------------------
// The older entry tests replace runClaudeLaunch, so only these prove the check is printed. Each fails if the entry's `beforeSpawn` or the main.ts `connectOnce` wiring is removed.
type HubMode = "ok" | "never-welcome" | "never-status";
function fixtureHub(dir: string, mode: HubMode) {
  const statusRequests: unknown[] = [];
  const server = Bun.serve<{}>({ hostname: "127.0.0.1", port: 0, fetch(req, s) { return s.upgrade(req, { data: {} }) ? undefined : new Response("no"); },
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
  return { statusRequests, stop: () => server.stop(true) };
}
async function launchClaude(args: string[], mode: HubMode | "none", config?: object, preview = false) {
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
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli/main.ts"), "--project", dir, "claude", ...(preview ? ["--print-command"] : []), ...args], { cwd: dir, env, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const guard = setTimeout(() => child.kill("SIGKILL"), 30_000);
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]).finally(() => clearTimeout(guard));
  const took = Date.now() - started;
  const seen = existsSync(capture) ? JSON.parse(readFileSync(capture, "utf8")) as { args: string[]; env: string[]; at: number; settings?: { hooks?: Record<string, unknown> } } : undefined;
  const statusRequests = hub?.statusRequests.length ?? 0;
  hub?.stop();
  return { stdout, stderr, code, took, seen, statusRequests, dir };
}
/** The settings file and the generated session id differ on every launch; everything else must match. */
const stable = (args: string[] | undefined) => args?.map((arg, i, all) => /claude-settings-.*\.json$/.test(arg) ? "<settings>" : all[i - 1] === "--session-id" ? "<id>" : arg);
const CHECK_HEADER = "Hub check (agent-hub 9.9.9, control port 1)";

test("the real ahub claude prints the check on stderr, before the agent starts, and leaves stdout alone", async () => {
  const run = await launchClaude([], "ok");
  expect(run.code).toBe(7);
  expect(run.stdout).toBe("FAKE-OUT\n");
  expect(run.stderr).toContain(CHECK_HEADER);
  expect(run.stderr).toContain("claude: starting, expected link push, 0 queued; check again after it starts: ahub status");
  expect(run.stderr).not.toContain("✓");
  expect(run.stderr.indexOf(CHECK_HEADER)).toBeLessThan(run.stderr.indexOf("FAKE-STARTED"));
  expect(run.statusRequests).toBe(1);
  const bare = await launchClaude([], "never-status"); // same control path, no readable check: only the printing differs
  expect(stable(run.seen?.args)).toEqual(stable(bare.seen?.args));
  expect(run.seen?.env).toEqual(bare.seen?.env);
  expect(bare.code).toBe(7);
}, 60_000);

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
}, 60_000);

test("no hub, a hub that never welcomes and a hub that never answers status: one warning, and the agent still starts within the bound", async () => {
  for (const mode of ["none", "never-welcome", "never-status"] as const) {
    const run = await launchClaude([], mode);
    expect(run.seen).toBeDefined();
    expect(run.code).toBe(7);
    expect(run.stderr).toContain("Hub check: ⚠ the hub check could not be read from the hub; next: ahub status");
    expect(run.stderr).not.toContain("✓");
    expect(run.stderr.indexOf("could not be read")).toBeLessThan(run.stderr.indexOf("FAKE-STARTED"));
    expect(run.took).toBeLessThan(15_000); // 3 s check plus a slow machine's start-up; the 15 s retry loop of a normal launch connect is not used
    expect(run.stderr).not.toContain("hub busy");
  }
}, 120_000);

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
function printed(snapshot: unknown, peer: string, definition: unknown = PUSH_DEFINITION): string[] {
  const out: string[] = [];
  const spy = spyOn(console, "error").mockImplementation((line?: unknown) => { out.push(String(line)); });
  try { printLaunchCheck(snapshot as never, peer, definition as never, "tui"); } finally { spy.mockRestore(); }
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
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli/main.ts"), "--project", dir, "codex"], { cwd: dir, env, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
    const guard = setTimeout(() => child.kill("SIGKILL"), 30_000);
    const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]).finally(() => clearTimeout(guard));
    expect(stdout).toBe("");
    expect(stderr).toContain("codex: starting, expected link push, 2 queued; check again after it starts: ahub status");
    expect(stderr).toContain("state before this launch: push");
    expect(stderr).not.toContain("✓");
    expect(requests.filter(type => type === "status")).toHaveLength(1);
    expect(requests.indexOf("status")).toBeLessThan(requests.indexOf("start"));
  } finally { server.stop(true); }
}, 60_000);

test("a real interactive launch and its --print-command preview carry the same hooks, with the session-start check, whether or not native observation is on", async () => {
  for (const config of [{ coordination: "advisory" }, { coordination: "turn-free" }]) {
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
  }
}, 120_000);
