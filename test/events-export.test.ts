import { afterEach, expect, test } from "bun:test";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { segmentsOf } from "../src/hub/log-rotation.ts";
import { ExportAccessError, ExportInputError, exportEvents, exportProjectId } from "../src/hub/events-export.ts";

type ExportRow = ReturnType<typeof exportEvents>["rows"][number];
// A cursor is opaque to a consumer; the test builds and reads one only to place a position in the stream.
const encodeCursor = (offset: number): string => `c2.${Buffer.from(JSON.stringify({ o: offset }), "utf8").toString("base64url")}`;
const decodeCursor = (cursor: string): number => (JSON.parse(Buffer.from(cursor.slice(3), "base64url").toString("utf8")) as { o: number }).o;

// #1959: the versioned, read-only, incremental events export.
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const scratch = () => { const dir = mkdtempSync(join(tmpdir(), "ahub-export-")); dirs.push(dir); return dir; };
const line = (e: Record<string, unknown>, at = "2026-12-06T00:00:00.000Z") => `${JSON.stringify({ v: 1, at, ...e })}\n`;
const turn = (n: number) => line({ type: "turn_end", peer: "claude", turn: `t${n}`, ms: 5, tokens: n, task: 7 });
const PROJECT = "github.com/example/repo";

function drain(file: string, limit: number, start?: string) {
  const rows: ExportRow[] = []; const trailers = []; let cursor = start;
  for (let i = 0; i < 50; i++) {
    const page = exportEvents({ file, projectId: PROJECT, ...(cursor ? { cursor } : {}), limit });
    rows.push(...page.rows); trailers.push(page.trailer); cursor = page.trailer.nextCursor;
    if (page.rows.length === 0) break;
  }
  return { rows, trailers, cursor: cursor! };
}

test("AC1 repeated calls with the returned cursor emit every row exactly once, across appends and a rotation that loses nothing", () => {
  const dir = scratch(), file = join(dir, "events.jsonl");
  writeFileSync(file, [1, 2, 3, 4, 5].map(turn).join(""));
  const first = drain(file, 2);
  expect(first.rows.map(r => r.turnId)).toEqual(["t1", "t2", "t3", "t4", "t5"]);
  expect(first.trailers.every(t => !t.incomplete)).toBe(true);
  appendFileSync(file, [6, 7].map(turn).join(""));
  // rotate: the live file becomes the segment named by its start offset, and appends continue in a fresh live file
  const size = statSync(file).size;
  renameSync(file, `${file}.0`); writeFileSync(file, [8, 9].map(turn).join(""));
  expect(statSync(`${file}.0`).size).toBe(size);
  const second = drain(file, 3, first.cursor);
  expect(second.rows.map(r => r.turnId)).toEqual(["t6", "t7", "t8", "t9"]);
  expect(second.trailers.every(t => !t.incomplete)).toBe(true);
  const seqs = [...first.rows, ...second.rows].map(r => r.seq);
  expect(new Set(seqs).size).toBe(seqs.length);
  expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
  expect(first.rows[0]).toMatchObject({ schema: "agent-hub.events-export/v1", projectId: PROJECT, kind: "turn_end", taskId: 7, usage: { tokens: 1 } });
});

test("AC2 rotation past an unread cursor reports incomplete with the gap bounds, then resumes", () => {
  const dir = scratch(), file = join(dir, "events.jsonl");
  writeFileSync(file, [1, 2].map(turn).join(""));
  const read = exportEvents({ file, projectId: PROJECT, limit: 1 });
  const unread = decodeCursor(read.trailer.nextCursor);
  const oneRow = turn(1).length;
  // the first segment (both rows) is dropped by rotation; the stream continues at its end
  rmSync(file); writeFileSync(`${file}.${oneRow * 2}`, [3, 4].map(turn).join("")); writeFileSync(file, turn(5));
  const page = exportEvents({ file, projectId: PROJECT, cursor: read.trailer.nextCursor, limit: 100 });
  expect(page.trailer.incomplete).toBe(true);
  expect(page.trailer.gap).toMatchObject({ from: unread, to: oneRow * 2, reasons: ["rotated"] });
  expect(page.rows.map(r => r.turnId)).toEqual(["t3", "t4", "t5"]);
  const next = exportEvents({ file, projectId: PROJECT, cursor: page.trailer.nextCursor });
  expect(next.trailer).toMatchObject({ exported: 0, incomplete: false });
});

