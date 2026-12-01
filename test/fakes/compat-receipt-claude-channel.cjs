// A fake `claude` for the #1808 claude-channel parse producer. A plain Node script, never a real Claude. It parses its arguments like a CLI that reports ONE unknown option and exits 1,
// and reads its behaviour from `fixture.json` beside it: { fault }. It opens no socket, starts no session and reads no prompt.
const fs = require("node:fs");
const path = require("node:path");
const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, "fixture.json"), "utf8"));
const fault = fixture.fault;
const FLAG = "--dangerously-load-development-channels";
const args = process.argv.slice(2);
const unknown = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === FLAG) { if (fault === "names-flag") unknown.push(FLAG); i++; continue; }
  if (args[i].startsWith("--zq")) unknown.push(args[i]);
}
if (fault === "survivor") {
  const ready = path.join(process.env.CLAUDE_CONFIG_DIR, "helper-ready");
  const helper = require("node:child_process").spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{});require('node:fs').writeFileSync(process.argv[1],'1');setTimeout(()=>process.exit(0),8000)", ready], { detached: false, stdio: "ignore" });
  helper.unref();
  const gate = new Int32Array(new SharedArrayBuffer(4));
  for (let i = 0; i < 100 && !fs.existsSync(ready); i++) Atomics.wait(gate, 0, 0, 50);
}
if (fault === "hang") { setTimeout(() => {}, 60000); return; }
if (fault === "zero-exit") { process.stderr.write(`error: unknown option '${unknown[0]}'\n`); process.exit(0); }
if (fault === "oversized") { const chunk = "x".repeat(65536) + "\n"; for (let i = 0; i < 4; i++) process.stderr.write(chunk); process.exit(1); }
if (fault === "silent" || unknown.length === 0) process.exit(1);
if (fault === "needs-two" && unknown.length === 1 && !args.includes(FLAG)) process.exit(1); // the first control passes, the single-option control does not
let named = [unknown[0]];
if (fault === "last-only") named = [unknown[unknown.length - 1]];
if (fault === "all") named = unknown;
let text = `error: unknown option '${named.join("' and '")}'\n`;
if (fault === "glued-second" && unknown.length > 1) text += `no${unknown[1]}\n`; // the second name appears only glued to letters: not a token of its own
if (fault === "suffix-second" && unknown.length > 1) text += `(did you mean ${unknown[1]}x?)\n`;
if (fault === "flag-substring") text += `(see ${FLAG}-extra)\n`;
process.stderr.write(text);
process.exit(1);
