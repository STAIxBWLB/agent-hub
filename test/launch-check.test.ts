import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildLaunch, claudeObservationHooks, sessionSettings } from "../src/cli/launch.ts";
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
