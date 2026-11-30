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
const SCRIPT = { script: "/fixture/start-check-hook.ts" };
const checkEntry = (dir: string) => ({ matcher: "startup|resume", hooks: [{ type: "command", command: `AGENTHUB_STATE_DIR='${dir}' bun '/fixture/start-check-hook.ts'`, timeout: START_HOOK_TIMEOUT_S }] });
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
  const facts = { ...FACTS(dir, { coordination: "advisory" }), startCheck: SCRIPT };
  const hooks = JSON.parse(sessionSettings(undefined, facts)).hooks;
  expect(Object.keys(hooks).sort()).toEqual(["PreToolUse", "SessionStart"]);
  expect(hooks.SessionStart).toEqual([checkEntry(dir)]);
  expect(hooks.PreToolUse).toEqual(JSON.parse(sessionSettings(undefined, FACTS(dir, { coordination: "advisory" }))).hooks.PreToolUse);
  expect(START_HOOK_TOTAL_MS).toBeLessThan(START_HOOK_TIMEOUT_S * 1000 - 1000); // clearly below the entry's own timeout, process start included
});

test("opted in with observeNative on, the observation entry is unchanged and the check is one separate entry", () => {
  const dir = scratch();
  const base = FACTS(dir, { coordination: "turn-free" });
  const facts = { ...base, startCheck: SCRIPT };
  const hooks = JSON.parse(sessionSettings(undefined, facts)).hooks, plain = JSON.parse(sessionSettings(undefined, base)).hooks;
  expect(hooks.SessionStart).toEqual([...plain.SessionStart, checkEntry(dir)]);
  expect(hooks.SessionStart.filter((entry: { hooks: { command: string }[] }) => entry.hooks.some(hook => hook.command.includes("start-check-hook")))).toHaveLength(1);
  for (const event of ["PreToolUse", "PostToolUse", "Stop", "UserPromptSubmit"]) expect(hooks[event]).toEqual(plain[event]);
});

test("every settings path carries the check once and keeps the person's own hooks", () => {
  const dir = scratch();
  const own = { SessionStart: [{ matcher: "*", hooks: [{ type: "command", command: "echo mine" }] }] };
  const inline = JSON.stringify({ model: "x", hooks: own });
  const file = join(dir, "own-settings.json"); writeFileSync(file, inline);
  for (const unattended of [false, true]) for (const config of [{ coordination: "advisory" }, { coordination: "turn-free" }]) {
    const facts = { ...FACTS(dir, config), startCheck: SCRIPT };
    const plainLaunch = buildLaunch("claude", [], { unattended, facts, statusLine: { script: "/fixture/tee.ts", stateDir: dir } });
    const defaults = settingsFile(plainLaunch);
    expect(JSON.stringify(defaults)).toContain("start-check-hook");
    expect(JSON.stringify(defaults).split("start-check-hook").length - 1).toBe(1);
    for (const args of [["--settings", inline], [`--settings=${file}`]]) {
      const merged = settingsFile(buildLaunch("claude", args, { unattended, facts, statusLine: { script: "/fixture/tee.ts", stateDir: dir } }));
      expect(merged.model).toBe("x");
      expect(merged.hooks.SessionStart[0]).toEqual(own.SessionStart[0]); // the person's own hook stays first
      expect(JSON.stringify(merged).split("start-check-hook").length - 1).toBe(1);
      expect(merged.hooks.PreToolUse).toBeDefined();
    }
    expect(statSync(plainLaunch.args[plainLaunch.args.indexOf("--settings") + 1]!).mode & 0o777).toBe(0o600);
  }
});

test("the headless implementer's settings never contain the check entry", () => {
  const dir = scratch();
  const settings = sessionSettings(undefined, { script: "/fixture/facts-hook.ts", stateDir: dir, purpose: "permission" });
  expect(settings).not.toContain("start-check-hook");
  expect(settings).not.toContain("SessionStart");
});

