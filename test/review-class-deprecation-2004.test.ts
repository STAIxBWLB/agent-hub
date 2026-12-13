import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COMPAT } from "../src/adapters/compat.ts";
import { reviewerRoleRow, rolesRow } from "../src/cli/role-doctor.ts";
import { Board } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import { USER, type Envelope } from "../src/hub/envelope.ts";
import { BasePeer } from "../src/hub/peers.ts";
import { realPath } from "../src/hub/project.ts";
import { assign, parseOverlay, parseRouting } from "../src/hub/routing.ts";
import { Tasks } from "../src/hub/tasks.ts";
import { VERSION } from "../src/version.ts";

const base = '[local]\nfixed_model = "coding"\n[classes.implement]\npeers = ["codex"]\n';

test("#2004 item 3b: a [classes.review] table loads, still parses, and yields exactly one deprecation notice naming the table", () => {
  const routing = parseRouting(base + '[classes.review]\npeers = ["claude"]\n');
  expect(routing.classes.review?.peers).toEqual(["claude"]);
  const notices = (routing.retired ?? []).filter(line => line.includes("[classes.review]"));
  expect(notices).toHaveLength(1);
  expect(notices[0]).toContain("delete the [classes.review] table");
  expect(routing.retired).toHaveLength(1);
});

test("#2004 item 3b: no notice without the table, and none for the unmodified shipped template", () => {
  expect(parseRouting(base).retired ?? []).toEqual([]);
  const template = readFileSync(new URL("../templates/routing.toml", import.meta.url), "utf8");
  expect(parseRouting(template).retired ?? []).toEqual([]);
});

test("#2004 follow-up: a [classes.review] table that only the machine-local overlay sets is named once, the shipped template included", () => {
  const template = readFileSync(new URL("../templates/routing.toml", import.meta.url), "utf8");
  const overlay = { classes: { review: { peers: ["claude"] } } };
  for (const text of [base, template, base + '[classes.review]\npeers = ["claude"]\n']) {
    const routing = parseRouting(text, overlay);
    const notices = (routing.retired ?? []).filter(line => line.includes("[classes.review]"));
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("routes nothing");
    expect(routing.classes.review?.peers).toEqual(["claude"]);
  }
});

test("#2004 follow-up: an empty [classes.review] table in the machine-local overlay is still named", () => {
  const routing = parseRouting(base, parseOverlay("[classes.review]\n"));
  const notices = (routing.retired ?? []).filter(line => line.includes("[classes.review]"));
  expect(notices).toHaveLength(1);
  expect(notices[0]).toContain("routes nothing");
});

test("#2004 item 3b: an overlay without the table keeps the shipped template quiet", () => {
  const template = readFileSync(new URL("../templates/routing.toml", import.meta.url), "utf8");
  expect(parseRouting(template, { classes: { implement: { peers: ["codex"] } } }).retired ?? []).toEqual([]);
});

test("#2004 item 4: doctor's reviewer row calls a holder audit-only, and nobody holding the role gets no row and no warning", () => {
  const row = reviewerRoleRow({ claude: ["planner"], codex: ["reviewer"] });
  expect(row).toContain("audit-only");
  expect(row).toContain("hub_audit_report");
  expect(row).not.toContain("deprecated");
  expect(reviewerRoleRow({ claude: ["planner"] })).toBeUndefined();
  const roles = rolesRow({ roles: { claude: ["planner"] }, startMode: () => undefined, rostered: () => true });
  expect(roles.ok).toBe(true);
  expect(roles.detail).not.toContain("reviewer can run");
});

test("#2004: the shipped template has no [classes.review] table, and the default file an earlier release wrote prints one notice", () => {
  const template = readFileSync(new URL("../templates/routing.toml", import.meta.url), "utf8");
  expect(parseRouting(template).classes.review).toBeUndefined();
  const earlier = template.replace("[classes.summarize]\n", '[classes.review]\npeers = ["claude", "codex"]\nlocal_allowed = false\n\n[classes.summarize]\n');
  expect(earlier).not.toBe(template);
  const retired = parseRouting(earlier).retired ?? [];
  expect(retired).toHaveLength(1);
  expect(retired[0]).toContain("delete the [classes.review] table");
});

test("#2004: pi and local own a review-class card only when [classes.review] sets local_allowed = true", () => {
  const card = { class: "review" as const, signals: [], title: "Review work", detail: "", refs: {} };
  const owner = (text: string, peer: string) => assign(card, { [peer]: "idle" }, parseRouting(text), { candidates: [peer], namedOwner: peer });
  for (const peer of ["pi", "local"]) {
    for (const text of [base, base + '[classes.review]\npeers = []\n', ...["false", '"false"', '"true"', "0", "1"].map(value => `${base}[classes.review]\npeers = []\nlocal_allowed = ${value}\n`)]) {
      const refused = owner(text, peer);
      expect(refused.owner, `${peer}: ${text}`).toBeUndefined();
      expect(refused.trace.join("\n")).toContain("needs local_allowed = true (unquoted) under [classes.review] in .agenthub/routing.toml");
    }
    expect(owner(base + "[classes.review]\npeers = []\nlocal_allowed = true\n", peer).owner).toBe(peer);
  }
  expect(owner(base, "codex").owner).toBe("codex");
  // Another class without an entry keeps its default: pi and local stay eligible.
  expect(assign({ ...card, class: "test" }, { local: "idle" }, parseRouting(base), { candidates: ["local"], namedOwner: "local" }).owner).toBe("local");
});

