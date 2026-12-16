import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { PROTOCOL } from "../src/hub/control-client.ts";
import { processSignature } from "../src/pi/process-signature.ts";

// #2245: a preview form is allowed for an agent session only if it writes nothing. Each case runs the real CLI as a tools identity
// in an isolated project and home, answers its daemon requests from a fixture, and compares the whole tree before and after.
const CLI = join(import.meta.dir, "../src/cli/main.ts");
// A bare kind-like id: `detectCliIdentity` refuses a marker with a colon, and an unmarked child would be the console, not an agent.
const PEER_ID = "fixture";
const MARKERS = ["AGENTHUB_PEER_ID", "CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "AGENTHUB_STATE_DIR", "AGENTHUB_PROJECT_DIR", "AGENTHUB_UNATTENDED", "AGENTHUB_RECOVERY_OPERATION", "AGENTHUB_HOME"];
const TIMEOUT = 60_000;

/**
 * The one file an agent command writes whatever it does: `audit("run")` records the admission in the project's `cli-audit` outbox
 * before the command runs, refusals included. That row is the identity's record, not the form's effect, so it is the only addition
 * a case may make — and exactly one, so a preview that also ran something shows here.
 */
const AUDIT_ROW = /^(?:project|fresh)\/\.agenthub\/state\/cli-audit\/[0-9a-f-]{36}\.json [0-9a-f]{64}$/;
const sorted = (rows: readonly string[]): string[] => [...rows].sort();

/** Every path under the isolated root, with a content hash: a directory that appears and a rewritten byte both show. */
function snapshot(root: string): string[] {
  const rows: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name), at = relative(root, path), stat = lstatSync(path);
      if (stat.isDirectory()) { rows.push(`${at}/`); walk(path); }
      else rows.push(`${at} ${stat.isSymbolicLink() ? `link:${readlinkSync(path)}` : createHash("sha256").update(readFileSync(path)).digest("hex")}`);
    }
  };
  walk(root);
  return rows;
}

interface PreviewCase {
  label: string;
  args: string[];
  /** The fixture replies in the order the case expects them, keyed by the request they answer. */
  replies?: Record<string, unknown>;
  /** The exact requests the case may send: t, and the fields that decide whether the request mutates. */
  requests: { t: string; op?: string }[];
}

