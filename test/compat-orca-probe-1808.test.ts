import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { COMPAT } from "../src/adapters/compat.ts";
import { orcaDoctorRow, orcaLastChecked, readOrcaProbe } from "../src/cli/orca-probe.ts";
import { realPath } from "../src/hub/project.ts";

// #1808 T4 (AC5). Fakes only: a runner that answers from a table, and a fixture `orca` script in a temp dir. No real Orca is started and the real Orca directory is never on PATH.
const terminal = { handle: "term-1", incarnationId: "inc-1", worktreeId: "wt-1", worktreePath: "/p", connected: true };
const worktree = { id: "wt-1", path: "/p", isArchived: false };
const ok = (result: unknown) => JSON.stringify({ ok: true, result });
type Runner = Parameters<typeof readOrcaProbe>[0];
function runner(answers: Record<string, { code?: number; stdout?: string } | "throw">): { run: Runner; calls: string[][] } {
  const calls: string[][] = [];
  return { calls, run: async argv => {
    calls.push(argv);
    const answer = answers[argv.slice(0, 2).join(" ")] ?? answers[argv[0]!];
    if (answer === "throw") throw new Error("spawn failed");
    return { code: answer?.code ?? 1, stdout: answer?.stdout };
  } };
}

/** The two pure checks, reached through the one public probe so no export exists for tests only. `undefined` stands for a command that did not answer. */
const answerOf = (value: unknown) => value === undefined ? { code: 1, stdout: "" } : { code: 0, stdout: JSON.stringify(value) };
async function orcaShapeProblems(terminals: unknown, worktrees: unknown, roots: readonly string[] = ["/p"]): Promise<string[]> {
  return (await readOrcaProbe(async argv => argv[0] === "--version" ? { code: 0, stdout: "1.4.250" } : answerOf(argv[0] === "terminal" ? terminals : worktrees), roots)).problems;
}
async function orcaVersionIsNewer(version: string | undefined): Promise<boolean> {
  return (await readOrcaProbe(async argv => argv[0] === "--version" ? (version === undefined ? { code: 1, stdout: "" } : { code: 0, stdout: version }) : { code: 1, stdout: "" }, [])).newer;
}
const healthy = { "--version": { code: 0, stdout: "1.4.250\n" }, "terminal list": { code: 0, stdout: ok({ terminals: [terminal] }) }, "worktree list": { code: 0, stdout: ok({ worktrees: [worktree] }) } };

test("orca-cli is a watched entry: gate observe, both receipts, never refuses", async () => {
  expect(COMPAT["orca-cli"].gate).toBe("observe");
  expect([...COMPAT["orca-cli"].verified]).toEqual(["1.4.245", "1.4.250"]);
  expect(orcaLastChecked()).toBe("1.4.250");
  const { assessVersion } = await import("../src/adapters/compat.ts");
  expect(assessVersion("orca-cli", "1.4.281", [])).toMatchObject({ ok: true, state: "observed" });
  expect(assessVersion("orca-cli", undefined, [])).toMatchObject({ ok: true, state: "observed" });
});

test("a newer Orca than the last one checked is noted, an equal, older or unreadable one is not", async () => {
  expect(await orcaVersionIsNewer("1.4.281")).toBe(true);
  expect(await orcaVersionIsNewer("1.5.0")).toBe(true);
  expect(await orcaVersionIsNewer("2.0.0")).toBe(true);
  expect(await orcaVersionIsNewer("1.4.250")).toBe(false);
  expect(await orcaVersionIsNewer("1.4.245")).toBe(false);
  expect(await orcaVersionIsNewer("1.3.999")).toBe(false);
  expect(await orcaVersionIsNewer(undefined)).toBe(false);
  expect(await orcaVersionIsNewer("1.4.281-beta")).toBe(false);
});

