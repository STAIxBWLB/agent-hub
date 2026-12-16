import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { PROTOCOL } from "../src/hub/control-client.ts";
import { processSignature } from "../src/pi/process-signature.ts";

// #2245: a preview form is allowed for an agent session only if it writes nothing. Each case runs the real CLI in an isolated
// project and home, answers its daemon requests from a fixture, and compares the whole tree before and after.
const CLI = join(import.meta.dir, "../src/cli/main.ts");
const MARKERS = ["AGENTHUB_PEER_ID", "CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "AGENTHUB_STATE_DIR", "AGENTHUB_PROJECT_DIR", "AGENTHUB_UNATTENDED", "AGENTHUB_RECOVERY_OPERATION", "AGENTHUB_HOME"];
const TIMEOUT = 20_000;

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
  // The wrapper drops every inherited identity marker and pins HOME, so AGENTHUB_HOME is unset and the home is <root>/home.
  const wrapper = join(root, `cli-${crypto.randomUUID()}.ts`);
  writeFileSync(wrapper, `for (const name of ${JSON.stringify(MARKERS)}) delete process.env[name];
Object.assign(process.env, { HOME: ${JSON.stringify(home)}, COLUMNS: "120", TERM: "dumb", LANG: "C" });
process.argv = [process.execPath, ${JSON.stringify(CLI)}, ...${JSON.stringify(kase.args)}];
await import(${JSON.stringify(CLI)});
`);
  const before = snapshot(root);
  const child = Bun.spawn([process.execPath, wrapper], { cwd: work, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => child.kill("SIGKILL"), 5_000);
  try {
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    const after = snapshot(root);
    return { code, stdout, stderr, requests, before, after, cleanup };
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
];

test("#2245: every preview form changes no file, sends no mutating request and asks no question", async () => {
  for (const { kase, cwd, server } of cases) {
    const run = await fixture(kase, cwd, server);
    try {
      expect(run.code, `${kase.label}: ${run.stderr}`).toBe(0);
      expect(run.stdout.trim(), `${kase.label} printed no preview`).not.toBe("");
      // No prompt: stdin is closed, so a question would end the command with a refusal instead of exit 0.
      expect(run.stdout, kase.label).not.toMatch(/\[y\/N\]|to confirm:/);
      expect(run.after, `${kase.label} changed the tree`).toEqual(run.before);
      expect(run.requests.map(request => ({ t: String(request.t), ...(typeof request.op === "string" ? { op: request.op } : {}) })), kase.label).toEqual(kase.requests);
      for (const request of run.requests) {
        expect(request.apply, kase.label).not.toBe(true);
        expect(request.dryRun === true || request.dryRun === undefined, kase.label).toBe(true);
      }
    } finally { run.cleanup(); }
  }
}, TIMEOUT);
