// #2256 T2: the instructed conductor workflow end to end, on the production CLI and daemon in a disposable repository.
// Fixture evidence only: GitHub (`gh`) and the reviewer (`arev`) are local scripts on PATH, and nothing here reaches a live service.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as core from "@staix/agent-review/core";
import { Board } from "../src/hub/board.ts";
import { personEnv } from "../src/hub/child-process.ts";
import { ControlClient, stateDirFor } from "../src/hub/control-client.ts";
import { startDaemon } from "../src/hub/daemon.ts";
import { instructionHash, type InstructionReceipts } from "../src/hub/instruction-receipt.ts";
import { memoryProjectFor, openProfileMemory } from "../src/hub/memory-profile.ts";
import { BasePeer } from "../src/hub/peers.ts";
import { realPath } from "../src/hub/project.ts";
import { matchedCapable } from "../src/hub/review-decision.ts";
import { recordHubReview } from "../src/hub/review-ledger.ts";
import { activeReviewStop, stopDecision } from "../src/hub/review-stop.ts";
import { processSignature } from "../src/pi/process-signature.ts";
import { FakeMemoryClient, startFakeMemWorker } from "./fakes/mem-worker.ts";
import { reviewGit } from "./helpers/review-fixture.ts";
import { until8000MsAt20MsWithLabel as untilSettled, untilReturnDeadlineMsSleep5P1 as untilOrDeadline } from "./helpers/until.ts";

const REPO = join(import.meta.dir, "..");
const CORE = fileURLToPath(import.meta.resolve("@staix/agent-review/core"));
const packageRoot = (specifier: string) => dirname(dirname(fileURLToPath(import.meta.resolve(specifier))));
let install = "";

// One read-only installed tree serves every test; each test gets its own repository, home and daemon.
beforeAll(() => {
  install = realPath(mkdtempSync(join(tmpdir(), "ahub-workflow-install-")));
  for (const entry of ["src", "plugins", "templates", "package.json"]) cpSync(join(REPO, entry), join(install, entry), { recursive: true });
  mkdirSync(join(install, "node_modules/@staix"), { recursive: true });
  for (const [name, specifier] of [["agent-mem", "@staix/agent-mem"], ["cli-output", "@staix/cli-output"], ["agent-review", "@staix/agent-review/core"]] as const)
    cpSync(packageRoot(specifier), join(install, "node_modules/@staix", name), { recursive: true });
});
afterAll(() => { if (install) rmSync(install, { recursive: true, force: true }); });

/** The reviewer the daemon starts: it reads its verdict from a file, because the child environment is closed. */
const fakeArev = (log: string, verdict: string) => `#!${process.execPath}
import { appendFileSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { appendPacketEvent, buildPacket, packetSettings, recordReview } from ${JSON.stringify(CORE)};
const [, , command, ...args] = process.argv;
appendFileSync(${JSON.stringify(log)}, [command, ...args].join(" ") + "\\n");
try {
  const cwd = process.cwd(), head = execFileSync("git", ["-C", cwd, "rev-parse", "HEAD"]).toString().trim();
  const bundle = buildPacket(cwd, { kind: "range", base: "origin/main", head }), settings = packetSettings(cwd, bundle);
  appendPacketEvent(cwd, bundle, settings);
  const verdict = readFileSync(${JSON.stringify(verdict)}, "utf8").trim(), implementer = args[args.indexOf("--implementer") + 1];
  recordReview(cwd, {
    v: 1, packet: { id: bundle.packet.id, subject: { head } },
    reviewer: { id: "kimi", modelFamily: "kimi", model: "k2-fixture", started: "self", sameFamilyFallback: false, implementer },
    coverage: { reviewed: bundle.packet.units.map(u => u.path), skipped: [] },
    findings: verdict === "approved" ? [] : [{ id: "bugs:case", term: "bugs", severity: "blocking", path: "source.ts", text: "fixture finding", disposition: "open", origin: "introduced" }],
    verdict, call: { ok: true },
  }, { label: "arev run", implementer });
} catch (error) { console.error(String(error && error.message || error)); process.exit(1); }
`;

/** GitHub's reads only. Any other call is logged and fails, so an attempted write would show in the log. */
const fakeGh = (log: string, pr: string) => `#!${process.execPath}
import { appendFileSync, readFileSync } from "node:fs";
const args = process.argv.slice(2), text = args.join(" ");
appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
const at = "2026-10-18T01:00:00Z";
if (args[0] === "api" && args[1] === "graphql" && text.includes("issue(number") && !text.includes("mutation"))
  console.log(JSON.stringify({ data: { repository: { issue: { number: 10, state: "OPEN", createdAt: at, updatedAt: at, lastEditedAt: at } } } }));
else if (args[0] === "pr" && args[1] === "view" && args[2] === "7") console.log(readFileSync(${JSON.stringify(pr)}, "utf8"));
else process.exit(1);
`;

