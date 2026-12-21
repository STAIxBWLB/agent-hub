import { expect, test } from "bun:test";
import { renderBoard, stageCode } from "../src/cli/output.ts";
import { cells, initialConsoleState, listNext, paint, renderConsole } from "../src/cli/console-state.ts";

// #724: `ahub board` at a terminal width is one line per task; --full keeps the wrapped layout.
const now = Date.parse("2026-10-23T00:00:00Z");
const text = (lines: ReturnType<typeof renderBoard>) => lines.map(line => paint(line, false)).join("\n");
const next = "issue identity missing: name one issue (title #N, refs or hub_sdlc_record)";
const tasks = Array.from({ length: 15 }, (_, i) => ({
  id: 100 + i, state: i % 3 === 0 ? "changes_requested" : i % 3 === 1 ? "in_progress" : "proposed", owner: ["codex", "jcode", "claude"][i % 3], reviewer: "claude", class: "implement", created: now - i * 3_600_000,
  title: i === 4 ? "제주한라대학교 AI 도구를 활용한 구현과 검증 ".repeat(6) : `Task ${i}: ${"a long descriptive title that keeps going ".repeat(4)}`,
  deps: i === 2 ? [113, 114, 115] : i === 3 ? [113] : [], signals: i === 5 ? ["pii"] : [], lifecycle: { stage: "intent", next, actor: "owner/planner" },
}));

for (const columns of [80, 120, 200]) test(`every task is one line at ${columns} columns, then the summary and the legend (#724)`, () => {
  const lines = text(renderBoard(tasks, columns, now)).split("\n");
  for (const line of lines) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(columns);
  expect(lines.filter(line => line.startsWith("#"))).toHaveLength(15);
  expect(lines[0]).toMatch(/^ID +STATE/);
  expect(lines[0]).toContain("TITLE");
  expect(lines[16]).toBe("");
  expect(lines[17]).toStartWith("15 tasks:");
  expect(lines.slice(18).join(" ")).toContain("STAGE: [#---] SDLC progress");
  const board = lines.join("\n");
  expect(board).toContain(columns > 80 ? "intent: issue?" : "] issue?");
  expect(board).not.toContain("name one issue");
  expect(board).toContain("#113,+2");
  expect(board).toContain("...");
  if (columns > 80) expect(board).toContain("(ahub task show 105)");
});

test("--full and piped output keep the wrapped layout with the whole advice (#724)", () => {
  const full = text(renderBoard(tasks, 80, now, true));
  expect(full.replace(/\s/g, "")).toContain("after#113,#114,#115");
  // #2395: a list row says what its next step is, not the gate's blocker text; that text stays in ahub sdlc status and gate refusals.
  expect(text(renderBoard(tasks, 400, now, true))).toContain("no spec issue");
  expect(text(renderBoard(tasks, 400, now, true))).not.toContain("name one issue");
  expect(full.split("\n").length).toBeGreaterThan(40);
  const piped = text(renderBoard(tasks, undefined, now));
  expect(piped).toContain(tasks[0]!.title);
  expect(piped).toContain("no spec issue");
  expect(piped).not.toContain("name one issue");
});

test("stage codes are short and an unknown blocker is cut (#724)", () => {
  expect(stageCode(next)).toBe("issue?");
  expect(stageCode("required check ci: not successful on current head")).toBe("CI?");
  expect(stageCode("person may inspect merge readiness; no automatic merge")).toBe("ready");
  expect(stageCode("lifecycle stage definition unknown")).toBe("lifecycle...");
});

