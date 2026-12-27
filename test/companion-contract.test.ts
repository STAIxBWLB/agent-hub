import { runCompanionCli as cli } from "./helpers/cli-rig.ts";
import { until600TriesAt5MsWithLabel as until } from "./helpers/until.ts";
// #1387 T0: ahub is held to docs/contracts/companion-cli-v1.json, the only thing the companion repositories may assume about it.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ControlClient, PROTOCOL } from "../src/hub/control-client.ts";
import { loadConfig, startDaemon } from "../src/hub/daemon.ts";
import { HUB, newEnvelope, type Envelope } from "../src/hub/envelope.ts";
import { hubGitSync } from "../src/hub/git.ts";
import { BasePeer } from "../src/hub/peers.ts";
import { Registry } from "../src/hub/registry.ts";
import { shellQuote } from "../src/cli/shell-quote.ts";
import { processSignature } from "../src/pi/process-signature.ts";
import { needs } from "../src/ui/needs.ts";

const ROOT = join(import.meta.dir, "..");
type Rule = { type: string; presence: string; values?: string[]; prefixes?: string[] };
const contract = JSON.parse(readFileSync(join(ROOT, "docs/contracts/companion-cli-v1.json"), "utf8")) as {
  noHub: { exitCode: number; stderrPrefix: string }; status: Record<string, Rule>; projects: Record<string, Rule>; shellQuote: { in: string; out: string }[];
};

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

const plain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const count = (v: unknown) => Number.isSafeInteger(v) && (v as number) >= 0;
function check(rule: Rule, value: unknown): boolean {
  switch (rule.type) {
    case "semver": return typeof value === "string" && /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/.test(value);
    case "string": return typeof value === "string" && value.length > 0;
    case "absolute-path": return typeof value === "string" && value.startsWith("/");
    case "count": return count(value);
    case "nullable-fraction": return value === null || typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
    case "count-map": return plain(value) && Object.entries(value).every(([k, n]) => rule.values!.includes(k) && count(n));
    case "enum": return typeof value === "string" && rule.values!.includes(value);
    case "true": return value === true;
    case "false": return value === false;
    case "prefixed": return typeof value === "string" && (rule.values!.includes(value) || rule.prefixes!.some(p => value.startsWith(p)));
    case "object": return plain(value);
    default: throw new Error(`unknown contract type ${rule.type}`);
  }
}
const hasPath = (doc: unknown, path: string): boolean => {
  let node: unknown = doc;
  for (const part of path.split(".")) { if (!plain(node) || !Object.hasOwn(node, part)) return false; node = node[part]; }
  return true;
};
/** A presence of "with <path>" (up to a ";") is conditional: the path is required exactly when <path> is present. */
const conditionOf = (rule: Rule): string | undefined => /^with ([A-Za-z0-9_.<>]+)/.exec(rule.presence)?.[1];
/** Every listed path that is present has its listed type; every "always" path is present; a "with <path>" path is present whenever <path> is. `<id>` and `[]` expand over the rows. */
function conform(rules: Record<string, Rule>, doc: unknown): string[] {
  const bad: string[] = [];
  for (const [path, rule] of Object.entries(rules)) {
    if (path === "peers.<id>.context.used" || path === "peers.<id>.context.freshness") {
      const peers = plain(doc) && plain(doc.peers) ? doc.peers : {};
      const field = path.split(".").at(-1)!;
      for (const [id, peer] of Object.entries(peers)) if (plain(peer) && plain(peer.context) && !Object.hasOwn(peer.context, field)) bad.push(`${path}: missing at peers.${id}.context`);
    }
    const condition = conditionOf(rule);
    if (condition !== undefined && !condition.includes("<") && hasPath(doc, condition) && !hasPath(doc, path)) bad.push(`${path}: missing while ${condition} is present`);
    let nodes: { at: string; value: unknown; present: boolean }[] = [{ at: "", value: doc, present: true }];
    for (const part of path.split(".")) {
      nodes = nodes.flatMap(n => {
        if (!n.present) return [n];
        if (part === "[]") return Array.isArray(n.value) ? n.value.map((v, i) => ({ at: `${n.at}[${i}]`, value: v, present: true })) : [{ ...n, present: false }];
        if (!plain(n.value)) return [{ at: `${n.at}.${part}`, value: undefined, present: false }];
        if (part === "<id>") return Object.entries(n.value).map(([k, v]) => ({ at: `${n.at}.${k}`, value: v, present: true }));
        return [{ at: `${n.at}.${part}`, value: n.value[part], present: Object.hasOwn(n.value, part) }];
      });
    }
    for (const n of nodes) {
      if (!n.present) { if (rule.presence === "always") bad.push(`${path}: missing at ${n.at}`); continue; }
      if (!check(rule, n.value)) bad.push(`${path}: ${JSON.stringify(n.value)} is not ${rule.type} at ${n.at}`);
    }
  }
  return bad;
}

