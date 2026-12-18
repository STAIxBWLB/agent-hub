import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import { DAEMON_FEATURES, PROTOCOL } from "../src/hub/control-client.ts";
import { realPath } from "../src/hub/project.ts";
import { Registry } from "../src/hub/registry.ts";
import { loadRouting } from "../src/hub/routing.ts";
import { sdlcConfig, type SdlcGh } from "../src/hub/sdlc.ts";
import { Tasks } from "../src/hub/tasks.ts";
import { personStepForm, personStepRequest } from "../src/cli/sdlc-step.ts";
import { outputCliRunner } from "./helpers/output-cli-runner.ts";

// #2279 item 1: the conductor grant is one check at the step's entry, and every recheck after an await asks again. A conductor role,
// roster membership or public turn that changes during the step ends the authority, leaving each site's own rule to refuse.
const cleanups: (() => void)[] = [];
afterEach(() => { for (const fn of cleanups.splice(0)) fn(); });
const gh: SdlcGh = async () => ({ code: 0, stdout: JSON.stringify({ data: { repository: { issue: { number: 7, state: "OPEN", createdAt: "2026-10-18T00:00:00Z", lastEditedAt: "2026-10-18T01:00:00Z" } } } }) });

function rig(opts: { onGh?: () => void; onSpec?: () => void; onHash?: () => void } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "ahub-step-2279-")), board = new Board(join(cwd, "hub.db"));
  const roster = new Set(["claude", "kimi", "codex"]), bus = new Bus({ batchMs: 0, rostered: peer => roster.has(peer) });
  const roles: Record<string, string[]> = { claude: ["conductor", "planner"], kimi: ["planner"], codex: ["implementer"] };
  // A second planner is online, so the tool's independence rule applies to the conductor as plan author.
  (bus as unknown as { stateOf: (peer: string) => string }).stateOf = () => "idle";
  // `onGh` runs inside the plan-review issue read, the last await before the reviewing authority is asked again.
  const read: SdlcGh = async (...args) => { opts.onGh?.(); return gh(...args); };
  const tasks = new Tasks({ cwd, board, bus, roles, project: "fixture", notify: () => {}, wipLimit: () => 1, routing: () => loadRouting(cwd), sdlc: { config: () => sdlcConfig({ mode: "advise" }), gh: read } });
  // `onSpec` and `onHash` run inside the two reads `recordSdlc` awaits, the spec gate and the deliverable hashing.
  const gate = tasks.specStageGate.bind(tasks);
  (tasks as unknown as { specStageGate: typeof gate }).specStageGate = async (...args) => { opts.onSpec?.(); return gate(...args); };
  const hashing = tasks as unknown as { hashClaims: (...args: unknown[]) => Promise<unknown[]> };
  const hash = hashing.hashClaims.bind(tasks);
  hashing.hashClaims = async (...args) => { opts.onHash?.(); return hash(...args); };
  const task = board.propose("user", { title: "ordinary implementation", class: "implement", backlog: true });
  board.update(task.id, "user", "lifecycle", { sdlc: { stage: "build", repo: "owner/repo", issue: 7 } });
  board.update(task.id, "claude", "planned", { plan: { steps: [{ description: "author the change" }] } });
  cleanups.push(() => { bus.closeJournal(); board.close(); rmSync(cwd, { recursive: true, force: true }); });
  return { cwd, board, tasks, task, roles, roster };
}

test("#2279 a conductor role removed during the step ends the grant at the next recheck", async () => {
  const r = rig(), revision = r.board.get(r.task.id)!.planningRevision ?? 0;
  await expect(r.tasks.conductorStep("claude", "record a plan review", "ahub sdlc plan-review", async () => {
    expect(r.tasks.isPerson("claude")).toBe(true);
    r.roles.claude = ["planner"];
    expect(r.tasks.isPerson("claude")).toBe(false);
    return r.tasks.recordPlanReview("claude", r.task.id, { revision, reason: "person asked" });
  })).rejects.toThrow("the conductor's grant to record a plan review ended while it ran");
  expect(r.board.get(r.task.id)!.sdlc?.planReview).toBeUndefined();
});