test("a cursor past the end of the log, an unparsable row and a cut line are never silent", () => {
  const dir = scratch(), file = join(dir, "events.jsonl");
  writeFileSync(file, turn(1) + "{not json\n" + turn(2));
  const page = exportEvents({ file, projectId: PROJECT });
  expect(page.rows.map(r => r.turnId)).toEqual(["t1", "t2"]);
  expect(page.trailer).toMatchObject({ incomplete: true, exported: 2, gap: { reasons: ["unparsed"], unparsed: 1 } });
  const ahead = exportEvents({ file, projectId: PROJECT, cursor: encodeCursor(10_000_000) });
  expect(ahead.trailer).toMatchObject({ incomplete: true, gap: { from: 0, to: 10_000_000, reasons: ["cursor-ahead", "unparsed"] } });
  expect(ahead.rows).toHaveLength(2); // re-read from the oldest byte, flagged
  // an unterminated tail is not a row yet: the cursor stops before it and the next call sees it whole
  appendFileSync(file, '{"v":1,"at":"2026-12-06T00:00:00.000Z","type":"turn_end","peer":"claude","turn":"t3"');
  const partial = exportEvents({ file, projectId: PROJECT, cursor: page.trailer.nextCursor });
  expect(partial.rows).toHaveLength(0); expect(partial.trailer.incomplete).toBe(false);
  appendFileSync(file, ',"ms":1}\n');
  expect(exportEvents({ file, projectId: PROJECT, cursor: partial.trailer.nextCursor }).rows.map(r => r.turnId)).toEqual(["t3"]);
});

test("a cursor that is not ours, and a bad limit, are refused before any read", () => {
  const dir = scratch(), file = join(dir, "events.jsonl"); writeFileSync(file, turn(1));
  for (const cursor of ["12", "c1.", "c1.@@@", `c1.${Buffer.from('{"o":-1}').toString("base64url")}`, "x".repeat(200)]) expect(() => exportEvents({ file, projectId: PROJECT, cursor })).toThrow(ExportInputError);
  for (const limit of [0, -1, 10_001, 1.5]) expect(() => exportEvents({ file, projectId: PROJECT, limit })).toThrow(ExportInputError);
  expect(exportEvents({ file: join(dir, "missing.jsonl"), projectId: PROJECT }).trailer).toMatchObject({ exported: 0, incomplete: false });
});

test("AC4 rows hold ids, counts and flags only: no text, title or path, and pii flags survive", () => {
  const dir = scratch(), file = join(dir, "events.jsonl");
  writeFileSync(file, [
    line({ type: "task", id: 12, event: "proposed", by: "claude", state: "proposed", owner: "jcode", reviewer: null, class: "implement", pii: true, reason: "SECRET REASON TEXT /Users/x/secret.ts" }),
    line({ type: "route", peer: "codex", route: "fast", tier: "t1", source: "classifier", score: 1, ms: 4, chosenAlias: "gpt-fast", margin: 0.4, fallbackApplied: false, decider: { provider: "omni", model: "judge-1", latencyMs: 9 }, decision: "adec-77", decisionReason: "SECRET BODY", turn: "t9", task: 12, pii: true }),
    line({ type: "route_outcome", peer: "codex", decision: "adec-77", turnId: "t9", turn: "completed", task: 12, pii: false, latched: false }),
    line({ type: "usage", peer: "codex", source: "codex_appserver", id: "u1", inputTokens: 10, outputTokens: 5, servedModel: "gpt-x", requestedModel: "alias" }),
    line({ type: "envelope", id: "e1", from: "user", priority: "normal", hop: 0, private: true, bytes: 3 }),
    line({ type: "conflict", peer: "codex", other: 3, owner: "kimi", paths: ["src/secret.ts"], concurrent: true }),
  ].join(""));
  const page = exportEvents({ file, projectId: PROJECT });
  const text = JSON.stringify(page.rows);
  for (const forbidden of ["SECRET", "/Users", "secret.ts", "src/"]) expect(text).not.toContain(forbidden);
  expect(page.rows.map(r => r.kind)).toEqual(["task", "route", "route_outcome", "usage"]);
  expect(page.rows[0]).toMatchObject({ taskId: 12, pii: true, state: "proposed", class: "implement" });
  expect(page.rows[1]).toMatchObject({ chosenAlias: "gpt-fast", margin: 0.4, fallbackApplied: false, decider: { provider: "omni", model: "judge-1" }, adecShadowId: "adec-77", turnId: "t9", pii: true });
  expect(page.rows[2]).toMatchObject({ adecShadowId: "adec-77", pii: false });
  expect(page.rows[3]?.usage).toEqual({ inputTokens: 10, outputTokens: 5, model: "gpt-x" });
  expect(page.trailer).toMatchObject({ exported: 4, skipped: 2, scanned: 6 });
});