async function fixture(companion = false) {
  const root = mkdtempSync(join(tmpdir(), "ahub-companion-contract-")), cwd = join(root, "repo"), home = join(root, "hub");
  mkdirSync(cwd); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const vars = { HOME: join(root, "person"), AGENTHUB_HOME: home, CLAUDE_CONFIG_DIR: join(root, "claude"), AMEM_HOME: join(root, "memory") };
  const previous = Object.fromEntries(Object.keys(vars).map(key => [key, process.env[key]])); Object.assign(process.env, vars);
  cleanups.push(() => { for (const [key, value] of Object.entries(previous)) if (value === undefined) delete process.env[key]; else process.env[key] = value; });
  mkdirSync(join(cwd, ".agenthub"));
  expect(hubGitSync(["init", "-q"], { cwd, encoding: "utf8", timeout: 10_000 }).status).toBe(0);
  writeFileSync(join(cwd, ".agenthub/config.json"), JSON.stringify({ batch_ms: 0, memory: { enabled: false }, research: { enabled: false }, pi: { auto_start: false } }));
  // A declared channel instance nobody attached: the detached peer row.
  if (companion) mkdirSync(vars.CLAUDE_CONFIG_DIR, { recursive: true });
  writeFileSync(join(cwd, ".agenthub/config.local.json"), JSON.stringify({
    instances: { "claude-2": { kind: "claude", roles: ["reviewer"], ...(companion ? { account: "lab" } : {}) } },
    ...(companion ? { accounts: { lab: { kind: "claude", home: vars.CLAUDE_CONFIG_DIR } } } : {}),
  }));
  const registry = new Registry(join(home, "registry.db")), project = registry.register(cwd); cleanups.push(() => registry.close());
  const daemon = await startDaemon({ cwd: project.root, stateDir: project.stateDir, projectId: project.id, instanceId: "context-instance", controlPort: 0, codexAppPort: 0, codexProxyPort: 0, configWatch: false, config: loadConfig(cwd) });
  let stopped = false; const stop = async () => { if (!stopped) { stopped = true; await daemon.stop(); } }; cleanups.push(stop);
  class Busy extends BasePeer { async deliver() {} async start() { this.setState("busy"); } async stop() { this.setState("offline"); } }
  const busy = new Busy("local"); daemon.bus.add(busy); await busy.start();
  daemon.bus.publish(newEnvelope(HUB, "contract fixture", { to: ["local"], priority: "status" }));
  // A delivery that failed without safe-failure evidence is held for review: the peer row gets a positive needsReview and the hub has something that needs the person (needs.first).
  class Failing extends BasePeer { readonly acceptedSettlement = "explicit" as const; async start() { this.setState("idle"); } async stop() { this.setState("offline"); } async deliver(envs: Envelope[]) { this.setState("busy"); this.onFailed?.(envs); } }
  const failing = new Failing("held"); daemon.bus.add(failing); await failing.start();
  daemon.bus.publish(newEnvelope("user", "contract fixture held delivery", { to: ["held"] }));
  const person = await ControlClient.connect(project.stateDir, { role: "console" }); cleanups.push(() => person.close());
  // A pull-only session (a channel-less hello) is the peer row with pullOnly: true; a manually paused peer is the row with paused: "manual" (the hub reports it only while that peer is offline).
  const token = readFileSync(join(project.stateDir, "control-token"), "utf8").trim();
  const socket = new WebSocket(`ws://127.0.0.1:${daemon.port}`); cleanups.push(() => socket.close());
  const frames: { t?: string }[] = []; socket.onmessage = event => frames.push(JSON.parse(String(event.data)));
  await new Promise<void>((resolve, reject) => { socket.onerror = () => reject(new Error("fixture websocket failed")); socket.onopen = () => { socket.send(JSON.stringify({ t: "hello", v: PROTOCOL, token, role: "peer", peer: "claude", channel: false, rid: 1 })); resolve(); }; });
  await until(() => frames.some(row => row.t === "welcome"), "pull-only attach");
  writeFileSync(join(project.stateDir, "claude-session.json"), JSON.stringify({ instanceId: "context-instance", sessionId: "native-1", launchId: "launch-1" }));
  writeFileSync(join(project.stateDir, "claude-context.json"), JSON.stringify({ instanceId: "context-instance", sessionId: "native-1", launchId: "launch-1", at: Date.now(), context: { context_window_size: 200000, used_percentage: 20, current_usage: { input_tokens: 40000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }));
  for (let n = 0; n < 30; n++) {
    const status = (await person.request({ t: "status" })).status;
    if (status.peers.claude.context?.used === 0.2) break;
    await Bun.sleep(100);
  }
  const gone = new Busy("paused-away"); daemon.bus.add(gone); await gone.start(); await gone.stop();
  const paused = await person.request({ t: "pause", peer: "paused-away" }); expect(paused.ok, JSON.stringify(paused)).toBe(true);
  await until(() => daemon.bus.queueSummary("held").needsReview === 1, "held delivery");
  return { root, home, project, person, stop };
}
test("status reply and ahub status/projects --json carry every contract path with its type", async () => {
  const f = await fixture();
  const reply = (await f.person.request({ t: "status", specs: true })).status;
  expect(conform(contract.status, reply)).toEqual([]);
  // The fixture exercises the presence rules the readers rely on: detached, attached, queued, and the optional fields both present and absent.
  expect(reply.peers["claude-2"].attached).toBe(false);
  expect(Object.hasOwn(reply.peers.local, "attached")).toBe(false);
  expect(reply.peers.local.queued).toBe(1);
  expect(Object.hasOwn(reply.peers.local, "needsReview")).toBe(false);
  expect(Object.hasOwn(reply.peers.local, "pullOnly")).toBe(false);
  expect(Object.hasOwn(reply.peers.local, "paused")).toBe(false);
  expect(reply.peers.held.needsReview).toBeGreaterThan(0);
  expect(reply.peers.claude.pullOnly).toBe(true);
  expect(reply.peers["paused-away"].paused).toBe("manual");
  // needs.first is present because something needs the person, and then it carries its kind and level (checked again by conform's conditional presence).
  expect(plain(reply.needs.first)).toBe(true);
  expect(reply.needs.first.peer).toBe("held");
  expect(conform({ "needs.first.kind": contract.status["needs.first.kind"]!, "needs.first.level": contract.status["needs.first.level"]! }, { needs: { first: { kind: "delivery" } } })).toEqual([`needs.first.level: missing while needs.first is present`]);

  for (const args of [["status", "--json"], ["--project", f.project.root, "status", "--json"], ["--project", f.project.id, "status", "--json"]]) {
    const out = await cli(f.home, f.project.root, args);
    expect(out.code, `${args.join(" ")}: ${out.stderr}`).toBe(0);
    const status = JSON.parse(out.stdout);
    expect(status.peers.claude.context).toMatchObject({ used: 0.2, freshness: "fresh" });
    expect(Object.hasOwn(status.peers["claude-2"], "context")).toBe(false);
    expect(conform(contract.status, status)).toEqual([]);
    expect(status.projectId).toBe(f.project.id);
    expect(status.cwd).toBe(f.project.root);
  }
  const projects = await cli(f.home, f.project.root, ["projects", "--json"]);
  expect(projects.code, projects.stderr).toBe(0);
  const rows = JSON.parse(projects.stdout);
  expect(rows.length).toBeGreaterThan(0);
  expect(conform(contract.projects, rows)).toEqual([]);
  expect(rows.find((r: { id: string }) => r.id === f.project.id)).toMatchObject({ root: f.project.root, state: "running" });

  await f.stop();
  const none = await cli(f.home, f.project.root, ["status", "--json"]);
  expect(none.code).toBe(contract.noHub.exitCode);
  expect(none.stderr.startsWith(contract.noHub.stderrPrefix)).toBe(true);
  const stopped = JSON.parse((await cli(f.home, f.project.root, ["projects", "--json"])).stdout);
  expect(conform(contract.projects, stopped)).toEqual([]);
  expect(stopped.find((r: { id: string }) => r.id === f.project.id)?.state).toBe("stopped");
}, 60_000);

test("src/cli/shell-quote.ts matches the contract's shellQuote vectors", () => {
  expect(contract.shellQuote.length).toBe(11);
  for (const v of contract.shellQuote) expect(shellQuote(v.in)).toBe(v.out);
});

test("optional per-peer context requires a nullable fraction and a freshness when present", () => {
  const rules = Object.fromEntries(Object.entries(contract.status).filter(([path]) => path.startsWith("peers.<id>.context")));
  for (const freshness of ["fresh", "stale", "unknown"]) {
    for (const used of [null, 0, 0.5, 1]) expect(conform(rules, { peers: { a: { context: { used, freshness } }, b: {} } })).toEqual([]);
  }
  for (const used of [-0.1, 1.1, "0.5"]) expect(conform(rules, { peers: { a: { context: { used, freshness: "fresh" } } } }).length).toBeGreaterThan(0);
  expect(conform(rules, { peers: { a: { context: { used: null, freshness: "other" } } } }).length).toBeGreaterThan(0);
  expect(conform(rules, { peers: { a: { context: { used: null } } } }).length).toBeGreaterThan(0);
  expect(conform(rules, { peers: { a: { context: { freshness: "unknown" } } } }).length).toBeGreaterThan(0);
});

/** Execute the shipped closed producer with synthetic port facts, not a daemon/account. */
function emittedPaused(record: unknown, manual = false, state = "idle") {
  const source = readFileSync(new URL("../src/hub/daemon.ts", import.meta.url), "utf8");
  const begin = source.indexOf("  const pausedNote = (id: PeerId) => {");
  const end = source.indexOf("\n  };", begin) + "\n  };".length;
  expect(begin).toBeGreaterThan(0); expect(end).toBeGreaterThan(begin);
  const compiled = new Bun.Transpiler({ loader: "ts" }).transformSync(source.slice(begin, end));
  return new Function("budget", "manualPaused", "bus", `${compiled}; return pausedNote('claude');`)(
    { record: () => record }, new Set(manual ? ["claude"] : []), { stateOf: () => state },
  );
}

test("current pausedNote producer distinguishes budget, manual and unavailable fields", () => {
  expect(emittedPaused({ reason: "PRIVATE_REASON", resetsAt: 10000 }).paused.startsWith("budget: ")).toBe(true);
  expect(emittedPaused(undefined, true, "offline")).toEqual({ paused: "manual" });
  expect(emittedPaused(undefined)).toEqual({});
});

// Moved from test/claude-code-companion-attention.test.ts when the Claude Code companion moved to STAIxBWLB/ahub-claude (#1387 T4): they test ahub's producer, not a companion.
test("current needs producer exposes one unexpired approval first, not a permission inventory", () => {
  const value = needs({ approvals: [{ id: "perm-1", peer: "claude", expiresAt: 2000 }, { id: "perm-2", expiresAt: 3000 }], peers: { codex: { needsReview: 1 } } }, 1000);
  expect(value.items[0]).toEqual({ kind: "approval", level: "act", peer: "claude", id: "perm-1", until: 2000 });
  expect(needs({ approvals: [{ id: "expired", expiresAt: 999 }] }, 1000).items).toEqual([]);
});
test("offline need is broader than in_progress and cannot supply the required assigned-state proof", () => {
  for (const state of ["proposed", "in_progress", "changes_requested"]) {
    expect(needs({ peers: { codex: { state: "offline" } }, tasks: [{ id: 1, state, owner: "codex" }] }, 1000).items[0]?.kind).toBe("offline");
  }
});

test("ahub runtime, scripts, plugins and package never name a companion repository, plugin id or integrations/", () => {
  const terms = ["STAIxBWLB/ahub-", "agent-hub-companion", "integrations/"];
  const files = (dir: string): string[] => readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? (name === "node_modules" ? [] : files(path)) : [path];
  });
  const hits: string[] = [];
  for (const file of [...["src", "scripts", "plugins"].flatMap(d => files(join(ROOT, d))), join(ROOT, "package.json")]) {
    const text = readFileSync(file, "utf8");
    for (const term of terms) if (text.includes(term)) hits.push(`${file.slice(ROOT.length + 1)}: ${term}`);
  }
  expect(hits).toEqual([]);
  const marketplace = join(ROOT, ".claude-plugin/marketplace.json");
  expect(existsSync(marketplace)).toBe(true);
  expect(JSON.parse(readFileSync(marketplace, "utf8")).plugins.map((p: { name: string }) => p.name)).toEqual(["agent-hub"]);
});

