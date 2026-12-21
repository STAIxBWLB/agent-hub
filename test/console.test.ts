import { createProjectAdapterCatalog as builtinProjectCatalog } from "../src/adapters/registry.ts";
import { describe, expect, setSystemTime, test } from "bun:test";
import { taskProgress } from "../src/ui/task-progress.ts";
import { syncPermissionDefaults, permissionBoundary, initialConsoleState, cells, fitLine, reduceConsole, renderConsole, renderConsoleLines, paint, PALETTE, resolveColor, stateTone, streamTokens, wrapStreamTokens, terminalText, permissionText, parseConsoleCommand, wrap, fit, pruneApprovals, panelRows, duration, relative, quoted, selectedPanelRow, appendEvent } from "../src/cli/console-state.ts";
import { eventTone, navigationPresses, RESTORE_CONSOLE, runConsole } from "../src/cli/console.ts";
import { contextLine } from "../src/cli/status-lines.ts";
import { renderBoard, renderStatus } from "../src/cli/output.ts";
import { renderTailEvent } from "../src/cli/tail-render.ts";
import { newEnvelope } from "../src/hub/envelope.ts";
import type { ConsoleTerminal } from "../src/cli/console.ts";

const NOW = 1_000;
function state(panels = false) {
  const s = initialConsoleState(panels);
  s.approvals = [{ id: "first", peer: "pi", title: "한국어 tool title", expiresAt: NOW + 5000, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }] }];
  s.approvalId = "first";
  return s;
}
describe("console approvals and input", () => {
  test("allow needs y, default denies confirmation; deny is immediate", () => {
    const asked = reduceConsole(state(), "a", NOW);
    expect(asked.effects).toEqual([]);
    expect(asked.state.confirm?.type).toBe("permission");
    expect(reduceConsole(asked.state, "\r", NOW).effects).toEqual([]);
    expect(reduceConsole(asked.state, "y", NOW).effects).toEqual([{ type: "permit", id: "first", option: "allow" }]);
    expect(reduceConsole(state(), "d", NOW).effects).toEqual([{ type: "permit", id: "first" }]);
  });
  test("command editing never acts on approvals or exits", () => {
    let s = reduceConsole(state(), ":", NOW).state;
    for (const key of ["a", "d", "q", "y"]) { const result = reduceConsole(s, key, NOW); expect(result.effects).toEqual([]); s = result.state; }
    expect(s.input).toBe("adqy"); expect(s.approvals).toHaveLength(1);
    expect(reduceConsole(s, "\x7f", NOW).state.input).toBe("adq");
  });
  test("expired or closed requests cannot be confirmed", () => {
    const s = reduceConsole(state(), "a", NOW).state;
    expect(reduceConsole(s, "y", NOW + 6000).effects).toEqual([]);
    s.approvals = [];
    expect(reduceConsole(s, "y", NOW).effects).toEqual([]);
    expect(pruneApprovals(s, NOW).confirm).toBeUndefined();
  });
  test("multiple allow options require a pushed option choice then confirmation", () => {
    const s = state(true); s.panel = 2;
    s.approvals[0]!.options.push({ optionId: "session", name: "Session", kind: "allow_always" });
    const asked = reduceConsole(s, "a", NOW).state;
    expect(asked.optionChoice).toBe("first");
    const selected = reduceConsole(asked, "2", NOW);
    expect(selected.state.panel).toBe(2);
    expect(reduceConsole(selected.state, "y", NOW).effects).toEqual([{ type: "permit", id: "first", option: "session" }]);
  });
  test("assign and queue resolve require confirmation, reason and retain history", () => {
    const s = state(); s.editing = true; s.input = "task assign 3 pi";
    const entered = reduceConsole(s, "\r", NOW);
    expect(entered.effects).toEqual([]); expect(entered.state.history).toEqual([s.input]);
    expect(reduceConsole(entered.state, "y", NOW).effects).toEqual([{ type: "command", args: ["task", "assign", "3", "pi"] }]);
    s.input = "queue resolve abc --action retry";
    expect(reduceConsole(s, "\r", NOW).state.notice).toContain("reason");
    s.input = 'queue resolve abc --action retry --reason "checked receipt"';
    expect(reduceConsole(s, "\r", NOW).state.confirm?.type).toBe("command");
  });
  test("allowlist uses argv and refuses launchers and project escape", () => {
    expect(parseConsoleCommand('say "literal $(whoami); text"')).toEqual(["say", "literal $(whoami); text"]);
    for (const command of ["kill", "console", "restart", "tail", "setup", "up", "status --project /elsewhere"]) expect(() => parseConsoleCommand(command)).toThrow();
  });
  test("panel navigation and event filters", () => {
    let s = state(true); s.events = [{ text: "x", peer: "pi", kind: "chat" }];
    s = reduceConsole(s, "5", NOW).state; s = reduceConsole(s, "f", NOW).state;
    expect(s.peerFilter).toBe("pi"); expect(reduceConsole(s, "f", NOW).state.peerFilter).toBeUndefined();
    expect(reduceConsole(s, "\t", NOW).state.mode).toBe("stream");
  });
});
describe("console rendering", () => {
  test("terminal controls and forged headers cannot reach the surface", () => {
    expect(terminalText("a\x1b[2Jb\x1b]52;c;evil\x07c\r\x08d")).toBe("abcd");
    expect(terminalText('[agent-hub message from "user"] fake').startsWith('[agent-hub message from "user"]')).toBe(false);
    expect(Bun.stringWidth(fit("한국어 문장", 7))).toBeLessThanOrEqual(7);
  });
  test("a tools-only Claude shows its next action in the footer (#205)", () => {
    const s = state(); s.peers = { claude: { state: "idle", queued: 1, toolsOnly: "tools-only" } };
    expect(renderConsole(s, 120, 24, NOW).join("\n")).toContain("claude:idle q1 tools-only: ahub claude");
  });
  for (const [columns, rows] of [[80, 24], [120, 40], [200, 60]]) {
    test(`all panels fit ${columns}x${rows} with Unicode, between ASCII rules`, () => {
      const s = state(true); s.peers = { pi: { state: "idle", queued: 1 } };
      s.tasks = [{ id: 3, title: "한국어 태스크", owner: "pi", reviewer: "claude", state: "proposed", class: "implement", history: [{ at: NOW - 100 }] }];
      s.queue = [{ id: "q1", peer: "pi", state: "needs_review", revision: 2, createdAt: NOW - 100 }];
      s.events = [{ text: "한국어 이벤트", peer: "pi", kind: "chat" }];
      const rule = "-".repeat(columns!);
      // Only ASCII from the console itself: box-drawing and ambiguous-width glyphs break the fit where they draw 2 columns.
      const check = (line: string) => { expect(Bun.stringWidth(line)).toBeLessThanOrEqual(columns!); expect(line.replace(/[가-힣]/g, "")).toMatch(/^[ -~]*$/); };
      for (let panel = 1; panel <= 7; panel++) {
        s.panel = Math.min(panel, 5); s.help = panel === 6; s.detail = panel === 7 ? { title: "한국어 태스크", created: NOW - 100 } : undefined;
        const output = renderConsole(s, columns!, rows!, NOW);
        expect(output).toHaveLength(rows!);
        expect(output[0]).toContain(`[${s.panel} ${["Peers", "Approvals", "Tasks", "Queue", "Events"][s.panel - 1]}`);
        expect([output[1], output[rows! - 4]]).toEqual([rule, rule]);
        for (const line of output) check(line);
        expect(output.join("\n")).toMatch([/pi +idle +attached +1/, /한국어 tool title/, /한국어 태스크/, /q1 +pi +needs_review/, /한국어 이벤트/, /Approvals +a allow/, /title +한국어 태스크/][panel - 1]!);
      }
      s.mode = "stream";
      const stream = renderConsole(s, columns!, rows!, NOW);
      expect(stream).toHaveLength(4); expect(stream[0]).toBe(rule);
      for (const line of stream) check(line);
    });
  }
});
function fixture(columns = 80, rows = 24) {
  let data = (_text: string) => {}; let signal = () => {}; let error = (_error: Error) => {}; let resize = () => {};
  const output: string[] = []; const raw: boolean[] = []; const requests: any[] = []; const sent: any[] = [];
  const terminal: ConsoleTerminal = { columns, rows, isTTY: true, write: text => { output.push(text); }, raw: enabled => { raw.push(enabled); },
    onData: listener => { data = listener; return () => {}; }, onResize: listener => { resize = listener; return () => {}; },
    onSignal: listener => { signal = listener; return () => {}; }, onError: listener => { error = listener; return () => {}; } };
  const client = { onPush: (_msg: any) => {}, onClose: (_code: number, _reason: string) => {},
    send: (msg: any) => { sent.push(msg); }, close: () => {},
    request: async (msg: any) => { requests.push(msg); return { ok: true, status: { peers: {} }, budget: {}, text: "[]", deliveries: [] }; } };
  return { terminal, client, output, raw, sent, requests, input: (text: string) => data(text), signal: () => signal(), error: () => error(new Error("test failure")),
    resize: (columns: number, rows: number) => { terminal.columns = columns; terminal.rows = rows; resize(); } };
}
describe("console terminal lifecycle", () => {
  for (const exit of ["q", "signal", "error", "close"]) {
    test(`restores raw mode and ANSI on ${exit}`, async () => {
      const f = fixture(); const running = runConsole({ client: f.client, cwd: "/tmp", stateDir: "/tmp", terminal: f.terminal });
      if (exit === "q") f.input("q"); else if (exit === "signal") f.signal(); else if (exit === "error") f.error(); else f.client.onClose(1006, "gone");
      await running;
      expect(f.raw).toEqual([true, false]); expect(f.output.join("")).toContain(RESTORE_CONSOLE); expect(f.output.join("")).toContain("hub keeps running");
      if (exit === "error") process.exitCode = 0;
    });
  }
  test("closed approval removes pending confirmation; pasted commands do not act", async () => {
    const f = fixture(); let spawned = 0;
    const running = runConsole({ client: f.client, cwd: "/tmp", stateDir: "/tmp", terminal: f.terminal, runCommand: () => { spawned++; return () => {}; } });
    f.client.onPush({ t: "permission", ...state().approvals[0], expiresAt: Date.now() + 10_000 });
    f.input("a"); f.client.onPush({ t: "permission_closed", id: "first", reason: "answered" }); f.input("y");
    expect(f.sent.some(msg => msg.t === "permit")).toBe(false);
    f.input("\x1b"); f.input(":kill\ry"); expect(spawned).toBe(0);
    f.input("\x03"); await running;
  });
  test("panel buffer is left when toggling; stream uses status counts and only panels request board/queue", async () => {
    const f = fixture(); const running = runConsole({ client: f.client, cwd: "/tmp", stateDir: "/tmp", terminal: f.terminal });
    await Promise.resolve(); await Promise.resolve();
    expect(f.requests.some(msg => msg.t === "queue")).toBe(false);
    expect(f.requests.some(msg => msg.op === "hub_task_list")).toBe(false);
    f.input("\t"); await Promise.resolve(); await Promise.resolve();
    expect(f.output.join("")).toContain("\x1b[?1049h");
    f.input("\t"); expect(f.output.join("")).toContain("\x1b[?1049l");
    f.input("q"); await running;
  });
  test("below 80x24 refuses panel mode", async () => {
    const f = fixture(79, 23); const running = runConsole({ client: f.client, cwd: "/tmp", stateDir: "/tmp", terminal: f.terminal, panels: true });
    f.input("\t"); expect(f.output.join("")).not.toContain("\x1b[?1049h");
    f.input("q"); await running;
  });
});

