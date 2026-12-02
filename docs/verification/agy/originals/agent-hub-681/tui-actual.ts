import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG, startDaemon } from "<worktree>/src/hub/daemon.ts";
import { profile } from "<worktree>/src/local/sandbox.ts";
import { sbplString as q } from "<worktree>/src/local/deny.ts";
import { realPath } from "<worktree>/src/hub/project.ts";
import { peerChildEnv, stopOwnedProcess, trackGroup } from "<worktree>/src/hub/child-process.ts";

const out = "<scratch>";
const bun = "/opt/homebrew/Cellar/bun/1.4.3/bin/bun";
const agyPath = "<agy>";
const bundle = "<worktree>/plugins/agent-hub/server.js";
const digest = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
const personHome = "<home>"; // Real controller home; Bun userInfo follows the isolated HOME.
const realConfigs: [string, string][] = [
  ["agy-settings", join(personHome, ".gemini/antigravity-cli/settings.json")],
  ["agy-config", join(personHome, ".gemini/config/config.json")],
  ["agy-mcp", join(personHome, ".gemini/config/mcp_config.json")],
  ["agy-imports", join(personHome, ".gemini/config/import_manifest.json")],
  ["gemini-legacy-settings", join(personHome, ".gemini/settings.json")],
];

function hashes() {
  return Object.fromEntries(realConfigs.map(([id, file]) => {
    try {
      const stat = lstatSync(file);
      if (!stat.isFile() && !stat.isSymbolicLink()) throw new Error("not a config file");
      const bytes = readFileSync(file);
      if (bytes.length > 524288) throw new Error("config bound");
      return [id, { present: true, sha256: digest(bytes) }];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [id, { present: false }];
      throw new Error(`config hash unavailable: ${id}`);
    }
  }));
}


async function runTty(argv: string[], cwd: string, env: NodeJS.ProcessEnv, policy: string, ms: number) {
  let out = ""; const snaps: string[] = [];
  const clean = (s: string) => s.replace(/\x1b\[[0-9;?<>]*[ -\/]*[@-~]/g, "").replace(/\x1b\][^\x07]*\x07/g, "");
  const proc = Bun.spawn(["/usr/bin/sandbox-exec", "-p", policy, ...argv], { cwd, env, terminal: { cols: 110, rows: 40, data(_t: any, d: any) { if (out.length < 400000) out += Buffer.from(d).toString("utf8"); } } } as any);
  const steps: [number, string][] = JSON.parse(process.env.TUI_KEYS ?? "[]");
  await new Promise(r => setTimeout(r, ms));
  for (const [wait, key] of steps) { snaps.push(clean(out).slice(-900)); out = ""; try { (proc as any).terminal?.write(key); } catch {} await new Promise(r => setTimeout(r, wait)); }
  snaps.push(clean(out).slice(-3500));
  let code: number | string = await Promise.race([proc.exited, Bun.sleep(3000).then(() => "timeout")]);
  const signalFallbackNeeded = code === "timeout";
  if (signalFallbackNeeded) {
    // Signal only this still-running owned child; fallback cannot count as normal close.
    proc.kill("SIGTERM");
    code = await Promise.race([proc.exited, Bun.sleep(1000).then(() => "timeout")]);
    if (code === "timeout") { proc.kill("SIGKILL"); code = await proc.exited; }
  }
  return { code: code as any, stdout: snaps.join("\n=====STEP=====\n"), stderr: "", cleanup: code !== "timeout", signalFallbackNeeded };
}