// #2395: a list row is built with the PR refresh off, so `current PR evidence unknown` there means the read was skipped.
// The row says which of the three reads it was, and names the single-task command that does read the PR.
const nextPr = "current PR evidence unknown";
const prTask = (evidenceRead?: "not_read" | "unavailable" | "observed") => ({
  id: 128, state: "in_review", owner: "pi", reviewer: "arev", class: "implement", created: now - 60_000, title: "An Orca row",
  lifecycle: { stage: "review", actor: "reviewer", next: nextPr, ...(evidenceRead ? { display: { stage: "review", actor: "reviewer", next: nextPr, blockers: [nextPr], evidenceRead } } : {}) },
});
/** The Tasks stage cell (index 7) as a table clips it: the console panel and the compact board. */
const stageCell = (task: ReturnType<typeof prTask>) => { const s = initialConsoleState(); s.panel = 3; return cells(s, task, false, now)[7]!.text; };
/** The same cell where the row wraps instead of clipping, as `ahub board --full` and a piped board do. */
const wideCell = (task: ReturnType<typeof prTask>) => { const s = initialConsoleState(); s.panel = 3; return cells(s, task, false, now, undefined, true)[7]!.text; };

test("#2395: a row with a recorded PR says the PR was not read here, never current PR evidence unknown", () => {
  expect(wideCell(prTask("not_read"))).toContain("PR not read here: ahub sdlc status 128");
  expect(wideCell(prTask("not_read"))).not.toContain(nextPr);
  // An older payload without the display projection is still a list row: it reads as not read, never as observed.
  expect(wideCell(prTask())).toContain("PR not read here: ahub sdlc status 128");
  const full = text(renderBoard([prTask("not_read")], 400, now, true));
  expect(full).toContain("PR not read here: ahub sdlc status 128");
  expect(full).not.toContain(nextPr);
  // a piped board wraps too, so it names the command as well
  expect(text(renderBoard([prTask("not_read")], undefined, now))).toContain("PR not read here: ahub sdlc status 128");
  const compact = text(renderBoard([prTask("not_read")], 200, now));
  expect(compact).toContain("PR unread");
  expect(compact).not.toContain("PR state?");
  expect(compact).toContain("PR unread PR not read here"); // the legend names the new codes
});

test("#2395: a failed read says it failed, and only an observed read keeps the gate's own text", () => {
  expect(wideCell(prTask("unavailable"))).toContain("PR read failed");
  expect(wideCell(prTask("observed"))).toContain(nextPr);
  expect(stageCell(prTask("observed"))).toContain(nextPr);
  expect(stageCode(nextPr, "unavailable")).toBe("PR failed");
  expect(stageCode(nextPr, "observed")).toBe("PR state?");
  expect(stageCode(nextPr, "not_read")).toBe("PR unread");
  expect(stageCode(nextPr)).toBe("PR unread");
});

test("#2395: a row with no PR yet or no spec issue says so instead of reading as an error", () => {
  const nextNoPr = "PR identity missing";
  const noPr = { ...prTask("not_read"), lifecycle: { stage: "intent", actor: "owner/planner", next: nextNoPr, display: { stage: "intent", actor: "owner/planner", next: nextNoPr, blockers: [nextNoPr], evidenceRead: "not_read" as const } } };
  expect(stageCell(noPr)).toContain("no PR yet");
  expect(wideCell(noPr)).toContain("no PR yet");
  expect(listNext("issue identity missing: name one issue", "not_read", 7)).toBe("no spec issue");
  // any other next step is a real one and stays as the gate wrote it
  expect(listNext("required check ci: not successful on current head", "not_read", 7)).toBe("required check ci: not successful on current head");
});