async function workflow() {
  const root = realPath(mkdtempSync(join(tmpdir(), "ahub-workflow-")));
  const home = join(root, "home"), config = join(home, "claude"), cwd = join(root, "project"), bin = join(root, "bin");
  for (const dir of [home, config, cwd, bin]) mkdirSync(dir);
  const undo: (() => void | Promise<void>)[] = [() => rmSync(root, { recursive: true, force: true })];
  const close = async () => { for (const step of undo.splice(0).reverse()) await step(); };
  try {
    const arevLog = join(root, "arev.log"), ghLog = join(root, "gh.log"), verdict = join(root, "verdict"), pr = join(root, "pr.json");
    writeFileSync(arevLog, ""); writeFileSync(ghLog, ""); writeFileSync(verdict, "changes_requested");
    writeFileSync(join(bin, "arev"), fakeArev(arevLog, verdict), { mode: 0o755 });
    writeFileSync(join(bin, "gh"), fakeGh(ghLog, pr), { mode: 0o755 });

    const git = reviewGit(cwd, "throw");
    git("init", "-q", "-b", "main");
    // Untracked, as a guarded role change in a tracked file waits for a person's review instead of a reload.
    writeFileSync(join(cwd, ".git/info/exclude"), ".agenthub/\n");
    mkdirSync(join(cwd, ".agenthub"));
    // The conductor has no planner role, so every step below stands on the conductor's own authority.
    const configFile = join(cwd, ".agenthub/config.json");
    const settings = { roles: { claude: ["conductor"], codex: ["planner"] } as Record<string, string[]>, memory: { enabled: true, native: true },
      inference: { enabled: false }, mlx: { enabled: false }, task_sweep: { enabled: false }, tasks: { wip_limits: { claude: 8 } } };
    writeFileSync(configFile, JSON.stringify(settings));
    writeFileSync(join(cwd, ".agenthub/sdlc.toml"), 'mode = "enforce"\n');
    writeFileSync(join(cwd, ".agenthub/routing.toml"), readFileSync(join(REPO, "templates/routing.toml"), "utf8")
      .replaceAll('pi_backend = "mlx"', 'pi_backend = "dgx"').replace('pii = "local_only"', 'pii = "off"'));
    writeFileSync(join(cwd, "REVIEW.md"), "# Review\n");
    writeFileSync(join(cwd, "source.ts"), "export const value = 1;\n");
    writeFileSync(join(cwd, "design.md"), "---\nid: product\ntype: goal\ntitle: Product\npaths: [source.ts]\n---\nDesign.\n");
    git("add", "."); git("commit", "-qm", "base");
    const base = git("rev-parse", "HEAD");
    git("update-ref", "refs/remotes/origin/main", base);

    const keys = ["HOME", "CLAUDE_CONFIG_DIR", "AGENTHUB_HOME", "AMEM_HOME", "PATH"] as const, previous = keys.map(key => process.env[key]);
    undo.push(() => keys.forEach((key, n) => { if (previous[n] === undefined) delete process.env[key]; else process.env[key] = previous[n]; }));
    Object.assign(process.env, { HOME: home, CLAUDE_CONFIG_DIR: config, AGENTHUB_HOME: join(home, "hub"), AMEM_HOME: join(home, "mem"), PATH: bin + delimiter + process.env.PATH });
    const stateDir = stateDirFor(cwd); mkdirSync(stateDir, { recursive: true });
    for (const path of [stateDir, core.ledgerPath(cwd), process.env.AMEM_HOME!]) expect(path.startsWith(root)).toBe(true);

    const worker = startFakeMemWorker(); undo.push(() => worker.stop());
    let receipts!: InstructionReceipts;
    const daemon = await startDaemon({ cwd, stateDir, arevReview: true, memoryClient: new FakeMemoryClient(worker.url), controlPort: 0, codexAppPort: 0, codexProxyPort: 0,
      configWatch: false, piiScreen: async () => ({ label: "clear", ms: 0 }), instructedRuntimeForTest: { root: install, bun: process.execPath },
      instructionReceiptStore: store => receipts = store,
      roadmapGh: async args => {
        if (args[0] === "repo") return { code: 0, stdout: JSON.stringify({ nameWithOwner: "example/repo" }) };
        const path = args[1] ?? "", rows = path.includes("/milestones?")
          ? [{ number: 2, title: "Beta", description: "Ship the beta", due: null, url: "https://github.com/example/repo/milestone/2" }]
          : [{ number: 10, title: "Issue 10 export", url: "https://github.com/example/repo/issues/10", pr: false, milestone: 2 }];
        return { code: 0, stdout: JSON.stringify(/[?&]page=1(?:&|$)/.test(path) ? rows : []) };
      } });
    undo.push(() => daemon.stop());
    receipts.setMode("exact");
    // Attached on demand: a second online planner gives the MCP path an independent reviewer to insist on.
    const second = new class extends BasePeer { async start() { this.setState("idle"); } async stop() {} async deliver() {} }("kimi");

    const launchId = "fixture-managed-launch", session = crypto.randomUUID();
    const connect = async (options: Parameters<typeof ControlClient.connect>[1]) => { const c = await ControlClient.connect(stateDir, options); undo.push(() => c.close()); return c; };
    await connect({ role: "peer", peer: "claude", launchId });
    const conductor = await connect({ role: "tools", peer: "claude" }), planner = await connect({ role: "tools", peer: "codex" }), person = await connect({ role: "console" });
    await untilOrDeadline(() => daemon.bus.stateOf("claude") === "idle", 5000);
    expect(daemon.bus.stateOf("claude")).toBe("idle");
    const folder = join(config, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-")); mkdirSync(folder, { recursive: true });
    const transcript = join(folder, `${session}.jsonl`); writeFileSync(transcript, "");
    const { instanceId } = JSON.parse(readFileSync(join(stateDir, "status.json"), "utf8"));
    writeFileSync(join(stateDir, "claude-launch.json"), JSON.stringify({ instanceId, launchId, nativeSessionId: session, permissionHook: true,
      launcherPid: process.pid, launcherSignature: processSignature(process.pid) }), { mode: 0o600 });
    expect((await conductor.request({ t: "facts", phase: "session", sessionId: session, transcriptPath: transcript, nativeInstanceId: instanceId, nativeLaunchId: launchId })).ok).toBe(true);

    const board = new Board(join(stateDir, "hub.db")); undo.push(() => board.close());
    /** The person's typed `/agent-hub:ahub <command>`: the only source of an instruction in this fixture. */
    const typed = async (command: string, origin: "human" | "peer" = "human") => {
      const promptId = crypto.randomUUID(), created = Date.now();
      expect(receipts.pending({ session, promptId, transcript, home: config, cwd, project: cwd, peer: "claude", hash: instructionHash(command) }, created)).toBe(true);
      writeFileSync(transcript, JSON.stringify({ type: "user", uuid: crypto.randomUUID(), sessionId: session, promptId, version: "2.1.329", timestamp: new Date(created + 1).toISOString(),
        cwd, isSidechain: false, origin: { kind: origin }, message: { role: "user", content: `<command-message>agent-hub:ahub</command-message>\n<command-name>/agent-hub:ahub</command-name>\n<command-args>${command}</command-args>` } }) + "\n");
      await Bun.sleep(5);
    };
    /** AREV decisions also name their one task and operation, so a different pending command cannot satisfy them. */
    const execute = (arev?: string) => conductor.request({ t: "instruction_execute", session, ...(arev ? { arev } : {}) }, 15_000);
    const instruct = async (command: string, arev?: string) => { await typed(command); return execute(arev); };
    /** The conductor's own shell: stdin is closed, so a hidden prompt would fail instead of waiting. */
    const cli = async (...args: string[]) => {
      const child = Bun.spawn([process.execPath, join(REPO, "src/cli/main.ts"), ...args], { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe",
        env: { ...personEnv(), CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: session, AGENTHUB_PEER_ID: "claude", AGENTHUB_STATE_DIR: stateDir, AGENTHUB_PROJECT_DIR: cwd } });
      const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
      try {
        const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
        return { code, out, err };
      } finally { clearTimeout(timer); }
    };
    const task = (client: ControlClient, op: string, args: unknown = {}) => client.request({ t: "task", op, args }, 10_000);
    /** The person edits the roles on disk and confirms the reload on the console. */
    const roles = async (next: Record<string, string[]>) => {
      writeFileSync(configFile, JSON.stringify({ ...settings, roles: next }));
      const first = await person.request({ t: "settings_reload" }) as { ok: boolean; error?: string; confirmation?: { token: string } };
      const last = first.confirmation ? await person.request({ t: "settings_reload", confirm: first.confirmation.token }) : first;
      applied(last);
      expect(last).toMatchObject({ rejected: [] });
    };
    const lines = (file: string) => readFileSync(file, "utf8").trim().split("\n").filter(Boolean);
    return { root, cwd, stateDir, base, git, board, daemon, receipts, session, conductor, planner, person, typed, execute, instruct, cli, task, configFile, settings, verdict, pr, roles, secondPlanner: async () => { await roles({ claude: ["conductor"], codex: ["planner"], kimi: ["planner"] }); daemon.bus.add(second); await second.start(); },
      arevCalls: () => lines(arevLog), ghCalls: () => lines(ghLog).map(line => JSON.parse(line) as string[]), audit: () => lines(join(stateDir, "events.jsonl")).map(line => JSON.parse(line)), close };
  } catch (error) { await close(); throw error; }
}
type Workflow = Awaited<ReturnType<typeof workflow>>;

const applied = (reply: { ok?: boolean; error?: string; exitCode?: number }) => expect(reply, reply.error).toMatchObject({ ok: true });
const ran = (result: { code: number; out: string; err: string }) => expect(result.code, result.err || result.out).toBe(0);

const PLAN_REVIEW = ["--review", "full", "--reviewers", "1", "--ci", "full"];

test("AC1: milestone, spec, issue, goal, release and a reviewed plan with a blocked successor (#2256)", async () => {
  const w = await workflow();
  try {
    // The listing is what the person confirms; it writes nothing.
    const listing = await w.cli("roadmap", "import-github", "--repo", "example/repo");
    expect(listing).toMatchObject({ code: 0, out: expect.stringContaining("dry run, nothing written") });
    expect(listing.out).toContain("GitHub #2 Beta: would create; 1 issue");
    expect(w.board.milestones()).toEqual([]);
    applied(await w.instruct("run roadmap import-github --apply --repo example/repo"));
    const milestone = w.board.milestones()[0]!, id = String(milestone.id);
    expect(milestone).toMatchObject({ title: "Beta", history: [{ by: "user", event: "created", instructed: true, instructedPeer: "claude" }, { event: "linked", kind: "issue" }] });
    ran(await w.cli("roadmap", "link", id, "spec", "product"));
    applied(await w.instruct("run release new Spring Wave --goal Deliver the beta --order 1"));
    applied(await w.instruct("run release plan Spring Wave 0 start=2026-01-01 cut=2026-01-02 ship=none"));
    const release = w.board.releases()[0]!;
    expect(release).toMatchObject({ name: "Spring Wave", revision: 1 });
    ran(await w.cli("roadmap", "link", id, "release", String(release.id)));

    const steps = [{ description: "write the export", verify: "bun test" }];
    for (const title of ["write the export", "publish the export"])
      applied(await w.task(w.planner, "hub_task_propose", { title, class: "implement", backlog: true, plan: { paths: ["source.ts"], steps } }));
    const ids = w.board.list().map(row => row.id).sort((a, b) => a - b), [first, next] = ids as [number, number], row = (task: number) => w.board.get(task)!;
    for (const task of ids) ran(await w.cli("roadmap", "link", id, "task", String(task)));

    // The project goal lives in the fixture's own memory store.
    applied(await w.instruct("run goal new Ship public docs --milestone Beta"));
    const { store } = openProfileMemory({ project: memoryProjectFor(w.cwd) });
    try {
      const goal = store.goals()[0]!;
      expect(await w.cli("goal", "list")).toMatchObject({ code: 0, out: expect.stringMatching(new RegExp(`^${goal.id.slice(0, 8)} +open +Ship public docs`)) });
      applied(await w.instruct(`run goal link ${goal.id.slice(0, 8)} ${first}`));
      expect(store.goalOf(goal.id)).toMatchObject({ title: "Ship public docs", milestones: ["Beta"], links: [{ task: expect.stringContaining(`#${first}@`) }] });
    } finally { store.close(); }

    // The conductor plans rank, priority and order; the release field stays with the release's planner or the person.
    ran(await w.cli("backlog", "plan", String(first), "0", '{"priority":1}', "fixture planning"));
    ran(await w.cli("backlog", "plan", String(next), "0", JSON.stringify({ deps: [first] }), "fixture planning"));
    const refused = await w.cli("backlog", "plan", String(first), "1", JSON.stringify({ release: release.id }), "fixture planning");
    expect(refused).toMatchObject({ code: 1, err: expect.stringContaining("release's own planner or the person") });
    expect(row(first)).toMatchObject({ planningRevision: 1 });
    applied(await w.task(w.planner, "hub_backlog_plan", { id: first, revision: 1, fields: { release: release.id }, reason: "fixture planning" }));
    expect(row(first).release).toBe(release.id);
    expect(row(first).history.filter(h => h.event === "planned").map(h => h.by)).toEqual(["claude", "codex"]);

    // Only the exact planning revision is confirmed, and the plan's author cannot confirm it over MCP.
    const stale = await w.cli("sdlc", "plan-review", String(first), "1", "scope checked", ...PLAN_REVIEW);
    expect(stale).toMatchObject({ code: 1, err: expect.stringContaining("planning revision changed: current is 2") });
    await w.secondPlanner();
    const own = await w.task(w.planner, "hub_plan_review", { id: first, revision: 2, reason: "own plan", review: { scope: "full", reviewers: 1 }, ci: "full" });
    expect(own).toMatchObject({ ok: false, error: expect.stringContaining("an independent planner reviews this plan") });
    expect(row(first).sdlc?.planReview).toBeUndefined();
    ran(await w.cli("sdlc", "plan-review", String(first), "2", "scope checked", ...PLAN_REVIEW));
    ran(await w.cli("sdlc", "plan-review", String(next), "1", "scope checked", ...PLAN_REVIEW));
    expect(row(first).sdlc?.planReview).toMatchObject({ planner: "claude", planAuthor: "codex", conductorRun: true, planningRevision: 2 });

    // Ordering the task did not make the conductor the author of the plan it confirms.
    expect(row(next).sdlc?.planReview).toMatchObject({ planner: "claude", planAuthor: "codex", conductorRun: true, planningRevision: 1 });

    // The successor waits for its dependency even with a confirmed plan.
    expect(await w.cli("backlog", "pull-ready", String(next), "1", "start the successor")).toMatchObject({ code: 1, err: expect.stringContaining("waits for dependency approval") });
    expect(row(next)).toMatchObject({ state: "backlog", owner: null, deps: [first] });

    const shown = JSON.parse((await w.cli("roadmap", "show", id, "--json")).out);
    expect(shown.links.map((link: { kind: string; ref: string }) => `${link.kind}:${link.ref}`).sort()).toEqual(["issue:example/repo#10", `release:${release.id}`, "spec:product"]);
    // A conductor without the planner role sees that backlog cards exist, not which; a planner's view names them.
    expect(shown).toMatchObject({ withheld: 2, tasks: [], rollup: { tasks: { approved: 0, total: 0 } } });
    const planned = await w.task(w.planner, "hub_roadmap_show", { id: milestone.id });
    applied(planned);
    expect(JSON.parse(planned.text)).toMatchObject({ withheld: 0, tasks: ids.map(task => ({ id: task, state: "backlog", placement: { rule: "explicit" } })), rollup: { tasks: { approved: 0, total: 2 } } });
    expect(w.arevCalls()).toEqual([]);
  } finally { await w.close(); }
}, 20_000);

/** A submitted implementation task on its own branch. Direct board writes stand in for the implementer, never for the conductor. */
function submitted(w: Workflow, stopped?: { pr: number; rounds: number }) {
  w.git("checkout", "-qB", "work");
  const base = w.git("rev-parse", "origin/main"), pr = stopped?.pr;
  let head = base;
  for (let round = 1; round <= (stopped?.rounds ?? 1); round++) {
    writeFileSync(join(w.cwd, "source.ts"), `export const value = ${round + 1};\n`);
    w.git("add", "."); w.git("commit", "-qm", "work");
    head = w.git("rev-parse", "HEAD");
    if (stopped) expect(recordHubReview({ task: 1, head, reviewer: "claude", family: "claude", implementer: "codex", implementerFamily: "codex", pr: stopped.pr, verdict: "changes_requested", unmet: [], person: false,
      coverage: { reviewed: ["source.ts"] }, findings: [{ id: `bugs:case-${round}`, pass: "bugs", severity: "important", disposition: "open", rationale: "fixture" }] }, { cwd: w.cwd, base, privatePath: () => false }).kind).toBe("recorded");
  }
  const { id } = w.board.propose("user", { title: "write the export", class: "implement", refs: { commit: head } });
  w.board.update(id, "codex", "accepted", { owner: "codex", state: "in_progress" });
  const filed = w.board.update(id, "codex", "done", { owner: "codex", state: "in_review", ...(pr ? { reviewer: "claude", sdlc: { stage: "review", repo: "owner/repo", pr, head } } : {}) }, undefined, { requestHead: head });
  if (stopped) {
    const ledger = core.readLedger(w.cwd), item = { id: `bugs:case-${stopped.rounds}`, pass: "bugs" as const, severity: "important" as const, disposition: "open" as const };
    const control = stopDecision(filed, { ...core.roundSignal(ledger, stopped.pr, stopped.rounds), stop: true, record: ledger.findLast(event => event.type === "record")?.id });
    w.board.update(id, "claude", "changes_requested", { state: "changes_requested" }, "check", { reviewFindings: { head, items: [item] } }, filed.history.length, undefined, undefined, control);
  }
  const arev = async (op: string, ...args: string[]) => { const r = await w.cli("arev", String(id), op, ...args, "--json"); return { ...r, json: r.code === 0 || r.out.startsWith("{") ? JSON.parse(r.out) : undefined }; };
  /** The board event the reviewer's record produced; the owner may already have reopened the task for a fix. */
  const settled = async (event: string) => {
    const find = () => w.board.get(id)!.history.find(h => h.by === "arev" && h.event === event);
    await untilSettled(() => !!find(), `the ${event} event from arev`);
    expect(find()).toMatchObject({ reviewedHead: head });
  };
  return { id, head, base, arev, settled, row: () => w.board.get(id)! };
}

test("AC2: a named stamp and one AREV record agree across CLI, board, ledger and log (#2256)", async () => {
  // The installed AREV core is asked what it can do; no version is assumed.
  expect(matchedCapable(core)).toBe(true);
  const w = await workflow();
  try {
    const stampPlan = await w.cli("specs", "stamp-plan", "product");
    ran(stampPlan);
    const digest = /plan digest: ([a-f0-9]{64})/.exec(stampPlan.out)![1]!, design = () => readFileSync(join(w.cwd, "design.md"), "utf8");
    expect((await w.instruct(`run specs stamp --apply ${"0".repeat(64)} product`)).ok).toBe(false);
    expect(design()).not.toContain("verified-against");
    applied(await w.instruct(`run specs stamp --apply ${digest} product`));
    expect(design()).toContain(`verified-against: ${w.base}`);
    w.git("add", "."); w.git("commit", "-qm", "stamp"); w.git("update-ref", "refs/remotes/origin/main", "HEAD");

    const t = submitted(w), pins = ["--head", t.head, "--base", t.base], subject = { task: t.id, pr: "none", head: t.head, base: t.base };
    expect((await t.arev("packet")).json).toMatchObject({ ...subject, units: 1, excluded: 0 });
    expect((await t.arev("run", ...pins)).json).toMatchObject({ ...subject, status: "started" });
    await t.settled("changes_requested");
    const show = await t.arev("show"), { record, revision } = show.json;
    expect(show.json).toMatchObject({ ...subject, verdict: "changes_requested", gate: "open", findings: ["bugs:case"] });
    expect(w.arevCalls()).toHaveLength(1);
    // The hub applied the record when the run ended, so a second application is refused and appends nothing.
    const before = JSON.stringify(t.row());
    expect(await t.arev("record", ...pins, "--record", record)).toMatchObject({ code: 1, err: expect.stringContaining("AREV target unavailable") });
    expect(JSON.stringify(t.row())).toBe(before);
    expect(core.readLedger(w.cwd).map(event => event.type)).toEqual(["packet", "record"]);
    // An open gate stops the shell chain a merge would follow, and leaves the task unapproved.
    expect(await t.arev("gate")).toMatchObject({ code: 1, json: { record, gate: "open", causes: ["blocking findings remain open"] } });
    expect(t.row().state).toBe("in_progress");

    const resolve = `run arev ${t.id} resolve bugs:case --pr none --head ${t.head} --base ${t.base} --record ${record} --revision ${revision} --as accepted --rationale defer parser change`;
    await w.typed(resolve);
    expect(await t.arev("resolve")).toMatchObject({ code: 0, err: "", json: { ...subject, status: "applied", record } });

    // One actor, head and record in all four places: ledger, board, CLI and daemon log.
    const { events } = core.conductorSnapshot(w.cwd);
    expect(events.map(event => event.type)).toEqual(["packet", "record", "resolve"]);
    expect(events[1]).toMatchObject({ id: record, record: { reviewer: { id: "kimi", implementer: "codex" }, packet: { subject: { head: t.head, base: t.base } } } });
    expect(events[2]).toMatchObject({ actor: "claude", by: "agent", head: t.head, finding: "bugs:case", as: "accepted", delegation: { record, revision } });
    expect(t.row().history.at(-1)).toMatchObject({ by: "claude", event: "review decision", instructed: true, instructedPeer: "claude", note: `Matched AREV resolve at ${t.head} (accepted)` });
    expect(t.row().history.find(h => h.by === "arev" && h.event === "changes_requested")).toMatchObject({ reviewedHead: t.head, note: expect.stringContaining(record.slice(0, 8)) });
    expect(w.audit().filter(e => e.event === "review decision")).toMatchObject([{ id: t.id, by: "claude", instructed: true }]);
    expect(JSON.stringify(w.audit())).not.toContain("defer parser change");
    expect(await t.arev("gate")).toMatchObject({ code: 0, json: { record, gate: "passed", causes: [], findings: [] } });
    // The reviewer's verdict stands. Resolving a finding does not approve the task.
    expect((await t.arev("show")).json.verdict).toBe("changes_requested");
    expect(t.row().state).toBe("in_progress");
    expect(w.ghCalls()).toEqual([]);
  } finally { await w.close(); }
}, 20_000);

test("AC2: a review-stop decision binds the live PR, head and record (#2256)", async () => {
  const w = await workflow();
  try {
    w.git("remote", "add", "origin", "https://github.com/owner/repo.git");
    const t = submitted(w, { pr: 7, rounds: 5 });
    const live = (over: { headRefOid?: string } = {}) => JSON.stringify({ number: 7, state: "OPEN", headRefOid: t.head, baseRefOid: t.base, ...over });
    writeFileSync(w.pr, live());
    expect(activeReviewStop(t.row())).toBeDefined();
    const show = await t.arev("show"), { record, revision } = show.json;
    const subject = { task: t.id, pr: 7, head: t.head, base: t.base };
    expect(show.json).toMatchObject({ ...subject, held: true, gate: "open" });
    const decide = `run arev ${t.id} decide --pr 7 --head ${t.head} --base ${t.base} --record ${record} --revision ${revision} --as narrow --rationale keep the parser scope small`;
    // GitHub reports another head: the pinned decision is refused and the stop stays.
    writeFileSync(w.pr, live({ headRefOid: t.base }));
    await w.typed(decide);
    expect((await t.arev("decide")).code).not.toBe(0);
    expect(activeReviewStop(t.row())).toBeDefined();
    expect(core.conductorSnapshot(w.cwd).revision).toBe(revision);

    writeFileSync(w.pr, live());
    await w.typed(decide);
    expect(await t.arev("decide")).toMatchObject({ code: 0, err: "", json: { ...subject, status: "applied", record } });
    expect(core.conductorSnapshot(w.cwd).events.at(-1)).toMatchObject({ type: "decision", actor: "claude", by: "agent", pr: 7, head: t.head, as: "narrow", delegation: { record, revision, project: "github.com/owner/repo" } });
    expect(t.row().history.at(-1)).toMatchObject({ by: "claude", event: "review released", instructed: true, reviewRelease: { pr: 7, head: t.head, record }, note: `Matched AREV decide at ${t.head} (narrow)` });
    expect(w.audit().filter(e => e.event === "review released")).toMatchObject([{ id: t.id, by: "claude", instructed: true }]);
    // The same pins recover the applied decision, and cannot carry a different one.
    const decided = JSON.stringify([t.row(), core.conductorSnapshot(w.cwd)]);
    await w.typed(decide);
    expect(await t.arev("decide")).toMatchObject({ code: 0, json: { status: "already_applied" } });
    await w.typed(decide.replace("--as narrow", "--as split"));
    expect(await t.arev("decide")).toMatchObject({ code: 1, err: expect.stringContaining("AREV could not confirm this operation") });
    expect(JSON.stringify([t.row(), core.conductorSnapshot(w.cwd)])).toBe(decided);
    // The stop is lifted. Findings stay open, so the gate stays shut and nothing is approved.
    expect(activeReviewStop(t.row())).toBeUndefined();
    expect(await t.arev("gate")).toMatchObject({ code: 1, json: { ...subject, record, held: false, gate: "open" } });
    expect(t.row().state).toBe("changes_requested");
    expect(w.ghCalls().every(args => args[0] === "pr" && args[1] === "view")).toBe(true);
    expect(w.arevCalls()).toEqual([]);
  } finally { await w.close(); }
}, 20_000);

test("AC3: replayed, stale and peer-typed steps change nothing, and a passed gate is not release consent (#2256)", async () => {
  const w = await workflow();
  try {
    w.git("remote", "add", "origin", "https://github.com/owner/repo.git");
    applied(await w.instruct("run roadmap import-github --apply --repo example/repo"));
    applied(await w.instruct("run release new Spring Wave --goal Deliver the beta --order 1"));
    const milestone = w.board.milestones()[0]!.id, t = submitted(w), pins = ["--head", t.head, "--base", t.base];
    ran(await w.cli("roadmap", "link", String(milestone), "task", String(t.id)));
    ran(await t.arev("run", ...pins));
    await t.settled("changes_requested");
    const { record, revision } = (await t.arev("show")).json;
    const resolve = (over: { head?: string; revision?: string } = {}) => `run arev ${t.id} resolve bugs:case --pr none --head ${over.head ?? t.head} --base ${t.base} --record ${record} --revision ${over.revision ?? revision} --as accepted --rationale defer parser change`;
    const state = () => JSON.stringify([w.board.list(), w.board.get(t.id), w.board.milestones(), w.board.releases(), core.conductorSnapshot(w.cwd)]);
    const unchanged = async (label: string, reason: string, step: () => Promise<{ code: number; out: string; err: string }>) => {
      const before = state(), result = await step();
      expect(result.code, label).not.toBe(0);
      expect(result.err, label).toContain(reason);
      expect(state(), label).toBe(before);
    };

    await unchanged("no instruction", "no usable instruction receipt", () => t.arev("resolve"));
    await unchanged("peer text", "no usable instruction receipt", async () => { await w.typed(resolve(), "peer"); return t.arev("resolve"); });
    await unchanged("stale revision", "no longer current", async () => { await w.typed(resolve({ revision: "0".repeat(64) })); return t.arev("resolve"); });
    await unchanged("stale head", "AREV target unavailable", async () => { await w.typed(resolve({ head: t.base })); return t.arev("resolve"); });
    await unchanged("stale run head", "AREV target unavailable", () => t.arev("run", "--head", t.base, "--base", t.base));
    await unchanged("open gate", "", () => t.arev("gate"));

    await w.typed(resolve());
    ran(await t.arev("resolve"));
    await unchanged("used receipt", "no usable instruction receipt", () => t.arev("resolve"));
    // A fresh confirmation of the same action recovers its result without a second effect.
    const once = state();
    await w.typed(resolve());
    expect(await t.arev("resolve")).toMatchObject({ code: 0, json: { status: "already_applied" } });
    expect(state()).toBe(once);

    // The passed gate reads a review record. It says nothing about a release, and the release row stays as it was.
    const releases = JSON.stringify(w.board.releases());
    ran(await t.arev("gate"));
    await unchanged("release readiness", "claude cannot run ahub sdlc", () => w.cli("sdlc", "release", "--json"));
    w.git("tag", "v1.0.0", t.head);
    await unchanged("release push", "no matching person release authorization", () => w.cli("sdlc", "release-guard", "--", "git", "push", "origin", "v1.0.0"));
    const kinds = w.audit().map(e => e.type);
    expect(kinds).toContain("task");
    expect(kinds).not.toContain("release_authorization");
    expect(JSON.stringify(w.board.releases())).toBe(releases);

    // The roll-up follows the board's outcome, and only the person's exact words complete the milestone.
    const rollup = async () => JSON.parse((await w.cli("roadmap", "show", String(milestone), "--json")).out);
    expect((await rollup()).rollup.tasks).toEqual({ approved: 0, total: 1 });
    w.board.update(t.id, "user", "approved", { state: "approved" });
    expect((await rollup()).rollup.tasks).toEqual({ approved: 1, total: 1 });
    const complete = `run roadmap state ${milestone} done`;
    await unchanged("direct milestone completion", "claude cannot run ahub roadmap state", () => w.cli("roadmap", "state", String(milestone), "done"));
    applied(await w.instruct(complete));
    expect(await rollup()).toMatchObject({ state: "done", rollup: { tasks: { approved: 1, total: 1 } } });
    expect(w.board.milestones()[0]!.history.at(-1)).toMatchObject({ by: "user", event: "state", instructed: true, instructedPeer: "claude" });
  } finally { await w.close(); }
}, 20_000);

test("AC3: a conductor that lost its role changes nothing until the role returns (#2256)", async () => {
  const w = await workflow();
  try {
    applied(await w.instruct("run release new Spring Wave --goal Deliver the beta --order 1"));
    const t = submitted(w), state = () => JSON.stringify([w.board.list(), w.board.get(t.id), w.board.releases(), core.readLedger(w.cwd)]);
    const refused = async (label: string, step: () => Promise<{ code: number; err: string }>) => {
      const before = state(), result = await step();
      expect(result.code, label).not.toBe(0);
      expect(result.err, label).toContain("requires the explicit conductor role");
      expect(state(), label).toBe(before);
    };
    // The role is read when the instruction runs: typed under the role, refused after its loss, and valid again once it is restored.
    const plan = "run release plan Spring Wave 0 start=2026-01-01 cut=2026-01-02 ship=none";
    await w.typed(plan);
    await w.roles({ codex: ["planner"] });
    const before = state(), revoked = await w.execute();
    expect(revoked).toMatchObject({ ok: false, error: expect.stringContaining("Release instruction unavailable") });
    expect(state()).toBe(before);
    await refused("role-less planning", () => w.cli("backlog", "plan", String(t.id), "0", '{"priority":1}', "after role loss"));
    await refused("role-less review", () => t.arev("run", "--head", t.head, "--base", t.base));
    await refused("role-less resolve", async () => {
      await w.typed(`run arev ${t.id} resolve bugs:case --pr none --head ${t.head} --base ${t.base} --record ${"0".repeat(64)} --revision ${"0".repeat(64)} --as accepted --rationale defer parser change`);
      return t.arev("resolve");
    });
    expect(w.arevCalls()).toEqual([]);
    await w.roles({ claude: ["conductor"], codex: ["planner"] });
    applied(await w.instruct(plan));
    expect(w.board.releases()[0]).toMatchObject({ revision: 1 });
  } finally { await w.close(); }
}, 20_000);