async function run(argv: string[], cwd: string, env: NodeJS.ProcessEnv, policy: string) {
  return await new Promise<{ code: number | null; stdout: string; stderr: string; cleanup: boolean }>((resolve, reject) => {
    const child = spawn("/usr/bin/sandbox-exec", ["-p", policy, ...argv], { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "", size = 0, done = false, failed = false;
    const finish = async (code: number | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { await stopOwnedProcess(child, { group: true, termMs: 100, killMs: 1000 }); }
      catch { reject(new Error("owned process cleanup unconfirmed")); return; }
      resolve({ code: failed ? null : code, stdout, stderr, cleanup: true });
    };
    const timer = setTimeout(() => { failed = true; void finish(null); }, 25000);
    const take = (kind: "stdout" | "stderr", data: Buffer) => {
      size += data.length;
      if (size > 65536) { failed = true; void finish(null); return; }
      if (kind === "stdout") stdout += data.toString(); else stderr += data.toString();
    };
    child.once("spawn", () => trackGroup(child));
    child.stdout.on("data", data => take("stdout", data));
    child.stderr.on("data", data => take("stderr", data));
    child.once("error", () => { failed = true; void finish(null); });
    child.once("close", code => { void finish(code); });
  });
}

const before = hashes();
const root = realPath(mkdtempSync(join(tmpdir(), "ahub-485-actual-hub-")));
const receipt: Record<string, unknown> = { createdAt: new Date().toISOString(), bunVersion: Bun.version, agyVersion: "1.4.12" };
const nonce = `T0_ACTUAL_HUB_${crypto.randomUUID()}`;
const originalEnv = { HOME: process.env.HOME, AGENTHUB_HOME: process.env.AGENTHUB_HOME, AGENTHUB_PROJECT_DIR: process.env.AGENTHUB_PROJECT_DIR, AGENTHUB_STATE_DIR: process.env.AGENTHUB_STATE_DIR };
let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
let fake: ReturnType<typeof Bun.serve> | undefined;
let rootRemoved = false;

try {
  const project = join(root, "project"), stateDir = join(root, "state"), home = join(root, "home"), toolHome = join(root, "tool-home"), ownTmp = join(root, "tmp");
  for (const dir of [project, stateDir, home, toolHome, ownTmp]) mkdirSync(dir, { recursive: true });
  const configDir = join(project, ".agents/plugins/agent-hub");
  const hooksDir = configDir;
  mkdirSync(configDir, { recursive: true });
  const hookLog = join(ownTmp, "hooks.ndjson"), hookFile = join(ownTmp, "hook.ts");
  writeFileSync(join(configDir, "plugin.json"), JSON.stringify({ name: "agent-hub", version: "0.12.37" }));
  writeFileSync(join(configDir, "mcp_config.json"), JSON.stringify({
    mcpServers: { "agent-hub": { command: bun, args: ["--cwd", project, "run", bundle], env: { AGENTHUB_PEER_ID: "agy", AGENTHUB_PROJECT_DIR: project, AGENTHUB_STATE_DIR: stateDir } } },
  }));
  writeFileSync(hookFile, String.raw`import {appendFileSync} from 'node:fs';const phase=process.argv[2];const input=await Bun.stdin.text();const output=phase==='SessionStart'||phase==='PreInvocation'?{injectSteps:[{ephemeralMessage:'T0_HOOK_'+phase}]}:phase==='PreToolUse'?{decision:'allow'}:{};appendFileSync(process.argv[3],JSON.stringify({phase,input:JSON.parse(input),output})+'\n');console.log(JSON.stringify(output));`);
  const hooks = Object.fromEntries(["SessionStart", "PreInvocation", "PostInvocation", "PreToolUse", "PostToolUse", "Stop"].map(phase => [phase, [
    { type: "command", command: `${bun} ${hookFile} ${phase} ${hookLog}`, timeout: 5 },
  ]]));
  for (const phase of ["PreToolUse", "PostToolUse"]) hooks[phase] = [{ matcher: ".*", hooks: hooks[phase] }];
  writeFileSync(join(hooksDir, "hooks.json"), JSON.stringify({ "t0-hook": hooks }));
  const settingsDir = join(home, ".gemini/antigravity-cli");
  mkdirSync(settingsDir, { recursive: true });
  writeFileSync(join(settingsDir, "settings.json"), JSON.stringify({ modelProvider: "gemini", permissions: { allow: ["mcp(agent-hub_agent-hub/hub_inbox)"] } }));

  const declared: string[][] = []; let requestCount = 0, mcpCallCount = 0, nonceInModelRequest = false, observedTool: string | undefined;
  fake = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    if (req.headers.has("origin")) return new Response("forbidden", { status: 403 });
    const url = new URL(req.url), raw = await req.text();
    if (raw.length > 262144 || requestCount >= 12) return new Response("bound", { status: 413 });
    let body: any;
    try { body = raw ? JSON.parse(raw) : {}; } catch { return new Response("json", { status: 400 }); }
    requestCount++;
    const serialized = JSON.stringify(body);
    if (serialized.includes(nonce)) nonceInModelRequest = true;
    if (url.pathname.endsWith("/models")) return Response.json({ models: [{ name: "models/gemini-3.1-flash-lite-preview", displayName: "fixture", supportedGenerationMethods: ["generateContent", "streamGenerateContent"] }] });
    const declarations = (body.tools ?? []).flatMap((tool: any) => tool.functionDeclarations ?? []);
    declared.push(declarations.map((item: any) => item.name));
    const hasMcpTool = declarations.some((item: any) => item.name === "call_mcp_tool");
    let parts: unknown[];
    if (hasMcpTool && mcpCallCount === 0) {
      mcpCallCount++;
      observedTool = "hub_inbox";
      parts = [{ functionCall: { name: "call_mcp_tool", args: { ServerName: "agent-hub_agent-hub", ToolName: "hub_inbox", Arguments: {} } } }];
    } else parts = [{ text: "R0_ACTUAL_HUB_OK" }];
    const result = { candidates: [{ content: { role: "model", parts }, finishReason: "STOP", index: 0 }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } };
    if (url.pathname.includes("streamGenerateContent")) return new Response(`data: ${JSON.stringify(result)}\n\n`, { headers: { "content-type": "text/event-stream" } });
    if (url.pathname.includes("generateContent")) return Response.json(result);
    return new Response("unexpected", { status: 404 });
  } });

  process.env.HOME = home;
  process.env.AGENTHUB_HOME = join(home, ".agenthub");
  process.env.AGENTHUB_PROJECT_DIR = project;
  process.env.AGENTHUB_STATE_DIR = stateDir;
  daemon = await startDaemon({ cwd: project, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0, switchyardPort: 0,
    config: { ...DEFAULT_CONFIG, roster: { ...DEFAULT_CONFIG.roster, agy: true }, batch_ms: 0, specs: { ...DEFAULT_CONFIG.specs, enabled: false },
      memory: { ...DEFAULT_CONFIG.memory, enabled: false, native: false }, inference: { ...DEFAULT_CONFIG.inference, enabled: false, triage: false },
      snapshots: { ...DEFAULT_CONFIG.snapshots, enabled: false }, mlx: { ...DEFAULT_CONFIG.mlx, enabled: false }, pi: { ...DEFAULT_CONFIG.pi, enabled: false, auto_start: false } } });
  daemon.bus.preface("agy", `Actual MCP readback marker: ${nonce}`);

  const executable = realPath(agyPath), bunPath = realPath(bun), bundlePath = realPath(bundle);
  const cwd = project;
  const denyHomes = [...new Set([homedir(), personHome].flatMap(h => [h, realPath(h)]))];
  const policy = [profile(project, { proxyPort: fake.port! }, [home, toolHome, ownTmp, executable, bunPath, bundlePath], [], ["."]),
    `(deny file-read* file-write* ${denyHomes.map(h => `(subpath ${q(h)})`).join(" ")})`,
    `(allow file-read* process-exec (literal ${q(executable)}) (literal ${q(bunPath)}))`,
    `(allow mach-lookup (global-name "com.apple.FSEvents"))`,
    `(allow file-read* (subpath ${q(join(bundlePath, ".."))}) (subpath ${q(stateDir)}))`,
    `(allow network-bind (local ip "localhost:*"))`,
    `(allow network-inbound (local ip "localhost:*"))`,
    `(allow network-outbound (remote ip ${q(`localhost:${daemon.port}`)}))`,
    `(allow file-read* file-write* process-exec ${[home, toolHome, ownTmp].map(h => `(subpath ${q(h)})`).join(" ")})`,
  ].join("\n");
  const env = peerChildEnv("agy-actual-hub-probe", { PATH: "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin", HOME: home, USER: "agy-probe", LANG: "en_US.UTF-8", TERM: "dumb", TMPDIR: ownTmp + "/", AGY_CLI_DISABLE_AUTO_UPDATE: "1", AGENTHUB_HOME: join(home, ".agenthub"), AGENTHUB_PROJECT_DIR: project, AGENTHUB_STATE_DIR: join(root, "state"), XDG_CONFIG_HOME: join(home, ".config"), GEMINI_API_KEY: "fixture-key", GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:${fake.port}` });
  const validation = await run(["/usr/bin/true"], cwd, env, policy); receipt.sandboxValidation = validation; if(validation.code!==0) throw new Error("sandbox profile refused: "+validation.stderr);
  const result = await runTty([executable, "--log-file", join(ownTmp, "agy.log")], cwd, env, policy, 8000);
  const hooksText = existsSync(hookLog) ? readFileSync(hookLog, "utf8") : "";
  const hookRows = hooksText.trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
  const hookPhases = [...new Set(hookRows.map(row => row.phase))];
  const transcriptPath = hookRows.map(row => row.input?.transcriptPath).find((value): value is string => typeof value === "string" && value.startsWith(root + "/"));
  let transcriptTail: Record<string, unknown> = { present: false };
  if (transcriptPath && existsSync(transcriptPath)) {
    const bytes = readFileSync(transcriptPath);
    const tail = bytes.subarray(Math.max(0, bytes.length - 65536));
    transcriptTail = { present: true, pathWithinTempRoot: true, bytes: tail.length, sha256: digest(tail), text: tail.toString("utf8") };
  }
  receipt.agyLog = existsSync(join(ownTmp, "agy.log")) ? readFileSync(join(ownTmp, "agy.log"), "utf8").slice(-12000) : "absent"; receipt.declared = declared;
  receipt.hookRows = hookRows; receipt.run = { code: result.code, cleanup: result.cleanup, signalFallbackNeeded: result.signalFallbackNeeded, stdoutBytes: result.stdout.length, stdoutSha256: digest(result.stdout), stderr: result.stderr, stdout:result.stdout, stderrBytes: result.stderr.length, stderrSha256: digest(result.stderr), requestCount, mcpCallCount, observedTool, nonceInModelRequest, hookPhases, transcriptTail, pluginHooksPresent: existsSync(join(hooksDir, "hooks.json")) };
  receipt.realConfigUnchanged = JSON.stringify(hashes()) === JSON.stringify(before);
} catch (error) {
  receipt.error = error instanceof Error ? error.message.slice(0, 500) : "unknown failure";
} finally {
  if (daemon) {
    try { await daemon.stop(); await daemon.stopped; receipt.daemonStopped = true; }
    catch (error) { receipt.daemonStopped = false; receipt.daemonStopError = error instanceof Error ? error.message.slice(0, 300) : "unknown failure"; }
  }
  fake?.stop(true);
  process.env.HOME = originalEnv.HOME;
  process.env.AGENTHUB_HOME = originalEnv.AGENTHUB_HOME;
  process.env.AGENTHUB_PROJECT_DIR = originalEnv.AGENTHUB_PROJECT_DIR;
  process.env.AGENTHUB_STATE_DIR = originalEnv.AGENTHUB_STATE_DIR;
  rmSync(root, { recursive: true, force: true });
  rootRemoved = !existsSync(root);
  receipt.temporaryRootRemoved = rootRemoved;
  receipt.realConfigUnchanged = JSON.stringify(hashes()) === JSON.stringify(before);
  writeFileSync(join(out, process.env.TUI_OUT ?? "tui-actual.json"), JSON.stringify(receipt, null, 2) + "\n");
}
console.log(JSON.stringify({ run: receipt.run, error: receipt.error, daemonStopped: receipt.daemonStopped, realConfigUnchanged: receipt.realConfigUnchanged, temporaryRootRemoved: rootRemoved }));
