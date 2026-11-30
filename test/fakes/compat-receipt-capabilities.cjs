// A fake ACP agent for the #1808 listing-shape producers. It is a plain Node script, never a real Kimi or Qwen. The kind is read from the arguments (`--acp` is Qwen, `acp` is Kimi)
// and the behaviour from `fixture.json` beside this file: { version, fault }. It sends no model request, opens no socket except the one the `network` fault tries and the preload refuses.
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");

const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, "fixture.json"), "utf8"));
const fault = fixture.fault, qwen = process.argv.includes("--acp");
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\n");

if (fault === "network") { try { require("node:https").get("https://receipt.invalid"); } catch { /* the preload refuses and logs it */ } }
const logPath = process.env.PROBE_NETWORK_LOG;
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
  if (request.method === "initialize") {
    const name = fault === "wrong-identity" ? "other-agent" : qwen ? "qwen-code" : "Kimi Code CLI";
    const version = fault === "wrong-version" ? "0.0.1" : fixture.version;
    if (fault === "malformed") { process.stdout.write("this is not json\n"); return; }
    const caps = fault === "no-load-session" ? { loadSession: false, sessionCapabilities: { list: {}, resume: {}, close: {}, delete: {}, fork: {}, additionalDirectories: {} } } : fault === "no-session-caps" ? { loadSession: true, sessionCapabilities: { list: {} } }
      : { loadSession: true, sessionCapabilities: { list: {}, resume: {}, close: {}, delete: {}, fork: {}, additionalDirectories: {} } };
    send({ id: request.id, result: { protocolVersion: 1, agentInfo: qwen ? { name, title: "Qwen Code", version } : { name, version }, ...(qwen ? {} : { agentCapabilities: caps }) } });
  } else if (request.method === "session/new") {
    const update = { sessionUpdate: "available_commands_update", availableCommands: commands() };
    if (qwen) update._meta = { availableSkills: [] };
    const list = sessionId => send({ method: "session/update", params: { sessionId, update } });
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