test("AC5: a terminal list that lacks a field the recovery reads is a problem naming the field, never a value", async () => {
  for (const field of ["handle", "incarnationId", "worktreeId"] as const) {
    const { [field]: _gone, ...rest } = terminal;
    const problems = await orcaShapeProblems({ ok: true, result: { terminals: [terminal, rest] } }, { ok: true, result: { worktrees: [worktree] } });
    expect(problems).toEqual([`orca terminal list --json: field ${field} is missing or not text on 1 of 2 rows`]);
  }
  const { worktreePath: _p, ...noPath } = terminal;
  expect(await orcaShapeProblems({ ok: true, result: { terminals: [noPath] } }, undefined)).toEqual(["orca terminal list --json: field worktreePath or projectRoot is missing or not text on 1 of 1 rows"]);
  expect(await orcaShapeProblems({ ok: true, result: { terminals: [{ ...noPath, projectRoot: "/p" }] } }, undefined)).toEqual([]);
  expect(await orcaShapeProblems({ ok: true, result: { terminals: [{ ...terminal, handle: 7 }] } }, undefined)).toEqual(["orca terminal list --json: field handle is missing or not text on 1 of 1 rows"]);
  expect(await orcaShapeProblems({ ok: true, result: { terminals: "none" } }, undefined)).toEqual(["orca terminal list --json: the answer has no terminals or items list"]);
  expect(await orcaShapeProblems(undefined, { ok: true, result: { worktrees: [{ id: "x" }] } })).toEqual(["orca worktree list --json: field path is missing or not text on 1 of 1 rows"]);
  const text = JSON.stringify(await orcaShapeProblems({ ok: true, result: { terminals: [{ handle: "secret-handle-value" }] } }, undefined));
  expect(text).not.toContain("secret-handle-value");
});

test("an empty list, optional fields and extra fields are not problems", async () => {
  expect(await orcaShapeProblems({ ok: true, result: { terminals: [] } }, { ok: true, result: { worktrees: [] } })).toEqual([]);
  expect(await orcaShapeProblems({ ok: true, result: { terminals: [{ ...terminal, agentIdentity: null, orphaned: true, brandNew: { x: 1 } }] } }, { ok: true, result: { worktrees: [{ ...worktree, extra: 1 }] } })).toEqual([]);
});

// #2353: the shape check covers only the rows the recovery acts on: a disconnected pane, and a row whose worktree is
// neither the project root nor inside it, is never closed or restored. The fixture is shaped like an Orca 1.4.315
// `terminal list` answer, which leaves `incarnationId` out of a pane that is no longer connected.
const otherProject = "/q";
const instanceWorktree = `${terminal.worktreePath}${sep}.worktrees${sep}impl`;
// The separator this host does not use: a backslash is a separator on Windows and a plain character in a POSIX name.
const foreignSeparator = sep === "/" ? "\\" : "/";
const deadPane = { handle: "term-dead", worktreeId: "wt-dead", worktreePath: otherProject, connected: false };
const terminalsOf = (rows: unknown[]) => ({ ok: true, result: { terminals: rows } });

test("#2353 AC1: a disconnected row that lacks incarnationId is not a problem, of this project or of another", async () => {
  expect(await orcaShapeProblems(terminalsOf([deadPane, { ...deadPane, worktreePath: "/p" }, { ...deadPane, worktreePath: instanceWorktree }]), undefined)).toEqual([]);
  // A disconnected pane the probe cannot place at all is not acted on either, so its missing path is not a problem.
  expect(await orcaShapeProblems(terminalsOf([{ handle: "h", worktreeId: "w", connected: false }]), undefined)).toEqual([]);
});

test("#2353 AC2: a row of another project is not checked, whatever it lacks", async () => {
  for (const row of [{ worktreePath: otherProject }, { connected: true, worktreePath: otherProject }, { connected: true, projectRoot: otherProject, handle: 7 }, { worktreePath: "/p2", projectRoot: "/p" }]) {
    // `/p2` is the sibling of `/p`, not inside it.
    expect([row, await orcaShapeProblems(terminalsOf([row]), undefined)]).toEqual([row, []]);
  }
});

test("#2353 review: only this host's separator makes a path inside the root, so a name that merely starts with the root is a sibling", async () => {
  // `/p<sep>2` is the sibling `/p2`; `/p\2` is a sibling on POSIX, where a backslash is an ordinary file-name character.
  for (const sibling of [`${terminal.worktreePath}${foreignSeparator}2`, `${terminal.worktreePath}2`]) {
    expect([sibling, await orcaShapeProblems(terminalsOf([{ handle: "h", worktreeId: "w", worktreePath: sibling, connected: true }]), undefined)]).toEqual([sibling, []]);
  }
  // The reverse direction is unchanged: this host's own separator still makes a child worktree part of the project.
  expect(await orcaShapeProblems(terminalsOf([{ handle: "h", worktreeId: "w", worktreePath: instanceWorktree, connected: true }]), undefined)).toEqual(["orca terminal list --json: field incarnationId is missing or not text on 1 of 1 rows"]);
});