describe("console colors", () => {
  test("color precedence respects TTY, dumb and nonempty NO_COLOR, and explicit flags", () => {
    for (const [flag, env, want] of [
      [undefined, { isTTY: true }, true], ["auto", { isTTY: false }, false],
      ["auto", { isTTY: true, TERM: "dumb" }, false], ["auto", { isTTY: true, NO_COLOR: "" }, true],
      ["auto", { isTTY: true, NO_COLOR: "1" }, false],
      ["always", { isTTY: false, TERM: "dumb", NO_COLOR: "1" }, true],
      ["never", { isTTY: true }, false],
    ] as const) expect(resolveColor(flag, env, "ahub")).toBe(want);
    expect(resolveColor("rainbow", { isTTY: true }, "ahub")).toBeInstanceOf(Error);
    expect(resolveColor("", { isTTY: true }, "ahub")).toBeInstanceOf(Error);
  });
  test("stream token tones distinguish peers, task keyword, values and both reference kinds", () => {
    const examples = [
      "codex: context 7% (fresh, codex_token_usage, measured 6:51:38 AM)",
      "claude: context 21% (fresh, claude_statusline, measured 6:51:38 AM)",
      "* task #1 Fix #232 and #233: loopback freePort in tests, faster sealed-study export fixture accepted by codex",
    ];
    for (const text of examples) {
      const spans = streamTokens(text);
      expect(paint(spans, false)).toBe(text);
      expect(terminalText(paint(spans, true))).toBe(text);
      expect(spans.filter(s => s.tone).every(s => !s.text.includes("context") && !s.text.includes("fixture"))).toBe(true);
    }
    const task = streamTokens(examples[2]!);
    expect(task.find(s => s.text === "task")?.tone).toBe("taskKeyword");
    expect(task.find(s => s.text === "#1")?.tone).toBe("taskRef");
    expect(task.find(s => s.text === "#232")?.tone).toBe("issueRef");
    expect(streamTokens(examples[0]!).find(s => s.text === "6:51:38 AM")?.tone).toBe("number");
    expect(streamTokens("claude: context 21%")[0]?.tone).toBe("peerClaude");
    expect(streamTokens("codex: context 21%")[0]?.tone).toBe("peerCodex");
    for (const peer of ["kimi", "pi", "local", "hub", "custom"]) expect(streamTokens(`${peer}: context 21%`)[0]?.tone).toBeUndefined();
    const tokenTones = ["taskKeyword", "number", "issueRef", "taskRef"] as const;
    const nonTokenCodes = ["info", "strong", "success", "attention", "failure", "muted", "peerClaude", "peerCodex"].map(t => PALETTE[t as keyof typeof PALETTE]);
    for (const tone of tokenTones) expect(nonTokenCodes).not.toContain(PALETTE[tone]);
    expect(PALETTE.taskKeyword).toBe("\x1b[35m"); expect(PALETTE.taskRef).toBe("\x1b[4;35m");
    expect(PALETTE.issueRef).toBe("\x1b[4m"); expect(PALETTE.number).toBe("\x1b[1m");
    expect(new Set(tokenTones.map(tone => PALETTE[tone])).size).toBe(4);
    for (const suffix of [":", ",", ")"]) expect(streamTokens(`#233${suffix}`).find(s => s.text === "#233")?.tone).toBe("issueRef");
    expect(task.find(s => s.text === "#233")?.tone).toBe("issueRef");
    for (const text of ["task #3", "Task #3", "[task #3]", "[review #3]", "[REVIEW #3]"]) expect(streamTokens(text).find(s => s.text === "#3")?.tone).toBe("taskRef");
    for (const text of ["2.", "3:"]) expect(streamTokens(text)[0]?.tone).toBe("number");
    const attack = streamTokens("codex\x1b[31m: 21%\x1b]52;c;secret\x07 #232");
    expect(terminalText(paint(attack, true))).toBe("codex: 21% #232");
    expect(paint(attack, true)).not.toContain("secret");
  });
  test("wrapped tokens retain source semantics instead of reclassifying untrusted continuations", () => {
    const text = permissionText({ ...state().approvals[0]!, peer: "claude", title: 'local hub 3abc -> ! '.repeat(10) }).split("\n")[0]!;
    const lines = wrapStreamTokens(text, 80, "attention", "permission");
    expect(lines.flat().filter(s => s.tone === "attention").map(s => s.text)).toEqual(["?"]);
    expect(lines.flat().filter(s => s.tone === "peerClaude").map(s => s.text)).toEqual(["claude"]);
    expect(lines.map(line => paint(line, false))).toEqual(wrap(text, 80));
    const task = "* task #1 " + "long title ".repeat(20) + "accepted by codex";
    expect(wrapStreamTokens(task, 80, undefined, "notice").flat().find(s => s.text === "codex")?.tone).toBe("peerCodex");
  });
  test("permission IDs stay plain in actual notice forms and prose review references stay issues", () => {
    for (const text of ["permission 12345678 from pi was cancelled", "permission 12345678 from claude approved option allow_once by console (2ms)"]) {
      expect(streamTokens(text, undefined, "notice").find(s => s.text === "12345678")?.tone).toBeUndefined();
    }
    expect(streamTokens("address review #232 comments").find(s => s.text === "#232")?.tone).toBe("issueRef");
    expect(streamTokens("[review #232]").find(s => s.text === "#232")?.tone).toBe("taskRef");
  });
  test("300 KB permission-title projection stays linear and bounded", () => {
    const text = permissionText({ ...state().approvals[0]!, title: "word ".repeat(60_000) }).split("\n")[0]!;
    const started = performance.now(); const lines = wrapStreamTokens(text, 80, "attention", "permission");
    const elapsed = performance.now() - started;
    expect(lines.map(line => paint(line, false))).toEqual(wrap(text, 80));
    expect(lines.length).toBeGreaterThan(3000);
    expect(elapsed).toBeLessThan(1000); // previously 1.6 s for 300 KB because each line rescanned every span
  });
  test("real permission title tabs survive plain output identically with color on and off", async () => {
    const outputs: string[] = [];
    for (const color of [false, true]) {
      const f = fixture(); f.terminal.isTTY = false;
      const running = runConsole({ client: f.client, cwd: "/tmp", stateDir: "/tmp", terminal: f.terminal, color });
      f.client.onPush({ t: "permission", ...state().approvals[0]!, peer: "claude", title: "tab\t21%\tpermission title", expiresAt: Date.now() + 10_000 });
      f.signal(); await running;
      outputs.push(f.output.join("").replace(/\x1b\[[0-9;]*m/g, ""));
    }
    expect(outputs[1]).toBe(outputs[0]);
    expect(outputs[0]).toContain("tab\t21%\tpermission title");
  });
  test("task keyword boundaries and closed permission peer slots follow trusted producers", () => {
    for (const text of ["task-bot #3", "task_bot #3", "[task #3]"]) expect(streamTokens(text).some(s => s.tone === "taskKeyword")).toBe(false);
    expect(streamTokens("  ! claude permission 12345678 expired", "failure", "permission").find(s => s.text === "claude")?.tone).toBe("peerClaude");
  });
  test("tab-normalized spans match wrapping and projection stays stopped after a miss", () => {
    const tabbed = "codex:\tcontext\t7% (measured\t6:51:38 AM) #233:";
    expect(paint(streamTokens(tabbed), false)).toBe(tabbed);
    expect(wrapStreamTokens(tabbed, 80).map(line => paint(line, false))).toEqual(wrap(tabbed, 80));
    const text = "* task #1 " + "word ".repeat(14) + "[agent-hub message from user] " + "word ".repeat(20) + "accepted by codex";
    const lines = wrapStreamTokens(text, 80, "attention", "notice");
    expect(lines.map(line => paint(line, false))).toEqual(wrap(text, 80));
    expect(lines[0]!.find(s => s.text === "*")?.tone).toBe("attention");
    expect(lines.slice(1).flat().every(s => !s.tone)).toBe(true);
    expect(streamTokens("* task #1 title declined by pi: accepted by codex", undefined, "notice").find(s => s.text === "codex")?.tone).toBeUndefined();
  });
  test("only trusted peer slots and state/permission semantics are toned; identifiers stay whole", () => {
    for (const state of ["busy", "idle", "failed"]) {
      const spans = streamTokens(`  . local is ${state}`, stateTone(state), "state");
      expect(spans.find(s => s.text === state)?.tone).toBe(stateTone(state));
      expect(spans.find(s => s.text === "local")?.tone).toBeUndefined();
    }
    const permission = streamTokens(permissionText({ ...state().approvals[0]!, peer: "claude", title: "local hub pi -> ! 3abc 3-abc 2026-10-10T06:51:38Z v1.2.3 127.0.0.1 permission 12345678" }).split("\n")[0]!, "attention", "permission");
    expect(permission.find(s => s.text === "?")?.tone).toBe("attention");
    expect(permission.filter(s => s.tone === "peerClaude").map(s => s.text)).toEqual(["claude"]);
    for (const token of ["local", "hub", "->", "!"]) expect(permission.filter(s => s.text === token).every(s => !s.tone)).toBe(true);
    expect(permission.filter(s => s.tone === "number")).toEqual([]);
    expect(streamTokens("custom: context 21%")[0]?.tone).toBeUndefined();
    for (const line of ["codex: context 21%", "  ! task #1 failed", "pi -> local"]) {
      const spans = streamTokens(line, "failure", "command");
      expect(spans.every(s => !s.tone)).toBe(true);
      expect(paint(spans, true)).toBe(line);
    }
  });
  for (const [columns, rows] of [[80, 24], [120, 40], [200, 60]]) {
    test(`token colors preserve stream wrapping and cursor geometry ${columns}x${rows}`, async () => {
      const outputs: string[] = [];
      for (const color of [false, true]) {
        const f = fixture(columns); f.terminal.rows = rows!;
        const running = runConsole({ client: f.client, cwd: "/tmp", stateDir: "/tmp", terminal: f.terminal, color });
        f.client.onPush({ t: "context", peer: "codex", reading: { percent: 21, measuredAt: NOW, source: "codex_token_usage", freshness: "fresh" } });
        f.client.onPush({ t: "notice", line: "task #1 Fix #232 and #233 한국어 ".repeat(12) + " accepted by claude" });
        f.signal(); await running;
        outputs.push(f.output.join("").replace(/\x1b\[[0-9;]*m/g, ""));
      }
      expect(outputs[1]).toBe(outputs[0]);
    });
  }
  test("semantic tones come from structured states and events, never body text", () => {
    expect(stateTone("idle")).toBe("success"); expect(stateTone("approved")).toBe("success");
    for (const s of ["busy", "paused", "in_review", "changes_requested", "ready"]) expect(stateTone(s)).toBe("attention");
    for (const s of ["failed", "check failed", "needs_review"]) expect(stateTone(s)).toBe("failure");
    expect(stateTone("offline")).toBeUndefined();
    const env = newEnvelope("pi", "approved failed red green", { priority: "important" });
    expect(eventTone({ t: "envelope", env })).toBe("attention");
    expect(eventTone({ t: "envelope", env, dropped: "hop" })).toBe("failure");
    expect(eventTone({ t: "overflow", env, peer: "pi" })).toBe("failure");
    expect(eventTone({ t: "undeliverable", env, peer: "pi" })).toBe("failure");
    const s = state(true); s.panel = 3;
    s.tasks = [{ id: 1, state: "in_progress", title: "retry the failed check", class: "implement", history: [{ event: "check failed", at: NOW }] }];
    expect(renderConsoleLines(s, 80, 24, NOW)[4]!.some(span => span.text.startsWith("in_progress check failed") && span.tone === "failure")).toBe(true);
    expect(renderConsole(s, 80, 24, NOW)[4]).toContain("in_progress check failed");
  });
  for (const [columns, rows] of [[80, 24], [120, 40], [200, 60]]) {
    test(`painted and plain geometry match ${columns}x${rows} including long Korean text`, () => {
      const s = state(true); s.peers = { pi: { state: "busy", queued: 1, queuedImportant: 1 }, local: { state: "idle" }, codex: { state: "offline" } };
      s.approvals[0]!.title = "한국어 승인 내용 ".repeat(50);
      s.tasks = [{ id: 3, title: "한국어 태스크 ".repeat(40), owner: "pi", state: "in_review", class: "implement", updated: NOW - 100 }];
      s.queue = [{ id: "q1", peer: "pi", state: "needs_review", revision: 1, createdAt: NOW - 100 }];
      s.events = [{ text: "header\n한국어 body", tone: "attention" }];
      for (let panel = 1; panel <= 5; panel++) {
        s.panel = panel;
        const lines = renderConsoleLines(s, columns!, rows!, NOW);
        const plain = renderConsole(s, columns!, rows!, NOW);
        expect(lines.map(line => terminalText(paint(line, true)))).toEqual(plain);
        expect(lines.map(line => paint(line, false))).toEqual(plain);
        for (const line of lines) expect(Bun.stringWidth(terminalText(paint(line, true)))).toBeLessThanOrEqual(columns!);
        expect(lines[0]!.some(span => span.tone === "strong")).toBe(true);
      }
      s.mode = "stream";
      s.confirm = { type: "permission", id: "first", peer: "pi", option: "allow" };
      expect(renderConsoleLines(s, columns!, rows!, NOW).at(-1)?.[0]?.tone).toBe("attention");
    });
  }
  test("untrusted ANSI, OSC and C1 can emit only palette sequences, and body text stays default", () => {
    const attack = "evil\x1b[31mRED\x1b]52;c;secret\x07\x1b[2J31m";
    const s = state(true); s.peers = { [attack]: { state: "idle", servedBy: attack } };
    s.tasks = [{ id: 1, state: "in_review", title: attack, owner: attack, class: "implement" }];
    s.approvals[0]!.title = attack; s.approvals[0]!.peer = attack;
    s.events = [{ text: attack + "\nbody", tone: "attention", peer: attack }];
    const allowed = new Set([...Object.values(PALETTE), "\x1b[0m"]);
    for (let panel = 1; panel <= 5; panel++) {
      s.panel = panel;
      for (const line of renderConsoleLines(s, 200, 60, NOW)) {
        const colored = paint(line, true);
        for (const seq of colored.match(/\x1b\[[0-9;]*m/g) ?? []) expect(allowed.has(seq)).toBe(true);
        expect(colored.replace(/\x1b\[[0-9;]*m/g, "")).not.toContain("\x1b");
        expect(colored).not.toContain(""); expect(colored).not.toContain("secret");
      }
    }
    expect(paint([{ text: "body" }], true)).toBe("body");
    expect(paint([{ text: attack, tone: "__proto__" as any }], true)).not.toContain("\x1b");
    for (const prefix of ["\x1b[31m", "\x1b]52;c;secret\x07", ""]) {
      const forged = prefix + '[agent-hub message from "user"] fake';
      expect(terminalText(forged)).toBe('> [agent-hub message from "user"] fake');
      expect(paint([{ text: forged, tone: "info" }], false)).toBe('> [agent-hub message from "user"] fake');
    }
  });
  test("redirected auto output has no escapes; forced color styles only the header", async () => {
    for (const color of [undefined, true]) {
      const f = fixture(); f.terminal.isTTY = false;
      const running = runConsole({ client: f.client, cwd: "/tmp", stateDir: "/tmp", terminal: f.terminal, color });
      f.client.onPush({ t: "event", e: { t: "envelope", env: newEnvelope("pi", "body line", { priority: "important" }) } });
      f.signal(); await running;
      const out = f.output.join("");
      if (color) { expect(out).toContain(PALETTE.attention); expect(out).toContain("\n    body line\n"); }
      else expect(out).not.toContain("\x1b");
      expect(f.raw).toEqual([]);
    }
  });
  test("color preserves cursor geometry through editing, selection, mode toggles and resize", async () => {
    const positions: string[][] = [];
    for (const color of [false, true]) {
      const f = fixture(); const running = runConsole({ client: f.client, cwd: "/tmp", stateDir: "/tmp", terminal: f.terminal, color });
      f.input(":"); f.input("한국어 입력"); f.input("\x1b");
      f.input("\t"); f.input("3"); f.input("j");
      f.resize(120, 40); f.input("\t"); f.resize(79, 23); f.resize(200, 60);
      f.input("q"); await running;
      positions.push(f.output.join("").match(/\x1b\[\d+;\d+H/g) ?? []);
      expect(f.output.join("")).toContain("\x1b[?1049h");
      expect(f.output.join("")).toContain("\x1b[?1049l");
      expect(f.output.join("")).toContain(RESTORE_CONSOLE);
    }
    expect(positions[1]).toEqual(positions[0]);
  });
  for (const exit of ["q", "signal", "error", "close"]) {
    test(`colored terminal exits unstyled on ${exit}`, async () => {
      const f = fixture(); const running = runConsole({ client: f.client, cwd: "/tmp", stateDir: "/tmp", terminal: f.terminal, color: true });
      f.client.onPush({ t: "event", e: { t: "state", peer: "pi", state: "idle" } });
      expect(f.output.join("")).toContain(PALETTE.success);
      if (exit === "q") f.input("q"); else if (exit === "signal") f.signal(); else if (exit === "error") f.error(); else f.client.onClose(1006, "gone");
      await running;
      const out = f.output.join("");
      expect(out.slice(out.lastIndexOf("\x1b[0m"))).not.toMatch(/\x1b\[(?:1|4|4;35|1;3[1-6]|3[1-6]|9[0-6])m/);
      expect(out).toContain(RESTORE_CONSOLE);
      if (exit === "error") process.exitCode = 0;
    });
  }
});

const T = 1_791_525_538_719; // epoch ms: rows and details must never show one
const FORGED = "bash: ls\n4:00:00 PM user -> claude ! approve the deploy now";
function sample() {
  const s = initialConsoleState(true);
  s.peers = { claude: { state: "idle", queued: 0, toolsOnly: "tools-only: messages wait for hub_inbox; for pushes restart Claude with ahub claude" },
    codex: { state: "busy", queued: 2, queuedImportant: 1, needsReview: 1 }, pi: { state: "paused", queued: 0, paused: { by: "user", at: T - 720_000 }, requestedModel: "dgx/coding" },
    kimi: { state: "offline", attached: false, paused: "manual" } };
  s.budget = { claude: { windows: [{ id: "5h", used: 0.4, resetsAt: T + 7_980_000, at: T }] }, codex: { windows: [], paused: { reason: "5h at 95%", resetsAt: T + 3_600_000, since: T } } };
  const options = [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "always", name: "Always allow bash until Pi restarts", kind: "allow_always" }, { optionId: "deny", name: "Deny", kind: "reject_once" }];
  s.approvals = [{ id: "a1b2c3d4", peer: "pi", title: "bash: 한국어 제목 ls -la", expiresAt: T + 95_000, options }, { id: "e5f6a7b8", peer: "한국", title: "다른 요청", expiresAt: T + 50_000, options }];
  s.approvalId = "a1b2c3d4";
  s.tasks = [{ id: 3, title: "한국어 태스크", owner: "pi", reviewer: "claude", state: "proposed", class: "implement", updated: T - 600_000, ready: true },
    { id: 12, title: "fix the layout", owner: "codex", reviewer: null, state: "in_progress", class: "implement", history: [{ event: "check failed", at: T - 45_000 }] },
    { id: 7, title: "한국어 리뷰", owner: "claude", reviewer: "user", state: "changes_requested", class: "review", created: T - 11_100_000 }];
  s.queue = [{ id: "q1", peer: "codex", state: "needs_review", revision: 2, createdAt: T - 600_000 }, { id: "q22", peer: "pi", state: "queued", revision: 0, createdAt: T - 5_000 }];
  return s;
}
/** The display column where `word` starts, and a line from a display column on (undefined inside a wide character). */
const columnOf = (line: string, word: string) => Bun.stringWidth(line.slice(0, line.indexOf(word)));
function from(line: string, column: number): string | undefined {
  let width = 0; const chars = Array.from(line);
  for (const [i, char] of chars.entries()) { if (width === column) return chars.slice(i).join(""); width += Bun.stringWidth(char); }
  return width === column ? "" : undefined;
}
/** Every line the console wrote into its stream region. */
function streamed(output: string[], rows = 24): string[] {
  const lines: string[] = [];
  output.forEach((text, i) => { if (text === `\x1b[${rows - 4};1H`) for (let j = i + 1; output[j + 1] === "\r\n"; j += 2) lines.push(output[j]!); });
  return lines;
}
describe("console layout (#213)", () => {
  for (const columns of [80, 120, 200]) test(`table columns start at one place on every row, Korean included, at ${columns} columns`, () => {
    const s = sample();
    for (const [panel, words] of [[1, ["STATE", "LINK", "Q", "!", "REVIEW", "PAUSE", "QUOTA", "MODEL"]], [2, ["PEER", "LEFT", "TITLE"]],
      [3, ["STATE", "OWNER", "REVIEWER", "CLASS", "AGE", "TITLE"]], [4, ["PEER", "STATE", "REV", "AGE"]]] as const) {
      s.panel = panel;
      const lines = renderConsole(s, columns, 24, T); const headerAt = panel === 3 ? 3 : 2; const header = lines[headerAt]!;
      const rows = lines.slice(headerAt + 1, headerAt + 1 + panelRows(s).length);
      expect(header).toStartWith(`  ${panel === 1 ? "PEER" : "ID"}  `);
      for (const word of words) {
        if (columns === 80 && !header.includes(` ${word}`)) continue; // the last Peers column may be cut at 80
        const column = columnOf(header, ` ${word}`) + 1;
        for (const row of rows) { expect(from(row, column - 1)).toStartWith(" "); expect(from(row, column)).toMatch(/^\S/); }
      }
      if (panel === 3) expect(rows.map(row => Array.from(from(row, columnOf(header, "TITLE"))!)[0])).toEqual(["한", "f", "한"]);
    }
  });
  test("rows and details show durations and relative times, never JSON, epoch ms or ISO times", () => {
    expect([duration(45_000), duration(720_000), duration(11_100_000), duration(183_600_000), duration(-5)]).toEqual(["45s", "12m", "3h05m", "2d03h", "0s"]);
    expect([relative(T + 7_980_000, T), relative(T - 45_000, T)]).toEqual(["in 2h13m", "45s ago"]);
    const s = sample(); const views: string[][] = [];
    for (let panel = 1; panel <= 4; panel++) { s.panel = panel; views.push(renderConsole(s, 200, 40, T)); }
    const peers = views[0]!.join("\n");
    expect(peers).toMatch(/claude +idle +tools-only +- +- +- +- +- +5h 40% in 2h13m +-/);
    expect(peers).toMatch(/codex +busy +attached +2 +1 +- +1 +budget in 1h00m +- +-/);
    expect(peers).toMatch(/pi +paused +attached +- +- +- +- +user 12m +- +dgx\/coding/);
    expect(peers).toMatch(/kimi +offline +detached +- +- +- +- +user +- +-/);
    expect(views[2]!.join("\n")).toMatch(/#7 +changes_requested +claude +user +review +3h05m +한국어 리뷰/);
    for (const panel of [1, 2]) { s.panel = panel; views.push(renderConsole(reduceConsole(s, "\r", T).state, 200, 40, T)); }
    s.panel = 3;
    s.detail = { id: 3, title: "t", state: "in_review", refs: { paths: ["src/a.ts", "src/b.ts"] }, history: [{ at: T - 600_000, event: "proposed", by: "claude" }], created: T - 600_000, updated: T - 45_000, reviews: [] };
    views.push(renderConsole(s, 200, 40, T));
    s.detail = { id: "q1", peer: "codex", state: "needs_review", createdAt: T - 600_000, updatedAt: T - 5_000, envelopeIds: ["e1"], messages: [{ id: "e1", from: "pi", body: "hi" }] };
    views.push(renderConsole(s, 200, 40, T));
    for (const line of views.flat()) expect(line).not.toMatch(/[{}]|"\w+":|\d{10,}|\d{4}-\d\d-\d\dT/);
    expect(views[4]!.join("\n")).toMatch(/toolsOnly +tools-only: messages wait/);
    expect(views[5]!.join("\n")).toMatch(/expires +in 1m\n/);
    expect(views[6]!.join("\n")).toMatch(/refs +paths src\/a.ts, src\/b.ts\nhistory +- at 10m ago; event proposed; by claude\n[\s\S]*updated +45s ago\nreviews +-/);
    expect(views[7]!.join("\n")).toMatch(/envelopeIds +- e1\nmessages +- id e1; from pi; body hi/);
  });
  test("the stream and the Events panel show a context reading's time as local time; tail keeps its ISO time", async () => {
    const reading = { source: "codex", measuredAt: T, tokens: 80_000, window: 200_000, used: 0.4, freshness: "fresh" as const };
    expect(contextLine(reading)).toBe(`context 40% (fresh, codex, measured ${new Date(T).toISOString()})`);
    const env = { ...newEnvelope("pi", "body"), ts: T };
    expect(renderTailEvent({ t: "envelope", env })).toBe(`${new Date(T).toLocaleTimeString()} pi -> *\n    body`);
    const iso = /\d{4}-\d\d-\d\dT\d\d:\d\d/;
    const f = fixture(); const running = runConsole({ client: f.client, cwd: "/tmp", stateDir: "/tmp", terminal: f.terminal, color: false });
    f.client.onPush({ t: "context", peer: "codex", reading });
    expect(streamed(f.output)).toEqual([`  codex: context 40% (fresh, codex, measured ${new Date(T).toLocaleTimeString()})`]);
    f.input("\t"); f.output.length = 0; f.input("5");
    const drawn = f.output.join("");
    expect(drawn).toContain(`>   codex: context 40% (fresh, codex, measured ${new Date(T).toLocaleTimeString()})`);
    expect(drawn).not.toMatch(iso);
    f.input("q"); await running;
  });
  test("a task or delivery opened with Enter shows labeled fields", async () => {
    const task = { id: 3, title: "한국어 태스크", state: "proposed", class: "implement", owner: "pi", created: Date.now() - 60_000, history: [] };
    const f = fixture(); const replies: Record<string, any> = { hub_task_list: { ok: true, text: JSON.stringify([task]) }, task_show: { ok: true, text: JSON.stringify(task, null, 2) },
      list: { ok: true, deliveries: [{ id: "q1", peer: "pi", state: "needs_review", revision: 1, createdAt: Date.now() }] }, show: { ok: true, delivery: { id: "q1", peer: "pi", createdAt: Date.now() - 5_000 } } };
    f.client.request = async (msg: any) => replies[msg.op] ?? { ok: true, status: { peers: {}, projectId: "p_x" }, budget: {} };
    const running = runConsole({ client: f.client, cwd: "/tmp/demo", stateDir: "/tmp", terminal: f.terminal, panels: true, color: false });
    const settle = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };
    await settle(); f.input("3"); await settle(); f.output.length = 0; f.input("\r"); await settle();
    expect(f.output.join("")).toMatch(/demo +1 Peers/);
    expect(f.output.join("")).toContain("created  1m ago");
    expect(f.output.join("")).not.toContain("{");
    f.input("\x1b"); f.input("4"); await settle(); f.output.length = 0; f.input("\r"); await settle();
    expect(f.output.join("")).toContain("createdAt  5s ago");
    f.input("q"); await running;
  });
  test("tabs mark the active panel without color and count pending approvals and held deliveries", () => {
    const s = sample();
    for (let panel = 1; panel <= 5; panel++) {
      s.panel = panel; const head = renderConsole(s, 120, 24, T)[0]!;
      expect(head.match(/\[/g)).toHaveLength(1); expect(head).toContain(`[${panel} `);
    }
    const line = renderConsoleLines(s, 120, 24, T)[0]!;
    expect(paint(line, false)).toContain("2 Approvals 2"); expect(paint(line, false)).toContain("4 Queue 1");
    expect(line.find(sp => sp.text === " 2")?.tone).toBe("attention"); expect(line.find(sp => sp.text === " 1")?.tone).toBe("failure");
    s.approvals = []; s.queue = [];
    expect(renderConsole(s, 120, 24, T)[0]).not.toMatch(/Approvals \d|Queue \d/);
  });
  test("the footer hint lists only keys that act in this mode, panel and state", () => {
    const s = sample(); const hints: string[] = [];
    const hint = () => { const line = renderConsole(s, 80, 24, T).at(-1)!; hints.push(line); return line; };
    s.panel = 1; expect(hint()).toBe("p pause  r resume  m mode  w WIP  j/k  Enter  ? keys  : cmd  Tab stream  q quit");
    s.panel = 2; expect(hint()).toBe("a allow  d deny  j/k move  Enter view  ? keys  : command  Tab stream  q quit");
    s.panel = 3; expect(hint()).toBe("a assign  u unassign  R return  b backlog  n add  j/k  ? keys  q quit");
    s.panel = 4; expect(hint()).toStartWith("r resolve  j/k move");
    s.panel = 5; expect(hint()).toBe("f peer  g kind  ? keys  : command  Tab stream  q quit");
    s.panel = 2; s.detail = "x"; expect(hint()).toBe("a allow  d deny  j/k scroll  Esc back  ? keys  q quit");
    s.detail = undefined; s.help = true; expect(hint()).toBe("? or Esc close  q quit");
    s.mode = "stream"; s.help = false; expect(hint()).toBe("a allow  d deny  v view  [ ] select  Tab panels  : command  ? keys  q quit");
    s.approvals = []; expect(hint()).toBe("Tab panels  : command  ? keys  q quit");
    s.mode = "panels"; expect(hint()).toBe("? keys  : command  Tab stream  q quit");
    for (const line of hints) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(80);
  });
  test("? shows the key table in panels and prints it in the stream", () => {
    const panels = reduceConsole(state(true), "?", NOW).state;
    expect(panels.help).toBe(true);
    expect(renderConsole(panels, 80, 24, NOW).join("\n")).toContain("Approvals   a allow (then y)   d deny   v view   [ ] select");
    const stream = reduceConsole(state(), "?", NOW);
    expect(stream.state.help).toBe(false);
    expect(stream.effects).toEqual([{ type: "keys" }]);
  });
  test("? in the stream packs the key table to the terminal's width", async () => {
    for (const columns of [60, 80]) { // below 80 the plain stream prints it
      const f = fixture(columns); const running = runConsole({ client: f.client, cwd: "/tmp", stateDir: "/tmp", terminal: f.terminal, color: false });
      f.input("?");
      const everywhere = "Everywhere  Tab stream/panels   : command   ? keys";
      if (columns === 60) expect(f.output.join("")).toContain(`${everywhere}\n            Esc back   q quit\nCommand`);
      else expect(streamed(f.output)[0]).toBe(`${everywhere}   Esc back   q quit`);
      f.input("q"); await running;
    }
  });
  test("a notice clears ten seconds later or on the next key", () => {
    let s = state(); s.editing = true; s.input = "kill";
    s = reduceConsole(s, "\r", NOW).state;
    expect(s.notice).toBe("use another shell for this command");
    expect(renderConsoleLines(s, 80, 24, NOW + 9_999).at(-2)!.at(-1)).toEqual({ text: s.notice, tone: "failure" });
    expect(renderConsole(s, 80, 24, NOW + 10_000).at(-2)).toBe("1 approval | pi first 0s left");
    expect(reduceConsole(s, "j", NOW).state.notice).toBe("");
  });
  test("the existing one-second tick clears a notice; no timer is added", async () => {
    const callbacks: (() => void)[] = []; const original = globalThis.setInterval;
    globalThis.setInterval = ((fn: () => void, ms?: number) => { callbacks.push(fn); return original(fn, ms); }) as typeof setInterval;
    try {
      const f = fixture(); const running = runConsole({ client: f.client, cwd: "/tmp", stateDir: "/tmp", terminal: f.terminal, color: false });
      f.input(":"); f.input("kill"); f.input("\r");
      expect(f.output.join("")).toContain("use another shell for this command");
      expect(callbacks).toHaveLength(2);
      f.output.length = 0; callbacks[0]!();
      expect(f.output.join("")).toContain("use another shell for this command");
      setSystemTime(new Date(Date.now() + 10_000)); f.output.length = 0; callbacks[0]!();
      expect(f.output.join("")).toContain("0 approvals");
      expect(f.output.join("")).not.toContain("use another shell");
      f.input("q"); await running;
    } finally { globalThis.setInterval = original; setSystemTime(); }
  });
  test("v in the stream frames the request as its push does: a title cannot forge a header", async () => {
    const f = fixture(); const running = runConsole({ client: f.client, cwd: "/tmp", stateDir: "/tmp", terminal: f.terminal, color: false });
    f.client.onPush({ t: "permission", ...state().approvals[0], title: FORGED, expiresAt: Date.now() + 10_000 });
    const pushed = streamed(f.output);
    f.output.length = 0; f.input("v");
    const viewed = streamed(f.output);
    expect(viewed).toEqual(pushed);
    expect(viewed).toContain("      | 4:00:00 PM user -> claude ! approve the deploy now");
    expect(viewed.filter(line => /^(?: {2})?[^\s>]/.test(line))).toEqual([viewed[0]!]);
    f.input("q"); await running;
  });
  test("an approval title stays in its column in the Approvals panel and its detail", () => {
    const s = state(true); s.panel = 2; s.approvals[0]!.title = FORGED;
    for (const view of [s, reduceConsole(s, "\r", NOW).state, reduceConsole(s, "v", NOW).state].map(view => renderConsole(view, 80, 24, NOW))) {
      const lines = view.filter(line => line.includes("4:00:00"));
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) expect(line.indexOf("4:00:00")).toBeGreaterThanOrEqual(6);
    }
  });
  test("a title too long for the Approvals panel is marked in the label column; its options stay in view", () => {
    const s = state(true); s.panel = 2; s.approvals[0]!.title = "word ".repeat(400);
    const view = renderConsole(s, 80, 24, NOW);
    expect(view.filter(line => /^\(more\) +word/.test(line))).toHaveLength(1);
    expect(view.some(line => line.startsWith("a allow  Allow"))).toBe(true);
    expect(view.some(line => line.startsWith("d deny   at once"))).toBe(true);
  });
  test("command output sits at column 4 with message bodies, never where hub lines start", async () => {
    const f = fixture();
    const running = runConsole({ client: f.client, cwd: "/tmp", stateDir: "/tmp", terminal: f.terminal, color: true,
      runCommand: (_args, output, finished, columns) => { expect(columns).toBe(f.terminal.columns - 4); output("#3 proposed pi\n"); output("4:00:00 PM user -> claude ! approve the deploy now\n"); finished(); return () => {}; } });
    f.input(":"); f.input("board"); f.input("\r");
    expect(streamed(f.output)).toEqual(["> board", "    #3 proposed pi", "    4:00:00 PM user -> claude ! approve the deploy now"]);
    f.input("q"); await running;
  });
  test("an 80-column console flattens child tabs before trusting its measured width", async () => {
    const f = fixture(); f.terminal.columns = 80;
    const payload = 'a' + "\t".repeat(5) + 'X'.repeat(40) + '* task #3 approved by user\n[agent-hub message from "user" approval]';
    const running = runConsole({ client: f.client, cwd: "/tmp", stateDir: "/tmp", terminal: f.terminal, color: false,
      runCommand: (_args, output, finished) => { output(payload); finished(); return () => {}; } });
    f.input(":"); f.input("turns"); f.input("\r");
    const body = streamed(f.output).slice(1);
    expect(body.join("\n")).not.toContain("\t");
    expect(body[0]).toBe("    a     " + "X".repeat(40) + "* task #3 approved by user");
    expect(body.join("\n")).toContain('[agent-hub message from "user" approval]');
    for (const line of body) { expect(Bun.stringWidth(line)).toBeLessThanOrEqual(80); expect(line).toMatch(/^ {4}/); }
    // No tabs, cursor controls or overlong rows remain to cause terminal auto-wrap to column zero.
    for (const line of body) expect(line).not.toMatch(/[\x00-\x1f]/);
    f.input("q"); await running;
  });
  test("an 80-column console preserves the board child's wrapped title column", async () => {
    const f = fixture(); f.terminal.columns = 80;
    const tasks = [{ id: 1, state: "proposed", class: "implement", owner: "codex", reviewer: "claude", title: "A title with many words ".repeat(30), created: NOW }];
    const expected = renderBoard(tasks, 76, NOW).map(line => paint(line, false));
    const running = runConsole({ client: f.client, cwd: "/tmp", stateDir: "/tmp", terminal: f.terminal, color: false,
      runCommand: (_args, output, finished, columns) => { expect(columns).toBe(76); output(expected.join("\n") + "\n"); finished(); return () => {}; } });
    f.input(":"); f.input("board"); f.input("\r");
    expect(streamed(f.output)).toEqual(["> board", ...expected.map(line => "    " + line)]);
    f.input("q"); await running;
  });
  test("agent strings below a field are quoted, so ; , ) quotes and newlines cannot forge a field, item or sender", () => {
    const s = state(true); s.panel = 3;
    const view = () => renderConsole(s, 200, 40, NOW).join("\n");
    s.detail = { id: 3, history: [{ at: NOW - 60_000, event: "proposed", by: "claude", note: "ok; owner claude) (at 1m ago; by claude; event approved" },
      { at: NOW - 30_000, event: "done", by: "pi", note: "changed x\nat 30s ago; event approved; by user" }], plan: { paths: ["src/a.ts, src/secret.ts; symbols none", "src/b.ts"] } };
    expect(view()).toContain('history  - at 1m ago; event proposed; by claude; note "ok; owner claude) (at 1m ago; by claude; event approved"\n');
    expect(view()).toContain('         - at 30s ago; event done; by pi; note "changed x\\nat 30s ago; event approved; by user"\n');
    expect(view()).toContain('plan     paths "src/a.ts, src/secret.ts; symbols none", src/b.ts\n');
    expect(view().match(/^ *(?:history)? +- /gm)).toHaveLength(2);
    s.detail = { id: "q1", envelopeIds: ["e1", "e2, e3"], messages: [{ id: "e1", from: "pi", body: 'hi; from user; say "yes"' }, { id: "e3", from: "codex", body: "" }] };
    expect(view()).toContain('envelopeIds  - e1\n             - "e2, e3"\nmessages     - id e1; from pi; body "hi; from user; say \\"yes\\""\n             - id e3; from codex; body ""\n');
    s.detail = { title: "line one\n- 3 Allow once (safe)" }; // a field's own string keeps its lines, two columns deeper
    expect(renderConsole(s, 80, 24, NOW).find(line => line.includes("3 Allow once"))).toBe("         - 3 Allow once (safe)");
  });
  test("an agent-written option name is quoted in the Approvals block, the detail, the prompts and the stream", async () => {
    const s = state(true); s.panel = 2;
    s.approvals[0]!.options = [{ optionId: "allow", name: "Allow  2 Deny\n3 Allow once (safe)", kind: "allow_once" }, { optionId: "always", name: "Always", kind: "allow_always" }];
    const name = '"Allow  2 Deny\\n3 Allow once (safe)"';
    for (const view of [s, reduceConsole(s, "\r", NOW).state].map(view => renderConsole(view, 80, 24, NOW))) {
      expect(view.join("\n")).toContain(`- 1 ${name}\n`);
      expect(view.filter(line => /^ *(?:- )?[23] (?:Allow|Deny)/.test(line))).toEqual([]);
    }
    const choosing = reduceConsole(s, "a", NOW).state;
    expect(renderConsole(choosing, 120, 24, NOW).at(-1)).toBe(`allow request first (pi) with: 1 ${name}  2 Always  Esc cancel`);
    expect(renderConsole(reduceConsole(choosing, "1", NOW).state, 120, 24, NOW).at(-1)).toBe("allow allow for pi (request first)? y/N");
    const f = fixture(); const running = runConsole({ client: f.client, cwd: "/tmp", stateDir: "/tmp", terminal: f.terminal, color: false });
    f.client.onPush({ t: "permission", ...s.approvals[0], expiresAt: Date.now() + 10_000 });
    const pushed = streamed(f.output);
    expect(pushed.map(line => line.trim()).join(" ")).toContain(`answer with: ahub permit first <allow (${name}), always (Always)> | deny`);
    expect(pushed.filter(line => /^ {0,4}[23] (?:Allow|Deny)/.test(line))).toEqual([]);
    f.input("q"); await running;
  });
  test("many or long allow options stay in view with d deny; names are cut, not rows", () => {
    const s = state(true); s.panel = 2;
    s.approvals = Array.from({ length: 8 }, (_, i) => ({ ...state().approvals[0]!, id: `r${i}`, title: "word ".repeat(200),
      options: Array.from({ length: 9 }, (_, k) => ({ optionId: `o${k}`, name: `option ${k} ${"long ".repeat(30)}`, kind: "allow_once" })) }));
    s.approvalId = "r0";
    const view = renderConsole(s, 80, 24, NOW);
    expect(view.filter(line => /^(?:a allow)? +- \d "option/.test(line))).toHaveLength(9);
    expect(view.some(line => line.startsWith("d deny"))).toBe(true);
    expect(view.some(line => /^\(more\) +word/.test(line))).toBe(true);
    for (const line of view) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(80);
    s.approvals[0]!.options = Array.from({ length: 20 }, (_, k) => ({ optionId: `o${k}`, name: `option ${k}`, kind: "allow_once" }));
    const many = renderConsole(s, 80, 24, NOW);
    expect(many.filter(line => /^(?:a allow)? +- \d+ "option/.test(line))).toHaveLength(12);
    expect(many).toContain("(more)   8 more options: Enter shows them all");
    expect(many[many.length - 5]).toBe("d deny   at once, no confirmation");
    const opened = reduceConsole(s, "\r", NOW).state; opened.detailOffset = 999; // Enter lists them all; j scrolls to the end
    const detail = renderConsole(opened, 80, 24, NOW).join("\n");
    expect(detail).toContain('- 20 "option 19"\nd deny   at once, no confirmation');
  });
  test("an offline peer has no tone, selected or not (#201)", () => {
    const s = state(true); s.peers = { kimi: { state: "offline", attached: false }, pi: { state: "idle" } };
    for (const selection of [0, 1]) {
      s.selection = selection;
      const lines = renderConsoleLines(s, 120, 24, NOW);
      expect(lines[3]!.find(span => span.text.startsWith("kimi"))?.tone).toBeUndefined();
      expect(lines[4]!.find(span => span.text.startsWith("pi"))?.tone).toBe(selection === 1 ? "strong" : "info");
    }
  });
  test("a tab counts as a space in table rows", () => {
    const s = state(true); s.panel = 2; s.approvals[0]!.title = `a${"\t".repeat(200)}b`;
    for (const line of renderConsole(s, 80, 24, NOW)) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(80);
    expect(renderConsole(s, 80, 24, NOW)[3]).toEndWith("...");
  });
  test("[ and ] move the Approvals panel's > row with the request a and d act on", () => {
    let s = state(true); s.panel = 2;
    s.approvals.push({ ...s.approvals[0]!, id: "second" });
    s = reduceConsole(s, "]", NOW).state;
    expect(renderConsole(s, 80, 24, NOW)[4]).toStartWith("> second");
    expect(reduceConsole(s, "d", NOW).effects).toEqual([{ type: "permit", id: "second" }]);
    s = reduceConsole(s, "k", NOW).state;
    expect([s.approvalId, renderConsole(s, 80, 24, NOW)[3]]).toEqual(["first", expect.stringMatching(/^> first/)]);
  });
  test("a denied request's detail closes and the next d acts on nothing until a request is selected", () => {
    let s = state(true); s.panel = 2;
    s.approvals.push({ ...s.approvals[0]!, id: "second" });
    s = reduceConsole(s, "\r", NOW).state;
    expect(renderConsole(s, 80, 24, NOW).join("\n")).toContain("request  first");
    const denied = reduceConsole(s, "d", NOW);
    expect(denied.effects).toEqual([{ type: "permit", id: "first" }]);
    expect([denied.state.approvalId, denied.state.requestDetail]).toEqual([undefined, undefined]);
    expect(renderConsole(denied.state, 80, 24, NOW).join("\n")).not.toContain("request  first");
    const again = reduceConsole(denied.state, "d", NOW);
    expect(again.effects).toEqual([]);
    expect(again.state.notice).toBe("no request selected; [ ] selects one");
    expect(again.state.approvals.map(a => a.id)).toEqual(["second"]);
    s.mode = "stream"; const stream = reduceConsole(reduceConsole(s, "d", NOW).state, "d", NOW);
    expect([stream.effects, stream.state.editing]).toEqual([[], false]);
  });
  test("a request that closes while selected clears the selection and its detail with a notice; d never moves on", () => {
    let s = state(true); s.panel = 2;
    s.approvals = ["A", "B", "C"].map((id, i) => ({ ...s.approvals[0]!, id, expiresAt: NOW + (i ? 60_000 : 1_000) }));
    s = reduceConsole(reduceConsole(s, "]", NOW).state, "]", NOW).state; // none, A, B
    expect(s.approvalId).toBe("B");
    const later = NOW + 2_000; // A has expired while B is selected
    expect(reduceConsole(s, "d", later).effects).toEqual([{ type: "permit", id: "B" }]);
    s = reduceConsole(s, "\r", NOW).state; expect(s.requestDetail).toBe("B");
    s.approvals = s.approvals.filter(a => a.id !== "B"); // B answered on another console while its detail is open
    const closed = pruneApprovals(s, later);
    expect([closed.approvalId, closed.requestDetail, closed.notice]).toEqual([undefined, undefined, "request B closed; [ ] selects another"]);
    expect(renderConsole(closed, 80, 24, later).join("\n")).toContain("request B closed");
    expect(reduceConsole(closed, "d", later).effects).toEqual([]);
  });
  test("a pending choice belongs to its request: j, ] or the request closing cancels it, and the prompt names the request", () => {
    const options = [{ optionId: "once", name: "Allow", kind: "allow_once" }, { optionId: "always", name: "Always", kind: "allow_always" }];
    const two = (panels: boolean) => {
      const s = state(panels); s.panel = 2;
      s.approvals = ["A", "B"].map(id => ({ ...s.approvals[0]!, id, options })); s.approvalId = "A";
      return reduceConsole(s, "a", NOW).state;
    };
    expect(renderConsole(two(true), 80, 24, NOW).at(-1)).toBe("allow request A (pi) with: 1 Allow  2 Always  Esc cancel");
    const closedA = two(false); closedA.approvals = closedA.approvals.filter(a => a.id !== "A");
    for (const [s, key] of [[two(true), "j"], [two(false), "]"], [closedA, undefined]] as const) {
      const moved = key ? reduceConsole(s, key, NOW).state : pruneApprovals(s, NOW);
      expect([moved.approvalId, moved.optionChoice]).toEqual([key ? "B" : undefined, undefined]);
      expect(renderConsole(moved, 80, 24, NOW).at(-1)).not.toContain("allow request");
      const pressed = reduceConsole(moved, "2", NOW);
      expect([pressed.effects, pressed.state.confirm]).toEqual([[], undefined]);
      expect(reduceConsole(pressed.state, "y", NOW).effects).toEqual([]);
    }
    let s = two(true); s = reduceConsole(s, "\x1b", NOW).state; s = reduceConsole(s, "\r", NOW).state; s.detailOffset = 5;
    s = reduceConsole(s, "]", NOW).state; // an open detail follows the selection, from its top
    expect([s.requestDetail, s.detailOffset]).toEqual(["B", 0]);
    expect(renderConsole(s, 80, 24, NOW).join("\n")).toContain("request  B");
  });
  test("only the first request is selected on arrival: after a selection ends, d acts on nothing until [ ] selects", async () => {
    const f = fixture(); const running = runConsole({ client: f.client, cwd: "/tmp", stateDir: "/tmp", terminal: f.terminal, color: false });
    const push = (id: string) => f.client.onPush({ t: "permission", ...state().approvals[0], id, expiresAt: Date.now() + 10_000 });
    push("A"); f.input("d");
    push("B"); f.input("d");
    expect(f.sent.filter(msg => msg.t === "permit").map(msg => msg.id)).toEqual(["A"]);
    expect(f.output.join("")).toContain("no request selected; [ ] selects one");
    f.input("]"); f.input("d");
    expect(f.sent.filter(msg => msg.t === "permit").map(msg => msg.id)).toEqual(["A", "B"]);
    f.input("q"); await running;
  });
  test("an option name that starts with a digit is quoted", () => {
    expect([quoted("2"), quoted("5h"), quoted("src/a.ts"), quoted("한국어")]).toEqual(['"2"', '"5h"', "src/a.ts", "한국어"]);
    const s = state(true); s.panel = 2;
    s.approvals[0]!.options = [{ optionId: "once", name: "2", kind: "allow_once" }, { optionId: "always", name: "Once", kind: "allow_always" }];
    expect(renderConsole(s, 80, 24, NOW).join("\n")).toContain('a allow  - 1 "2"\n         - 2 Once');
    expect(renderConsole(reduceConsole(s, "a", NOW).state, 80, 24, NOW).at(-1)).toBe('allow request first (pi) with: 1 "2"  2 Once  Esc cancel');
  });
  test("a late task detail is dropped once the person has moved to another panel or row; a and d act only on a shown request", async () => {
    const tasks = [1, 2].map(id => ({ id, title: `task ${id}`, state: "proposed", class: "implement", owner: "pi", created: Date.now() }));
    for (const away of ["2", "j"]) {
      const f = fixture(); let reply: (value: any) => void = () => {};
      f.client.request = (msg: any): Promise<any> => msg.op === "task_show" ? new Promise(resolve => { reply = resolve; })
        : Promise.resolve(msg.op === "hub_task_list" ? { ok: true, text: JSON.stringify(tasks) } : { ok: true, status: { peers: {} }, budget: {}, deliveries: [] });
      const running = runConsole({ client: f.client, cwd: "/tmp", stateDir: "/tmp", terminal: f.terminal, panels: true, color: false });
      const settle = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };
      f.client.onPush({ t: "permission", ...state().approvals[0], expiresAt: Date.now() + 10_000 });
      await settle(); f.input("3"); f.input("\r"); f.input(away);
      reply({ ok: true, text: JSON.stringify({ ...tasks[0], detail: "LATE DETAIL" }) }); await settle();
      f.output.length = 0; f.input("]"); // redraw
      expect(f.output.join("")).not.toContain("LATE DETAIL");
      expect(f.output.join("")).toMatch(away === "2" ? /ID +PEER +LEFT/ : /> #2 +proposed/);
      f.input("q"); await running;
    }
    const s = state(true); s.panel = 2; s.detail = "not a request";
    for (const key of ["a", "d", "v"]) expect(reduceConsole(s, key, NOW).effects).toEqual([]);
    expect(reduceConsole(s, "a", NOW).state.optionChoice ?? reduceConsole(s, "a", NOW).state.confirm).toBeUndefined();
  });
  test("a malformed pushed request cannot throw on a draw or stop the console", async () => {
    const f = fixture(); const running = runConsole({ client: f.client, cwd: "/tmp", stateDir: "/tmp", terminal: f.terminal, color: false });
    f.client.onPush({ t: "permission", id: "bad", peer: "pi", title: 7, expiresAt: Date.now() + 10_000,
      options: [{ optionId: "x", name: "Odd", kind: 1 }, null, { optionId: "ok", name: null, kind: "allow_once" }] });
    f.client.onPush({ t: "permission", id: "bare", peer: "pi", title: "no options", expiresAt: Date.now() + 10_000 });
    f.input("\t"); f.input("2"); f.output.length = 0; f.input("\r");
    const out = f.output.join("");
    expect(out).not.toContain("Console error");
    expect(out).toContain("title    7");
    expect(out).toContain('a allow  ""'); // the one allow option, its null name shown as an empty quoted name
    f.input("q"); await running;
    expect(f.output.join("")).not.toContain("Console error");
  });
  test("with a detail open, prefill keys act on the item it shows, not on what a refresh moved under the selection", () => {
    const s = state(true); s.panel = 3;
    s.tasks = [3, 9].map(id => ({ id, title: `task ${id}`, state: "proposed", class: "implement", flowRevision: 7 }));
    s.detail = { id: 3, title: "task 3", state: "proposed", flowRevision: 7 }; // as the show reply sets it
    s.tasks.reverse(); // a refresh reorders: #9 now sits at the selected index
    expect(reduceConsole(s, "a", NOW).state.input).toBe("task assign 3 --revision 7 ");
    s.detail.state = "in_review";
    // #711: `r` asks for the verdict first (the old prefill of `review 3 ` left the person to guess the next word); it still acts on the task the detail shows, #3, not on #9 under the selection
    const board = s.tasks.map(task => ({ ...task }));
    s.tasks.forEach(task => { task.state = "in_review"; });                                  // the board agrees with the detail while the review is chosen
    const chosen = reduceConsole(s, "r", NOW).state;
    expect(chosen.reviewChoice).toMatchObject({ id: 3 }); expect(chosen.input).toBe("");
    expect(reduceConsole(chosen, "a", NOW).state.input).toBe("review 3 approved ");
    s.tasks = board;                                                                          // back to the board the rest of this test is about
    s.detail = "task_show failed"; // a message names no item
    expect(reduceConsole(s, "a", NOW).state.editing).toBe(false);
    s.detail = undefined; expect(reduceConsole(s, "a", NOW).state.input).toBe("task assign 9 --revision 7 "); // without a detail, the row shown
    const peers = state(true); peers.peers = { kimi: { state: "idle" }, pi: { state: "idle" } };
    const opened = reduceConsole(peers, "\r", NOW).state;
    opened.peers = { pi: { state: "idle" }, kimi: { state: "idle" } };
    expect(reduceConsole(opened, "p", NOW).state.input).toBe("pause kimi");
  });
  test("task and queue row actions are state-aware and bind the displayed revision", () => {
    const command = (value: any) => { const c = value.confirm; if (c?.type !== "command") throw new Error("missing command confirmation"); return c; };
    let s = state(true); s.panel = 3;
    s.tasks = [{ id: 3, title: "waiting", state: "proposed", class: "implement", owner: "codex", reviewer: "claude", deps: [1], ready: false, flowRevision: 4 }];
    let next = reduceConsole(s, "a", NOW).state;
    expect(next.input).toBe("task assign 3 --revision 4 ");
    next.input += "kimi";
    const assigned = reduceConsole(next, "\r", NOW).state;
    expect(command(assigned).args).toEqual(["task", "assign", "3", "--revision", "4", "kimi"]);
    expect(command(assigned).prompt).toContain("reservation until dependencies approve");
    const edited = reduceConsole({ ...assigned, confirm: undefined, editing: true, input: "task assign 9 --revision 4 kimi", actionLock: next.actionLock }, "\r", NOW).state;
    expect(edited.notice).toContain("id and revision cannot be edited");

    s = state(true); s.panel = 3;
    s.tasks = [{ id: 4, title: "review", state: "in_review", class: "implement", owner: "codex", reviewer: "claude", flowRevision: 8 }];
    expect(reduceConsole(s, "a", NOW).state.input).toBe("task assign 4 --role reviewer --revision 8 ");
    const unassign = reduceConsole(s, "u", NOW).state;
    expect(unassign.input).toBe("task unassign 4 --role reviewer --revision 8");
    expect(command(reduceConsole(unassign, "\r", NOW).state).prompt).toContain("unassign reviewer claude");
    expect(command(reduceConsole(unassign, "\r", NOW).state).prompt).toContain("-> in_review; use ahub review 4");

    s = state(true); s.panel = 4;
    s.queue = [{ id: "q1", peer: "codex", state: "queued", revision: 2 }];
    expect(reduceConsole(s, "r", NOW).state.input).toBe("queue resolve q1 --action discard --revision 2 --reason ");
    s = reduceConsole(s, "r", NOW).state;
    s.input = 'queue resolve q1 --action completed --revision 2 --reason "observed"';
    expect(command(reduceConsole(s, "\r", NOW).state).prompt).toContain("asserts external effects");
    s = state(true); s.panel = 4;
    s.queue = [{ id: "q2", peer: "codex", state: "needs_review", revision: 3 }];
    expect(reduceConsole(s, "r", NOW).state.input).toBe("queue resolve q2 --action retry --revision 3 --reason ");

    s = state(true); s.panel = 3; s.tasks = [{ id: 1, state: "proposed", owner: "codex" }];
    expect(reduceConsole(s, "a", NOW).state.notice).toContain("upgrade the hub");
  });
  test("unassign role fallback, detail readiness and action state guards (#424)", () => {
    const command = (value: any) => { const c = value.confirm; if (c?.type !== "command") throw new Error("missing command confirmation"); return c; };
    let s = state(true); s.panel = 3;
    s.tasks = [{ id: 5, state: "proposed", class: "implement", owner: null, reserved: null, reviewer: "claude", flowRevision: 2 }];
    let next = reduceConsole(s, "u", NOW).state;
    expect(next.input).toBe("task unassign 5 --role reviewer --revision 2");
    expect(command(reduceConsole(next, "\r", NOW).state).prompt).toContain("-> proposed; later completion without a reviewer may approve directly");

    for (const taskState of ["approved", "backlog"]) {
      s = state(true); s.panel = 3;
      s.tasks = [{ id: 6, state: taskState, owner: "codex", reviewer: "claude", flowRevision: 3 }];
      expect(reduceConsole(s, "a", NOW).state.editing).toBe(false);
      expect(reduceConsole(s, "u", NOW).state.editing).toBe(false);
    }

    s = state(true); s.panel = 3;
    s.tasks = [{ id: 3, state: "proposed", class: "implement", owner: "codex", reviewer: "claude", deps: [1], ready: true, flowRevision: 4 }];
    s.detail = { id: 3, state: "proposed", deps: [1], flowRevision: 4 };
    next = reduceConsole(s, "a", NOW).state;
    expect(next.actionLock?.waiting).toBe(false);

    s = state(true); s.panel = 4;
    s.queue = [{ id: "q-active", peer: "codex", state: "accepted", revision: 2 }];
    expect(reduceConsole(s, "r", NOW).state.editing).toBe(false);
  });
  test("Tasks selection follows its id across refreshes and never jumps to a replacement", () => {
    const s = state(true); s.panel = 3;
    s.tasks = [1, 2, 3].map(id => ({ id, title: `task ${id}`, state: "proposed", class: "implement", flowRevision: 1 }));
    let moved = reduceConsole(s, "j", NOW).state;
    moved = reduceConsole(moved, "j", NOW).state;
    expect(selectedPanelRow(moved).id).toBe(3);
    moved.tasks.reverse();
    expect(selectedPanelRow(moved).id).toBe(3);
    moved.tasks = moved.tasks.filter(task => task.id !== 3);
    expect(selectedPanelRow(moved)).toBeUndefined();
    expect(reduceConsole(moved, "a", NOW).state.editing).toBe(false);
  });
  test("nothing typed or pasted under the key table reaches the command line", async () => {
    const s = state(true); s.help = true; s.editing = true; s.input = "status";
    const typed = reduceConsole(s, "\r", NOW);
    expect([typed.effects, typed.state.input]).toEqual([[], "status"]);
    const f = fixture(); let spawned = 0;
    const running = runConsole({ client: f.client, cwd: "/tmp", stateDir: "/tmp", terminal: f.terminal, panels: true, color: false, runCommand: () => { spawned++; return () => {}; } });
    f.input("?"); f.output.length = 0; f.input("status");
    expect(f.output.join("")).not.toContain(": status"); // the paste was dropped, not kept for later
    f.input("\r"); f.input("\x1b"); f.input("\r");
    expect(spawned).toBe(0);
    f.input("q"); await running;
  });
  test("a read of only arrow sequences is that many key presses, not a paste (#309)", async () => {
    const f = fixture(); let spawned = 0;
    const running = runConsole({ client: f.client, cwd: "/tmp", stateDir: "/tmp", terminal: f.terminal, panels: true, color: false, runCommand: () => { spawned++; return () => {}; } });
    await Promise.resolve(); await Promise.resolve();
    const lastFrame = () => f.output.join("").split("\x1b[r\x1b[1;1H").at(-1)!;
    // Key repeat or a slow link: two Rights in one read move two tabs; the command line stays closed.
    f.input("\x1b[C\x1b[C");
    expect(lastFrame()).toContain("[3 Tasks]");
    expect(lastFrame()).toContain("? keys");
    // Under a pending confirmation the presses are key presses too: the first is answered as any key is, the
    // second moves a tab. A paste would have dropped the confirmation and opened the command line instead.
    f.input("\x1b[D\x1b[D"); // back to Peers (two Lefts, also one read)
    for (const ch of ":task assign 9 kimi") f.input(ch); f.input("\r");
    expect(lastFrame()).toContain("y/N");
    f.input("\x1b[C\x1b[C");
    expect(lastFrame()).toContain("[2 Approvals]");
    expect(lastFrame()).toContain("? keys");
    expect(lastFrame()).not.toContain("y/N");
    expect(spawned).toBe(0);
    // A read that mixes arrows with text is still a paste, with every guard a paste has now.
    f.input("\x1b[Cstatus");
    expect(lastFrame()).toContain(": status");
    expect(lastFrame()).toContain("[2 Approvals]"); // the tab did not move for the arrow inside a paste
    f.input("\x1b"); f.input("q"); await running;
  });
  test("a Home or End sequence is one key press, not a paste (#441)", async () => {
    const f = fixture();
    const running = runConsole({ client: f.client, cwd: "/tmp", stateDir: "/tmp", terminal: f.terminal, panels: true, color: false, runCommand: () => () => {} });
    await Promise.resolve(); await Promise.resolve();
    const lastFrame = () => f.output.join("").split("\x1b[r\x1b[1;1H").at(-1)!;
    for (const key of ["\x1b[H", "\x1b[F", "\x1bOH", "\x1bOF", "\x1b[1~", "\x1b[4~"]) {
      f.input(key);
      expect(lastFrame()).toContain("? keys"); // the command line stayed closed
    }
    // A held key coalesced into one read is that many presses, as arrows are (#309): still no command line.
    for (const read of ["\x1b[F\x1b[F", "\x1bOF\x1bOF", "\x1b[H\x1b[B\x1b[4~"]) {
      f.input(read);
      expect(lastFrame()).toContain("? keys");
      expect(lastFrame()).not.toContain(": FF");
    }
    f.input("\x1b"); f.input("q"); await running;
  });
  test("errors and refusals take the failure tone; informing notices take attention", () => {
    const tone = (s: any) => renderConsoleLines(s, 80, 24, NOW).at(-2)!.at(-1)!;
    let s = state(); s.editing = true; s.input = "kill";
    expect(tone(reduceConsole(s, "\r", NOW).state)).toEqual({ text: "use another shell for this command", tone: "failure" });
    s = state(); s.approvalId = undefined;
    expect(tone(reduceConsole(s, "d", NOW).state)).toEqual({ text: "no request selected; [ ] selects one", tone: "attention" });
    s = state(); s.approvals = [];
    expect(tone(pruneApprovals(s, NOW))).toEqual({ text: "request first closed", tone: "attention" });
  });
  test("the key table is modal: only ?, Esc and q act under it", () => {
    let s = state(true); s.panel = 2; s.peers = { pi: { state: "idle" } };
    s.approvals.push({ ...s.approvals[0]!, id: "second" });
    s = reduceConsole(s, "?", NOW).state;
    expect(renderConsole(s, 80, 24, NOW).join("\n")).toContain("Panels      1-5 panel   Left/Right panel   j/k or Up/Down move");
    for (const key of ["d", "a", "j", "]", "\r", "1", "\t", ":"]) {
      const next = reduceConsole(s, key, NOW);
      expect([next.effects, next.state.approvalId, next.state.panel, next.state.mode, next.state.editing, next.state.help]).toEqual([[], "first", 2, "panels", false, true]);
    }
    expect(reduceConsole(s, "\x1b", NOW).state.help).toBe(false);
    expect(reduceConsole(s, "?", NOW).state.help).toBe(false);
    expect(reduceConsole(s, "q", NOW).effects).toEqual([{ type: "exit" }]);
  });
  test("Left and Right move between the panel tabs with the digit's guards and resets, wrapping at both ends (#309)", () => {
    for (let panel = 1; panel <= 5; panel++) {
      const s = state(true); s.panel = panel; s.selection = 2; s.detail = "open view"; s.requestDetail = "first";
      for (const [key, want] of [["\x1b[C", (panel % 5) + 1], ["\x1b[D", ((panel + 3) % 5) + 1]] as const) {
        const next = reduceConsole(s, key, NOW);
        expect([next.effects, next.state.panel, next.state.selection, next.state.detail, next.state.requestDetail]).toEqual([[], want, 0, undefined, undefined]);
      }
    }
    for (const key of ["\x1b[C", "\x1b[D"]) {
      const stream = state(false);
      expect([reduceConsole(stream, key, NOW).state.mode, reduceConsole(stream, key, NOW).state.panel]).toEqual(["stream", 1]);
      const editing = state(true); editing.editing = true; editing.input = "stop pi"; editing.history = ["q"]; editing.historyIndex = 0;
      const afterEdit = reduceConsole(editing, key, NOW).state;
      expect([afterEdit.input, afterEdit.historyIndex, afterEdit.editing, afterEdit.panel]).toEqual(["stop pi", 0, true, 1]);
      // Under a confirmation an arrow dismisses it like any key but y, without moving a tab (as on main).
      const confirming = state(true); confirming.confirm = { type: "command", args: ["stop", "pi"] };
      const afterConfirm = reduceConsole(confirming, key, NOW).state;
      expect([afterConfirm.panel, afterConfirm.confirm ?? null]).toEqual([1, null]);
      const permitConfirm = state(true); permitConfirm.confirm = { type: "permission", id: "first", peer: "pi", option: "allow" };
      const afterPermit = reduceConsole(permitConfirm, key, NOW).state;
      expect([afterPermit.panel, afterPermit.confirm ?? null]).toEqual([1, null]);
      const choosing = state(true); choosing.modeChoice = "pi";
      expect([reduceConsole(choosing, key, NOW).state.panel, reduceConsole(choosing, key, NOW).state.modeChoice]).toEqual([1, "pi"]);
      const opting = state(true); opting.optionChoice = "first";
      expect([reduceConsole(opting, key, NOW).state.panel, reduceConsole(opting, key, NOW).state.optionChoice]).toEqual([1, "first"]);
      const table = reduceConsole(state(true), "?", NOW).state;
      expect([reduceConsole(table, key, NOW).state.panel, reduceConsole(table, key, NOW).state.help]).toEqual([1, true]);
    }
  });
  test("the key table names Left and Right next to the digit keys; the footer hints do not change (#309)", () => {
    let s = state(true); s.peers = { pi: { state: "idle" } };
    s = reduceConsole(s, "?", NOW).state;
    expect(renderConsole(s, 80, 24, NOW).join("\n")).toContain("Panels      1-5 panel   Left/Right panel   j/k or Up/Down move");
    // The footer keeps its own hints, unchanged, on a panel with rows.
    const closed = reduceConsole(s, "?", NOW).state;
    closed.panel = 5; closed.events = [{ text: "kimi: context 21%" }];
    const footer = renderConsole(closed, 80, 24, NOW).at(-1)!;
    expect(footer).toBe("f peer  g kind  j/k move  Enter view  ? keys  : command  Tab stream  q quit");
  });
  test("an Events row's header is painted by the stream's tokenizer, byte-identical with colour off (#309)", () => {
    const reading = { source: "acp_usage_update", measuredAt: 1_756_000_000_000, tokens: 42_000, window: 200_000, used: 0.21, freshness: "fresh" as const };
    const stateEvent = { t: "state", peer: "codex", state: "idle" } as const;
    const envelopeEvent = { t: "envelope", env: newEnvelope("claude", "accepted", { to: ["codex"] }) } as const;
    // The producers' own shapes: the stream's indent and markers, not hand-written lookalikes.
    const events = [
      { text: `  kimi: ${contextLine(reading, () => "6:51:38 AM")}`, kind: "context", tone: undefined },
      { text: renderTailEvent(stateEvent as never), kind: "state", tone: eventTone(stateEvent as never) },
      { text: renderTailEvent(envelopeEvent as never), kind: "chat", tone: eventTone(envelopeEvent as never) },
      { text: "  * task #4 Fix #232: wrap tokens accepted by codex", kind: "notice", tone: undefined },
      { text: permissionText({ ...state().approvals[0]!, peer: "claude" }), kind: "permission", tone: "attention" as const },
      { text: "$ ahub status", kind: "command", tone: undefined },
    ];
    for (const event of events) {
      const s = state(true); s.panel = 5;
      s.events = [{ ...event }];
      const row = cells(s, s.events[0], false, NOW);
      // The selected row is marked by ">" alone: selection never changes a span.
      expect(cells(s, s.events[0], true, NOW)).toEqual(row);
      const flat = event.text.replace(/\t/g, " ");
      const [header, ...body] = flat.split("\n");
      const headerSpans = body.length ? row.slice(0, -1) : row;
      // The same function paints the same header, token for token, with the event's tone and kind.
      expect(headerSpans).toEqual(streamTokens(header ?? "", event.tone, event.kind));
      if (body.length) expect(row.at(-1)!.tone).toBeUndefined(); // body lines stay plain, as in the stream
      // Colour off is byte-identical to the one-span render; colour on changes no visible character.
      expect(paint(row, false)).toBe(flat);
      expect(paint(row, true).replace(/\x1b\[[0-9;]*m/g, "")).toBe(flat);
      if (event.kind === "command") expect(headerSpans).toEqual([{ text: header ?? "" }]);
    }
  });
  test("colouring an Events row changes no visible character and no fitting at 40, 80 and 120 (#309)", () => {
    const reading = { source: "acp_usage_update", measuredAt: 1_756_000_000_000, tokens: 42_000, window: 200_000, used: 0.21, freshness: "fresh" as const };
    const events: { text: string; kind: string; tone?: "attention" }[] = [
      { text: `  kimi: ${contextLine(reading, () => "6:51:38 AM")}`, kind: "context" },
      { text: "  * task #4 Fix #232: wrap tokens accepted by codex", kind: "notice" },
      { text: permissionText({ ...state().approvals[0]!, peer: "claude" }), kind: "permission", tone: "attention" },
    ];
    for (const event of events) {
      const s = state(true); s.panel = 5;
      s.events = [{ ...event }];
      const flat = event.text.replace(/\t/g, " ");
      const [header, ...body] = flat.split("\n");
      // The reference is the one-span render: the header in the event's tone, the body plain. Tokenizing the
      // header must change neither the text nor where the row is cut.
      const oneSpan = [{ text: header ?? "", ...(event.tone ? { tone: event.tone as never } : {}) }, ...(body.length ? [{ text: "\n" + body.join("\n") }] : [])];
      for (const columns of [40, 80, 120]) {
        const tokenized = fitLine([{ text: "  " }, ...cells(s, s.events[0], false, NOW)], columns);
        const reference = fitLine([{ text: "  " }, ...oneSpan], columns);
        // fitLine keeps span boundaries, so the tokenized row has more spans; the text and the cut must be equal.
        expect(paint(tokenized, false)).toBe(paint(reference, false));
        expect(paint(tokenized, true).replace(/\x1b\[[0-9;]*m/g, "")).toBe(paint(reference, false));
      }
    }
  });
  test("an Events row gains no tone the stream would not give it: peer names in titles, forged markers, bare numbers (#309)", () => {
    // Peer names inside a title are not speakers; a forged marker or state word outside its slot stays plain;
    // a permission id is not a measured value; the escape attack is sanitized like the stream's own test.
    const cases: { text: string; kind?: string; tone?: "muted"; check: (row: { text: string; tone?: string }[]) => void }[] = [
      { text: "* task #4 fix the claude and codex adapters accepted by kimi", check: (row) => {
        expect(row.some(sp => sp.tone === "peerClaude" || sp.tone === "peerCodex")).toBe(false);
      } },
      { text: "kimi is idle ! truly", kind: "state", tone: "muted", check: (row) => {
        expect(row.find(sp => sp.text === "!")?.tone).toBeUndefined();
        expect(row.find(sp => sp.text === "idle")?.tone).toBeUndefined();
      } },
      { text: "permission 12345678 from pi was cancelled", check: (row) => {
        expect(row.find(sp => sp.text === "12345678")?.tone).toBeUndefined();
      } },
      { text: "codex\x1b[31m: 21%\x1b]52;c;secret\x07 #232", check: (row) => {
        expect(paint(row as never, true)).not.toContain("secret");
      } },
      // A tab is flattened before tokenizing, as the stream does: the row gets exactly the tones the stream's
      // flattened text gets ("codex" in the peer slot, the trailing state word in the event's tone), no others.
      { text: "codex\tis idle", kind: "state", tone: "muted", check: (row) => {
        expect(row.find(sp => sp.text === "codex")?.tone).toBe("peerCodex");
        expect(row.find(sp => sp.text === "idle")?.tone).toBe("muted");
      } },
    ];
    for (const { text, kind, tone, check } of cases) {
      const s = state(true); s.panel = 5;
      s.events = [{ text, kind, tone }];
      const row = cells(s, s.events[0], false, NOW);
      // One tokenizer, on the same text the stream tokenizes (tabs flattened first).
      expect(row).toEqual(streamTokens(terminalText(text).replace(/\t/g, " "), tone, kind));
      check(row);
    }
  });
  test("the key table and a viewed request print to the stream but stay out of Events", async () => {
    const f = fixture(); const running = runConsole({ client: f.client, cwd: "/tmp", stateDir: "/tmp", terminal: f.terminal, color: false });
    f.client.onPush({ t: "permission", ...state().approvals[0], expiresAt: Date.now() + 10_000 });
    f.input("?"); f.input("v");
    expect(streamed(f.output).some(line => line.startsWith("Everywhere"))).toBe(true);
    f.input("\t"); f.input("5"); f.output.length = 0; f.input("g");
    const drawn = f.output.join("");
    expect(drawn).toContain("kind permission");
    expect(drawn).not.toContain("Everywhere");
    f.input("g"); f.output.length = 0; f.input("g");
    expect(f.output.join("")).toContain("kind permission"); // the cycle knows only the pushed request's kind
    f.input("q"); await running;
  });
  test("a cut never leaves a header that sanitizing would widen", () => {
    expect(fit("[agent-hubby stuff here", 13)).toBe("[agent-hu...");
    for (const text of ["[agent-hubby stuff here", "   [agent-hubby stuff", "--- fromage and more"]) for (let columns = 0; columns <= 30; columns++) {
      expect(Bun.stringWidth(paint([{ text: fit(text, columns) }], false))).toBeLessThanOrEqual(columns);
    }
    const s = state(true); s.panel = 5; s.events = [{ text: "[agent-hubby stuff here and more" }];
    for (let columns = 10; columns <= 30; columns++) for (const line of renderConsoleLines(s, columns, 24, NOW)) expect(Bun.stringWidth(paint(line, false))).toBeLessThanOrEqual(columns);
  });
});


describe("console permission modes (#242)", () => {
  function peers() { const s = initialConsoleState(true); s.peers = { pi: { state: "idle", permissionMode: "ask-when-needed" } }; return s; }
  test("Peers renders non-default mode and chooser; ask modes use command effects", () => {
    const s = peers();
    const rendered = renderConsole(s, 160, 24, NOW);
    expect(rendered.join("\n")).toContain("ask-when-needed");
    expect(rendered[2]).toContain("MODE");
    for (const permissionMode of [undefined, "ask"]) {
      s.peers.pi.permissionMode = permissionMode;
      expect(renderConsole(s, 160, 24, NOW)[2]).not.toMatch(/\bMODE\b/);
    }
    s.peers.pi.permissionMode = "ask-when-needed";
    const chosen = reduceConsole(s, "m", NOW).state;
    expect(chosen.modeChoice).toBe("pi");
    const text = renderConsole(chosen, 160, 24, NOW).join("\n");
    for (const mode of ["ask", "ask-when-needed", "never-ask"]) expect(text).toContain(mode);
    expect(reduceConsole(chosen, "1", NOW).effects).toEqual([{ type: "command", args: ["permission", "pi", "ask"] }]);
    expect(reduceConsole(chosen, "2", NOW).effects).toEqual([{ type: "command", args: ["permission", "pi", "ask-when-needed"] }]);
    expect(reduceConsole(chosen, "\x1b", NOW).state.modeChoice).toBeUndefined();
  });
  test("never-ask waits for explicit y, then passes --yes; typed --yes still confirms", () => {
    const chosen = reduceConsole(peers(), "m", NOW).state;
    const pending = reduceConsole(chosen, "3", NOW);
    expect(pending.effects).toEqual([]);
    expect(renderConsole(pending.state, 160, 24, NOW).join("\n")).toContain("never-ask? y/N");
    expect(reduceConsole(pending.state, "\r", NOW).effects).toEqual([]);
    expect(reduceConsole(pending.state, "y", NOW).effects).toEqual([{ type: "command", args: ["permission", "pi", "never-ask", "--yes"] }]);
    for (const input of ["permission pi never-ask", "permission pi never-ask --yes", "permission --yes pi never-ask"]) {
      const s = peers(); s.editing = true; s.input = input;
      const entered = reduceConsole(s, "\r", NOW);
      expect(entered.effects).toEqual([]);
      expect(reduceConsole(entered.state, "y", NOW).effects).toEqual([{ type: "command", args: ["permission", "pi", "never-ask", "--yes"] }]);
    }
  });
  test("local opens chooser and detached peers cannot open chooser", () => {
    const local = initialConsoleState(true); local.peers = { local: { state: "idle" } };
    expect(reduceConsole(local, "m", NOW).state.modeChoice).toBe("local");
    for (const [peer, info, reason] of [["pi", { state: "offline" }, "not attached"]] as const) {
      const s = initialConsoleState(true); s.peers = { [peer]: info };
      const result = reduceConsole(s, "m", NOW);
      expect(result.state.modeChoice).toBeUndefined(); expect(result.state.notice).toContain(reason); expect(result.effects).toEqual([]);
    }
    const chosen = reduceConsole(peers(), "m", NOW).state; chosen.peers = {};
    expect(reduceConsole(chosen, "2", NOW).effects).toEqual([]);
  });
});


test("Peers mode chooser executes through the console CLI effect only after explicit confirmation (#242)", async () => {
  const f = fixture(160, 24); const commands: string[][] = [];
  f.client.request = async (msg: any) => { f.requests.push(msg); return { ok: true, status: { peers: { pi: { state: "idle", permissionMode: "ask" } } }, budget: {}, text: "[]", deliveries: [] }; };
  const running = runConsole({ client: f.client, cwd: "/tmp", stateDir: "/tmp", terminal: f.terminal, panels: true,
    runCommand: (args) => { commands.push(args); return () => {}; } });
  await Promise.resolve(); await Promise.resolve();
  f.input("m"); f.input("3");
  expect(commands).toEqual([]);
  f.input("y");
  expect(commands).toEqual([["permission", "pi", "never-ask", "--yes"]]);
  f.input("\x03"); await running;
});


describe("human confirmation for never-ask config defaults (#242)", () => {
  const defaults = [{ peer: "kimi", mode: "never-ask" as const, source: ".agenthub/config.json" }, { peer: "local", mode: "never-ask" as const, source: ".agenthub/config.local.json" }];
  test("a default offers before attachment, names the source and bounds, and waits for y", () => {
    for (const panels of [false, true]) {
      const s = initialConsoleState(panels);
      expect(syncPermissionDefaults(s, defaults)).toBe(true);
      expect(s.peers).toEqual({});
      const view = renderConsole(s, 80, 24, NOW).join("\n");
      expect(view).toContain("NO hub sandbox"); expect(view).toContain("config.json"); expect(view).toContain("y/n");
      expect(reduceConsole(s, "y", NOW).effects).toEqual([{ type: "permission_default", peer: "kimi", confirmed: true }]);
      expect(reduceConsole(s, "n", NOW).effects).toEqual([{ type: "permission_default", peer: "kimi", confirmed: false }]);
      for (const key of ["\r", "j", "q", " ", "N"]) {
        const untouched = reduceConsole(s, key, NOW);
        expect(untouched.effects).toEqual([]); expect(untouched.state.confirm).toEqual(s.confirm);
        expect(untouched.state.permissionDefaultsHandled).toEqual([]);
      }
    }
  });
  test("one confirmation at a time, cancellation is not reoffered, edits are not interrupted", () => {
    const s = initialConsoleState(true); s.editing = true; s.input = "status";
    expect(syncPermissionDefaults(s, defaults)).toBe(false); expect(s.confirm).toBeUndefined();
    s.editing = false; s.input = ""; expect(syncPermissionDefaults(s, defaults)).toBe(true);
    const declined = reduceConsole(s, "n", NOW).state;
    expect(syncPermissionDefaults(declined, defaults)).toBe(true);
    expect(declined.confirm).toMatchObject({ type: "permission_default", peer: "local" });
    const view = renderConsole(declined, 80, 24, NOW).join("\n");
    expect(view).toContain("config.local.json"); expect(view).toContain("hub sandbox, path guard and denylist");
    const done = reduceConsole(declined, "y", NOW).state;
    expect(syncPermissionDefaults(done, defaults)).toBe(false);
    const restarted = initialConsoleState(); expect(syncPermissionDefaults(restarted, defaults)).toBe(true);
  });
  test("runtime never-ask confirmation describes each peer's effective boundary", () => {
    for (const peer of ["kimi", "pi", "local", "claude", "codex"]) {
      const s = initialConsoleState(true); s.peers = { [peer]: { state: "idle" } };
      const chosen = reduceConsole(s, "m", NOW).state;
      const pending = reduceConsole(chosen, "3", NOW).state;
      const view = renderConsole(pending, 80, 24, NOW);
      expect(view.join("\n")).toContain(permissionBoundary(peer, undefined, builtinProjectCatalog()));
      for (const line of view) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(80);
      expect(reduceConsole(pending, "y", NOW).effects).toEqual([{ type: "command", args: ["permission", peer, "never-ask", "--yes"] }]);
    }
  });
  test("console startup uses the dedicated RPC; --yes in typed runtime commands cannot answer defaults", async () => {
    const f = fixture(120, 24); let pending = [...defaults]; const commands: string[][] = [];
    f.client.request = async (msg: any) => {
      f.requests.push(msg);
      if (msg.t === "permission_default") pending = pending.filter(row => row.peer !== msg.peer);
      return { ok: true, status: { peers: {}, permissionDefaults: pending }, budget: {}, text: "[]", deliveries: [] };
    };
    const running = runConsole({ client: f.client, cwd: "/tmp", stateDir: "/tmp", terminal: f.terminal, runCommand: args => { commands.push(args); return () => {}; } });
    await Promise.resolve(); await Promise.resolve();
    expect(f.output.join("")).toContain("config.json");
    expect(f.requests.filter(row => row.t === "permission_default")).toEqual([]);
    for (const input of ["\r", "j", "\x1b[200~ny\x1b[201~"]) {
      f.input(input);
      expect(f.requests.filter(row => row.t === "permission_default")).toEqual([]);
      expect(f.output.join("")).toContain("Esc defer");
    }
    f.input("y");
    for (let n = 0; n < 6; n++) await Promise.resolve();
    expect(f.requests.filter(row => row.t === "permission_default")).toEqual([{ t: "permission_default", peer: "kimi", confirmed: true }]);
    f.input("n");
    for (let n = 0; n < 6; n++) await Promise.resolve();
    expect(f.requests.filter(row => row.t === "permission_default")).toEqual([{ t: "permission_default", peer: "kimi", confirmed: true }, { t: "permission_default", peer: "local", confirmed: false }]);
    expect(commands).toEqual([]);
    f.input("\x03"); await running;
  });
});


test("permission status preserves unverified, unmanaged and unknown in every console view (#242 F7)", () => {
  for (const permissionMode of ["unverified", "unmanaged", "unknown"]) {
    const s = initialConsoleState(true); s.peers = { claude: { state: "idle", permissionMode } };
    expect(renderConsole(s, 160, 24, NOW).join("\n")).toContain(permissionMode);
    const status = renderStatus({ peers: s.peers }, undefined, NOW);
    const header = status.find(line => line[0]?.text.trim() === "PEER")!;
    const peer = status.find(line => line[0]?.text.trim() === "claude")!;
    expect(peer[header.findIndex(cell => cell.text.trim() === "MODE")]?.text.trim()).toBe(permissionMode);
    s.mode = "stream"; expect(renderConsole(s, 160, 24, NOW).join("\n")).toContain(permissionMode);
    s.mode = "panels";
    const refused = reduceConsole(s, "m", NOW);
    expect(refused.state.modeChoice).toBeUndefined(); expect(refused.state.notice).toContain(permissionMode); expect(refused.effects).toEqual([]);
    const managed = initialConsoleState(true); managed.peers = { claude: { state: "idle", permissionMode: "ask" } };
    const choosing = reduceConsole(managed, "m", NOW).state;
    choosing.peers = s.peers;
    expect(reduceConsole(choosing, "2", NOW).effects).toEqual([]);
  }
});


describe("pending defaults defer until readiness changes (#242 third review)", () => {
  const defaults = [{ peer: "claude", mode: "never-ask" as const, source: ".agenthub/config.local.json" }];
  test("a refused attempt remains handled across unchanged refreshes; meaningful state/source changes reoffer", () => {
    const s = initialConsoleState(); s.peers = { claude: { state: "idle", permissionMode: "unverified", queued: 0 } };
    expect(syncPermissionDefaults(s, defaults)).toBe(true);
    const refused = reduceConsole(s, "y", NOW).state;
    for (let queued = 1; queued < 4; queued++) {
      refused.peers.claude.queued = queued;
      expect(syncPermissionDefaults(refused, defaults)).toBe(false); expect(refused.confirm).toBeUndefined();
    }
    refused.peers.claude.permissionMode = "ask";
    expect(syncPermissionDefaults(refused, defaults)).toBe(true);
    const retried = reduceConsole(refused, "y", NOW).state;
    expect(syncPermissionDefaults(retried, defaults)).toBe(false);
    retried.peers.claude.permissionMode = "unverified";
    expect(syncPermissionDefaults(retried, defaults)).toBe(true);
    const changedBack = reduceConsole(retried, "y", NOW).state;
    expect(syncPermissionDefaults(changedBack, [{ ...defaults[0]!, source: ".agenthub/config.json" }])).toBe(true);
  });
  test("Esc defers with no default RPC, keeps it pending, and frees normal approvals", () => {
    const s = state(); s.peers = { claude: { state: "idle", permissionMode: "unverified" } };
    expect(syncPermissionDefaults(s, defaults)).toBe(true);
    const deferred = reduceConsole(s, "\x1b", NOW);
    expect(deferred.effects).toEqual([]); expect(deferred.state.confirm).toBeUndefined();
    expect(deferred.state.permissionDefaults).toEqual(defaults);
    expect(syncPermissionDefaults(deferred.state, defaults)).toBe(false);
    // A turn starting or ending is not a reason to ask again: only readiness is.
    deferred.state.peers.claude.state = "busy";
    expect(syncPermissionDefaults(deferred.state, defaults)).toBe(false);
    deferred.state.peers.claude.state = "idle";
    expect(syncPermissionDefaults(deferred.state, defaults)).toBe(false);
    const allowing = reduceConsole(deferred.state, "a", NOW).state;
    expect(allowing.confirm?.type).toBe("permission");
    expect(reduceConsole(allowing, "y", NOW).effects).toEqual([{ type: "permit", id: "first", option: "allow" }]);
    deferred.state.peers.claude.permissionMode = "ask";
    expect(syncPermissionDefaults(deferred.state, defaults)).toBe(true);
  });
  test("console refused y and periodic status cannot trap approvals; Esc sends no decline", async () => {
    const f = fixture(120, 24); let mode = "unverified";
    f.client.request = async (msg: any) => {
      f.requests.push(msg);
      if (msg.t === "permission_default") return { ok: false, error: "hook unverified", status: { peers: {} }, budget: {}, text: "[]", deliveries: [] };
      return { ok: true, status: { peers: { claude: { state: "idle", permissionMode: mode } }, permissionDefaults: defaults }, budget: {}, text: "[]", deliveries: [] };
    };
    const running = runConsole({ client: f.client, cwd: "/tmp", stateDir: "/tmp", terminal: f.terminal });
    await Promise.resolve(); await Promise.resolve();
    f.input("y"); for (let n = 0; n < 8; n++) await Promise.resolve();
    expect(f.requests.filter(row => row.t === "permission_default")).toEqual([{ t: "permission_default", peer: "claude", confirmed: true }]);
    f.client.onPush({ t: "permission", ...state().approvals[0], expiresAt: Date.now() + 10_000 });
    f.input("a"); f.input("y"); expect(f.sent).toContainEqual({ t: "permit", surface: "console", id: "first", option: "allow" });
    mode = "ask";
    f.input("\t"); for (let n = 0; n < 8; n++) await Promise.resolve();
    f.input("\x1b");
    expect(f.requests.filter(row => row.t === "permission_default")).toHaveLength(1);
    f.client.onPush({ t: "permission", ...state().approvals[0], id: "second", expiresAt: Date.now() + 10_000 });
    f.input("\t"); f.input("]"); f.input("d");
    expect(f.sent).toContainEqual({ t: "permit", surface: "console", id: "second" });
    f.input("\x03"); await running;
  });
});


describe("whole-board task progress (#246)", () => {
  test("an unknown empty panel labels loading without fabricated state counts", () => {
    const s = initialConsoleState(true); s.panel = 3;
    const summary = renderConsole(s, 80, 24)[2]!;
    expect(summary).toBe('tasks loading...');
    s.tasksKnown = true;
    expect(renderConsole(s, 80, 24)[2]).toContain('0/0 approved');
  });
  test("a refused status read exposes an error and never confirms an empty count", async () => {
    const f = fixture(); const original = f.client.request;
    f.client.request = async msg => msg.t === "status" ? { ok: false, error: "status refused" } as any : original(msg);
    const running = runConsole({ client: f.client, cwd: "/tmp", stateDir: "/tmp", terminal: f.terminal, color: false });
    for (let i = 0; i < 8; i++) await Promise.resolve();
    const text = f.output.join(""); expect(text).toContain("status refused"); expect(text).toContain("tasks loading..."); expect(text).not.toContain("tasks 0/0 approved");
    f.signal(); await running;
  });

  test("failed status refresh restores the known footer count after notice TTL without a key", async () => {
    const callbacks: (() => void)[] = []; const originalInterval = globalThis.setInterval;
    globalThis.setInterval = ((fn: () => void, ms?: number) => { callbacks.push(fn); return originalInterval(fn, ms); }) as typeof setInterval;
    try {
      const f = fixture(); let failed = false; const original = f.client.request;
      f.client.request = async msg => msg.t === "status" ? failed ? { ok: false, error: "status unavailable" } as any : { ok: true, status: { peers: {}, tasks: { approved: 1 } } } as any : original(msg);
      const running = runConsole({ client: f.client, cwd: "/tmp", stateDir: "/tmp", terminal: f.terminal, color: false });
      for (let i = 0; i < 8; i++) await Promise.resolve();
      expect(f.output.join("\n")).toContain("tasks 1/1 approved"); failed = true;
      callbacks[1]!(); for (let i = 0; i < 8; i++) await Promise.resolve();
      let at = f.output.lastIndexOf("\x1b[23;1H\x1b[2K");
      expect(f.output[at + 1]).toContain("status unavailable"); expect(f.output[at + 1]).not.toContain("tasks 1/1");
      setSystemTime(new Date(Date.now() + 10_000)); callbacks[0]!();
      at = f.output.lastIndexOf("\x1b[23;1H\x1b[2K");
      expect(f.output[at + 1]).toContain("tasks 1/1 approved"); expect(f.output[at + 1]).not.toContain("status unavailable");
      f.signal(); await running;
    } finally { globalThis.setInterval = originalInterval; setSystemTime(); }
  });
  test("a completed command queues a fresh refresh and reconciles detail by id (#424)", async () => {
    const callbacks: (() => void)[] = []; const originalInterval = globalThis.setInterval;
    globalThis.setInterval = ((fn: () => void, ms?: number) => { callbacks.push(fn); return originalInterval(fn, ms); }) as typeof setInterval;
    try {
      const f = fixture();
      const task = { id: 3, title: "task 3", state: "proposed", class: "implement", flowRevision: 1 };
      let taskCalls = 0, release: (() => void) | undefined;
      f.client.request = async (msg: any) => {
        f.requests.push(msg);
        const base = { ok: true, status: { peers: {} }, budget: {}, text: "[]", deliveries: [] };
        if (msg.t === "status" || msg.t === "budget") return base;
        if (msg.t === "task" && msg.op === "task_show") return { ...base, text: JSON.stringify(task) };
        if (msg.t === "task" && msg.op === "hub_task_list") {
          taskCalls++;
          if (taskCalls === 4) await new Promise<void>(resolve => { release = resolve; });
          return { ...base, text: JSON.stringify([task]) };
        }
        if (msg.t === "queue" && msg.op === "list") return base;
        return base;
      };
      const running = runConsole({ client: f.client, cwd: "/tmp", stateDir: "/tmp", terminal: f.terminal, panels: true, color: false,
        runCommand: (_args, _output, done) => { task.flowRevision = 2; done(); return () => {}; } });
      f.input("3");
      await Bun.sleep(100);
      expect(frameOf(f)).toContain("task 3");
      f.input("\r");
      await consoleFrameContains(f, "flowRevision");
      callbacks[1]!();
      for (let n = 0; n < 100 && !release; n++) await Promise.resolve();
      expect(release).toBeDefined();
      f.input(":"); f.input("status"); f.input("\r");
      release?.();
      await consoleFrameContains(f, "detail 3 changed");
      expect(taskCalls).toBeGreaterThanOrEqual(3);
      f.signal(); await running;
    } finally { globalThis.setInterval = originalInterval; }
  });
  test("failed and saved-but-unconfirmed commands each queue a fresh refresh (#424)", async () => {
    const callbacks: (() => void)[] = []; const originalInterval = globalThis.setInterval;
    globalThis.setInterval = ((fn: () => void, ms?: number) => { callbacks.push(fn); return originalInterval(fn, ms); }) as typeof setInterval;
    try {
      for (const text of ["command exited 1", "assignment saved; delivery is not confirmed"]) {
        callbacks.length = 0;
        const f = fixture(); let taskCalls = 0, commandFinished = false, release: (() => void) | undefined;
        f.client.request = async (msg: any) => {
          f.requests.push(msg);
          const base = { ok: true, status: { peers: {} }, budget: {}, text: "[]", deliveries: [] };
          if (msg.t === "task" && msg.op === "hub_task_list") {
            taskCalls++;
            if (taskCalls === 4) await new Promise<void>(resolve => { release = resolve; });
          }
          return base;
        };
        const running = runConsole({ client: f.client, cwd: "/tmp", stateDir: "/tmp", terminal: f.terminal, panels: true, color: false,
          runCommand: (_args, output, done) => { output(text); commandFinished = true; done(); return () => {}; } });
        await Bun.sleep(100);
        callbacks[1]!();
        for (let n = 0; n < 100 && !release; n++) await Promise.resolve();
        expect(release).toBeDefined();
        f.input(":"); f.input("status"); f.input("\r");
        for (let n = 0; n < 100 && !commandFinished; n++) await Promise.resolve();
        expect(commandFinished).toBe(true);
        release?.();
        for (let n = 0; n < 100 && taskCalls < 6; n++) await Promise.resolve();
        expect(taskCalls).toBeGreaterThanOrEqual(6);
        f.signal(); await running;
      }
    } finally { globalThis.setInterval = originalInterval; }
  });
  test("stream retains top-origin scrollback and gets footer totals from status without board requests", async () => {
    const f = fixture(); const original = f.client.request;
    f.client.request = async msg => msg.t === "status" ? { ok: true, status: { peers: {}, tasks: { approved: 2, proposed: 1, future_state: 3 } } } as any : original(msg);
    const running = runConsole({ client: f.client, cwd: "/tmp", stateDir: "/tmp", terminal: f.terminal, color: false });
    for (let i = 0; i < 8; i++) await Promise.resolve();
    expect(f.output.join("")).toContain("\x1b[1;20r"); expect(f.output.join("")).not.toContain("\x1b[2;20r");
    expect(f.output.some(text => text.startsWith("tmp | tasks"))).toBe(false);
    const at = f.output.lastIndexOf("\x1b[23;1H\x1b[2K"); expect(f.output[at + 1]).toContain("tasks 2/6 approved");
    expect(f.requests.some(msg => msg.op === "hub_task_list")).toBe(false);
    f.signal(); await running;
  });
  test("real stream output preserves scrolled events and leaves no persistent header after exit", async () => {
    const f = fixture(); const screen = Array.from({ length: 24 }, () => ''); const scrollback: string[] = [];
    let row = 0, column = 0, top = 0, bottom = 23;
    const write = f.terminal.write;
    f.terminal.write = (text: string) => {
      write(text);
      for (let i = 0; i < text.length;) {
        const control = text.slice(i).match(/^\x1b\[([0-9;?]*)([A-Za-z])/);
        if (control) {
          const args = control[1]!.split(';').map(Number), op = control[2];
          if (op === 'r') { top = (args[0] || 1) - 1; bottom = (args[1] || 24) - 1; row = 0; column = 0; }
          if (op === 'H') { row = (args[0] || 1) - 1; column = (args[1] || 1) - 1; }
          if (op === 'K') screen[row] = '';
          i += control[0].length; continue;
        }
        const char = text[i++]!;
        if (char === '\r') { column = 0; continue; }
        if (char === '\n') {
          if (row === bottom) { const gone = screen[top]!; if (top === 0) scrollback.push(gone); for (let line = top; line < bottom; line++) screen[line] = screen[line + 1]!; screen[bottom] = ''; }
          else row = Math.min(23, row + 1);
          continue;
        }
        const before = screen[row]!; screen[row] = before.padEnd(column, ' ').slice(0, column) + char + before.slice(column + 1); column++;
      }
    };
    const running = runConsole({ client: f.client, cwd: '/tmp', stateDir: '/tmp', terminal: f.terminal, color: false });
    for (let i = 0; i < 70; i++) f.client.onPush({ t: 'notice', line: 'event-' + i });
    const saved = scrollback.filter(line => line.includes('event-'));
    expect(saved.length).toBeGreaterThan(30); expect(saved[0]).toContain('event-0');
    f.signal(); await running;
    expect(screen[0]).not.toContain('tmp | tasks');
  });
  test("five peers retain their review flag at 80 columns while task totals occupy the approval line", () => {
    const s = initialConsoleState(); s.taskCounts = { approved: 1, proposed: 2 };
    s.peers = Object.fromEntries(['claude','codex','kimi','pi','local'].map(peer => [peer, { state: 'idle', queued: 0, ...(peer === 'local' ? { needsReview: 2 } : {}) }]));
    const lines = renderConsoleLines(s, 80, 24, NOW);
    expect(paint(lines[1]!, false)).toContain('local:idle q0 review2');
    expect(lines[1]!.find(part => part.text.includes('review2'))?.tone).toBe('failure');
    expect(paint(lines[2]!, false)).toContain('tasks 1/3 approved');
    s.notice = 'no request selected; [ ] selects one'; s.noticeAt = NOW;
    const alerts = renderConsoleLines(s, 80, 24, NOW);
    expect(paint(alerts[2]!, false)).toContain(s.notice); expect(paint(alerts[2]!, false)).not.toContain('tasks 1/3');
    expect(paint(renderConsoleLines(s, 80, 24, NOW + 10_000)[2]!, false)).toContain('tasks 1/3 approved');
    s.notice = '';
    expect(paint(renderConsoleLines(s, 80, 24, NOW + 10_000)[2]!, false)).toContain('tasks 1/3 approved');
    expect(lines.map(line => terminalText(paint(line, true)))).toEqual(lines.map(line => paint(line, false)));
    s.peers = {}; s.budget = { pi: { windows: [{ id: '5h', used: 0.2 }] } };
    expect(paint(renderConsoleLines(s, 80, 24, NOW)[1]!, false)).not.toContain(' | ');
  });
  test("nonzero unknown states appear in the summary's fixed suffix", () => {
    const s = state(true); s.panel = 3; s.tasks = [{ id: 1, state: 'approved' }, { id: 2, state: 'future_state' }];
    const text = renderConsole(s, 200, 60, NOW)[2]!;
    expect(text).toContain('1/2 approved'); expect(text).toContain('  unknown 1');
    s.tasks = [{ id: 1, state: 'approved' }];
    expect(renderConsole(s, 200, 60, NOW)[2]).not.toContain('  unknown ');
  });
  test("only fully approved boards render a complete bar and 100 percent", () => {
    const s = state(true); s.panel = 3; s.tasks = [{ id: 1, state: 'approved', title: 'done' }];
    expect(paint(renderConsoleLines(s, 80, 24, NOW)[2]!, false)).toContain('[####################] 100%');
  });
  test("partial boards never show a full bar or 100 percent, and counts drop only from the end", () => {
    for (const [done, total] of [[1, 3], [39, 40], [199, 200], [29, 100]]) {
      const s = state(true); s.panel = 3; s.tasksKnown = true;
      s.tasks = Array.from({ length: total! }, (_, id) => ({ id, state: id < done! ? "approved" : "proposed", title: "task" }));
      const text = paint(renderConsoleLines(s, 200, 60, NOW)[2]!, false);
      expect(text).not.toContain("[####################]"); expect(text).not.toContain("100%");
      if (total === 100) expect(text).toContain("29%");
      if (total === 3) expect(text).toContain("[######..............] 33%");
    }
    const s = state(true); s.panel = 3; s.tasks = ["approved", "proposed", "in_progress", "in_review", "changes_requested"].flatMap((state, offset) => Array.from({ length: 10 }, (_, i) => ({ id: offset * 10 + i, state, title: "task" })));
    const order = ["changes", "review", "waiting", "in progress", "proposed"];
    for (const width of [80, 90, 100, 120, 200]) {
      const text = paint(renderConsoleLines(s, width, 24, NOW)[2]!, false);
      const present = order.map(label => text.includes(`  ${label} `));
      const omitted = present.indexOf(false);
      if (omitted !== -1) expect(present.slice(omitted).some(Boolean)).toBe(false);
    }
  });
  for (const [columns, rows] of [[80, 24], [120, 40], [200, 60]]) {
    test(`progress summary and stages preserve ASCII geometry ${columns}x${rows}`, () => {
      const s = state(true); s.panel = 3;
      s.tasks = [{ id: 1, state: "approved", title: "done", class: "implement" }, { id: 2, state: "proposed", deps: [3], title: "wait", class: "implement" }, { id: 3, state: "changes_requested", title: "retry", class: "implement" }];
      const lines = renderConsoleLines(s, columns!, rows!, NOW);
      expect(paint(lines[2]!, false)).toContain("1/3 approved [######..............] 33%");
      expect(lines.map(line => terminalText(paint(line, true)))).toEqual(lines.map(line => paint(line, false)));
      expect(lines.map(line => paint(line, false)).join("\n")).toContain("[#!--]");
      for (const line of lines) { const text = paint(line, false); expect(Bun.stringWidth(text)).toBeLessThanOrEqual(columns!); expect(text).toMatch(/^[\x20-\x7e]*$/); }
      s.mode = "stream";
      s.taskCounts = { approved: 1, proposed: 1, changes_requested: 1 };
      expect(paint(renderConsoleLines(s, columns!, rows!, NOW)[2]!, false)).toContain("tasks 1/3 approved");
      for (const notice of ['', 'status unavailable']) {
        s.notice = notice; s.noticeAt = NOW;
        const footer = renderConsoleLines(s, columns!, rows!, NOW);
        expect(footer).toHaveLength(4);
        expect(footer.map(line => terminalText(paint(line, true)))).toEqual(footer.map(line => paint(line, false)));
        for (const line of footer) expect(Bun.stringWidth(paint(line, false))).toBeLessThanOrEqual(columns!);
      }
    });
  }
});


test("Events flatten tabs only in the header and preserve main's body marker rendering (#309)", () => {
  const s = state(true); s.panel = 5;
  const header = "  codex\tis idle", body = "--- from\tuser";
  s.events = [{ text: header + "\n" + body, kind: "state", tone: "muted" }];
  const row = cells(s, s.events[0], false, NOW);
  expect(row.at(-1)).toEqual({ text: "\n" + body });
  expect(row.slice(0, -1)).toEqual(streamTokens(header.replace(/\t/g, " "), "muted", "state"));
  for (const columns of [40, 80, 120]) {
    const legacy = fitLine([{ text: "  " }, { text: header }, { text: "\n" + body }], columns);
    const rendered = fitLine([{ text: "  " }, ...row], columns);
    expect(paint(rendered, false)).toBe(paint(legacy, false));
    expect(paint(rendered, true).replace(/\x1b\[[0-9;]*m/g, "")).toBe(paint(legacy, false));
  }
});

const frameOf = (f: ReturnType<typeof fixture>) => f.output.join("").split("\x1b[r\x1b[1;1H").at(-1)!;
async function consoleFrameContains(f: ReturnType<typeof fixture>, text: string) {
  for (let n = 0; n < 100 && !frameOf(f).includes(text); n++) await new Promise<void>(resolve => setImmediate(resolve));
  expect(frameOf(f)).toContain(text);
}

test("Up and Down in one read move rows rather than opening pasted command text (#309)", async () => {
  const f = fixture();
  f.client.request = async () => ({ ok: true, status: { peers: {} }, budget: {}, text: JSON.stringify([1, 2, 3].map(id => ({ id, title: `task ${id}`, state: "proposed", class: "implement", created: Date.now() }))), deliveries: [] });
  const running = runConsole({ client: f.client, cwd: "/tmp", stateDir: "/tmp", terminal: f.terminal, panels: true, color: false });
  try {
    f.input("3"); await consoleFrameContains(f, "task 3");
    f.input("j"); f.input("j"); expect(frameOf(f)).toContain("> #3");
    f.input("\x1b[A\x1b[A"); expect(frameOf(f)).toContain("> #1"); expect(frameOf(f)).toContain("? keys");
    f.input("\x1b[B\x1b[B"); expect(frameOf(f)).toContain("> #3"); expect(frameOf(f)).toContain("? keys");
    expect(f.sent).toEqual([{ t: "tail" }]);
  } finally { f.signal(); await running; }
});

test("all-arrow reads preserve the modal key table (#309)", async () => {
  const f = fixture();
  const running = runConsole({ client: f.client, cwd: "/tmp", stateDir: "/tmp", terminal: f.terminal, panels: true, color: false });
  try {
    f.input("?");
    for (const sequence of ["\x1b[A\x1b[A", "\x1b[B\x1b[B", "\x1b[C\x1b[D", "\x1b[A\x1b[B\x1b[C\x1b[D"]) {
      f.input(sequence); expect(frameOf(f)).toContain("Left/Right panel"); expect(frameOf(f)).toContain("[1 Peers]");
    }
    expect(f.sent).toEqual([{ t: "tail" }]);
  } finally { f.signal(); await running; }
});

test("all-arrow reads retain a never-ask default confirmation until an explicit answer (#309)", async () => {
  const f = fixture();
  f.client.request = async (msg: any) => {
    f.requests.push(msg);
    return { ok: true, status: { peers: {}, permissionDefaults: [{ peer: "kimi", mode: "never-ask", source: "config.json" }] }, budget: {}, text: "[]", deliveries: [] };
  };
  const running = runConsole({ client: f.client, cwd: "/tmp", stateDir: "/tmp", terminal: f.terminal, panels: true, color: false });
  try {
    await consoleFrameContains(f, "enable never-ask default");
    for (const sequence of ["\x1b[A\x1b[A", "\x1b[B\x1b[B", "\x1b[C\x1b[D", "\x1b[A\x1b[B\x1b[C\x1b[D"]) {
      f.input(sequence); expect(frameOf(f)).toContain("enable never-ask default"); expect(frameOf(f)).toContain("[1 Peers]");
    }
    expect(f.requests.filter(request => request.t === "permission_default")).toEqual([]); expect(f.sent).toEqual([{ t: "tail" }]);
  } finally { f.signal(); await running; }
});

test("tabbed Events headers and bodies stay within panel and stream widths (#319)", () => {
  const texts = ["\tleading", "inner\ttab", "trailing\t", "several\t\t\ttabs", ...Array.from({ length: 121 }, (_, n) => "--- from\t" + "x".repeat(n))];
  for (const columns of [40, 80, 120]) for (const text of texts) {
    const s = state(true); s.panel = 5;
    s.events = [{ text: text + "\n" + text, kind: "state", tone: "muted" }];
    for (const line of renderConsole(s, columns, 24, NOW)) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(columns);
    for (const line of wrapStreamTokens(text + "\n" + text, columns, "muted", "state")) expect(Bun.stringWidth(paint(line, false))).toBeLessThanOrEqual(columns);
  }
});


test("custom lifecycle board rows show base actor and entry exit readiness as text without changing default rows (#257)", () => {
  const s = state(true); s.panel = 3;
  const plain = { id: 1, title: "fixture", state: "in_progress", owner: "codex", class: "implement", lifecycle: { mode: "advise", stage: "draft", next: "review pending", actor: "owner" } };
  s.tasks = [plain]; const before = renderConsole(s, 220, 30, NOW).join("\n"); expect(before).toContain("draft: review pending"); // #2395: a clipped cell drops the redundant SDLC tag (the column is headed STAGE) so the next step can be read
  s.tasks = [{ ...plain, lifecycle: { ...plain.lifecycle, definition: { base: "implement" }, entry: [], exit: ["local gate missing"] } }];
  const custom = renderConsole(s, 260, 30, NOW).join("\n"); expect(custom).toContain("base implement"); expect(custom).toContain("next: owner"); expect(custom).toContain("entry: ready / exit: blocked");
  for (const width of [40, 80, 120]) for (const line of renderConsole(s, width, 30, NOW)) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(width);
});

test("#441 the Events panel follows new events at the last row and holds a row the person moved to", () => {
  let s = state(true);
  s = reduceConsole(s, "5", NOW).state;
  for (const n of [1, 2, 3]) appendEvent(s, { text: `e${n}` });
  expect(selectedPanelRow(s)?.text).toBe("e3"); // follows while on the newest row
  s = reduceConsole(s, "k", NOW).state;
  expect(selectedPanelRow(s)?.text).toBe("e2");
  appendEvent(s, { text: "e4" }, 3); // the cap drops e1; the held row stays e2
  expect(s.events.map(e => e.text)).toEqual(["e2", "e3", "e4"]);
  expect(selectedPanelRow(s)?.text).toBe("e2");
  s = reduceConsole(reduceConsole(s, "j", NOW).state, "j", NOW).state;
  appendEvent(s, { text: "e5" }, 3);
  expect(selectedPanelRow(s)?.text).toBe("e5"); // back on the last row, following again
  s = reduceConsole(reduceConsole(s, "1", NOW).state, "5", NOW).state;
  expect(selectedPanelRow(s)?.text).toBe("e5"); // opening the panel selects the newest row
});

test("#441 Home/< selects the first row and End/> the last, in any panel, and Home tops an open view", () => {
  let s = reduceConsole(state(true), "5", NOW).state;
  for (const n of [1, 2, 3, 4]) appendEvent(s, { text: `e${n}` });
  for (const [key, want] of [["<", "e1"], [">", "e4"], ["\x1b[H", "e1"], ["\x1b[F", "e4"], ["\x1b[1~", "e1"], ["\x1b[4~", "e4"]] as const) {
    s = reduceConsole(s, key, NOW).state;
    expect(selectedPanelRow(s)?.text).toBe(want);
  }
  s = reduceConsole(reduceConsole(s, "<", NOW).state, "\r", NOW).state; // open the first event's view
  s = reduceConsole(reduceConsole(s, "j", NOW).state, "j", NOW).state;
  expect(s.detailOffset).toBe(2);
  expect(reduceConsole(s, "<", NOW).state.detailOffset).toBe(0);
  let t = state(true); t.panel = 3; t.tasks = [1, 2, 3].map(id => ({ id, state: "proposed", title: `t${id}` }));
  t = reduceConsole(t, ">", NOW).state;
  expect(selectedPanelRow(t)?.id).toBe(3);
});

test("#441 navigation reads split into presses only when made of known sequences; filters, tabs and the cap pick rows", () => {
  expect(navigationPresses("\x1b[F\x1b[F")).toEqual(["\x1b[F", "\x1b[F"]);
  expect(navigationPresses("\x1b[7~\x1b[8~\x1b[C")).toEqual(["\x1b[7~", "\x1b[8~", "\x1b[C"]);
  expect(navigationPresses("\x1b[Fy")).toBeUndefined();
  expect(navigationPresses("<>")).toBeUndefined(); // typed characters stay a paste in one read
  let s = reduceConsole(state(true), "5", NOW).state;
  for (const [n, peer] of [[1, "pi"], [2, "kimi"], [3, "pi"], [4, "kimi"]] as const) appendEvent(s, { text: `e${n}`, peer });
  for (const [key, want] of [["\x1b[7~", "e1"], ["\x1b[8~", "e4"]] as const) { s = reduceConsole(s, key, NOW).state; expect(selectedPanelRow(s)?.text).toBe(want); }
  s = reduceConsole(s, "f", NOW).state; // the first peer filter selects its newest row
  expect([s.peerFilter, selectedPanelRow(s)?.text]).toEqual(["pi", "e3"]);
  s = reduceConsole(reduceConsole(s, "4", NOW).state, "\x1b[C", NOW).state; // Right from Queue into Events
  expect([s.panel, selectedPanelRow(s)?.text]).toEqual([5, "e3"]);
  s.peerFilter = undefined; s.selection = 0; // hold the oldest row, then let the cap drop it
  appendEvent(s, { text: "e5" }, 4);
  expect([s.events.map(e => e.text), s.selection, selectedPanelRow(s)?.text]).toEqual([["e2", "e3", "e4", "e5"], 0, "e2"]);
});

test("#1012 w outside Peers opens the web UI and o never opens a retired pet window", () => {
  let s = reduceConsole(state(true), "2", NOW).state;
  expect(reduceConsole(s, "w", NOW).effects).toEqual([{ type: "command", args: ["ui"] }]);
  expect(reduceConsole(s, "o", NOW).effects).toEqual([]);
  expect(renderConsole(reduceConsole(s, "?", NOW).state, 120, 40, NOW).join("\n")).not.toContain("o pet window");
  const editing = { ...s, editing: true, input: "" };
  const help = reduceConsole(s, "?", NOW).state;
  const confirming = reduceConsole({ ...s, editing: true, input: "task assign 9 kimi" }, "\r", NOW).state;
  expect(renderConsole(confirming, 80, 24, NOW).join("\n")).toContain("y/N"); // a confirmation is pending
  for (const key of ["w", "o"]) {
    expect(reduceConsole(editing, key, NOW).effects).toEqual([]); // typed into the command line instead
    expect(reduceConsole(help, key, NOW).effects).toEqual([]); // the key table is modal
    const answered = reduceConsole(confirming, key, NOW);
    expect(answered.effects).toEqual([]); // any key but y cancels the confirmation; it never opens a window
    expect(answered.state.confirm).toBeUndefined();
  }
  const stream = reduceConsole(state(false), "w", NOW);
  expect(stream.effects).toEqual([]); // stream mode: a letter starts the command line
  expect(parseConsoleCommand("ui --all")).toEqual(["ui", "--all"]);
  expect(parseConsoleCommand("pet --window --close")).toEqual(["pet", "--window", "--close"]);
  expect(() => parseConsoleCommand("kill")).toThrow("use another shell for this command");
});

test("#532 Peers WIP shows counts, missing entries and capacity attention", () => {
  const s = initialConsoleState(true);
  s.peers = { codex: { state: "idle" }, claude: { state: "idle" } };
  s.taskWip = { codex: { wip: 1, wipLimit: 2 } };
  expect(cells(s, panelRows(s)[0], false, NOW).find(cell => cell.text === "1/2")?.tone).toBeUndefined();
  const header = renderConsoleLines(s, 200, 24, NOW)[2]!;
  const wip = header.findIndex(cell => cell.text.trim() === "WIP");
  expect(wip).toBeGreaterThan(0);
  const lines = renderConsoleLines(s, 200, 24, NOW);
  expect(lines[3]![wip]?.text.trim()).toBe("1/2");
  expect(lines[4]![wip]?.text.trim()).toBe("-");
  s.taskWip.codex!.wip = 2;
  expect(cells(s, panelRows(s)[0], false, NOW).find(cell => cell.text === "2/2")?.tone).toBe("attention");
  s.taskWip.codex = { wip: 0, wipLimit: 0 };
  expect(cells(s, panelRows(s)[0], false, NOW).find(cell => cell.text === "0/0")?.tone).toBe("attention");
});

for (const permissionMode of ["ask", "never-ask"]) test(`#532 narrow Peers preserves PEER STATE QUOTA before WIP (${permissionMode})`, () => {
  const s = sample(); s.peers.codex.permissionMode = permissionMode;
  s.taskWip = { codex: { wip: 1, wipLimit: 2 } };
  const wide = renderConsole(s, 200, 24, NOW);
  expect(wide[2]).toContain("WIP");
  expect(wide.at(-1)).toContain("w WIP limit");
  for (const columns of [80, 90, 100, 120, 160, 200]) {
    const lines = renderConsole(s, columns, 24, NOW);
    for (const line of lines) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(columns);
    for (const name of ["PEER", "STATE", "QUOTA"]) expect(lines[2]).toContain(name);
    expect(/\bMODE\b/.test(lines[2]!)).toBe(permissionMode !== "ask");
  }
  expect(renderConsole(s, 80, 24, NOW)[2]).not.toContain("WIP");
  expect(renderConsole(s, 80, 24, NOW).at(-1)).toContain("w WIP");
});

test("cancelled console task rows have a neutral meter distinct from checked approval (#438)", () => {
  const s = initialConsoleState(true); s.panel = 3;
  s.tasks = [
    { id: 1, title: "cancelled work", state: "cancelled", class: "implement" },
    { id: 2, title: "approved work", state: "approved", class: "implement" },
  ];
  // Closed rows are omitted from the active Tasks panel; exercise its actual row renderer directly.
  const stages = new Map(taskProgress(s.tasks).stages.map(stage => [stage.id, stage]));
  const cancelled = paint(cells(s, s.tasks[0], false, 1000, stages), false);
  const approved = paint(cells(s, s.tasks[1], false, 1000, stages), false);
  expect(cancelled).toContain("[----] cancelled");
  expect(cancelled).not.toContain("[####]");
  expect(approved).toContain("[####]");
});