test("the real interactive entry opts in, and its preview matches the real launch", async () => {
  const root = scratch();
  const stderr = spyOn(console, "error").mockImplementation(() => {});
  try {
    for (const config of [{ coordination: "advisory" }, { coordination: "turn-free" }]) {
      let observed: { args: string[] } | undefined;
      const stop = new Error("fixture launch boundary");
      const context = {
        args: [], cwd: root, stateDir: root, cliDir: "/fixture", unattendedEnv: false, projectConfig: () => config, fail: (reason: string) => { throw new Error(reason); },
        helpers: {
          readControl: () => undefined, prepareTerminalLaunch: async () => undefined, claudeObservationHooks, buildLaunch,
          processSignature: () => "fixture", recordClaudeLaunch: () => {}, cleanupStaleClaudeSettings: () => {}, nativeLaunchEnv: () => ({}), childEnv: () => ({}), cleanupClaudeSettings: () => {},
          runClaudeLaunch: async (launch: { args: string[] }) => { observed = launch; throw stop; },
        },
      } as unknown as Parameters<typeof runClaudeEntry>[0];
      await expect(runClaudeEntry(context)).rejects.toThrow("fixture launch boundary");
      const real = settingsFile(observed!);
      // This fails when the entry stops setting `startCheck`: builder tests alone cannot hide a missing notice.
      expect(JSON.stringify(real.hooks.SessionStart)).toContain("start-check-hook");
      const preview = previewClaude({ tool: "claude", args: [], cwd: root, stateDir: root, cliDir: "/fixture", unattended: false, config: config as never, definition: {} as never, baseEnvNames: [],
        helpers: { buildLaunch: (native: "claude" | "codex", argv: string[], ctx: Parameters<typeof buildLaunch>[2]) => buildLaunch(native, argv, ctx), claudeObservationHooks } } as never);
      expect(JSON.stringify(preview)).toContain("start-check-hook");
    }
  } finally { stderr.mockRestore(); }
});

// ---- hook payloads and bounds ------------------------------------------------------------------------------------------------------------------
const reading = (check: HubCheck, thisLaunch?: boolean): StartHookReading => ({ hubCheck: check, ...(thisLaunch === undefined ? {} : { thisLaunch }) });
const never = () => new Promise<never>(() => {});

test("claude: OK only when this launch is verified and the row is OK in the same reading", async () => {
  const ok = await startHookNotice("claude", async () => reading(check([okPush]), true), "matched", 300);
  expect(ok.ok).toBe(true);
  expect(ok.line).toContain("✓");
  const missing = await startHookNotice("claude", async () => reading(check([okPush])), "matched", 300);
  expect([missing.ok, missing.line.includes("✓"), missing.line.includes("could not be verified")]).toEqual([false, false, true]);
  const degraded = await startHookNotice("claude", async () => reading(check([{ ...okPush, pullOnly: true, evidence: "launch-unverified", nextStep: "ahub claude" }]), true), "matched", 300);
  expect(degraded.ok).toBe(false);
  expect(degraded.line).toContain("next: ahub claude");
});

test("claude: a different launch ends pending within the limit, never OK, and a late attach is then verified", async () => {
  const started = Date.now();
  const stale = await startHookNotice("claude", async () => reading(check([okPush]), false), "matched", 600);
  expect(stale.ok).toBe(false);
  expect(stale.line).toContain("pending");
  expect(Date.now() - started).toBeLessThan(1500);
  let calls = 0;
  const late = await startHookNotice("claude", async () => reading(check([okPush]), ++calls > 2), "matched", 2000);
  expect(late.ok).toBe(true);
  expect(calls).toBeGreaterThan(2);
});

test("agy: an OK row is a neutral line with neither a check mark nor a warning sign", async () => {
  const neutral = await startHookNotice("agy", async () => reading(check([{ id: "agy", expected: "pull", attached: true, queued: 0 }])), "unmatched", 300);
  expect(neutral.line).toContain("cannot confirm it belongs to this session");
  expect(neutral.line).not.toContain("✓");
  expect(neutral.line).not.toContain("⚠");
  const down = await startHookNotice("agy", async () => reading(check([{ id: "agy", expected: "pull", attached: false, queued: 0, nextStep: "ahub agy" }])), "unmatched", 300);
  expect(down.line).toContain("⚠");
});

test("a hub that accepts and never replies costs at most the total bound, and the launch print and the hook still complete", async () => {
  const hung = Date.now();
  expect(await readLaunchCheck(never as never, 400)).toBeUndefined();
  expect(Date.now() - hung).toBeLessThan(1500);
  const lines: string[] = [];
  printLaunchCheck(undefined, "codex", line => lines.push(line));
  expect(lines.join("\n")).toContain("next: ahub status");
  const hook = Date.now();
  const notice = await startHookNotice("claude", never as never, "matched", 500);
  expect(notice.ok).toBe(false);
  expect(notice.line).toContain("⚠");
  expect(Date.now() - hook).toBeLessThan(1500);
});

