// #684 / #888: agy 1.4.12 actual-hub nonce leg driven through the hub launcher (`ahub --live-test --project <scratch> agy`).
// The daemon runs in this process (so the nonce can go into the bus preface); agy runs under Seatbelt via a PATH shim.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync, chmodSync, rmSync } from "node:fs";
import { join } from "node:path";
import { userInfo } from "node:os";

const WT = "<worktree>";
const here = "<scratch>";
const S = readFileSync(join(here, "root.txt"), "utf8").trim();
const project = join(S, "project"), home = join(S, "home"), stateDir = join(project, ".agenthub/state"), ownTmp = join(S, "tmp"), shim = join(S, "shim");
const personHome = userInfo().homedir;
const agyReal = join(personHome, ".local/bin/agy");
const digest = (v: Buffer | string) => createHash("sha256").update(v).digest("hex");
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const clean = (s: string) => s.replace(/\x1b\[[0-9;?<>]*[ -\/]*[@-~]/g, "").replace(/\x1b\][^\x07]*\x07/g, "");

const realFiles: [string, string][] = ["antigravity-cli/settings.json", "config/config.json", "config/mcp_config.json", "config/import_manifest.json", "settings.json"].map(f => [f, join(personHome, ".gemini", f)]);
const hashReal = () => Object.fromEntries(realFiles.map(([id, f]) => { try { lstatSync(f); return [id, digest(readFileSync(f))]; } catch { return [id, "absent"]; } }));
const binState = () => ({ agySha256: digest(readFileSync(agyReal)), localBin: readdirSync(join(personHome, ".local/bin")).filter(n => n.startsWith("agy")).sort() });

for (const d of [project, home, ownTmp, shim, join(S, "ahome")]) mkdirSync(d, { recursive: true });
process.env.HOME = home; process.env.AGENTHUB_HOME = join(S, "ahome"); process.env.AMEM_HOME = join(S, "amem");
process.env.AGENTHUB_PROJECT_DIR = project; process.env.AGENTHUB_STATE_DIR = stateDir; process.env.TMPDIR = ownTmp + "/";
const { DEFAULT_CONFIG, startDaemon } = await import(join(WT, "src/hub/daemon.ts"));
const { profile } = await import(join(WT, "src/local/sandbox.ts"));
const { sbplString: q } = await import(join(WT, "src/local/deny.ts"));
const { realPath } = await import(join(WT, "src/hub/project.ts"));

const receipt: Record<string, any> = { probe: "agy 1.4.12 launcher nonce leg", version: Bun.spawnSync([agyReal, "--version"], { env: { AGY_CLI_DISABLE_AUTO_UPDATE: "1", HOME: home, PATH: "/usr/bin:/bin" } }).stdout.toString().trim() };
const before = hashReal(), binBefore = binState();
receipt.realBefore = before; receipt.binBefore = binBefore;
const nonce = `T0_LAUNCHER_NONCE_${crypto.randomUUID()}`;
let nonceInModelRequest = false, requests = 0, mcpCalls = 0; const declared: number[] = [];
const fake = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
  const url = new URL(req.url), raw = await req.text(); let body: any = {}; try { body = raw ? JSON.parse(raw) : {}; } catch {}
  if (requests >= 40) return new Response("bound", { status: 413 });
  requests++;
  if (raw.includes(nonce)) nonceInModelRequest = true;
  if (url.pathname.endsWith("/models")) return Response.json({ models: [{ name: "models/gemini-3.1-flash-lite-preview", displayName: "fixture", supportedGenerationMethods: ["generateContent", "streamGenerateContent"] }] });
  const decl = (body.tools ?? []).flatMap((t: any) => t.functionDeclarations ?? []); declared.push(decl.length);
  let parts: unknown[];
  if (decl.some((d: any) => d.name === "call_mcp_tool") && mcpCalls === 0) { mcpCalls++; parts = [{ functionCall: { name: "call_mcp_tool", args: { ServerName: "agent-hub_agent-hub", ToolName: "hub_inbox", Arguments: {} } } }]; }
  else parts = [{ text: "R0_LAUNCHER_OK" }];
  const result = { candidates: [{ content: { role: "model", parts }, finishReason: "STOP", index: 0 }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } };
  if (url.pathname.includes("streamGenerateContent")) return new Response(`data: ${JSON.stringify(result)}\n\n`, { headers: { "content-type": "text/event-stream" } });
  return Response.json(result);
} });