test("#2279 a conductor dropped from the roster during the step ends the grant at the next recheck", async () => {
  const r = rig(), task = r.board.propose("user", { title: "owned elsewhere", class: "implement" });
  r.board.update(task.id, "user", "assigned", { owner: "codex", reviewer: "user" });
  const before = JSON.stringify(r.board.get(task.id));
  await expect(r.tasks.conductorStep("claude", "record lifecycle evidence", "ahub sdlc record", async () => {
    r.roster.delete("claude");
    expect(r.tasks.isPerson("claude")).toBe(false);
    return r.tasks.recordSdlc("claude", task.id, { repo: "owner/repo", issue: 7 });
  })).rejects.toThrow("the conductor's grant to record lifecycle evidence ended while it ran");
  expect(JSON.stringify(r.board.get(task.id))).toBe(before);
});

test("#2279 a turn that turns private during the step ends the grant at the next recheck", async () => {
  const r = rig(), revision = r.board.get(r.task.id)!.planningRevision ?? 0;
  await expect(r.tasks.conductorStep("claude", "record a plan review", "ahub sdlc plan-review", async () => {
    (r.tasks as unknown as { d: { privateTurn?: (peer: string) => boolean } }).d.privateTurn = peer => peer === "claude";
    expect(r.tasks.isPerson("claude")).toBe(false);
    return r.tasks.recordPlanReview("claude", r.task.id, { revision, reason: "person asked" });
  })).rejects.toThrow("planner writes are unavailable during a private turn");
});

// #2279: the plan-review recheck sits after the issue read. A conductor reviewing another author's plan passes the independence rule, so without the
// recheck it would fall through to the planner role it still holds and save an ordinary planner review.
test("#2279 a conductor dropped from the roster while the issue metadata is read records no review", async () => {
  const r = rig({ onGh: () => { r.roster.delete("claude"); } });
  const task = r.board.propose("user", { title: "planned by another", class: "implement", backlog: true });
  r.board.update(task.id, "user", "lifecycle", { sdlc: { stage: "build", repo: "owner/repo", issue: 7 } });
  r.board.update(task.id, "kimi", "planned", { plan: { steps: [{ description: "someone else's plan" }] } });
  const revision = r.board.get(task.id)!.planningRevision ?? 0, before = JSON.stringify(r.board.get(task.id));
  await expect(r.tasks.conductorStep("claude", "record a plan review as the person", "ahub sdlc plan-review <task> <revision> <reason...>", () =>
    r.tasks.recordPlanReview("claude", task.id, { revision, reason: "person asked" })))
    .rejects.toThrow("the conductor's grant to record a plan review as the person ended while it ran");
  expect(r.board.get(task.id)!.sdlc?.planReview).toBeUndefined();
  expect(JSON.stringify(r.board.get(task.id))).toBe(before);
});

// #2279 review: `record` awaits the spec gate before a stage-only receipt returns, and a conductor that also holds the planner role the stage arm
// admits would record without it. The recheck sits on both sides of every await, so a grant lost during the read commits nothing.
test("#2279 a conductor role removed during the spec gate records no stage receipt", async () => {
  const r = rig({ onSpec: () => { r.roles.claude = ["planner"]; } });
  const task = r.board.propose("user", { title: "staged by the conductor", class: "implement" });
  r.board.update(task.id, "user", "assigned", { owner: "claude", reviewer: "kimi" });
  r.board.update(task.id, "claude", "planned", { plan: { steps: [{ description: "author the change" }] } });
  const before = JSON.stringify(r.board.get(task.id));
  await expect(r.tasks.conductorStep("claude", "record lifecycle evidence", "ahub sdlc record", () =>
    r.tasks.recordSdlc("claude", task.id, { stage: "implement" })))
    .rejects.toThrow("the conductor's grant to record lifecycle evidence ended while it ran");
  expect(JSON.stringify(r.board.get(task.id))).toBe(before);
});

