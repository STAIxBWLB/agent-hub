import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { definitionOf } from "../src/adapters/registry.ts";
import { Board } from "../src/hub/board.ts";
import type { Budget } from "../src/hub/budget.ts";
import { Bus } from "../src/hub/bus.ts";
import { DEFAULT_CONFIG } from "../src/hub/config.ts";
import { ControlClient } from "../src/hub/control-client.ts";
import { startDaemon } from "../src/hub/daemon.ts";
import { createDaemonProfileUsage } from "../src/hub/daemon-profile-usage.ts";
import { createDaemonUsageRuntime } from "../src/hub/daemon-usage-runtime.ts";
import { readEvents, type HubEvent } from "../src/hub/events.ts";
import { readStartupEventSeeds } from "../src/hub/startup-event-seeds.ts";
import { StartupTimings } from "../src/hub/startup-timing.ts";

for (const count of [0, 1, 2]) {
  test(`#1732 advisory Claude channel without a hub turn uses the write-time rule for ${count} open tasks`, async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ahub-advisory-usage-"));
    const instanceId = "fixture", sessionId = "session-canary", transcriptPath = join(cwd, "transcript.jsonl");
    try {
      const board = new Board(join(cwd, "hub.db"));
      try {
        for (let i = 0; i < count; i++) {
          const task = board.propose("user", { title: "fixture", class: "review", signals: ["pii"] });
          board.update(task.id, "claude", "accepted", { owner: "claude", state: "in_progress" });
        }
      } finally { board.close(); }
      const daemon = await startDaemon({ cwd, stateDir: cwd, instanceId, controlPort: 0, codexAppPort: 0, codexProxyPort: 0,
        configWatch: false, agentDrift: false, config: { ...DEFAULT_CONFIG,
          memory: { ...DEFAULT_CONFIG.memory, native: false, enabled: false },
          inference: { ...DEFAULT_CONFIG.inference, enabled: false }, mlx: { ...DEFAULT_CONFIG.mlx, enabled: false } } });
      let channel: ControlClient | undefined;
      try {
        channel = await ControlClient.connect(cwd, { role: "peer", peer: "claude", channel: true });
        writeFileSync(transcriptPath, JSON.stringify({ type: "assistant", sessionId, timestamp: new Date().toISOString(),
          message: { id: "msg-canary", stop_reason: "end_turn", usage: { input_tokens: 7, output_tokens: 3 } } }) + "\n");
        writeFileSync(join(cwd, "claude-session.json"), JSON.stringify({ instanceId, sessionId, transcriptPath }));
      } finally {
        channel?.close();
        await daemon.stop(); // The final transcript drain is deterministic even before the first timed poll.
      }
      const events = readEvents(join(cwd, "events.jsonl"));
      expect(events.some(e => e.type === "turn_start" && e.peer === "claude")).toBe(false);
      const rows = events.filter(e => (e.type === "tokens" || e.type === "usage") && e.peer === "claude");
      expect(rows).toHaveLength(2);
      expect(rows.find(e => e.type === "tokens")).toMatchObject({ n: 10 });
      expect(rows.find(e => e.type === "usage")).toMatchObject({ source: "claude_transcript", inputTokens: 7, outputTokens: 3 });
      for (const row of rows) {
        expect(row).not.toHaveProperty("turn");
        if (count === 1) expect(row).toMatchObject({ task: 1, attribution: "single_open", pii: true });
        else {
          expect(row).toMatchObject({ attribution: "unattributed" });
          expect(row).not.toHaveProperty("task");
        }
      }
      expect(JSON.stringify(rows)).not.toContain("canary");
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  });
}

