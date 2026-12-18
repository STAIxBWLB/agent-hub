import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { researchReport, RESEARCH_SCHEMA, taskRecords, type ResearchRecord } from "../src/hub/research.ts";
import type { StampedEvent } from "../src/hub/events.ts";

const fixture = JSON.parse(readFileSync(new URL("./fixtures/research/outcomes-2311.json", import.meta.url), "utf8")) as {
  cutoff: string;
  knownFailures: { task: number; originPr: number; originMerge: string; fixPr: number; fixMerge: string; label: "regressed"; matchedTo: number }[];
  controls: { task: number; pr: number; merge: string }[];
};

test("#2311 frozen history baseline: known later fixes are unlabelled and only synthetic labels change the report", () => {
  const cases = [...fixture.knownFailures, ...fixture.controls];
  // Pair by implementation class and merge period only. No control represents a verified clean outcome.
  expect(fixture.knownFailures).toHaveLength(3);
  expect(fixture.controls).toHaveLength(3);
  expect(new Set(cases.map(r => r.task)).size).toBe(6);
  expect(fixture.knownFailures.map(r => r.matchedTo).sort()).toEqual(fixture.controls.map(r => r.task).sort());
  for (const row of fixture.knownFailures) {
    expect(row.originPr).not.toBe(row.fixPr);
    expect(row.originMerge).not.toBe(row.fixMerge);
    expect(row.fixMerge).toMatch(/^[a-f0-9]{40}$/);
  }
  const events: StampedEvent[] = [];
  let minute = 0;
  for (const row of cases) {
    const at = () => new Date(Date.parse("2026-01-01T00:00:00.000Z") + minute++ * 60_000).toISOString();
    const emit = (event: string, state: string) => events.push({
      v: 1, at: at(), type: "task", id: row.task, event, by: "hub", state,
      owner: "codex", reviewer: "claude", class: "implement", pii: false,
    });
    emit("proposed", "proposed");
    emit("assigned", "in_progress");
    emit("done", "in_review");
    emit("approved", "approved");
  }
  const tasks = taskRecords(events, "synthetic-2311", { version: "fixture", source: "backfill" });
  expect(tasks).toHaveLength(6);
  expect(researchReport(tasks).overall).toMatchObject({ tasks: 6, failedByLabel: 0, successRate: 1 });

  const taskById = new Map(tasks.map((task) => [task.task, task]));
  const labels: ResearchRecord[] = fixture.knownFailures.map((row) => ({
    schema: RESEARCH_SCHEMA, kind: "label", project: tasks[0]!.project, task: row.task,
    createdAt: taskById.get(row.task)!.createdAt!, label: row.label, at: "2026-01-02T00:00:00.000Z",
  }));
  expect(researchReport([...tasks, ...labels]).overall).toMatchObject({ tasks: 6, failedByLabel: 3, successRate: 0.5 });
});