// #2279 review: the second await is the hub's own hashing, and the claims are stripped off before it. A grant lost there must not let the receipt
// through by the owner arm or by a planner stage, and the hashed records are never committed.
test("#2279 a conductor role removed while deliverables are hashed records no receipt", async () => {
  const r = rig({ onHash: () => { r.roles.claude = ["planner"]; } });
  const task = r.board.propose("user", { title: "delivered by the conductor", class: "implement" });
  r.board.update(task.id, "user", "assigned", { owner: "claude", reviewer: "kimi" });
  mkdirSync(join(r.cwd, "deliverables"), { recursive: true });
  writeFileSync(join(r.cwd, "deliverables/a.md"), "delivered\n");
  const before = JSON.stringify(r.board.get(task.id));
  await expect(r.tasks.conductorStep("claude", "record lifecycle evidence", "ahub sdlc record", () =>
    r.tasks.recordSdlc("claude", task.id, { deliverables: [{ path: "deliverables/a.md", format: "md" }] })))
    .rejects.toThrow("the conductor's grant to record lifecycle evidence ended while it ran");
  expect(JSON.stringify(r.board.get(task.id))).toBe(before);
});

// #2279 item 2: the CLI sends the step op only to a daemon that announces it, keeps the bare task op it sent before #2269 otherwise, and a
// refusal carries the form's own follow-up command instead of a `<task>` placeholder.
const CLI = join(import.meta.dir, "../src/cli/main.ts");
// The wire's own name, spelled here rather than imported: the constant stays module-local, and a rename reds this case and the daemon list.
const STEP_FEATURE = "sdlc_person_steps";

test("#2279 the step wire exists only on a daemon that announces it, and the daemon advertises it", () => {
  expect(DAEMON_FEATURES).toContain(STEP_FEATURE);
  expect(personStepRequest("hub_sdlc_record", { id: 7 }, [], true)).toEqual({ t: "task", op: "hub_sdlc_record", args: { id: 7 } });
  expect(personStepRequest("hub_sdlc_record", { id: 7 }, ["roadmap", "questions"], true)).toEqual({ t: "task", op: "hub_sdlc_record", args: { id: 7 } });
  expect(personStepRequest("hub_sdlc_record", { id: 7 }, [STEP_FEATURE], false)).toEqual({ t: "sdlc", op: "step", tool: "hub_sdlc_record", args: { id: 7 } });
});

// #2279: the bare task op is authorized as the task owner, so only the console person keeps that fallback. A tools caller, owner or conductor,
// is given no request at all: the write would run under its own authority instead of the person's.
test("#2279 a daemon without the feature leaves a tools caller no fallback wire", () => {
  expect(personStepRequest("hub_sdlc_record", { id: 7 }, [], false)).toBeUndefined();
  expect(personStepRequest("hub_sdlc_record", { id: 7 }, ["roadmap", "questions"], false)).toBeUndefined();
});

test("#2279 a refused step is pointed at the view that shows where it stands: the task, the release train, or the lifecycle receipt", () => {
  expect(personStepForm("hub_sdlc_record")).toBe("lifecycle");
  expect(personStepForm("hub_plan_review")).toBe("task");
  expect(personStepForm("hub_release_assign")).toBe("task");
  expect(personStepForm("hub_release_cut")).toBe("release");
  expect(personStepForm("hub_release_configure")).toBe("release");
});

/** The CLI against a fake hub whose welcome reply carries (or omits) the daemon's features, as `ahub sdlc record` and `ahub sdlc train` reach it. */
function cliFixture(features?: readonly string[]) {
  const root = realPath(mkdtempSync(join(tmpdir(), "ahub-step-cli-2279-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, ".agenthub/state"); mkdirSync(stateDir, { recursive: true });
  const registry = new Registry(join(root, "home/registry.db"));
  const project = registry.register(root, stateDir); registry.close();
  const status = { projectId: project.id, pid: process.pid, cwd: root, controlPort: 0, instanceId: "sdlc-step-2279", peers: {}, tasks: {} };
  const requests: Record<string, unknown>[] = [];
  let answer: Record<string, unknown> = { ok: true, text: "recorded" };
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req, srv) { if (srv.upgrade(req)) return; return new Response("no", { status: 400 }); }, websocket: {
    message(ws, body) {
      const request = JSON.parse(String(body)); requests.push(request);
      const reply = request.t === "hello" ? { t: "welcome", cwd: root, projectId: project.id, instanceId: status.instanceId, ...(features ? { features } : {}) } : request.t === "status" ? { status } : answer;
      ws.send(JSON.stringify({ ...reply, rid: request.rid }));
    },
  } });
  cleanups.push(() => server.stop(true));
  writeFileSync(join(stateDir, "status.json"), JSON.stringify({ ...status, controlPort: server.port, protocol: PROTOCOL, ...(features ? { features } : {}) }));
  writeFileSync(join(stateDir, "control-token"), "fixture-token");
  writeFileSync(join(root, ".agenthub/config.json"), "{}");
  const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: root, env: { PATH: process.env.PATH!, HOME: root, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.test", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.test" } });
  git("init", "-q"); writeFileSync(join(root, "README.md"), "fixture\n"); git("add", "README.md"); git("commit", "-q", "-m", "fixture");
  const bin = join(root, "bin"); mkdirSync(bin);
  for (const name of ["bun", "claude", "codex", "kimi", "dot"]) writeFileSync(join(bin, name), "#!/bin/sh\ncase \"$1\" in\n  --version) echo 'fixture 1.0';;\nesac\n", { mode: 0o755 });
  const wrapper = join(root, "run.ts");
  writeFileSync(wrapper, `await import(${JSON.stringify(CLI)});`);
  const run = outputCliRunner({ root, bin, wrapper });
  return { run, requests, answer: (next: Record<string, unknown>) => { answer = next; }, sent: () => requests.filter(r => r.t === "sdlc" || r.t === "task") };
}