test("#1732 late Claude transcript usage never credits the next turn or task", () => {
  const cwd = mkdtempSync(join(tmpdir(), "ahub-claude-usage-")), transcriptPath = join(cwd, "transcript.jsonl");
  const intervals: NodeJS.Timeout[] = [], events: HubEvent[] = [];
  try {
    const peer = "claude", sessionId = "session-canary", start = Date.parse("2026-01-02T12:00:00Z");
    const row = (id: string, input: number, timestamp?: string) => JSON.stringify({
      type: "assistant", sessionId, timestamp, message: { id, stop_reason: "end_turn", content: "private-canary",
        usage: { input_tokens: input, output_tokens: 1, cache_read_input_tokens: 2, cache_creation_input_tokens: 3 } },
    });
    const old = new Date(start - 1).toISOString(), current = new Date(start).toISOString();
    writeFileSync(transcriptPath, [row("old", 1, old), row("missing", 2), row("invalid", 3, "invalid"),
      row("current", 4, current), row("current", 4, current)].join("\n") + "\n");
    const attribution = { attribution: "delivery" as const, task: 22, pii: true as const, turn: "new-turn" };
    const turn = { id: attribution.turn, start, tokens: 0, attribution, preparedRoles: null, writeTasks: [] };
    const supervision = { id: "supervision-1", nativeTurn: turn.id, at: start, tokens: 0 };
    const shared = {
      opts: { cwd, stateDir: cwd, controlPort: 0, codexAppPort: 0, codexProxyPort: 0 },
      startupEvents: [], startupTimings: new StartupTimings(), taskAttribution: () => attribution,
      event: (event: HubEvent) => { events.push(event); return true; },
      // Exercise the no-quota count independently of the host turn counters.
      definitionOf: () => definitionOf("local"),
    };
    const usage = createDaemonUsageRuntime({ ...shared, config: DEFAULT_CONFIG, budget: {} as Budget,
      turns: new Map([[peer, turn]]), supervisionTurns: new Map([[peer, supervision]]) });
    let open = true;
    const profile = createDaemonProfileUsage({ ...shared, bus: new Bus(), intervals, declarations: {}, channelPeers: [peer],
      openTurn: () => open ? { id: turn.id, startedAt: turn.start } : undefined, addTokens: usage.addTokens, turnFree: () => false,
      claudeVersion: () => undefined, claudeSession: () => ({ sessionId, transcriptPath }),
      startupSeeds: readStartupEventSeeds(join(cwd, "events.jsonl")) });
    profile.collectClaudeUsage();
    profile.collectClaudeUsage();
    const rows = events.filter(event => event.type === "usage"), tokens = events.filter(event => event.type === "tokens");
    expect(rows.map(row => row.measuredAt)).toEqual([old, undefined, undefined, current]);
    expect(new Set(rows.map(row => row.id)).size).toBe(4);
    expect(tokens.map(row => row.n)).toEqual([7, 8, 9, 10]);
    expect(usage.hubTokenWindow(peer).sum(Date.now())).toBe(34);
    const unattributed = (event: HubEvent) => {
      expect(event).toMatchObject({ attribution: "unattributed", pii: true });
      expect(event).not.toHaveProperty("task");
      expect(event).not.toHaveProperty("turn");
    };
    for (const event of [...rows.slice(0, 3), ...tokens.slice(0, 3)]) unattributed(event);
    expect(rows[3]).toMatchObject(attribution);
    expect(tokens[3]).toMatchObject(attribution);
    // A future timestamp and a measurement with no open turn also lack a verified interval.
    const next = events.length;
    writeFileSync(transcriptPath, row("future", 5, "2999-01-01T00:00:00.000Z"));
    profile.collectClaudeUsage();
    open = false;
    writeFileSync(transcriptPath, row("closed", 6, current));
    profile.collectClaudeUsage();
    expect(events.slice(next)).toHaveLength(4);
    for (const event of events.slice(next)) unattributed(event);
    expect(usage.hubTokenWindow(peer).sum(Date.now())).toBe(57);
    expect(turn.tokens).toBe(10);
    expect(supervision.tokens).toBe(10);
    expect(JSON.stringify(events)).not.toContain("canary");
  } finally {
    for (const timer of intervals) clearInterval(timer);
    rmSync(cwd, { recursive: true, force: true });
  }
});