test("#2353 AC3: a connected row of this project is still a problem when it lacks a field the recovery reads", async () => {
  for (const field of ["handle", "incarnationId", "worktreeId", "worktreePath"] as const) {
    const { [field]: _gone, ...rest } = terminal;
    expect([field, await orcaShapeProblems(terminalsOf([rest]), undefined)]).toEqual([field, [`orca terminal list --json: field ${field === "worktreePath" ? "worktreePath or projectRoot" : field} is missing or not text on 1 of 1 rows`]]);
  }
  // A managed instance worktree inside the project is acted on too, and a row of another project is not counted in that total.
  expect(await orcaShapeProblems(terminalsOf([{ handle: "h", worktreeId: "w", worktreePath: instanceWorktree, connected: true }, { ...deadPane, connected: true }]), undefined)).toEqual(["orca terminal list --json: field incarnationId is missing or not text on 1 of 1 rows"]);
});

test("#2353 AC4: a row whose project cannot be told is checked, unless it is disconnected", async () => {
  expect(await orcaShapeProblems(terminalsOf([{ handle: "h", incarnationId: "i", worktreeId: "w", connected: true }]), undefined)).toEqual(["orca terminal list --json: field worktreePath or projectRoot is missing or not text on 1 of 1 rows"]);
  expect(await orcaShapeProblems(terminalsOf([{ handle: "h", incarnationId: "i", worktreeId: "w", connected: false }]), undefined)).toEqual([]);
});

test("#2353 AC5: the doctor row and the probe answer the same for a 1.4.315 answer with another project's dead panes", async () => {
  const answer = (version: string) => ({ ...healthy, "--version": { code: 0, stdout: `${version}\n` }, "terminal list": { code: 0, stdout: ok({ terminals: [terminal, deadPane] }) } });
  const newer = await readOrcaProbe(runner(answer("1.4.315")).run, ["/p"]);
  expect(newer.problems).toEqual([]);
  expect(orcaDoctorRow(newer).ok).not.toBe(false); // 1.4.315 is newer than the last receipt: a note, never a refusal
  expect(orcaDoctorRow(await readOrcaProbe(runner(answer("1.4.250")).run, ["/p"]))).toMatchObject({ ok: true, name: "orca cli" });
});

test("an answer that is not Orca's ok:true JSON is unreadable, never a shape problem", async () => {
  const { run } = runner({ ...healthy, "terminal list": { code: 1, stdout: JSON.stringify({ ok: false, error: { code: "runtime_unavailable" } }) }, "worktree list": { code: 0, stdout: "not json" } });
  const result = await readOrcaProbe(run, ["/p"]);
  expect(result.problems).toEqual([]);
  expect(result.unreadable).toEqual(["orca terminal list --json", "orca worktree list --json"]);
  expect(orcaDoctorRow(result)).toMatchObject({ ok: undefined });
  const thrown = await readOrcaProbe(runner({ "--version": "throw", "terminal list": "throw", "worktree list": "throw" }).run, []);
  expect(thrown).toMatchObject({ newer: false, problems: [], unreadable: ["orca --version", "orca terminal list --json", "orca worktree list --json"] });
});

test("the probe runs exactly three read-only commands, in order, and nothing else", async () => {
  const { run, calls } = runner(healthy);
  const result = await readOrcaProbe(run, ["/p"]);
  expect(calls).toEqual([["--version"], ["terminal", "list", "--json"], ["worktree", "list", "--json"]]);
  expect(result).toEqual({ version: "1.4.250", newer: false, problems: [], unreadable: [] });
  expect(orcaDoctorRow(result)).toMatchObject({ ok: true, name: "orca cli" });
});

test("AC5 doctor row: a missing field fails and names it, a newer version warns, a healthy one passes", async () => {
  const bad = await readOrcaProbe(runner({ ...healthy, "terminal list": { code: 0, stdout: ok({ terminals: [{ handle: "h", worktreeId: "w", worktreePath: "/p" }] }) } }).run, ["/p"]);
  const row = orcaDoctorRow(bad);
  expect(row.ok).toBe(false);
  expect(row.detail).toContain("field incarnationId is missing or not text on 1 of 1 rows");
  expect(row.detail).not.toContain("1.4.250: 1.4.250");
  const newer = orcaDoctorRow(await readOrcaProbe(runner({ ...healthy, "--version": { code: 0, stdout: "1.4.281\n" } }).run, ["/p"]));
  expect(newer.ok).toBeUndefined();
  expect(newer.detail).toContain("1.4.281 is newer than 1.4.250");
});

