// A fake `codex app-server` for the #1808 Codex listing producer. A plain Node script, never a real Codex. It speaks the recorded subset over stdio (initialize, the initialized
// notification, skills/list) and reads its behaviour from `fixture.json` beside it: { version, fault }. It starts no thread, no turn and opens no socket of its own.
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, "fixture.json"), "utf8"));
const fault = fixture.fault;
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\n");
if (fault === "exit-early") process.exit(3);
const codexHome = process.env.CODEX_HOME;
// The driver writes before it signals, so whatever it sent is already in the pipe: on SIGTERM read what is left and record its methods, so an extra send is never lost to the stop.
if (!["survivor", "leader-exits", "term-slow", "leader-ignores-term"].includes(fault)) process.on("SIGTERM", () => {
  try { const buffer = Buffer.alloc(65536); for (;;) { const n = fs.readSync(0, buffer, 0, buffer.length, null); if (n <= 0) break;
    for (const row of buffer.subarray(0, n).toString("utf8").split("\n")) if (row.trim()) { try { fs.appendFileSync(path.join(codexHome, "methods.log"), `${JSON.parse(row).method}\n`); } catch { /* not JSON */ } } } } catch { /* nothing more to read */ }
  process.exit(0);
});
if (fault === "network") {
  // Try the listener the TEST holds (its port is in fixture.json, the environment is scrubbed) and record what happened under CODEX_HOME, which the sandbox lets this process write.
  const socket = require("node:net").connect(fixture.port, "127.0.0.1");
  const note = value => { try { fs.writeFileSync(path.join(codexHome, "net-result.json"), JSON.stringify(value)); } catch { /* nothing to record */ } };
  socket.on("connect", () => { note({ code: "connected" }); socket.destroy(); });
  socket.on("error", error => note({ code: error.code }));
}
if (fault === "survivor") {
  // A helper that ignores SIGTERM and ends by itself. It writes a ready file under CODEX_HOME (writable in the sandbox) once its handler is installed, and this fake answers nothing
  // until that file exists, so a fast exchange cannot stop the group before the helper ignores the signal. If the file never appears the fixture itself fails.
  const ready = path.join(codexHome, "helper-ready");
  const helper = require("node:child_process").spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{});require('node:fs').writeFileSync(process.argv[1],'1');setTimeout(()=>process.exit(0),8000)", ready], { stdio: "ignore" });
  helper.unref();
  const gate = new Int32Array(new SharedArrayBuffer(4));
  for (let i = 0; i < 100 && !fs.existsSync(ready); i++) Atomics.wait(gate, 0, 0, 50);
  if (!fs.existsSync(ready)) process.exit(5);
}
const skill = (name, scope, extra = {}) => ({ name, description: "d", path: scope === "user" ? path.join(codexHome, "skills", name, "SKILL.md") : `/system/${name}`, scope, enabled: true, ...extra });
function listing() {
  const skills = [skill("probe-fixture", "user"), skill("imagegen", "system"), skill("skill-creator", "system")];
  if (fault === "no-fixture") skills.shift();
  if (fault === "second-user") skills.push(skill("other", "user"));
  if (fault === "extra-key") skills[0].surprise = 1;
  if (fault === "bad-scope") skills[1].scope = "galaxy";
  if (fault === "enabled-string") skills[0].enabled = "yes";
  if (fault === "duplicate") skills.push(skill("imagegen", "system"));
  if (fault === "fixture-elsewhere") skills[0].path = "/elsewhere/SKILL.md";
  if (fault === "fixture-dotdot") skills[0].path = path.join(codexHome, "..", "..", "elsewhere", "SKILL.md");
  if (fault === "fixture-other") skills[0].path = path.join(codexHome, "other", "place.md");
  if (fault === "fixture-via-link") { const link = path.join(codexHome, "..", "link-home"); fs.symlinkSync(codexHome, link); skills[0].path = path.join(link, "skills", "probe-fixture", "SKILL.md"); }
  const entry = { cwd: fault === "wrong-cwd" ? "/anything/else" : process.cwd(), errors: fault === "entry-error" ? ["x"] : [], skills };
  if (fault === "two-entries") return { data: [entry, entry] };
  if (fault === "extra-result-key") return { data: [entry], more: 1 };
  return { data: [entry] };
}
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", line => {
  const request = JSON.parse(line);
  fs.appendFileSync(path.join(codexHome, "methods.log"), `${request.method}\n`); // every method this fake receives, for the test to read once the candidate is gone
  if (request.method === "initialize") {
    if (fault === "malformed") { process.stdout.write("not json\n"); return; }
    if (fault === "unrelated-then-exit") { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 99, result: {} }) + "\n", () => process.exit(0)); return; }
    if (fault === "request-then-exit") { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "server/ask", params: {} }) + "\n", () => process.exit(0)); return; }
    if (fault === "request-first") send({ id: 1, method: "server/ask", params: {} });
    if (fault === "request-with-result-first") send({ id: 1, method: "server/ask", result: { userAgent: "ahub-compat-receipt/0.0.1 (x)" } });
    if (fault === "both-then-exit") { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {}, error: { code: 1, message: "x" } }) + "\n", () => process.exit(0)); return; }
    if (fault === "oversized") { const chunk = "x".repeat(65536) + "\n"; for (let i = 0; i < 40; i++) process.stdout.write(chunk); return; }
    if (fault === "exit-after-init") { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { userAgent: `ahub-compat-receipt/${fixture.version} (Mac OS; arm64)` } }) + "\n", () => process.exit(0)); return; }
    const version = fault === "wrong-version" ? "0.0.1" : fixture.version;
    if (fault === "bool-first") send({ id: true, result: { userAgent: "ahub-compat-receipt/0.0.1 (x)" } }); // true == 1 in Python
    if (fault === "float-first") process.stdout.write('{"jsonrpc":"2.0","id":1.0,"result":{"userAgent":"ahub-compat-receipt/0.0.1 (x)"}}\n'); // raw text: JSON.stringify prints 1.0 as 1
    send({ method: "remoteControl/status/changed", params: { status: "disabled" } });
    send({ id: request.id, result: { userAgent: fault === "wrong-identity" ? "nonsense" : `ahub-compat-receipt/${version} (Mac OS; arm64)` } });
  } else if (request.method === "skills/list") {
    if (fault === "late") return;
    if (fault === "exit-before-listing") process.exit(0);
    send({ id: request.id, result: listing() });
  } else if (request.method === "thread/start" || request.method === "turn/start") {
    fs.appendFileSync(path.join(__dirname, "prompt-seen.log"), "turn\n");
    send({ id: request.id, error: { code: -1, message: "fixture refuses" } });
  }
});
rl.on("close", () => process.exit(0));