/** A project with its own config and, when the case needs the daemon, a fixture control server that records every request. */
async function fixture(kase: PreviewCase, cwd: "project" | "fresh", withServer: boolean) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ahub-preview-form-")));
  const home = join(root, "home"), project = join(root, "project"), work = cwd === "project" ? project : join(root, "fresh");
  for (const dir of new Set([home, project, work])) mkdirSync(dir);
  mkdirSync(join(project, ".agenthub"));
  writeFileSync(join(project, ".agenthub/config.json"), JSON.stringify({ memory: { enabled: false }, inference: { enabled: false }, snapshots: { enabled: false } }));
  const requests: Record<string, unknown>[] = [];
  const servers: { stop: (force?: boolean) => void }[] = [];
  const cleanup = () => { for (const server of servers) server.stop(true); rmSync(root, { recursive: true, force: true }); };
  if (withServer) {
    const stateDir = join(project, ".agenthub/state");
    mkdirSync(stateDir);
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0,
      fetch(request, socket) { if (socket.upgrade(request)) return; return new Response("unexpected"); },
      websocket: { message(socket, raw) {
        const request = JSON.parse(String(raw)) as Record<string, unknown>;
        if (request.t === "hello") {
          socket.send(JSON.stringify({ t: "welcome", rid: request.rid, ok: true, cwd: project, projectId: "fixture", instanceId: "fixture", protocol: PROTOCOL, features: [] }));
          return;
        }
        requests.push(request);
        const key = typeof request.op === "string" ? `${String(request.t)}:${request.op}` : String(request.t);
        const reply = kase.replies?.[key] ?? { ok: true };
        socket.send(JSON.stringify({ t: "reply", rid: request.rid, ...(reply as Record<string, unknown>) }));
      } } });
    servers.push(server);
    writeFileSync(join(stateDir, "control-token"), "fixture-token");
    writeFileSync(join(stateDir, "status.json"), JSON.stringify({ cwd: project, controlPort: server.port, protocol: PROTOCOL, projectId: "fixture", instanceId: "fixture", pid: process.pid, pidSignature: processSignature(process.pid) }));
  }
  // A `ps` earlier on PATH records its own invocation and answers with the real one, so a preview that reads the process table
  // leaves the marker even though the read itself looks harmless in the tree.
  const bin = join(root, "bin"), psCalls = join(root, "ps-calls");
  mkdirSync(bin);
  writeFileSync(join(bin, "ps"), `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(psCalls)}\nexec /bin/ps "$@"\n`);
  chmodSync(join(bin, "ps"), 0o755);
  // The wrapper drops every inherited identity marker, then presents one tools identity and pins HOME, so AGENTHUB_HOME is unset
  // and the home is <root>/home.
  const wrapper = join(root, `cli-${crypto.randomUUID()}.ts`);
  writeFileSync(wrapper, `for (const name of ${JSON.stringify(MARKERS)}) delete process.env[name];
Object.assign(process.env, { HOME: ${JSON.stringify(home)}, COLUMNS: "120", TERM: "dumb", LANG: "C", AGENTHUB_PEER_ID: ${JSON.stringify(PEER_ID)} });
process.env.PATH = ${JSON.stringify(bin)} + ":" + process.env.PATH;
process.argv = [process.execPath, ${JSON.stringify(CLI)}, ...${JSON.stringify(kase.args)}];
await import(${JSON.stringify(CLI)});
`);
  const before = snapshot(root);
  const child = Bun.spawn([process.execPath, wrapper], { cwd: work, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => child.kill("SIGKILL"), 5_000);
  try {
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    const after = snapshot(root);
    return { code, stdout, stderr, requests, before, after, root, psCalls, cleanup };
  } catch (error) { cleanup(); throw error; }
}