// The real `ahub doctor` over a fixture orca on PATH. The real Orca directory is never on PATH here.
async function doctor(orcaScript: string | undefined) {
  const root = realPath(mkdtempSync(join(tmpdir(), "ahub-orca-doctor-")));
  try {
    mkdirSync(join(root, ".agenthub")); mkdirSync(join(root, "bin"));
    writeFileSync(join(root, ".agenthub/config.json"), "{}");
    writeFileSync(join(root, ".agenthub/config.local.json"), JSON.stringify({ memory: { enabled: false }, mlx: { enabled: false }, omniroute: { urls: [], access_hosts: [] } }));
    for (const name of ["bun", "claude", "codex", "kimi", "jcode", "qwen", "agy", "pi", "dot"]) writeFileSync(join(root, "bin", name), '#!/bin/sh\ncase "$1" in --version) echo "fixture 1.0";; plugin) echo "[]";; esac\n', { mode: 0o755 });
    // The Orca executable is `orca-ide` on Linux and `orca` elsewhere (resolveOrcaExecutable), so the fixture takes both names. `$ROOT` in a fixture script is the project root the doctor runs in (#2353).
    if (orcaScript) for (const name of ["orca", "orca-ide"]) { writeFileSync(join(root, "bin", name), orcaScript.replaceAll("$ROOT", root)); chmodSync(join(root, "bin", name), 0o755); }
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: root, AGENTHUB_HOME: join(root, "home"), AMEM_HOME: join(root, "mem"), PATH: `${join(root, "bin")}:/usr/bin:/bin` };
    for (const name of Object.keys(env)) if (name.startsWith("ORCA_")) delete env[name];
    for (const marker of ["AGENTHUB_PEER_ID", "AGENTHUB_CHANNEL", "AGENTHUB_DELIVERY_ONLY", "CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "AGENTHUB_PROJECT_DIR", "AGENTHUB_STATE_DIR", "AGENTHUB_INSTANCE_ID", "AGENTHUB_LAUNCH_ID", "AGENTHUB_OMNIROUTE_URL"]) delete env[marker];
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli/main.ts"), "doctor", "--json"], { cwd: root, env, stdout: "pipe", stderr: "pipe" });
    const [, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
    const rows = JSON.parse(stdout) as { checks?: { name: string; level: string; detail: string }[] } | { name: string; level: string; detail: string }[];
    return (Array.isArray(rows) ? rows : rows.checks ?? []).find(row => row.name === "orca cli");
  } finally { rmSync(root, { recursive: true, force: true }); }
}
const fixtureOrca = (version: string, ...terminalRows: string[]) => `#!/bin/sh
case "$1 $2" in
  "--version "*) echo "${version}";;
  "terminal list") echo '{"ok":true,"result":{"terminals":[{${terminalRows.join("},{")}}]}}';;
  "worktree list") echo '{"ok":true,"result":{"worktrees":[{"id":"w","path":"$ROOT"}]}}';;
  *) echo '{"ok":false}'; exit 1;;
esac
`;

test("AC5 through the real ahub doctor: a fixture orca missing incarnationId fails the row and names the field", async () => {
  const row = await doctor(fixtureOrca("1.4.250", '"handle":"h","worktreeId":"w","worktreePath":"$ROOT"'));
  expect(row).toBeDefined();
  expect(row!.level).toBe("fail");
  expect(row!.detail).toContain("incarnationId");
});

test("through the real ahub doctor: a healthy fixture orca passes, a newer one is only a note, and no orca means no row", async () => {
  const healthyRow = await doctor(fixtureOrca("1.4.250", '"handle":"h","incarnationId":"i","worktreeId":"w","worktreePath":"$ROOT"'));
  expect(healthyRow!.level).toBe("ok");
  const newerRow = await doctor(fixtureOrca("1.4.281", '"handle":"h","incarnationId":"i","worktreeId":"w","worktreePath":"$ROOT"'));
  expect(newerRow!.level).toBe("unknown"); // a note, never a failure
  expect(newerRow!.detail).toContain("newer than 1.4.250");
  expect(await doctor(undefined)).toBeUndefined();
}, 60_000);

// #2353 AC1-AC5 through the real ahub doctor: the 1.4.315 answer lists this project's connected pane and a disconnected
// pane of another project that has no incarnationId; the doctor row passes, as the upgrade plan now does.
test("#2353 through the real ahub doctor: another project's dead pane does not fail this project's row", async () => {
  const row = await doctor(fixtureOrca("1.4.250",
    '"handle":"h","incarnationId":"i","worktreeId":"w","worktreePath":"$ROOT","connected":true',
    '"handle":"dead","worktreeId":"w2","worktreePath":"/other/project","connected":false'));
  expect(row).toBeDefined();
  expect(row!.level).toBe("ok");
}, 60_000);