let daemon: any; let code: any = "n/a"; let out = "";
try {
  mkdirSync(join(home, ".gemini/antigravity-cli"), { recursive: true });
  writeFileSync(join(home, ".gemini/antigravity-cli/settings.json"), JSON.stringify({ modelProvider: "gemini", permissions: { allow: ["mcp(agent-hub_agent-hub/hub_inbox)"] } }));
  daemon = await startDaemon({ cwd: project, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0, switchyardPort: 0,
    config: { ...DEFAULT_CONFIG, roster: { ...DEFAULT_CONFIG.roster, agy: true }, batch_ms: 0, specs: { ...DEFAULT_CONFIG.specs, enabled: false },
      memory: { ...DEFAULT_CONFIG.memory, enabled: false, native: false }, inference: { ...DEFAULT_CONFIG.inference, enabled: false, triage: false },
      snapshots: { ...DEFAULT_CONFIG.snapshots, enabled: false }, mlx: { ...DEFAULT_CONFIG.mlx, enabled: false }, pi: { ...DEFAULT_CONFIG.pi, enabled: false, auto_start: false } } });
  daemon.bus.preface("agy", `Launcher MCP readback marker: ${nonce}`);
  receipt.daemonPort = daemon.port;

  const executable = realPath(agyReal), bunPath = realPath("/opt/homebrew/bin/bun"), wt = realPath(WT);
  const denyHomes = [...new Set([personHome, realPath(personHome)])];
  const policy = [profile(project, { proxyPort: fake.port! }, [home, ownTmp, executable, bunPath, wt], [], ["."]),
    `(deny file-read* file-write* ${denyHomes.map(h => `(subpath ${q(h)})`).join(" ")})`,
    `(allow file-read* process-exec (literal ${q(executable)}) (literal ${q(bunPath)}))`,
    `(allow mach-lookup (global-name "com.apple.FSEvents"))`,
    `(allow file-read* (subpath ${q(wt)}) (subpath ${q(stateDir)}))`,
    `(allow network-bind (local ip "localhost:*"))`, `(allow network-inbound (local ip "localhost:*"))`,
    `(allow network-outbound (remote ip ${q(`localhost:${daemon.port}`)}))`,
    `(allow file-read* file-write* process-exec ${[home, ownTmp].map(h => `(subpath ${q(h)})`).join(" ")})`,
  ].join("\n");
  writeFileSync(join(S, "agy.sb"), policy);
  writeFileSync(join(shim, "agy"), `#!/bin/bash\nexec /usr/bin/sandbox-exec -f ${S}/agy.sb ${executable} "$@"\n`); chmodSync(join(shim, "agy"), 0o755);
  // the sandbox profile itself must be accepted and must refuse the real home
  receipt.sandboxValidation = Bun.spawnSync(["/usr/bin/sandbox-exec", "-f", join(S, "agy.sb"), "/bin/cat", join(personHome, ".gemini/config/config.json")], { env: {} });
  receipt.sandboxValidation = { realConfigReadExit: receipt.sandboxValidation.exitCode, stderr: receipt.sandboxValidation.stderr.toString().trim().slice(0, 120) };
  const okRun = Bun.spawnSync(["/usr/bin/sandbox-exec", "-f", join(S, "agy.sb"), "/usr/bin/true"], { env: {} }); receipt.sandboxValidation.trueExit = okRun.exitCode;

  const env: Record<string, string> = { PATH: `${shim}:${personHome}/.bun/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: home, AGENTHUB_HOME: join(S, "ahome"), AMEM_HOME: join(S, "amem"),
    AGENTHUB_STATE_DIR: stateDir, AGENTHUB_PROJECT_DIR: project, TMPDIR: ownTmp + "/", XDG_CONFIG_HOME: join(home, ".config"), LANG: "en_US.UTF-8", TERM: "xterm-256color",
    AGY_CLI_DISABLE_AUTO_UPDATE: "1", GEMINI_API_KEY: "fixture-key", GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:${fake.port}`,
    ...Object.fromEntries(["AGENTHUB_PEER_ID", "CLAUDECODE", "CLAUDE_CODE_SESSION_ID"].filter(k => process.env[k] !== undefined || (globalThis as any).__markers?.[k]).map(k => [k, process.env[k]!])) };
  Object.assign(env, JSON.parse(process.env.MARKERS ?? "{}"));
  const argv = [process.execPath, join(WT, "src/cli/main.js"), "--live-test", "--project", project, "agy"];
  const proc = Bun.spawn(argv, { cwd: project, env, terminal: { cols: 110, rows: 40, data(_t: any, d: any) { if (out.length < 400000) out += Buffer.from(d).toString("utf8"); } } } as any);
  await sleep(12000);
  const keys: [number, string][] = [[1500, "\r"], [1500, "\x1b[B"], [1500, "\x1b[C"], [1500, "\r"], [3000, "\r"], [5000, "hello\r"], [9000, "again\r"], [12000, ""]];
  for (const [w, k] of keys) { try { (proc as any).terminal?.write(k); } catch {} await sleep(w); }
  receipt.filesDuringTui = existsSync(join(project, ".agents/plugins/agent-hub")) ? readdirSync(join(project, ".agents/plugins/agent-hub")).sort() : "absent";
  receipt.beforeExit = { requests, mcpCalls, declared: [...declared], nonceInModelRequest };
  receipt.peersDuringTui = Object.fromEntries([...daemon.bus.peers.keys()].map((k: string) => [k, daemon.bus.stateOf(k)]));
  try { (proc as any).terminal?.write("/exit"); } catch {} await sleep(800); try { (proc as any).terminal?.write("\r"); } catch {}
  code = await Promise.race([proc.exited, sleep(45000).then(() => "timeout")]);
  if (code === "timeout") { try { proc.kill("SIGTERM"); } catch {} }
  receipt.filesAfter = existsSync(join(project, ".agents/plugins/agent-hub")) ? readdirSync(join(project, ".agents/plugins/agent-hub")).sort() : "absent";
} catch (e) { receipt.error = String(e instanceof Error ? e.stack : e).slice(0, 800); }
receipt.exit = code; receipt.requests = requests; receipt.mcpCalls = mcpCalls; receipt.declared = declared; receipt.nonceInModelRequest = nonceInModelRequest;
receipt.tail = clean(out).slice(-1500);
const hubLog = existsSync(join(stateDir, "hub.log")) ? readFileSync(join(stateDir, "hub.log"), "utf8").split("\n").filter(l => /agy/.test(l)).slice(-25) : [];
receipt.hubLogAgy = hubLog;
try { await daemon?.stop(); await daemon?.stopped; receipt.daemonStopped = true; } catch (e) { receipt.daemonStopped = false; }
fake.stop(true);
receipt.realAfter = hashReal(); receipt.binAfter = binState();
receipt.realUnchanged = JSON.stringify(before) === JSON.stringify(receipt.realAfter);
receipt.binUnchanged = JSON.stringify(binBefore) === JSON.stringify(receipt.binAfter);
writeFileSync(join(here, process.env.OUT ?? "receipt.json"), JSON.stringify(receipt, null, 2) + "\n");
console.log(JSON.stringify(receipt, null, 2).slice(0, 9000));