class IdlePeer extends BasePeer {
  async start() { this.setState("idle"); }
  async stop() { this.setState("offline"); }
  async deliver(_envs: Envelope[]) {}
}

test("#2004: a review card whose named owner is paused or leaves the roster moves to pi or local only with the boolean opt-in", async () => {
  for (const peer of ["pi", "local"]) for (const value of [undefined, "false", '"true"', "true"]) for (const relay of ["roster", "pause"] as const) {
    const dir = mkdtempSync(join(tmpdir(), "ahub-review-relay-"));
    const board = new Board(join(dir, "hub.db")), bus = new Bus({ batchMs: 0 });
    const peers = ["codex", peer].map(id => new IdlePeer(id));
    try {
      for (const each of peers) { await each.start(); bus.add(each); }
      const routing = parseRouting(base + (value ? `[classes.review]\npeers = []\nlocal_allowed = ${value}\n` : ""));
      const tasks = new Tasks({ board, bus, cwd: dir, project: "fixture", routing: () => routing, notify: () => {} });
      const card = await tasks.propose(USER, { title: "Review work", class: "review", owner: "codex" });
      expect(card.owner).toBe("codex");
      const label = `${relay} ${peer} local_allowed=${value}`, to = value === "true" ? peer : null;
      if (relay === "roster") expect(tasks.rosterPreview("codex").find(row => row.id === card.id)?.to, label).toBe(to);
      await (relay === "roster" ? tasks.reassignForRoster("codex") : tasks.reassignForPause("codex", undefined));
      // With nobody eligible a roster removal keeps the owner and a budget pause leaves the card unowned.
      expect(board.get(card.id)!.owner, label).toBe(to ?? (relay === "roster" ? "codex" : null));
    } finally {
      for (const each of peers) await each.stop();
      bus.closeJournal(); board.close(); rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("#2004: an offer an older hub left to pi or local is accepted or filed done only with the boolean opt-in", async () => {
  for (const peer of ["pi", "local"]) for (const value of [undefined, "false", '"true"', "true"]) for (const by of [peer, USER]) for (const step of ["accept", "done"] as const) {
    const dir = mkdtempSync(join(tmpdir(), "ahub-review-offer-")), file = join(dir, "hub.db"), label = `${by} ${step} ${peer} local_allowed=${value}`;
    const before = new Board(file), { id } = before.propose(USER, { title: "Review work", class: "review" });
    before.update(id, "hub", "assigned", { owner: peer });
    before.close();
    const board = new Board(file), bus = new Bus({ batchMs: 0 }), owner = new IdlePeer(peer);
    try {
      await owner.start(); bus.add(owner);
      expect(board.get(id)).toMatchObject({ state: "proposed", owner: peer });
      const routing = parseRouting(base + (value ? `[classes.review]\npeers = []\nlocal_allowed = ${value}\n` : ""));
      const tasks = new Tasks({ board, bus, cwd: dir, project: "fixture", routing: () => routing, notify: () => {} });
      const run = (async () => step === "accept" ? tasks.accept(by, id) : tasks.done(by, id, "reviewed"))();
      if (value === "true") { await run; expect(board.get(id)!.state, label).not.toBe("proposed"); continue; }
      await expect(run, label).rejects.toThrow("needs local_allowed = true (unquoted)");
      expect(board.get(id), label).toMatchObject({ state: "proposed", owner: peer });
    } finally { await owner.stop(); bus.closeJournal(); board.close(); rmSync(dir, { recursive: true, force: true }); }
  }
});

test("#2004: an opt-in removed while hub_task_done is still checking refuses the offer before it starts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahub-review-revoked-")), board = new Board(join(dir, "hub.db")), bus = new Bus({ batchMs: 0 }), owner = new IdlePeer("pi");
  try {
    await owner.start(); bus.add(owner);
    const { id } = board.propose(USER, { title: "Review work", class: "review" });
    board.update(id, "hub", "assigned", { owner: "pi" });
    let routing = parseRouting(`${base}[classes.review]\npeers = []\nlocal_allowed = true\n`);
    const run = new Tasks({ board, bus, cwd: dir, project: "fixture", routing: () => routing, notify: () => {} }).done("pi", id, "reviewed");
    routing = parseRouting(base); // the entry check has passed; the summary screen is awaited
    await expect(run).rejects.toThrow(`release it with hub_task_decline, then the person or the conductor names the owner: ahub task assign ${id} <peer>`);
    expect(board.get(id)).toMatchObject({ state: "proposed", owner: "pi" });
  } finally { await owner.stop(); bus.closeJournal(); board.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("#2004: a review card pi or local already started keeps its owner without the opt-in", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahub-review-started-")), board = new Board(join(dir, "hub.db")), bus = new Bus({ batchMs: 0 }), owner = new IdlePeer("pi");
  try {
    await owner.start(); bus.add(owner);
    const { id } = board.propose(USER, { title: "Review work", class: "review" });
    board.update(id, "hub", "assigned", { owner: "pi" }); board.update(id, "pi", "accepted", { state: "in_progress" });
    await new Tasks({ board, bus, cwd: dir, project: "fixture", routing: () => parseRouting(base), notify: () => {} }).done("pi", id, "reviewed");
    expect(board.get(id)).toMatchObject({ owner: "pi", state: "approved" }); // no reviewer on this card
  } finally { await owner.stop(); bus.closeJournal(); board.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("#2004: doctor shows an earlier default file's [classes.review] notice as a note, and other retired settings still fail", async () => {
  const root = realPath(mkdtempSync(join(tmpdir(), "ahub-review-table-")));
  const review = '[classes.review]\npeers = ["claude", "codex"]\n';
  try {
    expect(Bun.spawnSync(["git", "init", "-q"], { cwd: root }).exitCode).toBe(0);
    mkdirSync(join(root, ".agenthub")); mkdirSync(join(root, "bin")); mkdirSync(join(root, "user"));
    writeFileSync(join(root, ".agenthub/config.json"), "{}");
    writeFileSync(join(root, ".agenthub/config.local.json"), JSON.stringify({ memory: { enabled: false }, mlx: { enabled: false }, omniroute: { urls: [] } }));
    // A healthy machine: this Bun, the hub's own plugin, a gateway key, and no other agent CLI on PATH.
    writeFileSync(join(root, "plugins.json"), JSON.stringify([{ id: "agent-hub@agent-hub", scope: "user", version: VERSION, installPath: join(import.meta.dir, "../plugins/agent-hub") }]));
    symlinkSync(process.execPath, join(root, "bin/bun"));
    writeFileSync(join(root, "bin/claude"), `#!/bin/sh\ncase "$1" in --version) echo "${COMPAT["claude-implementer"].verified.at(-1)} (Claude Code)";; plugin) /bin/cat '${join(root, "plugins.json")}';; esac\n`, { mode: 0o755 });
    const wrapper = join(root, "doctor.ts");
    writeFileSync(wrapper, `globalThis.fetch = (() => Promise.resolve(new Response("fixture unavailable", { status: 503 }))); await import(${JSON.stringify(join(import.meta.dir, "../src/cli/main.ts"))});`);
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: join(root, "user"), AGENTHUB_HOME: join(root, "home"), AMEM_HOME: join(root, "mem"), PATH: `${join(root, "bin")}:/usr/bin:/bin`, OMNIROUTE_API_KEY: "fixture" };
    for (const marker of ["AGENTHUB_PEER_ID", "AGENTHUB_CHANNEL", "AGENTHUB_DELIVERY_ONLY", "CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "AGENTHUB_PROJECT_DIR", "AGENTHUB_STATE_DIR", "AGENTHUB_INSTANCE_ID", "AGENTHUB_LAUNCH_ID", "AGENTHUB_OMNIROUTE_URL", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "KIMI_CODE_HOME", "QWEN_HOME", "JCODE_HOME", "PI_CODING_AGENT_DIR"]) delete env[marker];
    const doctor = async (table: string) => {
      writeFileSync(join(root, ".agenthub/routing.toml"), base + table);
      const child = Bun.spawn([process.execPath, wrapper, "doctor", "--json"], { cwd: root, env, stdout: "pipe", stderr: "pipe" });
      const [stdout, , exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      const rows = JSON.parse(stdout) as { name: string; level: string; detail: string }[];
      return { exit, failed: rows.filter(row => row.level === "fail").map(row => row.name), retired: rows.filter(row => row.name === "retired setting").map(row => [row.detail.split(" ")[0], row.level]).sort() };
    };
    for (const policy of ["local_allowed = false\n", "local_allowed = true\n"]) {
      expect(await doctor(review + policy)).toEqual({ exit: 0, failed: [], retired: [["[classes.review]", "unknown"]] });
    }
    expect(await doctor(review + 'local_allowed = false\n[targets.old]\nid = "coding"\n')).toEqual({ exit: 1, failed: ["retired setting"], retired: [["[classes.review]", "unknown"], ["[targets]", "fail"]] });
  } finally { rmSync(root, { recursive: true, force: true }); }
});
