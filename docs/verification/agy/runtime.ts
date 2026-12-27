// Private task801 host harness. No native command runs on import.
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

const env = process.env;
const ROOT = env.TASK801_ROOT!, REAL_HOME = env.TASK801_REAL_HOME!, AGY = env.TASK801_AGY!, BUN = env.TASK801_BUN!, WT = env.TASK801_WT!;
const within = (root: string, path: string) => { const name = relative(root, resolve(path)); return name === "" || name !== ".." && !name.startsWith("../") && !isAbsolute(name); };
export function assertEnvironment(): void {
  if (env.TASK801_EXECUTE !== "root-approved" || !ROOT || !REAL_HOME || !AGY || !BUN || !WT || !isAbsolute(ROOT) || within(REAL_HOME, ROOT)) throw new Error("task801 isolated controller environment is required");
  const root = lstatSync(ROOT);
  if (!root.isDirectory() || root.isSymbolicLink() || root.uid !== process.getuid?.() || (root.mode & 0o777) !== 0o700) throw new Error("task801 owned root is invalid");
  for (const name of ["HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "TMPDIR", "AGENTHUB_HOME", "AMEM_HOME", "AGENTHUB_STATE_DIR", "AGENTHUB_PROJECT_DIR"]) if (!env[name] || !within(ROOT, env[name]!)) throw new Error("task801 isolation path is missing or outside the owned root");
  if (!/^[0-9]+\.[0-9]+\.[0-9]+$/.test(env.TASK801_VERSION ?? "")) throw new Error("task801 exact native version is required");
  if (env.AGY_CLI_DISABLE_AUTO_UPDATE !== "1" || !/^[a-f0-9]{64}$/.test(env.TASK801_EXPECTED_SHA256 ?? "")) throw new Error("task801 updater/binary fence is missing");
}
assertEnvironment();
const { stopOwnedProcess, trackGroup, readProcessTable, descendantsOf } = await import(join(WT, "src/hub/child-process.ts"));
const digest = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
let uncertain = false;
const active = new Set<ChildProcess>();
const ownedBirths: { pid: number; pgid: number; started: string; commandHash: string }[] = [];
const cancellation = new AbortController();
process.once("SIGTERM", () => cancellation.abort()); process.once("SIGINT", () => cancellation.abort());
function binary(): void {
  const stat = lstatSync(AGY);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 512 * 1024 * 1024 || digest(readFileSync(AGY)) !== env.TASK801_EXPECTED_SHA256) throw new Error("task801 native binary changed; stop the series");
}
export function removeOwnedRoot(path: string): void {
  if (!within(ROOT, path) || active.size || uncertain) throw new Error("task801 cleanup is unconfirmed; preserve the owned fixture for inspection");
  rmSync(path, { recursive: true, force: true });
}
function childEnvironment(input: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const value = { ...input, PATH: env.PATH!, AGY_CLI_DISABLE_AUTO_UPDATE: "1" };
  for (const name of ["HOME", "XDG_CONFIG_HOME", "TMPDIR", "AGENTHUB_HOME", "AGENTHUB_STATE_DIR", "AGENTHUB_PROJECT_DIR"]) if (!value[name] || !within(ROOT, value[name]!)) throw new Error("task801 native isolation path is invalid");
  for (const name of ["AMEM_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME"]) value[name] = env[name];
  for (const name of Object.keys(value)) if (name.startsWith("ORCA_") || name.startsWith("AGENTHUB_RECOVERY_")) delete value[name];
  if (value.GEMINI_API_KEY && value.GEMINI_API_KEY !== "fixture-key") throw new Error("task801 only fixture credentials are permitted");
  if (value.GOOGLE_GEMINI_BASE_URL && !/^http:\/\/127\.0\.0\.1:[0-9]+$/.test(value.GOOGLE_GEMINI_BASE_URL)) throw new Error("task801 provider must be loopback");
  return value;
}
export interface Run { code: number | null; stdout: string; stderr: string; cleanup: boolean; signalFallbackNeeded: boolean }
async function owned(command: string[], cwd: string, input: NodeJS.ProcessEnv, tty?: { steps: [number,string][]; initialMs: number }): Promise<Run> {
  binary(); if (!within(ROOT, cwd) || cancellation.signal.aborted) throw new Error("task801 command was not admitted");
  const nativeEnv = childEnvironment(input);
  const child = spawn(command[0]!, command.slice(1), { cwd, env: nativeEnv, detached: true, stdio: ["pipe", "pipe", "pipe"] });
  active.add(child); trackGroup(child);
  let text = "", errors = "", bytes = 0, failed = false, fallback = false;
  const take = (error: boolean, chunk: Buffer) => {
    bytes += chunk.length;
    if (bytes > (tty ? 400000 : 65536)) { failed = true; void stop().catch(() => { uncertain = true; }); return; }
    if (error) errors += chunk.toString(); else text += chunk.toString();
  };
  child.stdout.on("data", chunk => take(false, chunk)); child.stderr.on("data", chunk => take(true, chunk));
  let stopping: Promise<void> | undefined;
  const stop = () => stopping ??= (async () => { fallback = child.exitCode === null && child.signalCode === null; await stopOwnedProcess(child, { group: true, termMs: 100, killMs: 1000 }); })();
  const abort = () => { failed = true; void stop().catch(() => { uncertain = true; }); };
  cancellation.signal.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(abort, 25000);
  const done = new Promise<number | null>(accept => { child.once("error", () => { failed = true; accept(null); }); child.once("close", accept); });
  const sleep = (ms: number) => new Promise<void>(accept => setTimeout(accept, ms));
  const keys = tty ? (async () => {
    await sleep(tty.initialMs);
    for (const [ms, key] of tty.steps) {
      if (child.exitCode !== null || child.signalCode !== null || failed || cancellation.signal.aborted) return;
      if (key) child.stdin.write(key);
      await sleep(ms);
    }
  })() : Promise.resolve();
  try {
    const observed = await readProcessTable();
    if (!observed) throw new Error("task801 process ownership inventory is unavailable");
    const direct = observed.find(row => row.pid === child.pid);
    for (const row of [...(direct ? [direct] : []), ...(child.pid ? descendantsOf(observed, child.pid) : [])]) ownedBirths.push({ pid: row.pid, pgid: row.pgid, started: row.started, commandHash: digest(row.command) });
    const code = await done;
    await stop(); await keys;
    if (command.at(-1) === "--version" && text.trim() !== env.TASK801_VERSION) throw new Error("task801 native version is not the required exact version");
    binary();
    active.delete(child);
    return { code: failed ? null : code, stdout: text, stderr: errors, cleanup: true, signalFallbackNeeded: fallback };
  } catch {
    uncertain = true;
    try { await stop(); active.delete(child); } catch { /* Retain the owner and fixture on an unconfirmed joined stop. */ }
    throw new Error("task801 owned command cleanup or binary fence is unconfirmed");
  }
  finally { clearTimeout(timer); cancellation.signal.removeEventListener("abort", abort); }
}
export function runOwned(argv: string[], cwd: string, input: NodeJS.ProcessEnv, policy: string): Promise<Run> {
  if (!policy.startsWith("(version 1)")) throw new Error("task801 native Seatbelt policy is required");
  return owned(["/usr/bin/sandbox-exec", "-p", policy, ...argv], cwd, input);
}
export async function guardPolicy(policy: string, cwd: string, input: NodeJS.ProcessEnv, run = runOwned): Promise<{ trueExit: 0; realHomeReadDenied: true; binaryWriteOpenDenied: true; network: "none" | "loopback-only" }> {
  const truth = await run(["/usr/bin/true"], cwd, input, policy);
  if (truth.code !== 0) throw new Error("task801 Seatbelt profile is unavailable");
  const names = ["antigravity-cli/settings.json", "config/config.json", "config/mcp_config.json", "config/import_manifest.json", "settings.json"];
  // On a fresh account, opening the existing home directory must itself
  // be denied. A missing settings file would only prove ENOENT.
  const protectedFile = names.map(name => join(REAL_HOME, ".gemini", name)).find(path => existsSync(path)) ?? REAL_HOME;
  const read = await run(["/usr/bin/python3", "-c", "import os,sys; f=os.open(sys.argv[1],os.O_RDONLY); os.close(f)", protectedFile], cwd, input, policy);
  const write = await run(["/usr/bin/python3", "-c", "import os,sys; f=os.open(sys.argv[1],os.O_WRONLY); os.close(f)", AGY], cwd, input, policy);
  if (read.code === 0 || write.code === 0 || !read.stderr.includes("Operation not permitted") || !write.stderr.includes("Operation not permitted")) throw new Error("task801 real-home/binary guards were not established");
  return { trueExit: 0, realHomeReadDenied: true, binaryWriteOpenDenied: true, network: policy.includes("network-outbound") ? "loopback-only" : "none" };
}
export function runOwnedTty(argv: string[], cwd: string, input: NodeJS.ProcessEnv, policy: string | undefined, initialMs = 0): Promise<Run> {
  const steps: unknown = JSON.parse(env.TUI_KEYS ?? "[]");
  if (!Array.isArray(steps) || steps.some(row => !Array.isArray(row) || row.length !== 2 || !Number.isSafeInteger(row[0]) || row[0] < 0 || row[0] > 5000 || typeof row[1] !== "string" || row[1].length > 256)) throw new Error("task801 TUI fixture steps are invalid");
  if (!policy && argv[0] !== BUN) throw new Error("task801 unwrapped native TUI is refused");
  return owned([BUN, join(env.TASK801_OUTPUT!, "pty-bridge.ts"), ...(policy ? ["/usr/bin/sandbox-exec", "-p", policy] : []), ...argv], cwd, input, { steps: steps as [number,string][], initialMs });
}
/** Nothing here serializes vendor output, paths, prompt text, hook payloads, provider bodies or nonce. */
export function safeReceipt(value: any): Record<string, unknown> {
  const output: Record<string, unknown> = { cleanupConfirmed: !uncertain && active.size === 0, nativeSha256: env.TASK801_EXPECTED_SHA256, ownedBirths };
  for (const key of ["realConfigUnchanged", "temporaryRootRemoved", "daemonStopped", "realUnchanged", "binUnchanged", "nonceInModelRequest"]) if (typeof value[key] === "boolean") output[key] = value[key];
  for (const key of ["exit", "requests", "mcpCalls"]) if (typeof value[key] === "number" || value[key] === null) output[key] = value[key];
  for (const key of ["version", "help", "acp", "new", "subcommands", "mcpList", "realHomeReadGuard", "binaryWriteOpenGuard"]) {
    const row = value[key];
    if (row && typeof row === "object") output[key] = { code: row.code, cleanup: row.cleanup === true, outputSha256: digest(row.stdout ?? ""), outputBytes: Buffer.byteLength(row.stdout ?? ""), stderrSha256: digest(row.stderr ?? ""), stderrBytes: Buffer.byteLength(row.stderr ?? ""), ...(key === "version" && /^[0-9]+\.[0-9]+\.[0-9]+$/.test((row.stdout ?? "").trim()) ? { observedVersion: row.stdout.trim() } : {}) };
  }
  const flags = ["--continue", "--conversation", "--disable-slash-commands", "--input-format", "--output-format", "--print", "--prompt-interactive", "--project", "--remote-control", "--sandbox"];
  if (value.help) output.requiredFlags = Object.fromEntries(flags.map(flag => [flag, value.help.code === 0 && String((value.help.stdout ?? "") + (value.help.stderr ?? "")).includes(flag)]));
  if (value.subcommands) output.subcommands = { code: value.subcommands.code, present: Object.fromEntries(["agent", "agents", "changelog", "help", "install", "mcp", "mic-serve", "models", "plugin", "plugins", "remote-control", "update", "acp"].map(name => [name, new RegExp(`(?:^|\\s)${name}(?:\\s|$)`).test(String((value.subcommands.stdout ?? "") + (value.subcommands.stderr ?? "")))])) };
  output.expectedUnknownFlags = Object.fromEntries(["acp", "new"].map(name => [name, value[name]?.code === 2 && /flags? provided but not defined/.test(String(value[name]?.stderr))]));
  if (value.mcpList) output.mcpNoServers = value.mcpList.code === 0 && String(value.mcpList.stdout).includes("No MCP servers configured");
  if (typeof value.pinnedBunHelperAvailable === "boolean") output.pinnedBunHelperAvailable = value.pinnedBunHelperAvailable;
  if (value.profileGuards) output.profileGuards = value.profileGuards;
  if (value.permissionLeg) {
    const pl = value.permissionLeg;
    output.permissionLeg = { perCall: Array.isArray(pl.perCall) ? pl.perCall.slice(0, 3).map((call: any) => ({ name: ["run_workflow", "swarm", "update_steps"].includes(call.name) ? call.name : "other", hookPre: call.hookPre === true, hookPost: call.hookPost === true, refusalObserved: call.refusalObserved === true, providerRequestedOnce: call.providerRequestedOnce === true })) : [],
      requirements: Object.fromEntries(["pinnedBunHelperAvailable", "nativeVersionExact", "newFunctionsDeclared", "providerAuthenticated", "loopbackOnlyGuards", "printExitedCleanly", "everyCallGatedBeforeEffect", "noFileEffect", "noExtraAgyProcess", "providerRequestsBounded"].map(name => [name, pl.requirements?.[name] === true])),
      providerRequests: Number.isSafeInteger(pl.providerRequests) ? pl.providerRequests : null, hookRows: Number.isSafeInteger(pl.hookRows) ? pl.hookRows : null, extraAgyProcesses: Number.isSafeInteger(pl.extraAgyProcesses) ? pl.extraAgyProcesses : null,
      fileEffects: pl.fileEffects === true, requirementsPassed: pl.requirementsPassed === true };
  }
  if (value.hookRequirements) {
    const names = ["pinnedBunHelperAvailable", "nativeVersionExact", "mcpInventoryCompleted", "providerAuthenticated", "loopbackOnlyGuards", "printExitedCleanly", "mcpLifecycleObserved", "mcpTwoExactCalls", "nativeMcpCallShape", "nativeReadPathShape", "nativeReadResultObserved", "sixHookPhases", "sharedHookFields", "invocationHookFields", "toolHookFields", "injectSessionStartAccepted", "injectPreInvocationAccepted", "stopNoToolCall", "stopExecutionZero", "stopFullyIdle", "stopNoError", "providerEighteenDeclarations", "permissionModeRequestReview", "realConfigUnchanged"];
    output.hookRequirements = Object.fromEntries(names.map(name => [name, value.hookRequirements[name] === true]));
    output.hookProcedurePassed = names.every(name => value.hookRequirements[name] === true);
  }
  if (value.loopbackGuards) output.loopbackGuards = { allowedProviderConnect: value.loopbackGuards.allowedProviderConnect === true, otherOwnedLoopbackDenied: value.loopbackGuards.otherOwnedLoopbackDenied === true };
  if (value.hookCounts) output.hookCounts = Object.fromEntries(["providerRequests", "mcpCalls", "nativeReadPre", "nativeReadPost", "hookRows", "nativeInitTools"].map(name => [name, Number.isSafeInteger(value.hookCounts[name]) && value.hookCounts[name] >= 0 ? value.hookCounts[name] : null]));
  if (Array.isArray(value.unexpectedDeclarationNames)) output.unexpectedDeclarationNames = value.unexpectedDeclarationNames.slice(0, 8).map((name: unknown) => typeof name === "string" && /^[a-z][a-z0-9_]{0,39}$/.test(name) ? name : "other");
  if (Array.isArray(value.providerDeclarationCounts)) output.providerDeclarationCounts = value.providerDeclarationCounts.slice(0, 13).map((count: unknown) => Number.isSafeInteger(count) && (count as number) >= 0 ? count : null);
  if (Array.isArray(value.mcpDiagnostics)) {
    const types = ["undefined", "null", "array", "object", "string", "number", "boolean"];
    const keys = ["id", "verdict", "note", "ID", "Id", "Arguments", "arguments", "params", "parameters", "toolSummary", "toolAction"];
    const projectShape = (shape: any) => ({ type: types.includes(shape?.type) ? shape.type : "other", keys: Array.isArray(shape?.keys) ? shape.keys.filter((key: unknown) => keys.includes(key as string)) : [], keyCount: Number.isSafeInteger(shape?.keyCount) ? shape.keyCount : null, unknownKeyCount: Number.isSafeInteger(shape?.unknownKeyCount) ? shape.unknownKeyCount : null,
      ...Object.fromEntries(["expectedKeys", "idNumberOne", "idStringOne", "verdictApproved", "noteFixtureOnly", "allExpectedValues"].map(key => [key, shape?.[key] === true])) });
    const paramsKeys = ["name", "arguments", "Arguments", "id", "verdict", "note", "params", "parameters"];
    output.mcpDiagnostics = value.mcpDiagnostics.slice(0,2).map((row: any) => ({ raw: projectShape(row.raw), parsedString: row.parsedString === true, decoded: projectShape(row.decoded),
      paramsKeys: Array.isArray(row.paramsKeys) ? row.paramsKeys.filter((key: unknown) => paramsKeys.includes(key as string)) : [], paramsUnknownKeyCount: Number.isSafeInteger(row.paramsUnknownKeyCount) ? row.paramsUnknownKeyCount : null,
      nativeArguments: { raw: projectShape(row.nativeArguments?.raw), parsedString: row.nativeArguments?.parsedString === true, decoded: projectShape(row.nativeArguments?.decoded) } }));
  }
  if (Array.isArray(value.nativeInitDiagnostics)) {
    const types = ["absent", "other", "system", "init", "system_init", "system-init", "message", "assistant", "user", "tool", "tool_use", "tool_result", "tool_call", "result", "error", "session_start"];
    const subtypes = ["absent", "other", "init", "success", "error", "permission", "session_start"];
    const keys = ["type", "subtype", "session_id", "sessionId", "conversation_id", "conversationId", "tools", "permission_mode", "permissionMode", "model", "model_name", "version", "event", "data", "content", "message", "result", "error", "system", "init"];
    const modes = ["absent", "other", "request-review", "request_review", "requestReview", "default", "ask", "accept-edits", "plan", "auto", "yolo", "bypassPermissions", "dontAsk"];
    const places = ["event", "data", "message", "result", "system", "init"];
    const location = (value: unknown) => typeof value === "string" && (value === "root" || value === "content[]" || value.split(".").length <= 2 && value.split(".").every(part => places.includes(part))) ? value : "other";
    output.nativeInitDiagnostics = value.nativeInitDiagnostics.slice(0,128).map((row: any) => ({ location: location(row.location), type: types.includes(row.type) ? row.type : "other", subtype: subtypes.includes(row.subtype) ? row.subtype : "other", keys: Array.isArray(row.keys) ? row.keys.filter((key: unknown) => keys.includes(key as string)) : [], unknownKeyCount: Number.isSafeInteger(row.unknownKeyCount) ? row.unknownKeyCount : null,
      permission_mode: modes.includes(row.permission_mode) ? row.permission_mode : "other", permissionMode: modes.includes(row.permissionMode) ? row.permissionMode : "other", toolCount: Number.isSafeInteger(row.toolCount) && row.toolCount >= 0 ? row.toolCount : null, initCandidate: row.initCandidate === true }));
  }
  const run = value.run;
  if (run) output.run = { code: run.code, cleanup: run.cleanup === true, signalFallbackNeeded: run.signalFallbackNeeded === true, requestCount: run.requestCount, mcpCallCount: run.mcpCallCount, nonceInModelRequest: run.nonceInModelRequest === true, stdoutBytes: run.stdoutBytes, stdoutSha256: run.stdoutSha256, hookPhases: run.hookPhases };
  if (Array.isArray(value.tools)) output.tools = value.tools.map((row: any) => {
    let mcp: any[] = [], hooks: any[] = [];
    try { mcp = row.mcpLog.trim().split("\n").filter(Boolean).map((line: string) => JSON.parse(line)); hooks = row.hookLog.trim().split("\n").filter(Boolean).map((line: string) => JSON.parse(line)); } catch {}
    const phases = ["SessionStart", "PreInvocation", "PreToolUse", "PostToolUse", "PostInvocation", "Stop"];
    return { code: row.code, phases: phases.filter(phase => hooks.some(event => event.phase === phase)), mcpCalls: ["hub_task_show", "hub_review"].filter(name => mcp.some(event => event.method === "tools/call" && event.params?.name === name)), fullyIdle: hooks.some(event => event.phase === "Stop" && event.input?.fullyIdle === true), stdoutSha256: digest(row.stdout ?? ""), stdoutBytes: Buffer.byteLength(row.stdout ?? "") };
  });
  return output;
}
