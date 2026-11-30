// A fake `codex app-server` for the #1808 Codex listing producer. A plain Node script, never a real Codex. It speaks the recorded subset over stdio (initialize, the initialized
// notification, skills/list) and reads its behaviour from `fixture.json` beside it: { version, fault }. It starts no thread, no turn and opens no socket of its own.
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, "fixture.json"), "utf8"));
const fault = fixture.fault;
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\n");
if (fault === "exit-early") process.exit(3);
if (fault === "network") { try { require("node:net").connect(Number(process.env.FAKE_PORT || 9), "127.0.0.1").on("error", () => {}); } catch { /* denied */ } }
if (fault === "survivor") {
  const helper = require("node:child_process").spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{});setTimeout(()=>process.exit(0),8000)", path.join(__dirname, "helper-ready")], { stdio: "ignore" });
  helper.unref();
}
const codexHome = process.env.CODEX_HOME;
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
  const entry = { cwd: process.cwd(), errors: fault === "entry-error" ? ["x"] : [], skills };
  if (fault === "two-entries") return { data: [entry, entry] };
  if (fault === "extra-result-key") return { data: [entry], more: 1 };
  return { data: [entry] };
}
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", line => {
  const request = JSON.parse(line);
  if (request.method === "initialize") {
    if (fault === "malformed") { process.stdout.write("not json\n"); return; }
    if (fault === "oversized") { const chunk = "x".repeat(65536) + "\n"; for (let i = 0; i < 40; i++) process.stdout.write(chunk); return; }
    const version = fault === "wrong-version" ? "0.0.1" : fixture.version;
    send({ method: "remoteControl/status/changed", params: { status: "disabled" } });
    send({ id: request.id, result: { userAgent: fault === "wrong-identity" ? "nonsense" : `ahub-compat-receipt/${version} (Mac OS; arm64)` } });
  } else if (request.method === "skills/list") {
    if (fault === "late") return;
    send({ id: request.id, result: listing() });
  } else if (request.method === "thread/start" || request.method === "turn/start") {
    fs.appendFileSync(path.join(__dirname, "prompt-seen.log"), "turn\n");
    send({ id: request.id, error: { code: -1, message: "fixture refuses" } });
  }
});
rl.on("close", () => process.exit(0));