const companionV2 = JSON.parse(readFileSync(join(ROOT, "docs/contracts/companion-cli-v2.json"), "utf8")) as {
  version: number;
  status: Record<string, Rule>;
  launchLine: { kinds: string[]; startsProcess: boolean; response: Record<string, Rule> };
};

test("companion status v2 carries the named account and live local Orca pane without home or stale pane data", async () => {
  const f = await fixture(true);
  const launcherSignature = processSignature(process.pid);
  expect(launcherSignature).toBeTruthy();
  const launch = {
    peer: "claude", projectRoot: f.project.root, stateDir: f.project.stateDir, instanceId: "context-instance",
    launcherPid: process.pid, launcherSignature, launchId: "fixture-launch", handle: "fixture-handle",
    incarnationId: "fixture-incarnation", worktreeId: "fixture-worktree", paneKey: "tab:leaf", env: {},
  };
  const record = join(f.project.stateDir, "terminal-recovery.json");
  writeFileSync(record, JSON.stringify([launch]));
  const out = await cli(f.home, f.project.root, ["status", "--json"]);
  expect(out.code, out.stderr).toBe(0);
  const status = JSON.parse(out.stdout);
  expect(companionV2.version).toBe(2);
  expect(conform(contract.status, status)).toEqual([]);
  expect(conform(companionV2.status, status)).toEqual([]);
  expect(status.peers["claude-2"]).toHaveProperty("accountLabel", "lab");
  expect(status.peers.claude).toHaveProperty("orcaPaneKey", "tab:leaf");
  expect(status.peers.local).not.toHaveProperty("accountLabel");
  expect(status.peers.local).not.toHaveProperty("orcaPaneKey");
  expect(JSON.stringify(status.peers)).not.toContain(join(f.root, "claude"));
  writeFileSync(record, JSON.stringify([{ ...launch, instanceId: "previous-instance" }]));
  const stale = await cli(f.home, f.project.root, ["status", "--json"]);
  expect(stale.code, stale.stderr).toBe(0);
  expect(JSON.parse(stale.stdout).peers.claude).not.toHaveProperty("orcaPaneKey");
}, 60_000);