test("#2395: a clipped cell never carries half a command, and the console says the whole step under the selected row", () => {
  // The stage cell is clipped to its column, so it says only which read it was; the wrapped rows and the selected row's field
  // line name the command, where nothing cuts it.
  expect(stageCell(prTask("not_read"))).toContain("PR unread");
  // At the console's narrowest usable width the label itself has to fit the column, so the cell drops the redundant SDLC tag.
  const narrow = initialConsoleState(true); narrow.panel = 3; narrow.tasks = [prTask("not_read")]; narrow.selection = 0;
  const narrowRow = renderConsole(narrow, 80, 30, now).find(line => line.includes("#128")) ?? "";
  expect(narrowRow).toContain("review: PR unread");
  expect(narrowRow).not.toContain("SDLC");
  expect(stageCell(prTask("not_read"))).not.toContain("ahub sdlc");
  expect(stageCell(prTask("unavailable"))).toContain("PR failed");
  expect(stageCell(prTask("unavailable"))).not.toContain("PR read failed");
  const s = initialConsoleState(true); s.panel = 3; s.tasks = [prTask("not_read")]; s.selection = 0;
  const lines = renderConsole(s, 80, 30, now);
  expect(lines.join("\n")).toContain("next  PR not read here: ahub sdlc status 128");
  for (const line of lines) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(80);
  // The exact combination the finding names: 100x24, mini pet, a long wrapped notice, and a selected review task with a planner.
  // The notice takes body rows, so the next step has to keep its place above the holder lines and the table.
  const tight = initialConsoleState(true); tight.panel = 3; tight.petEnabled = true; tight.petSize = "mini";
  tight.tasks = [{ ...prTask("not_read"), planner: "codex", plannerReason: "rotation" }]; tight.selection = 0;
  // The notice takes every row it may (bodyHeight - 6), so a next step placed after the holder lines is the first row the body
  // slice drops; 16 repeats is past that cap at 100 columns and is the case that failed before this line moved.
  tight.notice = "completion refused: the exact head has not been reviewed yet, and the local gate on the current head is missing. ".repeat(16);
  tight.noticeAt = now; tight.noticeTone = "failure";
  const cramped = renderConsole(tight, 100, 24, now).join("\n");
  expect(cramped).toContain("ahub sdlc status 128");
  for (const line of cramped.split("\n")) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(100);
  // A next step that names no command is not repeated.
  const quiet = initialConsoleState(true); quiet.panel = 3; quiet.tasks = [prTask("unavailable")]; quiet.selection = 0;
  expect(renderConsole(quiet, 80, 30, now).join("\n")).not.toContain("next  PR read failed");
});

test("#2395: the console shows the PR read state inside the clipped cell at 80 columns", () => {
  // bugs:console-pr-read-label-clipped: the label has to fit the column, whether or not the row is selected and has a detail line.
  const s = initialConsoleState(true); s.panel = 3; s.tasks = [prTask("not_read"), { ...prTask("unavailable"), id: 129 }]; s.selection = 1;
  const lines = renderConsole(s, 80, 24, now);
  expect(lines.find(line => line.startsWith("  #128")) ?? "").toContain("review: PR unread");
  expect(lines.find(line => line.startsWith("> #129")) ?? "").toContain("review: PR failed");
  for (const line of lines) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(80);
});

test("#2395: with two rows in view the command stays under its own row, and the holders keep their reasons", () => {
  // bugs:tui-pr-read-command-clipped and bugs:console-next-line-follows-wrong-row, in the finding's own 100x24 shape.
  const s = initialConsoleState(true); s.panel = 3; s.petEnabled = true; s.petSize = "mini"; s.selection = 0;
  s.tasks = [{ ...prTask("not_read"), planner: "codex", plannerReason: "rotation", reviewerReason: "rotation" }, { ...prTask("unavailable"), id: 129 }];
  s.notice = "completion refused: the exact head has not been reviewed yet, and the local gate on the current head is missing. ".repeat(6);
  s.noticeAt = now; s.noticeTone = "failure";
  const lines = renderConsole(s, 100, 24, now);
  const selected = lines.findIndex(line => line.startsWith("> #128"));
  expect(selected).toBeGreaterThanOrEqual(0);
  expect(lines[selected]).toContain("review: PR unread");
  // directly under its own row, not under the next task's row
  expect(lines[selected + 1]).toContain("ahub sdlc status 128");
  expect(lines[selected + 2]).toContain("#129");
  // the added line does not push the reviewer field and its reason off the body
  expect(lines.join("\n")).toContain("reviewer  arev (rotation)");
  for (const line of lines) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(100);
});

