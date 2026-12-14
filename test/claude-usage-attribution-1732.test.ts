import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { definitionOf } from "../src/adapters/registry.ts";
import type { Budget } from "../src/hub/budget.ts";
import { Bus } from "../src/hub/bus.ts";
import { DEFAULT_CONFIG } from "../src/hub/config.ts";
import { createDaemonProfileUsage } from "../src/hub/daemon-profile-usage.ts";
import { createDaemonUsageRuntime } from "../src/hub/daemon-usage-runtime.ts";
import type { HubEvent } from "../src/hub/events.ts";
import { readStartupEventSeeds } from "../src/hub/startup-event-seeds.ts";
import { StartupTimings } from "../src/hub/startup-timing.ts";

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