test("companion launch-line v2 returns a bound command and environment with every child-process entry blocked", async () => {
  const f = await fixture();
  const marker = join(f.root, "child-attempt"), preload = join(f.root, "no-child.ts");
  writeFileSync(preload, `import { appendFileSync } from "node:fs";
import * as childProcess from "node:child_process";
import { mock } from "bun:test";
function deny() {
  appendFileSync(${JSON.stringify(marker)}, new Error("child attempted").stack + "\\n");
  throw new Error("companion launch-line must start no child process");
}
const ports = { ...childProcess, spawn: deny, spawnSync: deny, exec: deny, execSync: deny, execFile: deny, execFileSync: deny, fork: deny };
mock.module("node:child_process", () => ports);
mock.module("child_process", () => ports);
Reflect.set(Bun, "spawn", deny);
Reflect.set(Bun, "spawnSync", deny);
Reflect.set(process, "execve", deny);
`);
  expect(companionV2.launchLine.startsProcess).toBe(false);
  for (const kind of companionV2.launchLine.kinds) {
    const out = await cli(f.home, f.project.root, ["launch-line", kind, "--json"], preload);
    expect(out.code, out.stderr).toBe(0);
    const response = JSON.parse(out.stdout);
    expect(conform(companionV2.launchLine.response, response)).toEqual([]);
    expect(response).toEqual({ command: `ahub --project ${shellQuote(f.project.root)} ${kind}`, env: {
      AGENTHUB_PROJECT_DIR: f.project.root, AGENTHUB_STATE_DIR: f.project.stateDir,
    } });
  }
  const unknown = await cli(f.home, f.project.root, ["launch-line", "local", "--json"], preload);
  expect(unknown.code).toBe(1);
  expect(unknown.stdout).toBe("");
  expect(unknown.stderr).toContain("no companion launch for this kind");
  await f.stop();
  const stopped = await cli(f.home, f.project.root, ["launch-line", "claude", "--json"], preload);
  expect(stopped.code).toBe(1);
  expect(stopped.stdout).toBe("");
  expect(existsSync(marker), existsSync(marker) ? readFileSync(marker, "utf8") : "").toBe(false);
}, 60_000);

