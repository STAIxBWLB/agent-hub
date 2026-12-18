import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { join } from "node:path";
import { tmpdir } from "node:os";
import ts from "typescript";
import { Board } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import { Tasks } from "../src/hub/tasks.ts";
import { USER } from "../src/hub/envelope.ts";
import { loadRouting } from "../src/hub/routing.ts";
import { readSpecEdit, sdlcConfig, type SdlcGh } from "../src/hub/sdlc.ts";
import { sdlcMessage } from "../src/hub/control/sdlc-messages.ts";
import type { ControlMessage, DaemonScope } from "../src/hub/control/scope.ts";

const EDITED = "2026-12-18T05:00:00Z", COMMENTED = "2026-12-18T06:00:00Z", LATER = "2026-12-18T07:00:00Z";
const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });

function sdlcCommand() {
  const source = readFileSync(new URL("../src/cli/commands/sdlc.ts", import.meta.url), "utf8");
  const ast = ts.createSourceFile("sdlc.ts", source, ts.ScriptTarget.Latest, true);
  let run: ts.FunctionDeclaration | undefined;
  const visit = (node: ts.Node) => { if (ts.isFunctionDeclaration(node) && node.name?.text === "run") run = node; ts.forEachChild(node, visit); };
  visit(ast);
  if (!run?.body) throw new Error("missing sdlc command handler");
  return ts.transpileModule(`const execute = async (receiptOutput) => { ${run.body.statements.slice(2).map(node => node.getText(ast)).join("\n")} }; execute();`,
    { compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext } }).outputText;
}

function rig() {
  const dir = mkdtempSync(join(tmpdir(), "spec-accept-2305-")), board = new Board(join(dir, "hub.db")), bus = new Bus({ batchMs: 0 });
  cleanup.push(() => { tasks.stopCiWatchers(); bus.closeJournal(); board.close(); rmSync(dir, { recursive: true, force: true }); });
  const issue = { lastEditedAt: EDITED as string | null, updatedAt: EDITED, unreadable: false }, reads: number[] = [];
  const gh: SdlcGh = async args => {
    reads.push(Date.now());
    if (issue.unreadable) return { code: 1, stdout: "" };
    if (!args.join(" ").includes("issue(number")) return { code: 1, stdout: "" };
    return { code: 0, stdout: JSON.stringify({ data: { repository: { issue: { number: 7, lastEditedAt: issue.lastEditedAt, updatedAt: issue.updatedAt } } } }) };
  };
  const tasks = new Tasks({ board, bus, cwd: dir, project: "spec-accept", notify: () => {}, routing: () => loadRouting(dir), sdlc: { config: () => sdlcConfig({ mode: "enforce" }), gh } });
  const task = board.propose(USER, { title: "build", class: "implement" });
  tasks.recordLifecycle(USER, task.id, { repo: "owner/repo", issue: 7 });
  const current = () => board.get(task.id)!;
  const snapshot = () => {
    const row = current();
    return { created: row.created, flowRevision: row.history.length, repo: row.sdlc?.repo, issue: row.sdlc?.issue,
      ...(row.sdlc?.acceptance ? { acceptance: { ...row.sdlc.acceptance } } : {}) };
  };
  const freshEdit = () => readSpecEdit("owner/repo", 7, gh);
  const accept = async (repo = "owner/repo") => {
    const expected = snapshot();
    return tasks.acceptSpec(USER, task.id, { repo, issue: 7, edit: (await freshEdit())!, expected });
  };
  return { dir, board, tasks, taskId: task.id, current, snapshot, issue, reads, freshEdit, accept, gh };
}

function controlAccept(f: ReturnType<typeof rig>) {
  const c: ControlMessage["c"] = { role: "console", authed: true };
  const sock = { data: c, readyState: WebSocket.OPEN } as ControlMessage["sock"];
  const scope = { board: f.board, tasks: f.tasks, config: { roles: {} }, turns: new Map(), contextPii: () => false,
    opts: { cwd: f.dir, boundedTools: { specEdit: f.gh } } } as unknown as DaemonScope;
  return new Promise<Record<string, any>>(resolve => sdlcMessage(scope, { sock, c, msg: { t: "sdlc", op: "accept", id: f.taskId, issue: 7 }, reply: resolve } as ControlMessage));
}

test("D1 rereads before every acceptance and unchanged body appends no task event", async () => {
  const f = rig();
  const first = await f.accept(), firstRevision = f.current().history.length;
  expect(first.unchanged).toBeUndefined();
  f.issue.updatedAt = COMMENTED; // comments are not body edits
  const repeat = await f.accept("OWNER/REPO");
  expect(f.reads).toHaveLength(2);
  expect(repeat.unchanged).toBe(true);
  expect(repeat.acceptedAt).toBe(first.sdlc?.acceptance?.acceptedAt);
  expect(repeat.acceptedBy).toBe(USER);
  expect(f.current().history.length).toBe(firstRevision);
  expect(f.current().history.filter(row => row.event === "spec accepted")).toHaveLength(1);
});

test("control acceptance keeps its live read and returns an unchanged receipt", async () => {
  const f = rig();
  const first = await controlAccept(f), repeated = await controlAccept(f);
  expect(first.ok).toBe(true);
  expect(repeated).toMatchObject({ ok: true, unchanged: true, acceptedBy: USER, acceptance: { lastEditedAt: EDITED } });
  expect(f.reads).toHaveLength(2);
  expect(f.current().history.filter(row => row.event === "spec accepted")).toHaveLength(1);
});