test("AC5 the trailer counts match the emitted rows and the schema id is versioned", () => {
  const dir = scratch(), file = join(dir, "events.jsonl");
  writeFileSync(file, [1, 2, 3].map(turn).join("") + line({ type: "state", peer: "x", state: "idle" }));
  const page = exportEvents({ file, projectId: PROJECT, limit: 2 });
  expect(page.rows).toHaveLength(2);
  expect(page.trailer).toMatchObject({ type: "trailer", schema: "agent-hub.events-export/v1", exported: 2, incomplete: false });
  const rest = exportEvents({ file, projectId: PROJECT, cursor: page.trailer.nextCursor, limit: 10 });
  expect(rest.trailer.exported).toBe(rest.rows.length); expect(rest.trailer.scanned).toBe(rest.trailer.exported + rest.trailer.skipped);
  expect(decodeCursor(rest.trailer.nextCursor)).toBe(statSync(file).size);
});

test("AC3 the CLI writes nothing under the project state or the hub home and needs no daemon", () => {
  const dir = scratch(), project = join(dir, "project"), state = join(project, ".agenthub", "state"), home = join(dir, "hub-home"), userHome = join(dir, "user-home");
  mkdirSync(state, { recursive: true }); mkdirSync(home); mkdirSync(userHome); // the Bun runtime keeps its own cache under HOME, which is not the hub home
  Bun.spawnSync(["git", "init", "-q"], { cwd: project });
  writeFileSync(join(state, "events.jsonl"), [1, 2, 3].map(turn).join(""));
  const snapshot = (root: string): string[] => {
    const out: string[] = [];
    const walk = (path: string) => { for (const name of readdirSync(path).sort()) { const full = join(path, name), info = statSync(full); out.push(`${full}|${info.isDirectory() ? "d" : info.size}|${info.mtimeMs}`); if (info.isDirectory()) walk(full); } };
    walk(root); return out;
  };
  const before = [...snapshot(state), ...snapshot(home)];
  const main = resolve(import.meta.dir, "../src/cli/main.js");
  const run = (...args: string[]) => Bun.spawnSync([process.execPath, main, "export", "--format", "jsonl", "--read-only", ...args], { cwd: project, env: { PATH: process.env.PATH ?? "", HOME: userHome, AGENTHUB_HOME: home, AMEM_HOME: join(dir, "amem"), TERM: "dumb" } });
  const first = run("--limit", "2");
  expect(first.exitCode).toBe(0);
  const rows = first.stdout.toString().trim().split("\n").map(l => JSON.parse(l));
  expect(rows).toHaveLength(3);
  expect(rows[2]).toMatchObject({ type: "trailer", exported: 2, incomplete: false });
  expect(rows[0].projectId).toMatch(/^project@/);
  const second = run("--cursor", rows[2].nextCursor);
  expect(second.exitCode).toBe(0);
  expect(JSON.parse(second.stdout.toString().trim().split("\n").at(-1)!)).toMatchObject({ exported: 1 });
  expect(run("--cursor", "bogus").exitCode).not.toBe(0);
  expect([...snapshot(state), ...snapshot(home)]).toEqual(before);
});

