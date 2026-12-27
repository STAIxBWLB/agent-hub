// A fake ACP agent for the #1808 listing-shape producers. It is a plain Node script, never a real Kimi or Qwen. The kind is read from the arguments (`--acp` is Qwen, `acp` is Kimi)
// and the behaviour from `fixture.json` beside this file: { version, fault }. All attempted connections must be refused synchronously by the preload.
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");

const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, "fixture.json"), "utf8"));
const fault = fixture.fault, qwen = process.argv.includes("--acp");
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\n");

if (fault === "network") { try { require("node:https").get("https://receipt.invalid"); } catch { /* the preload refuses and logs it */ } }
// The driver writes before it signals, so whatever it sent is already in the pipe: on SIGTERM read what is left and record its methods, so an extra send is never lost to the stop.
if (!["survivor", "leader-exits", "term-slow", "leader-ignores-term"].includes(fault)) process.on("SIGTERM", () => {
  try { const buffer = Buffer.alloc(65536); for (;;) { const n = fs.readSync(0, buffer, 0, buffer.length, null); if (n <= 0) break;
    for (const row of buffer.subarray(0, n).toString("utf8").split("\n")) if (row.trim()) { try { fs.appendFileSync(path.join(__dirname, "methods-late.log"), `${JSON.parse(row).method}\n`); } catch { /* not JSON */ } } } } catch { /* nothing more to read */ }
  process.exit(0);
});
const logPath = process.env.PROBE_NETWORK_LOG;
if (qwen && !fault?.startsWith("log-") && fault !== "no-denials" &&
    Object.keys(require.cache).some(file => path.basename(file) === "qwen-network.cjs")) {
  const denied = call => {
    try { call(); } catch (error) { if (error.message === "model-free receipt refuses network") return; throw error; }
    throw Error("guard did not refuse");
  };
  // Public Qwen 0.29.8 inputs. A cancelled signal and an inert agent prevent I/O even if a hook is missing.
  const catalog = "https://models.dev/api.json";
  const stats = { hostname: "gb4w8c3ygj-default-sea.rum.aliyuncs.com", path: "/", method: "POST", headers: {},
    agent: { addRequest() { throw Error("unexpected network access"); } } };
  const get = url => denied(() => fetch(url, { headers: {}, signal: AbortSignal.abort() }));
  for (let i = 0; i < (fault === "missing-post" ? 3 : 4); i++) {
    const request = i === 0 && fault === "wrong-post" ? { ...stats, path: stats.path + "?CANARY" } : stats;
    denied(() => require("node:https").request(request, () => {}));
  }
  const tmp = process.env.TMPDIR, dir = path.join(tmp, "qwen-socks"), name = process.pid + ".sock";
  if (fault === "socket-link") fs.symlinkSync(tmp, dir);
  else fs.mkdirSync(dir, { recursive: true });
  const target = {
    "socket-outside": path.join(__dirname, name),
    "socket-prefix": path.join(tmp + "-other", "qwen-socks", name),
    "socket-stem": path.join(tmp, "qwen-sock", name),
    "socket-length": path.join(dir, "0" + name),
    "socket-alphabet": path.join(dir, "x" + name.slice(1)),
    "socket-other-pid": path.join(dir, (process.pid + 1) + ".sock"),
    "socket-traversal": dir + "/../qwen-socks/" + name,
    "socket-extension": path.join(dir, process.pid + ".socket"),
  }[fault] ?? path.join(dir, name);
  const connect = require("node:net").connect;
  const probe = () => denied(() => connect(fault === "socket-tcp" ? { host: "127.0.0.1", port: 9 }
    : fault === "socket-mixed" ? { path: target, port: 9 } : fault === "socket-string" ? target : { path: target }));
  if (fault !== "missing-socket") probe();
  if (fault === "extra-socket") probe();
  get(catalog);
  get(fault === "wrong-get" ? catalog + "?CANARY" : catalog);
}
if (fault === "log-junk") fs.writeFileSync(logPath, "something else\n");
if (fault === "log-symlink") { const empty = logPath + ".target"; fs.writeFileSync(empty, ""); fs.symlinkSync(empty, logPath); }
if (fault === "log-dir") fs.mkdirSync(logPath);
if (fault === "log-huge") fs.writeFileSync(logPath, Buffer.alloc(2 * 1024 * 1024));
if (fault === "foreign-marker") fs.appendFileSync(process.env.PROBE_GUARD_MARKER, "pid=1\n");
if (fault === "survivor" || fault === "leader-exits") {
  // A helper in the candidate's own process group that ignores SIGTERM and ends by itself within 8 s, so the test leaves nothing behind. The fake does not answer anything until the helper
  // has installed its handler, otherwise a fast exchange would stop the group before the helper could ignore the signal.
  const ready = path.join(__dirname, "helper-ready");
  const helper = require("node:child_process").spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{});require('node:fs').writeFileSync(process.argv[1],'1');setTimeout(()=>process.exit(0),8000)", ready], { stdio: "ignore" });
  helper.unref();
  const gate = new Int32Array(new SharedArrayBuffer(4));
  for (let i = 0; i < 100 && !fs.existsSync(ready); i++) Atomics.wait(gate, 0, 0, 50);
}
if (fault === "term-slow") process.on("SIGTERM", () => setTimeout(() => process.exit(0), 300));
if (fault === "leader-ignores-term") { process.on("SIGTERM", () => {}); setTimeout(() => process.exit(0), 8000).unref(); }
if (fault === "exit-early") process.exit(3);
if (fault === "oversized") { const chunk = "x".repeat(65536) + "\n"; for (let i = 0; i < 40; i++) process.stdout.write(chunk); }