test("the start hook shows startup and resume only, as one valid JSON document", async () => {
  expect([startHookShows("startup"), startHookShows("resume"), startHookShows("clear"), startHookShows("compact"), startHookShows(undefined)]).toEqual([true, true, false, false, false]);
  const dir = scratch();
  const script = join(import.meta.dir, "../src/cli/start-check-hook.ts");
  const run = async (input: string) => {
    const child = Bun.spawn([process.execPath, script], { env: { PATH: process.env.PATH ?? "", HOME: dir, AGENTHUB_HOME: join(dir, "hub-home"), AGENTHUB_STATE_DIR: dir, AGENTHUB_PEER_ID: "claude" }, stdin: new Blob([input]), stdout: "pipe", stderr: "pipe" });
    const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    return { out, code };
  };
  for (const source of ["clear", "compact"]) expect(await run(JSON.stringify({ source }))).toEqual({ out: "", code: 0 });
  expect(await run("not json")).toEqual({ out: "", code: 0 });
  const started = Date.now();
  const shown = await run(JSON.stringify({ source: "startup" })); // no hub in this state dir: a warning, never OK, still one valid document, well under the entry's timeout
  expect(shown.code).toBe(0);
  expect(Date.now() - started).toBeLessThan(START_HOOK_TIMEOUT_S * 1000 - 500);
  const document = JSON.parse(shown.out);
  expect(document.hookSpecificOutput.hookEventName).toBe("SessionStart");
  expect(document.systemMessage).toContain("⚠");
  expect(document.systemMessage).not.toContain("✓");
  expect(document.hookSpecificOutput.additionalContext).toContain("next: ahub status");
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
async function launchClaude(args: string[], mode: HubMode | "none") {
  const dir = realPath(scratch());
  mkdirSync(join(dir, ".agenthub"), { recursive: true });
  const hub = mode === "none" ? undefined : fixtureHub(dir, mode);
  const bin = join(dir, "bin"), capture = join(dir, "capture.json");
  mkdirSync(bin);
  writeFileSync(join(bin, "claude"), `#!${process.execPath}\nimport { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(capture)}, JSON.stringify({ args: process.argv.slice(2), env: Object.keys(process.env).filter(name => name.startsWith("AGENTHUB_")).sort(), at: Date.now() }));\nconsole.error("FAKE-STARTED"); console.log("FAKE-OUT"); process.exit(7);\n`);
  chmodSync(join(bin, "claude"), 0o755);
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined && !key.startsWith("AGENTHUB_") && !key.startsWith("ORCA_") && !["CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID"].includes(key)) env[key] = value;
  Object.assign(env, { PATH: `${bin}:${process.env.PATH}`, HOME: join(dir, "home"), AGENTHUB_HOME: join(dir, "hub-home"), AMEM_HOME: join(dir, "amem"), CLAUDE_CONFIG_DIR: join(dir, "claude-config"), CODEX_HOME: join(dir, "codex") });
  const started = Date.now();
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli/main.ts"), "--project", dir, "claude", ...args], { cwd: dir, env, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const guard = setTimeout(() => child.kill("SIGKILL"), 30_000);
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]).finally(() => clearTimeout(guard));
  const took = Date.now() - started;
  const seen = existsSync(capture) ? JSON.parse(readFileSync(capture, "utf8")) as { args: string[]; env: string[]; at: number } : undefined;
  const statusRequests = hub?.statusRequests.length ?? 0;
  hub?.stop();
  return { stdout, stderr, code, took, seen, statusRequests };
}
/** The settings file and the generated session id differ on every launch; everything else must match. */
const stable = (args: string[] | undefined) => args?.map((arg, i, all) => /claude-settings-.*\.json$/.test(arg) ? "<settings>" : all[i - 1] === "--session-id" ? "<id>" : arg);
const CHECK_HEADER = "Hub check (agent-hub 9.9.9, control port 1)";

test("the real ahub claude prints the check on stderr, before the agent starts, and leaves stdout alone", async () => {
  const run = await launchClaude([], "ok");
  expect(run.code).toBe(7);
  expect(run.stdout).toBe("FAKE-OUT\n");
  expect(run.stderr).toContain(CHECK_HEADER);
  expect(run.stderr).toContain("claude: not attached yet");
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