test("#2279 the person's own record command travels as the step op on a daemon that announces it", async () => {
  const f = cliFixture(DAEMON_FEATURES);
  const result = await f.run(["sdlc", "record", "7", '{"repo":"owner/repo","issue":7}']);
  expect(result.code, result.stderr).toBe(0);
  expect(result.stdout).toBe("recorded\n");
  expect(f.sent()).toHaveLength(1);
  expect(f.sent()[0]).toMatchObject({ t: "sdlc", op: "step", tool: "hub_sdlc_record", args: { id: 7, receipt: { repo: "owner/repo", issue: 7 } } });
  // not a keyed `task` write: the step op carries no replay key of its own
  expect(f.sent()[0]!.requestId).toBeUndefined();
});

test("#2279 a daemon without the feature gets the bare task op it always understood, and the command still works", async () => {
  const f = cliFixture();
  const result = await f.run(["sdlc", "record", "7", "{}"]);
  expect(result.code, result.stderr).toBe(0);
  expect(result.stdout).toBe("recorded\n");
  expect(f.sent()).toHaveLength(1);
  expect(f.sent()[0]).toMatchObject({ t: "task", op: "hub_sdlc_record", args: { id: 7, receipt: {} } });
});

test("#2279 a refused record prints the task's own follow-up, never a placeholder", async () => {
  const f = cliFixture(DAEMON_FEATURES);
  f.answer({ ok: false, error: "only the person or the current configured conductor may record lifecycle evidence; ask the person to run ahub sdlc record in a terminal" });
  const result = await f.run(["sdlc", "record", "7", "{}"]);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("ahub sdlc status 7");
  expect(result.stderr).not.toContain("<task>");
});

// #2279 review: a console retrying `plan-review` after a stale revision needs the revision the task actually stands at, and the next line must be that
// one command. The explanation belongs on the message line, because a copied `next` starting with prose runs nothing.
test("#2279 a refused plan-review points at the task's own revision and keeps the next line copyable", async () => {
  const f = cliFixture(DAEMON_FEATURES);
  f.answer({ ok: false, error: "task #7 is at planning revision 2; retry with that revision" });
  const result = await f.run(["sdlc", "plan-review", "7", "1", "person asked"]);
  expect(result.code).toBe(1);
  const lines = result.stderr.trimEnd().split("\n");
  expect(lines[0]).toContain("task #7 is at planning revision 2; retry with that revision; run ahub task show 7 to see where it stands, then retry");
  expect(lines.at(-1)).toMatch(/^\s+(?:->|→) ahub task show 7$/);
  expect(f.sent()[0]).toMatchObject({ t: "sdlc", op: "step", tool: "hub_plan_review", args: { id: 7, revision: 1 } });
});