test("a fresh body edit creates a new acceptance; missing edit time is valid only as explicit null", async () => {
  const f = rig();
  const first = await f.accept();
  f.issue.lastEditedAt = LATER;
  const changed = await f.accept();
  expect(changed.unchanged).toBeUndefined();
  expect(changed.sdlc?.acceptance?.lastEditedAt).toBe(LATER);
  expect(f.current().history.filter(row => row.event === "spec accepted")).toHaveLength(2);

  const missing = rig(); missing.issue.lastEditedAt = null;
  const accepted = await missing.accept();
  const repeated = await missing.accept();
  expect(accepted.sdlc?.acceptance?.lastEditedAt).toBeNull();
  expect(repeated.unchanged).toBe(true);
  expect(missing.current().history.filter(row => row.event === "spec accepted")).toHaveLength(1);
  expect(() => missing.tasks.acceptSpec(USER, missing.taskId, { repo: "owner/repo", issue: 7, edit: { lastEditedAt: "not-a-time", updatedAt: EDITED } })).toThrow("issue edit time unavailable");
});

test("an unreadable live issue version never reuses a stored acceptance", async () => {
  const f = rig();
  await f.accept();
  const revision = f.current().history.length;
  f.issue.unreadable = true;
  expect(await f.freshEdit()).toBeUndefined();
  expect(f.current().history.length).toBe(revision);
  expect(f.current().sdlc?.acceptance?.lastEditedAt).toBe(EDITED);
});

test("concurrent same-version acceptances converge to one write; stale receipt or flow is refused", async () => {
  const f = rig(), expected = f.snapshot(), edit = (await f.freshEdit())!;
  const first = f.tasks.acceptSpec(USER, f.taskId, { repo: "owner/repo", issue: 7, edit, expected });
  const concurrent = f.tasks.acceptSpec(USER, f.taskId, { repo: "owner/repo", issue: 7, edit, expected });
  expect(first.unchanged).toBeUndefined();
  expect(concurrent.unchanged).toBe(true);
  expect(f.current().history.filter(row => row.event === "spec accepted")).toHaveLength(1);

  const stale = rig(), staleExpected = stale.snapshot(), staleEdit = (await stale.freshEdit())!;
  stale.tasks.recordLifecycle(USER, stale.taskId, { issue: 8 });
  expect(() => stale.tasks.acceptSpec(USER, stale.taskId, { repo: "owner/repo", issue: 7, edit: staleEdit, expected: staleExpected })).toThrow();
  expect(stale.current().history.filter(row => row.event === "spec accepted")).toHaveLength(0);
});

test("CLI reports an unchanged repeat with the original acceptance time and actor", async () => {
  const requests: unknown[] = [], output: string[][] = [];
  let closed = 0;
  const reply = { ok: true, unchanged: true, acceptance: { lastEditedAt: EDITED }, acceptedAt: Date.parse(COMMENTED), acceptedBy: USER };
  await runInNewContext(sdlcCommand(), {
    args: ["accept", "7", "--issue", "7"], SDLC_READ: [],
    sdlcOperands: () => ["accept", "7", "--issue", "7"], outputOptions: () => ({ columns: 80, color: false, json: false }),
    outputArguments: () => [], printOutput: (rows: string[][]) => output.push(rows.flat().map(String)),
    renderSdlcReceipt: (value: { lines: string[] }) => value.lines.map(line => [line]), asciiMarkers: () => false,
    process: { env: {}, argv: [] }, Buffer, Number, Date,
    takeFlags: (args: string[]) => ({ one: { "--issue": args[1], "--repo": undefined }, rest: [] }),
    fail: (message: string) => { throw new Error(message); },
    connect: async () => ({ request: async (body: unknown) => { requests.push(body); return reply; }, close: () => { closed++; } }),
  });
  expect(requests).toEqual([{ t: "sdlc", op: "accept", id: 7, issue: 7 }]);
  expect(output.flat().join("\n")).toContain(`task #7: spec issue #7 already accepted at body edit ${EDITED}; nothing recorded`);
  expect(output.flat().join("\n")).toContain(`original acceptance at ${new Date(Date.parse(COMMENTED)).toISOString()} by user`);
  expect(closed).toBe(1);
});


test("#2305 concurrent live reads yield a single acceptance and a successful unchanged reply", async () => {
  const f = rig();
  const replies = await Promise.all([controlAccept(f), controlAccept(f)]);
  expect(replies.every(reply => reply.ok)).toBe(true);
  expect(replies.filter(reply => reply.unchanged)).toHaveLength(1);
  expect(f.reads).toHaveLength(2);
  expect(f.current().history.filter(h => h.event === "spec accepted")).toHaveLength(1);
});

test("#2305 a conductor losing its grant during readback cannot reuse an unchanged version", async () => {
  const f = rig();
  await f.accept();
  const before = f.current(), roles = { claude: ["conductor"] };
  const c: ControlMessage["c"] = { role: "tools", peer: "claude", authed: true };
  const sock = { data: c, readyState: WebSocket.OPEN } as ControlMessage["sock"];
  const scope = { board: f.board, tasks: f.tasks, config: { roles }, turns: new Map(), contextPii: () => false,
    operationalCurrent: () => () => {}, opts: { cwd: f.dir, boundedTools: { specEdit: async (...args: Parameters<SdlcGh>) => {
      const edit = await f.gh(...args);
      roles.claude = [];
      return edit;
    } } } } as unknown as DaemonScope;
  const result = await new Promise<Record<string, unknown>>(reply => sdlcMessage(scope, { sock, c, msg: { t: "sdlc", op: "accept", id: f.taskId, issue: 7 }, reply }));
  expect(result.ok).toBe(false);
  expect(result.error).toContain("session changed");
  expect(f.current()).toEqual(before);
});