const cases: { kase: PreviewCase; cwd: "project" | "fresh"; server: boolean }[] = [
  { cwd: "fresh", server: false, kase: { label: "init --dry-run in a new project", args: ["init", "--dry-run"], requests: [] } },
  { cwd: "project", server: false, kase: { label: "init --dry-run in an existing project", args: ["init", "--dry-run"], requests: [] } },
  { cwd: "project", server: true, kase: { label: "settings set --preview", args: ["settings", "set", "research.enabled", "true", "--preview"],
    replies: { settings_preview: { ok: true, lines: ["research.enabled: false -> true"] } }, requests: [{ t: "settings_preview" }] } },
  { cwd: "project", server: true, kase: { label: "settings set --preview of a roster leaf", args: ["settings", "set", "roster.kimi", "false", "--preview"],
    replies: { settings_preview: { ok: true, lines: ["roster.kimi: true -> false"] } }, requests: [{ t: "settings_preview" }] } },
  { cwd: "project", server: true, kase: { label: "settings edit --preview", args: ["settings", "edit", "config.local.json", "set", "memory.enabled", "false", "--preview"],
    replies: { config_edit_get: { ok: true, revisions: { "config.local.json": "a".repeat(64), "sdlc.toml": "b".repeat(64) } },
      config_edit_preview: { ok: true, lines: ["memory.enabled: true -> false"] } },
    requests: [{ t: "config_edit_get" }, { t: "config_edit_preview" }] } },
  { cwd: "project", server: true, kase: { label: "sdlc merge --dry-run", args: ["sdlc", "merge", "1", "--dry-run"],
    replies: { "sdlc:merge": { ok: true, task: 1, mode: "dry-run", decision: "merge", ran: false, argv: ["pr", "merge", "1"], dryRun: true } },
    requests: [{ t: "sdlc", op: "merge" }] } },
  { cwd: "project", server: true, kase: { label: "roadmap import-github", args: ["roadmap", "import-github", "--repo", "owner/repo"],
    replies: { roadmap_import_github: { ok: true, text: JSON.stringify({ repo: "owner/repo", apply: false, partial: false, milestones: [], created: 0, linked: 0, withheld: 0 }) } },
    requests: [{ t: "task", op: "roadmap_import_github" }] } },
  { cwd: "project", server: true, kase: { label: "roadmap sync", args: ["roadmap", "sync"],
    replies: { roadmap_sync: { ok: true, text: JSON.stringify({ calls: [], bindings: [], fingerprint: "f".repeat(64), applied: false }) } },
    requests: [{ t: "task", op: "roadmap_sync" }] } },
  { cwd: "project", server: true, kase: { label: "roadmap export --issue", args: ["roadmap", "export", "--issue", "7"],
    replies: { roadmap_export: { ok: true, text: JSON.stringify({ issue: 7, fingerprint: "e".repeat(64), applied: false }) } },
    requests: [{ t: "task", op: "roadmap_export" }] } },
  { cwd: "project", server: false, kase: { label: "doctor --orphans", args: ["doctor", "--orphans"], requests: [] } },
  { cwd: "project", server: false, kase: { label: "releases prune", args: ["releases", "prune"], requests: [] } },
  { cwd: "project", server: true, kase: { label: "worktrees tidy", args: ["worktrees", "tidy"],
    replies: { worktrees: { ok: true, settled: [], complete: true } }, requests: [{ t: "worktrees" }] } },
  { cwd: "project", server: false, kase: { label: "restart --dry-run", args: ["restart", "--dry-run"], requests: [] } },
  // #2245: a native launcher carries its own preview arm (`--print-command`, `--dry-run`), which prints the argv it would use and
  // starts nothing: no version probe, no daemon connect, no session.
  { cwd: "project", server: false, kase: { label: "claude --print-command", args: ["claude", "--print-command"], requests: [] } },
  { cwd: "project", server: false, kase: { label: "jcode --print-command", args: ["jcode", "--print-command"], requests: [] } },
  { cwd: "project", server: false, kase: { label: "agy --dry-run", args: ["agy", "--dry-run"], requests: [] } },
];

test("#2245: every preview form an agent may run writes no file of its own, sends no mutating request, starts no process and asks no question", async () => {
  for (const { kase, cwd, server } of cases) {
    const run = await fixture(kase, cwd, server);
    try {
      expect(run.code, `${kase.label}: ${run.stderr}`).toBe(0);
      expect(run.stdout.trim(), `${kase.label} printed no preview`).not.toBe("");
      // No prompt: stdin is closed, so a question would end the command with a refusal instead of exit 0.
      expect(run.stdout, kase.label).not.toMatch(/\[y\/N\]|to confirm:/);
      const rewritten = run.before.filter(row => !run.after.includes(row));
      const added = run.after.filter(row => !run.before.includes(row));
      expect(rewritten, `${kase.label} rewrote or removed a file`).toEqual([]);
      const auditRows = added.filter(row => AUDIT_ROW.test(row));
      expect(auditRows, `${kase.label} audit rows; added=${JSON.stringify(added)} stderr=${run.stderr}`).toHaveLength(1);
      // The audit outbox and the directories on the way to it are the whole delta; nothing else appeared.
      const outbox = [`${cwd}/.agenthub/`, `${cwd}/.agenthub/state/`, `${cwd}/.agenthub/state/cli-audit/`].filter(row => !run.before.includes(row));
      expect(sorted(added), `${kase.label} wrote outside its audit row`).toEqual(sorted([...outbox, auditRows[0]!]));
      expect(existsSync(run.psCalls), `${kase.label} read the process table`).toBe(false);
      expect(run.requests.map(request => ({ t: String(request.t), ...(typeof request.op === "string" ? { op: request.op } : {}) })), kase.label).toEqual(kase.requests);
      for (const request of run.requests) {
        expect(request.apply, kase.label).not.toBe(true);
        expect(request.dryRun === true || request.dryRun === undefined, kase.label).toBe(true);
      }
    } finally { run.cleanup(); }
  }
}, TIMEOUT);