const meta = (source, extra = {}) => ({ source, sourceLabel: source, supportedModes: ["default", "acp"], subcommands: [], modelInvocable: false, ...extra });
function commands() {
  if (qwen) {
    const list = [
      { name: "status", description: "Show status.", _meta: meta("builtin-command") },
      { name: "config", description: "Configure.", _meta: meta("builtin-command") },
      { name: "export", description: "Export.", _meta: meta("builtin-command") },
      { name: "review", description: "Review the diff.", _meta: meta("bundled-skill") },
      { name: "simplify", description: "Simplify.", _meta: meta("bundled-skill") },
      { name: "batch", description: "Batch.", _meta: meta("bundled-skill") },
    ];
    if (fault !== "no-fixture-skill") list.push({ name: "probe-fixture", description: "Fixture.", _meta: meta("skill-dir-command") });
    if (fault === "bare-hides-skills" && process.argv.includes("--bare")) return list.filter(entry => entry._meta.source === "builtin-command");
    if (fault === "is-skill") for (const entry of list) entry._meta.isSkill = entry._meta.source !== "builtin-command";
    if (fault === "is-skill-number") list[0]._meta.isSkill = 0;
    if (fault === "is-skill-string") list[3]._meta.isSkill = "true";
    if (fault === "is-skill-null") list[3]._meta.isSkill = null;
    if (fault === "is-skill-extra") Object.assign(list[3]._meta, { isSkill: true, unexpected: true });
    if (fault === "unknown-source") list.push({ name: "mystery", description: "x", _meta: meta("plugin-command") });
    if (fault === "extra-field") list[0].extra = true;
    if (fault === "extra-meta") list[0]._meta.surprise = 1;
    if (fault === "builtin-as-skill") list[0]._meta.source = "bundled-skill";
    if (fault === "duplicate") list.push({ ...list[0] });
    if (fault === "second-fixture") list.push({ name: "second", description: "x", _meta: meta("skill-dir-command") });
    return list;
  }
  const names = ["compact", "status", "usage", "mcp", "tasks", "help", "check-kimi-code-docs", "sub-skill.review", "write-goal", "skill:probe-fixture"];
  if (fault === "builtins-order") [names[0], names[1]] = [names[1], names[0]];
  if (fault === "missing-builtin") names.splice(2, 1);
  if (fault === "second-skill") names.push("skill:intruder");
  if (fault === "no-fixture-skill") names.pop();
  if (fault === "duplicate") names.push("help");
  if (fault === "odd-name") names.splice(7, 0, "Weird Name!");
  const list = names.map(name => ({ name, description: "d" }));
  if (fault === "extra-field") list[0].extra = true;
  return list;
}

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", line => {
  const request = JSON.parse(line);
  fs.appendFileSync(path.join(__dirname, "methods.log"), `${request.method}\n`); // every method this fake receives, for the test to read once the candidate is gone
  if (request.method === "initialize") {
    const name = fault === "wrong-identity" ? "other-agent" : qwen ? "qwen-code" : "Kimi Code CLI";
    const version = fault === "wrong-version" ? "0.0.1" : fixture.version;
    if (fault === "malformed") { process.stdout.write("this is not json\n"); return; }
    const caps = { loadSession: fault !== "no-load-session" };
    if (fault === "method-result-first") send({ id: 1, method: "server/ask", result: { protocolVersion: 1, agentInfo: { name: "other-agent", version: "0.0.1" } } }); // a method AND a result with our id: still a request
    if (fault === "req1-first") send({ id: 1, method: "server/ask", params: {} }); // a server request that carries the id of our request: never the answer
    if (fault === "bool-first") send({ id: true, result: { protocolVersion: 1, agentInfo: { name: "other-agent", version: "0.0.1" } } }); // true == 1 in Python
    if (fault === "float-first") process.stdout.write('{"jsonrpc":"2.0","id":1.0,"result":{"protocolVersion":1,"agentInfo":{"name":"other-agent","version":"0.0.1"}}}\n'); // raw text: JSON.stringify prints 1.0 as 1
    if (fault === "both-keys") send({ id: 1, result: {}, error: { code: 1, message: "x" } });
    send({ id: request.id, result: { protocolVersion: 1, agentInfo: qwen ? { name, title: "Qwen Code", version } : { name, version }, ...(qwen ? {} : { agentCapabilities: caps }) } });
  } else if (request.method === "session/new") {
    const update = { sessionUpdate: "available_commands_update", availableCommands: commands() };
    if (qwen) update._meta = { availableSkills: [] };
    const list = sessionId => send({ method: "session/update", params: { sessionId, update } });
    if (fault === "method-result-session-first") send({ id: 2, method: "server/ask", result: { sessionId: "other" } });
    if (fault === "req2-first") send({ id: 2, method: "server/ask", params: {} });
    if (fault === "bool-session-first") send({ id: true, result: { sessionId: "other" } });
    if (fault === "foreign-session") { list("some-other-session"); send({ id: request.id, result: { sessionId: "fixture-session" } }); return; }
    if (fault === "early") list("fixture-session");
    send({ id: request.id, result: { sessionId: "fixture-session" } });
    if (fault === "late") return;
    if (fault !== "early") list("fixture-session");
    if (fault === "leader-exits") setTimeout(() => process.exit(0), 20);
  } else if (request.method === "session/prompt") {
    fs.appendFileSync(path.join(__dirname, "prompt-seen.log"), "prompt\n");
    send({ id: request.id, error: { code: -1, message: "fixture refuses prompts" } });
  } else send({ id: request.id, error: { code: -32601, message: "fixture refuses this method" } });
});
rl.on("close", () => process.exit(0));