// #2279 review: `ahub sdlc train report` is a console-only form that refuses a release holding private work, so a refused train step sends the console
// person to the release list, which prints every release's revision in every scope.
test("#2279 a refused train step points at the release list that prints its revision, not the task's receipt", async () => {
  for (const args of [["sdlc", "train", "cut", "3", "1"], ["sdlc", "train", "configure", "3", "1", "{}"]]) {
    const f = cliFixture(DAEMON_FEATURES);
    f.answer({ ok: false, error: "release 3 is at revision 2; retry with that revision" });
    const result = await f.run(args);
    expect(result.code, String(args)).toBe(1);
    expect(result.stderr, String(args)).toContain("run ahub release list to see the release's revision, then retry");
    expect(result.stderr.trimEnd().split("\n").at(-1), String(args)).toMatch(/^\s+(?:->|→) ahub release list$/);
    expect(result.stderr, String(args)).not.toContain("ahub sdlc train report");
    expect(f.sent()[0], String(args)).toMatchObject({ t: "sdlc", op: "step", args: { id: 3, revision: 1 } });
  }
});

// #2279: `sdlc record` is conductor-class command access, so a tools peer reaches the step branch. On a daemon that does not announce the step op
// it must be refused before anything is sent, for the task's owner as well as for the configured conductor.
test("#2279 a featureless daemon refuses an agent's record before it sends anything", async () => {
  for (const peer of ["codex", "claude"]) {
    const f = cliFixture();
    const result = await f.run(["sdlc", "record", "7", "{}"], { AGENTHUB_PEER_ID: peer });
    expect(result.code, peer).toBe(1);
    expect(result.stderr, peer).toContain("this hub does not announce the SDLC step op");
    expect(result.stderr, peer).toContain("upgrade the hub first");
    expect(result.stderr, peer).toContain("ahub sdlc status 7");
    expect(f.sent(), peer).toHaveLength(0);
  }
});

// #2279: a conductor told to run a step in its own session is handed the fully populated form for the person's terminal, and the refusal still
// carries that same copyable command as its next line. The list is named beside it, because `train report` cannot show a private release's revision.
test("#2279 an agent's refused step names the fully populated command the person should run", async () => {
  const f = cliFixture(DAEMON_FEATURES);
  f.answer({ ok: false, error: "only the person or the current configured conductor may cut a release train; ask the person to run ahub sdlc train cut in a terminal" });
  const result = await f.run(["sdlc", "train", "cut", "3", "1"], { AGENTHUB_PEER_ID: "claude" });
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("ask the person to run ahub sdlc train report 3 in a terminal");
  expect(result.stderr).toContain("ahub sdlc train report 3 in a terminal, or read ahub release list for the revision");
  expect(result.stderr.trimEnd().split("\n").at(-1)).toMatch(/^\s+(?:->|→) ahub sdlc train report 3$/);
  // the daemon still saw the step, so the refusal is the daemon's own authority rule and not a client-side guess
  expect(f.sent()[0]).toMatchObject({ t: "sdlc", op: "step", tool: "hub_release_cut", args: { id: 3, revision: 1 } });
});

// #2279 review: a lost reply is not a refusal. The step carries no replay key and `plan-review` writes before it reports, so the caller reads the
// receipt first and retries only if that write is absent. `ControlClient` spells the loss three ways and each one reaches the same arm.
test("#2279 a lost reply to a step reads the receipt before any retry", async () => {
  const cases: [string[], string, string][] = [
    [["sdlc", "plan-review", "7", "1", "person asked"], "no answer from the hub within 30 s", "ahub task show 7"],
    [["sdlc", "plan-review", "7", "1", "person asked"], "hub connection closed", "ahub task show 7"],
    [["sdlc", "train", "cut", "3", "1"], "hub request could not be sent", "ahub release list"],
  ];
  for (const [args, lost, read] of cases) {
    const f = cliFixture(DAEMON_FEATURES);
    f.answer({ ok: false, error: lost });
    const result = await f.run(args);
    expect(result.code, lost).toBe(1);
    expect(result.stderr, lost).toContain(`${lost}; the step may already be recorded: read ${read}`);
    expect(result.stderr, lost).toContain("retry only if");
    expect(result.stderr, lost).not.toContain("then retry");
    expect(result.stderr.trimEnd().split("\n").at(-1), lost).toMatch(new RegExp(`^\\s+(?:->|→) ${read}$`));
    expect(f.sent(), lost).toHaveLength(1);
  }
});