const companionV3 = JSON.parse(readFileSync(join(ROOT, "docs/contracts/companion-cli-v3.json"), "utf8")) as {
  version: number; since: string;
  launchLine: { minDaemon: string; input: Record<string, unknown>; refusals: { exit: number; reasons: string[] }; response: Record<string, Rule> };
};

test("companion launch-line v3 keeps the launch's options, prints a runnable executable and refuses what it cannot keep", async () => {
  expect(companionV3.version).toBe(3);
  expect(Object.keys(companionV3.launchLine.input)).toEqual(["--exec", "--"]);
  const f = await fixture();
  const kept = await cli(f.home, f.project.root, ["launch-line", "claude", "--json", "--", "--model", "opus", "--effort=high", "it's a b"]);
  expect(kept.code, kept.stderr).toBe(0);
  const response = JSON.parse(kept.stdout);
  expect(conform(companionV3.launchLine.response, response)).toEqual([]);
  expect(response.command).toBe(`ahub --project ${shellQuote(f.project.root)} claude --model opus --effort=high ${shellQuote("it's a b")}`);
  const self = await cli(f.home, f.project.root, ["launch-line", "codex", "--json", "--exec", "self", "--", "resume"]);
  expect(self.code, self.stderr).toBe(0);
  const line = JSON.parse(self.stdout).command as string;
  expect(line.startsWith(`${shellQuote(process.execPath)} ${shellQuote(join(ROOT, "src/cli/main.js"))} --project `) || line.startsWith(`${process.execPath} ${join(ROOT, "src/cli/main.js")} --project `)).toBe(true);
  expect(line.endsWith(" codex resume")).toBe(true);
  for (const bad of [["--", "--project", "/x"], ["--", "--as", "claude-2"], ["--", "a\nb"], ["--exec", "ahub"], ["--exec", "/nonexistent/ahub"], ["--exec", f.project.root]]) {
    const out = await cli(f.home, f.project.root, ["launch-line", "claude", "--json", ...bad]);
    expect(out.code, bad.join(" ")).toBe(1);
    expect(out.stdout).toBe("");
  }
  await f.stop();
}, 60_000);