test("#2395: the read label is fitted first, so the stage name and its metadata give way", () => {
  // bugs:pr-read-label-clips-on-implement-stage: the built-in `implement` stage and `evidence-only` are longer than `review`, and
  // the column cap at 80 columns is 26 cells, so the label is reserved first and the stage name is ellipsized for it.
  const rowAt = (stage: string, id: number, next: string, read: "not_read" | "unavailable" | "observed") => {
    const task = { ...prTask(read), id, state: "in_progress", lifecycle: { stage, actor: "owner", next, display: { stage, actor: "owner", next, blockers: [next], evidenceRead: read } } };
    const s = initialConsoleState(true); s.panel = 3; s.tasks = [task]; s.selection = 0;
    const lines = renderConsole(s, 80, 24, now);
    for (const line of lines) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(80);
    return lines.find(line => line.includes(`#${id}`)) ?? "";
  };
  for (const stage of ["implement", "evidence-only", "review", "maintain"]) expect(rowAt(stage, 150, nextPr, "not_read")).toEndWith(": PR unread");
  expect(rowAt("implement", 151, nextPr, "unavailable")).toEndWith(": PR failed");
  // a selected row keeps the label too, there being no next line to recover it, and a long custom stage with metadata cannot hide it
  const selected = (stage: string, id: number, read: "not_read" | "unavailable", extra: any = {}) => {
    const task = { ...prTask(read), id, state: "in_progress", lifecycle: { stage, actor: "owner", next: nextPr, display: { stage, actor: "owner", next: nextPr, blockers: [nextPr], evidenceRead: read }, ...extra } };
    const s = initialConsoleState(true); s.panel = 3; s.tasks = [task]; s.selection = 0;
    return (renderConsole(s, 80, 24, now).find(line => line.startsWith("> ")) ?? "").trimEnd();
  };
  expect(selected("implement", 154, "unavailable")).toEndWith("[##--] impleme…: PR failed");
  expect(selected("custom-delivery-gate", 155, "not_read", { definition: { base: "implement" }, entry: [], exit: ["local gate missing"] })).toEndWith(": PR unread");
  // the spec-issue label is longer than the PR one and still keeps every cell it needs; the stage name gives way instead.
  expect(rowAt("intent", 152, "issue identity missing", "not_read")).toContain("no spec issue");
  const noIssue = { ...prTask("not_read"), id: 153, lifecycle: { stage: "intent", actor: "owner", next: "issue identity missing", display: { stage: "intent", actor: "owner", next: "issue identity missing", blockers: ["issue identity missing"], evidenceRead: "not_read" as const } } };
  expect(text(renderBoard([noIssue], undefined, now))).toContain("no spec issue");
});

test("#2395: every evidence state reads in the board row itself, in both board modes", () => {
  // bugs:board-renderer-evidence-matrix-incomplete: the row, not the legend.
  const cases = [
    ["not_read", "PR unread", "PR not read here: ahub sdlc status 128"],
    ["unavailable", "PR failed", "PR read failed"],
    ["observed", "PR state?", "current PR evidence unknown"],
  ] as const;
  for (const [read, compactText, fullText] of cases) {
    const row = text(renderBoard([prTask(read)], 200, now)).split("\n").find(line => line.includes("#128")) ?? "";
    expect(row).toContain(`review: ${compactText}`);
    expect(text(renderBoard([prTask(read)], 400, now, true))).toContain(fullText);
  }
});

test("a long instance id as owner still leaves one line per task at 80 columns (#724)", () => {
  const long = [{ id: 100, state: "changes_requested", owner: "codex-review-instance-abcdefghij", reviewer: "claude", class: "implement", created: now, title: "A title", deps: [113], signals: [], lifecycle: { stage: "intent", next } }];
  const lines = text(renderBoard(long, 80, now)).split("\n");
  expect(lines.filter(line => line.startsWith("#"))).toHaveLength(1);
  for (const line of lines) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(80);
});