test("#1959 review: a replaced log is reported, a rotation that keeps the stream is not, and the project id carries no remote query, fragment or credentials", async () => {
  const dir = scratch(), file = join(dir, "events.jsonl");
  writeFileSync(file, [1, 2, 3].map(turn).join(""));
  const read = exportEvents({ file, projectId: PROJECT, limit: 2 });
  expect(read.trailer.incomplete).toBe(false);
  // normal rename rotation keeps every stream offset: the cursor still verifies
  const oneRow = turn(1).length;
  renameSync(file, `${file}.0`); appendFileSync(`${file}.0`, ""); 
  writeFileSync(file, "");
  const rotated = exportEvents({ file, projectId: PROJECT, cursor: read.trailer.nextCursor });
  expect(rotated.trailer.incomplete).toBe(false);
  expect(rotated.rows.map(r => r.turnId)).toEqual(["t3"]);
  // a different log of the same size is not the stream the cursor came from
  rmSync(`${file}.0`); rmSync(file);
  writeFileSync(file, [7, 8, 9].map(n => turn(n).replace("claude", "codex ")).join(""));
  const replaced = exportEvents({ file, projectId: PROJECT, cursor: read.trailer.nextCursor });
  expect(replaced.trailer.incomplete).toBe(true);
  expect(replaced.trailer.gap?.reasons).toContain("replaced");
  expect(oneRow).toBeGreaterThan(0);
  const { exportProjectId } = await import("../src/hub/events-export.ts");
  expect(exportProjectId("github.com/example/repo")).toBe("github.com/example/repo");
  expect(exportProjectId("https://user:secret@example.com/a/b.git?token=abc#frag")).toBe("https://example.com/a/b");
  expect(exportProjectId("git@host.example:team/repo.git?x=1")).toBe("git@host.example:team/repo");
  expect(exportProjectId("has space/and\nnewline")).toMatch(/^sha256:[0-9a-f]{32}$/);
});

test("#1959 review: a namespaced model id keeps its slash and a blank line counts in the trailer accounting", () => {
  const dir = scratch(), file = join(dir, "events.jsonl");
  writeFileSync(file, `${line({ type: "usage", peer: "pi", servedModel: "dgx/coding", inputTokens: 3 })}\n${turn(1)}`);
  const page = exportEvents({ file, projectId: PROJECT });
  expect(page.rows[0]?.usage?.model).toBe("dgx/coding");
  expect(page.trailer.scanned).toBe(page.trailer.exported + page.trailer.skipped);
  expect(page.trailer.skipped).toBe(1);
});

test("#1959 review: the incremental export is refused under live-test delegation before any identity substitution", async () => {
  const { liveTestRefusal } = await import("../src/cli/identity.ts");
  for (const args of [["--format", "jsonl", "--read-only"], ["--read-only"], ["--cursor", "c2.x"], ["--limit", "5"]]) expect(liveTestRefusal("export", args), args.join(" ")).toBe(true);
  expect(liveTestRefusal("export", ["--since", "7d"])).toBe(false);
});

test("#1959 review: a replacement log that shares the bytes before the cursor is still another log (file identity), and a rotation is not", () => {
  const dir = scratch(), file = join(dir, "events.jsonl");
  writeFileSync(file, [1, 2, 3].map(turn).join(""));
  const read = exportEvents({ file, projectId: PROJECT, limit: 2 });
  // the same last bytes before the cursor (row 2), different earlier history, a different file: renaming the old one away first keeps its inode busy, so the new file cannot reuse it
  const keep = join(dir, "kept"), other = join(dir, "other");
  writeFileSync(other, [9, 2, 3].map(turn).join(""));
  renameSync(file, keep); renameSync(other, file);
  const replaced = exportEvents({ file, projectId: PROJECT, cursor: read.trailer.nextCursor });
  expect(replaced.trailer.gap?.reasons).toContain("replaced");
  expect(replaced.trailer.incomplete).toBe(true);
  // the same file renamed into a segment (a rotation) keeps its identity
  rmSync(file); renameSync(keep, file);
  const again = exportEvents({ file, projectId: PROJECT, cursor: read.trailer.nextCursor });
  expect(again.trailer.incomplete).toBe(false);
  renameSync(file, `${file}.0`); writeFileSync(file, "");
  expect(exportEvents({ file, projectId: PROJECT, cursor: read.trailer.nextCursor }).trailer.incomplete).toBe(false);
});