const companionV4 = JSON.parse(readFileSync(join(ROOT, "docs/contracts/companion-cli-v4.json"), "utf8")) as typeof companionV3;

test("companion launch-line v4 keeps a plain launch command's options and refuses what a shell would have to read", async () => {
  expect(companionV4.version).toBe(4);
  expect(Object.keys(companionV4.launchLine.input)).toEqual(["--exec", "--command", "--"]);
  const f = await fixture();
  const kept = await cli(f.home, f.project.root, ["launch-line", "claude", "--json", "--command", "claude --model opus --append-system-prompt 'a b'"]);
  expect(kept.code, kept.stderr).toBe(0);
  const response = JSON.parse(kept.stdout);
  expect(conform(companionV4.launchLine.response, response)).toEqual([]);
  expect(response.command).toBe(`ahub --project ${shellQuote(f.project.root)} claude --model opus --append-system-prompt 'a b'`);
  const codex = await cli(f.home, f.project.root, ["launch-line", "codex", "--json", "--command", "codex -c model_reasoning_effort=high"]);
  expect(codex.code, codex.stderr).toBe(0);
  expect(JSON.parse(codex.stdout).command).toBe(`ahub --project ${shellQuote(f.project.root)} codex -c model_reasoning_effort=high`);
  for (const bad of ["claude; x", "claude | x", "claude $(x)", "claude `x`", "claude > x", "VAR=x claude", "sudo claude"]) {
    const out = await cli(f.home, f.project.root, ["launch-line", "claude", "--json", "--command", bad]);
    expect(out.code, bad).toBe(1);
    expect(out.stdout).toBe("");
    expect(out.stderr).toContain("launch command cannot be kept");
  }
  const both = await cli(f.home, f.project.root, ["launch-line", "claude", "--json", "--command", "claude", "--", "-r"]);
  expect(both.code).toBe(2); // a usage error, as the contract's --command input says
  expect(both.stdout).toBe("");
  await f.stop();
}, 60_000);