test("#1959 review: a log that keeps rotating under the read returns no rows and does not move the cursor", () => {
  const dir = scratch(), file = join(dir, "events.jsonl");
  writeFileSync(file, [1, 2, 3].map(turn).join(""));
  const first = exportEvents({ file, projectId: PROJECT, limit: 1 });
  let rotations = 0;
  const churn = () => { const live = segmentsOf(file).find(segment => segment.live)!; renameSync(file, `${file}.${live.start}`); writeFileSync(file, turn(++rotations)); };
  const result = exportEvents({ file, projectId: PROJECT, cursor: first.trailer.nextCursor, afterList: churn });
  expect(result.rows).toEqual([]);
  expect(result.trailer.nextCursor).toBe(first.trailer.nextCursor);
  expect(result.trailer).toMatchObject({ incomplete: true, exported: 0 });
  expect(result.trailer.gap?.reasons).toContain("unstable");
  const fresh = exportEvents({ file: join(scratch(), "events.jsonl"), projectId: PROJECT });
  expect(fresh.trailer).toMatchObject({ incomplete: false, exported: 0 }); // a missing log is empty and complete
});

test("#1959 review: an unreadable log is an error, never an empty complete page", () => {
  if (process.getuid?.() === 0) return; // root reads through a 000 directory
  const dir = scratch(), state = join(dir, "state"), file = join(state, "events.jsonl");
  mkdirSync(state); writeFileSync(file, turn(1));
  chmodSync(state, 0o000);
  try { expect(() => exportEvents({ file, projectId: PROJECT })).toThrow(ExportAccessError); }
  finally { chmodSync(state, 0o700); }
  expect(exportEvents({ file, projectId: PROJECT }).rows).toHaveLength(1);
});

test("#1959 review: route aliases and decider models keep their namespace, and one origin has one project id", () => {
  const dir = scratch(), file = join(dir, "events.jsonl");
  writeFileSync(file, line({ type: "route", peer: "claude", turn: "t1", task: 3, chosenAlias: "dgx/coding", margin: 0.4, fallbackApplied: false, decider: { provider: "campus", model: "vendor/model+tuned", version: "1" } }));
  const [row] = exportEvents({ file, projectId: PROJECT }).rows;
  expect(row).toMatchObject({ chosenAlias: "dgx/coding", decider: { provider: "campus", model: "vendor/model+tuned" } });
  expect(exportProjectId("example.com/a/b.git?x=1#f")).toBe("example.com/a/b");
  expect(exportProjectId("example.com/a/b.git")).toBe(exportProjectId("example.com/a/b"));
  expect(exportProjectId("example.com/a/b/")).toBe("example.com/a/b");
});

test("#1959 review: the incremental export refuses the global --project selector, which would open the project registry", () => {
  const dir = scratch(), home = join(dir, "hub-home");
  mkdirSync(home);
  const main = resolve(import.meta.dir, "../src/cli/main.js");
  const result = Bun.spawnSync([process.execPath, main, "--project", dir, "export", "--format", "jsonl", "--read-only"], { cwd: dir, env: { PATH: process.env.PATH ?? "", HOME: dir, AGENTHUB_HOME: home, TERM: "dumb" } });
  expect(result.exitCode).not.toBe(0);
  expect(result.stderr.toString() + result.stdout.toString()).toContain("current project only");
  expect(readdirSync(home)).toEqual([]); // no registry was opened or created
});
