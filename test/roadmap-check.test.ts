import { expect, test } from "bun:test";
import { checkRoadmap, type RoadmapDriftInput } from "../src/hub/roadmap-check.ts";

/** A fake batched GraphQL read: every aliased issue is OPEN, carrying the given label names (none by default). */
const aliasIssues = (args: string[], state = "OPEN", labels: string[] = []) => {
  const numbers = [...(args.find(arg => arg.startsWith("query="))?.matchAll(/i(\d+):issue/g) ?? [])].map(m => Number(m[1]));
  const data = { pageInfo: { hasNextPage: false }, nodes: labels.map(name => ({ name })) };
  return JSON.stringify({ data: { repository: Object.fromEntries(numbers.map(number => [`i${number}`, { number, url: `https://github.com/example/repo/issues/${number}`, state, milestone: null, labels: data }])) } });
};

test("each drift family is detectable and clean evidence stays clean", () => {
  const input: RoadmapDriftInput = { now: 10_000, closeLagMs: 1000, mirrorEnabled: true, exportMatches: false,
    milestones: [{ id: 1, state: "done", openItems: true, mergedCode: true, mirrorDiff: true,
      specs: [{ id: "sample", state: "stale" }], tasks: [
        { id: 1, state: "in_progress", issue: "example/repo#1", issueState: "closed", feature: true, specIssue: true, mergedAt: null, unchangedSpecs: [] },
        { id: 2, state: "approved", issue: "example/repo#2", issueState: "open", issueTracking: false, feature: true, specIssue: true, mergedAt: 1000, unchangedSpecs: ["sample"] },
        { id: 3, state: "in_progress", issue: null, issueState: "open", feature: true, specIssue: false, mergedAt: null, unchangedSpecs: [] },
      ] }] };
  expect([...new Set(checkRoadmap(input).findings.map(row => row.rule))].sort()).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  expect(checkRoadmap(input).findings.filter(row => row.rule === 6).map(row => row.cause)).toEqual(["feature task has no spec issue", "task has no issue"]);
  const clean: RoadmapDriftInput = { now: 10_000, closeLagMs: 1000, mirrorEnabled: true, exportMatches: true,
    milestones: [{ id: 1, state: "active", openItems: true, mergedCode: true, mirrorDiff: false,
      specs: [{ id: "sample", state: "fresh" }], tasks: [{ id: 1, state: "approved", issue: "example/repo#1", issueState: "closed", feature: true, specIssue: true, mergedAt: 1000, unchangedSpecs: [] }] }] };
  expect(checkRoadmap(clean)).toEqual({ findings: [], unknown: [] });
});

test("unavailable evidence is unknown and merge close lag suppresses early findings", () => {
  const input: RoadmapDriftInput = { now: 10_000, closeLagMs: 1000, mirrorEnabled: true, exportMatches: undefined,
    milestones: [{ id: 1, state: "active", openItems: undefined, mergedCode: undefined, mirrorDiff: undefined, specs: [], tasks: [
      { id: 1, state: "approved", issue: "example/repo#1", issueState: "open", feature: true, specIssue: true, mergedAt: 9500, unchangedSpecs: [] },
      { id: 2, state: "in_progress", issue: undefined, issueState: "unknown", feature: true, specIssue: undefined, mergedAt: undefined, unchangedSpecs: undefined },
    ] }] };
  expect(checkRoadmap(input)).toEqual({ findings: [], unknown: [1, 2, 3, 4, 5, 6, 7, 8] });
});

test("a task known to have no issue does not need issue state evidence", () => {
  const input: RoadmapDriftInput = { now: 10_000, closeLagMs: 1000, mirrorEnabled: false, exportMatches: true,
    milestones: [{ id: 1, state: "active", openItems: true, mergedCode: false, mirrorDiff: undefined, specs: [], tasks: [
      { id: 1, state: "in_progress", issue: null, issueState: "unknown", feature: false, specIssue: false, mergedAt: null, unchangedSpecs: [] },
    ] }] };
  const result = checkRoadmap(input);
  expect(result.unknown).toEqual([]);
  expect(result.findings.map(row => row.rule)).toEqual([6]);
});

test("drift output is bounded and reports truncation instead of claiming completeness", () => {
  const rows = Array.from({ length: 101 }, (_, index) => ({ id: index + 1, state: "in_progress", issue: null, issueState: "unknown" as const, feature: false, specIssue: false, mergedAt: null, unchangedSpecs: [] }));
  const result = checkRoadmap({ now: 10_000, closeLagMs: 1000, mirrorEnabled: false, exportMatches: true, milestones: [{ id: 1, state: "active", tasks: rows, openItems: true, mergedCode: false, specs: [], mirrorDiff: undefined }] });
  expect(result.findings).toHaveLength(100); expect(result.truncated).toBe(true);
});

test("Tasks check uses screened board evidence and the generated JSON without exposing private tasks", async () => {
  const { Board } = await import("../src/hub/board.ts");
  const { Bus } = await import("../src/hub/bus.ts");
  const { Tasks } = await import("../src/hub/tasks.ts");
  const { roadmapExport } = await import("../src/hub/roadmap-export.ts");
  const { loadRouting } = await import("../src/hub/routing.ts");
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os"); const { join } = await import("node:path");
  const root = mkdtempSync(join(tmpdir(), "roadmap-check-")), board = new Board(join(root, "hub.db")), bus = new Bus({ batchMs: 0 });
  const tasks = new Tasks({ cwd: root, board, bus, project: "project", repository: "example/repo", routing: () => loadRouting(root), notify: () => {} });
  try {
    const milestone = board.newMilestone({ title: "Public", outcome: "Outcome", state: "active" }, "user");
    const feature = board.propose("user", { title: "feat: public feature", class: "implement" });
    const hidden = board.propose("user", { title: "PRIVATE_CANARY", class: "implement", signals: ["pii"] });
    board.linkMilestone(milestone.id, "task", String(feature.id), "user", milestone.revision);
    board.linkMilestone(milestone.id, "task", String(hidden.id), "user", board.milestone(milestone.id)!.revision);
    mkdirSync(join(root, "docs")); const rendered = roadmapExport(tasks.milestoneList("user"));
    writeFileSync(join(root, "docs/roadmap.json"), rendered.json); writeFileSync(join(root, "docs/roadmap.md"), rendered.markdown);
    const result = await tasks.roadmapCheck("user");
    expect(result.findings.filter(row => row.rule === 6).map(row => row.cause)).toEqual(["feature task has no spec issue", "task has no issue"]);
    expect(JSON.stringify(result)).not.toContain("PRIVATE_CANARY");
    expect(JSON.stringify(result)).not.toContain(`task:${hidden.id}`);
    expect(result.findings.some(row => row.rule === 8)).toBe(false);
    writeFileSync(join(root, "docs/roadmap.md"), "stale\n");
    expect((await tasks.roadmapCheck("user")).findings.some(row => row.rule === 8)).toBe(true);
    writeFileSync(join(root, "docs/roadmap.md"), rendered.markdown); writeFileSync(join(root, "docs/roadmap.json"), "{}\n");
    expect((await tasks.roadmapCheck("user")).findings.some(row => row.rule === 8)).toBe(true);
  } finally { bus.closeJournal(); board.close(); rmSync(root, { recursive: true, force: true }); }
});

test("an old merged task with an open issue yields one ids-only notice across repeated checks", async () => {
  const { Board } = await import("../src/hub/board.ts"); const { Bus } = await import("../src/hub/bus.ts"); const { Tasks } = await import("../src/hub/tasks.ts");
  const { loadRouting } = await import("../src/hub/routing.ts"); const { mkdtempSync, rmSync } = await import("node:fs"); const { tmpdir } = await import("node:os"); const { join } = await import("node:path");
  const root = mkdtempSync(join(tmpdir(), "roadmap-notice-")), board = new Board(join(root, "hub.db")), bus = new Bus({ batchMs: 0 }), head = "a".repeat(40);
  const gh = async (args: string[]) => ({ code: 0, stdout: aliasIssues(args) });
  const tasks = new Tasks({ cwd: root, board, bus, project: "project", repository: "example/repo", routing: () => loadRouting(root), roadmapGh: gh, notify: () => {} });
  try {
    const milestone = board.newMilestone({ title: "Public", outcome: "Outcome", state: "active" }, "user");
    const task = board.propose("user", { title: "feat: public task", class: "implement" });
    board.update(task.id, "user", "accepted", { state: "in_progress", owner: "codex", refs: { commit: head }, sdlc: { stage: "build", repo: "example/repo", issue: 7, pr: 8 } });
    board.update(task.id, "codex", "done", { state: "in_review", sdlc: { stage: "review", repo: "example/repo", issue: 7, pr: 8, mergeReadback: { repo: "example/repo", pr: 8, head, at: Date.now(), state: "merged", cost: { mergedAt: Date.now() - 2 * 24 * 60 * 60_000, ciRuns: 1, ciReruns: 0, reviews: 0 } } } });
    board.update(task.id, "user", "approved", { state: "approved" });
    board.linkMilestone(milestone.id, "task", String(task.id), "user", milestone.revision);
    const notices: unknown[] = [], send = (id: number, m: number | null, rule: number) => { if (rule !== 2) return false; notices.push({ id, m, rule }); return true; };
    expect(await tasks.roadmapNotify([task.id], send)).toBe(1);
    expect(await tasks.roadmapNotify([task.id], send)).toBe(0);
    expect(notices).toEqual([{ id: task.id, m: milestone.id, rule: 2 }]);
  } finally { bus.closeJournal(); board.close(); rmSync(root, { recursive: true, force: true }); }
});

test("an unrelated task write during an issue read does not invalidate roadmap evidence", async () => {
  const { Board } = await import("../src/hub/board.ts"); const { Bus } = await import("../src/hub/bus.ts"); const { Tasks } = await import("../src/hub/tasks.ts");
  const { loadRouting } = await import("../src/hub/routing.ts"); const { mkdtempSync, rmSync } = await import("node:fs"); const { tmpdir } = await import("node:os"); const { join } = await import("node:path");
  const root = mkdtempSync(join(tmpdir(), "roadmap-fence-")), board = new Board(join(root, "hub.db")), bus = new Bus({ batchMs: 0 });
  const unrelated = board.propose("user", { title: "Unrelated", class: "implement" });
  const gh = async (args: string[]) => { board.update(unrelated.id, "user", "accepted", { state: "in_progress", owner: "codex" }); return { code: 0, stdout: aliasIssues(args) }; };
  const tasks = new Tasks({ cwd: root, board, bus, project: "project", repository: "example/repo", routing: () => loadRouting(root), roadmapGh: gh, notify: () => {} });
  try {
    const milestone = board.newMilestone({ title: "Public", outcome: "Outcome", state: "active" }, "user");
    const task = board.propose("user", { title: "Member", class: "implement" });
    board.update(task.id, "user", "accepted", { state: "in_progress", owner: "codex", sdlc: { stage: "build", repo: "example/repo", issue: 7 } });
    board.linkMilestone(milestone.id, "task", String(task.id), "user", milestone.revision);
    const result = await tasks.roadmapCheck("user");
    expect(board.get(unrelated.id)?.state).toBe("in_progress");
    expect(result.findings.some(row => row.rule === 1)).toBe(false);
  } finally { bus.closeJournal(); board.close(); rmSync(root, { recursive: true, force: true }); }
});

test("roadmap rule 5 excludes a recorded spec acknowledgement at the merged head", async () => {
  const { Board } = await import("../src/hub/board.ts");
  const { Bus } = await import("../src/hub/bus.ts");
  const { Tasks } = await import("../src/hub/tasks.ts");
  const { loadRouting } = await import("../src/hub/routing.ts");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { createHash } = await import("node:crypto");
  const root = mkdtempSync(join(tmpdir(), "roadmap-spec-ack-"));
  const board = new Board(join(root, "hub.db")), bus = new Bus({ batchMs: 0 });
  const tasks = new Tasks({ cwd: root, board, bus, project: "fixture", routing: () => loadRouting(root), notify: () => {} });
  try {
    const milestone = board.newMilestone({ title: "Public", outcome: "Outcome" }, "user");
    const head = "a".repeat(40), at = Date.now();
    const binding = createHash("sha256").update(JSON.stringify(["", "", head])).digest("hex");
    const spec = { id: "sample", path: "docs/design/sample.md", title: "Sample" };
    const addMerged = (reason?: string, mergedAt = at) => {
      const task = board.propose("user", { title: "fixture task", class: "implement" });
      board.update(task.id, "codex", "accepted", { state: "in_progress", owner: "codex", refs: { commit: head } });
      board.update(task.id, "codex", "done", { state: "approved", sdlc: { stage: "review",
        mergeReadback: { repo: "example/repo", pr: task.id, head, at, state: "merged",
          cost: { mergedAt, ciRuns: 1, ciReruns: 0, reviews: 0 } } } }, "fixture complete", {
        specRefBinding: binding, specReport: { head, complete: true, errors: 0, changed: [],
          unchanged: [{ ...spec, ...(reason === undefined ? {} : { reason }) }] },
      });
      board.linkMilestone(milestone.id, "task", String(task.id), "user", board.milestone(milestone.id)!.revision);
      return task.id;
    };
    const reason = "The public contract is unchanged.";
    const acknowledged = addMerged(reason);
    const unacknowledged = addMerged();
    const old = addMerged(undefined, Date.UTC(2020, 0, 1));
    const result = await tasks.roadmapCheck("user");
    expect(result.findings.filter(row => row.rule === 5).map(row => row.items)).toEqual([[ `task:${unacknowledged}`, "spec:sample" ], [ `task:${old}`, "spec:sample" ]]);
    // #2118: the cutoff is project config, read from a fixture here (never this repository's .agenthub/, which an installed hub would refuse).
    const { roadmapConfig } = await import("../src/hub/roadmap.ts");
    const bounded = new Tasks({ cwd: root, board, bus, project: "fixture", routing: () => loadRouting(root), notify: () => {}, roadmapConfig: () => roadmapConfig({ spec_ack_since: "2025-01-01" }) });
    expect((await bounded.roadmapCheck("user")).findings.filter(row => row.rule === 5).map(row => row.items)).toEqual([[ `task:${unacknowledged}`, "spec:sample" ]]);
    expect(board.get(acknowledged)?.history.findLast(row => row.event === "done")?.specReport?.unchanged).toEqual([{ ...spec, reason }]);
  } finally { bus.closeJournal(); board.close(); rmSync(root, { recursive: true, force: true }); }
});

test("#1741 a roadmap check runs one spec check and builds its views once however many issues it reads", async () => {
  const { Board } = await import("../src/hub/board.ts"); const { Bus } = await import("../src/hub/bus.ts"); const { Tasks } = await import("../src/hub/tasks.ts");
  const { loadRouting } = await import("../src/hub/routing.ts"); const { mkdtempSync, rmSync } = await import("node:fs"); const { tmpdir } = await import("node:os"); const { join } = await import("node:path");
  const root = mkdtempSync(join(tmpdir(), "roadmap-specs-")), board = new Board(join(root, "hub.db")), bus = new Bus({ batchMs: 0 });
  let checks = 0, reads = 0;
  const gh = async (args: string[]) => { reads++; return { code: 0, stdout: aliasIssues(args) }; };
  const tasks = new Tasks({ cwd: root, board, bus, project: "project", repository: "example/repo", routing: () => loadRouting(root), roadmapGh: gh, notify: () => {},
    specsRead: () => { checks++; throw new Error("unavailable"); } }); // a thrown check is kept as unavailable, not retried
  try {
    const milestone = board.newMilestone({ title: "Public", outcome: "Outcome", state: "active" }, "user");
    for (const issue of [7, 8, 9]) {
      const task = board.propose("user", { title: `Member ${issue}`, class: "implement" });
      board.update(task.id, "user", "accepted", { state: "in_progress", owner: "codex", sdlc: { stage: "build", repo: "example/repo", issue } });
      board.linkMilestone(milestone.id, "task", String(task.id), "user", board.milestone(milestone.id)!.revision);
    }
    let lists = 0; const list = board.list.bind(board); board.list = ((...args: Parameters<typeof board.list>) => { lists++; return list(...args); }) as typeof board.list;
    await tasks.roadmapCheck("user");
    expect(reads).toBe(1); // three issues of one repository are one batched read
    expect(checks).toBe(1);
    expect(lists).toBe(1); // #1741: the views are built once while no task, milestone, link or release row changes
    await tasks.roadmapCheck("user");
    expect(checks).toBe(2); // a person's check is not served from an earlier one
  } finally { bus.closeJournal(); board.close(); rmSync(root, { recursive: true, force: true }); }
});

test("#1741 a roadmap notice pass builds its membership recheck once for all findings", async () => {
  const { Board } = await import("../src/hub/board.ts"); const { Bus } = await import("../src/hub/bus.ts"); const { Tasks } = await import("../src/hub/tasks.ts");
  const { loadRouting } = await import("../src/hub/routing.ts"); const { mkdtempSync, rmSync } = await import("node:fs"); const { tmpdir } = await import("node:os"); const { join } = await import("node:path");
  const root = mkdtempSync(join(tmpdir(), "roadmap-notify-")), board = new Board(join(root, "hub.db")), bus = new Bus({ batchMs: 0 });
  const tasks = new Tasks({ cwd: root, board, bus, project: "project", repository: "example/repo", routing: () => loadRouting(root), notify: () => {} });
  try {
    const milestone = board.newMilestone({ title: "Public", outcome: "Outcome", state: "active" }, "user");
    const ids: number[] = [];
    for (let i = 0; i < 4; i++) {
      const task = board.propose("user", { title: `feat: member ${i}`, class: "implement" }); ids.push(task.id);
      board.linkMilestone(milestone.id, "task", String(task.id), "user", board.milestone(milestone.id)!.revision);
    }
    let lists = 0; const list = board.list.bind(board); board.list = ((...args: Parameters<typeof board.list>) => { lists++; return list(...args); }) as typeof board.list;
    const sent = await tasks.roadmapNotify(ids, () => true);
    expect(sent).toBeGreaterThanOrEqual(4);
    expect(lists).toBe(3); // the pass's views, the check's views and one recheck; before, one recheck per finding
  } finally { bus.closeJournal(); board.close(); rmSync(root, { recursive: true, force: true }); }
});

/** #2118 acceptance 1: a deliberately open issue is skipped, and label data that could not be read keeps rule 2 unknown. */
test("rule 2 skips an issue labelled tracking, and unreadable labels are unknown rather than untracked", () => {
  const task = (id: number, issueTracking: boolean | undefined) => ({ id, state: "approved", issue: `example/repo#${id}`, issueState: "open" as const, issueTracking, feature: true, specIssue: true, mergedAt: 1000, unchangedSpecs: [] });
  const input: RoadmapDriftInput = { now: 10_000, closeLagMs: 1000, mirrorEnabled: false, exportMatches: true,
    milestones: [{ id: 1, state: "active", openItems: true, mergedCode: true, mirrorDiff: false, specs: [], tasks: [task(1, true), task(2, false), task(3, undefined)] }] };
  const result = checkRoadmap(input);
  expect(result.findings.filter(row => row.rule === 2).map(row => row.items[0])).toEqual(["task:2"]);
  expect(result.unknown).toEqual([2]);
  // Rules 1, 3 and 6 are untouched by the label: a tracking issue that closed still yields its own finding.
  const reopened: RoadmapDriftInput = { ...input, milestones: [{ ...input.milestones[0]!, tasks: [{ ...task(4, true), state: "in_progress", issueState: "closed" }] }] };
  expect(checkRoadmap(reopened).findings.map(row => row.rule)).toEqual([1]);
});

/** #2118 acceptance 2: the cutoff bounds rule 5 to merges at or after it; older merges keep their reports and are only not reported. */
test("roadmap.spec_ack_since bounds rule 5 to merges at or after the cutoff", () => {
  const task = (id: number, mergedAt: number) => ({ id, state: "approved", issue: null, issueState: "unknown" as const, issueTracking: false, feature: true, specIssue: true, mergedAt, unchangedSpecs: ["sample"] });
  const input: RoadmapDriftInput = { now: 10_000, closeLagMs: 1000, mirrorEnabled: false, exportMatches: true, specAckSince: 2000,
    milestones: [{ id: 1, state: "active", openItems: true, mergedCode: true, mirrorDiff: false, specs: [], tasks: [task(1, 1000), task(2, 2000), task(3, 3000)] }] };
  const rule5 = (rows: ReturnType<typeof checkRoadmap>) => rows.findings.filter(row => row.rule === 5).map(row => row.items[0]);
  expect(rule5(checkRoadmap(input))).toEqual(["task:2", "task:3"]);
  // Without the setting every merged task is still reported, and a report whose evidence is unusable stays unknown.
  expect(rule5(checkRoadmap({ ...input, specAckSince: undefined }))).toEqual(["task:1", "task:2", "task:3"]);
  const missing: RoadmapDriftInput = { ...input, milestones: [{ ...input.milestones[0]!, tasks: [{ ...task(9, 1000), unchangedSpecs: undefined }] }] };
  // A merge before the cutoff is outside rule 5 altogether: unusable evidence there is neither reported nor unknown.
  expect(checkRoadmap(missing).unknown).not.toContain(5);
  expect(checkRoadmap({ ...missing, specAckSince: undefined }).unknown).toContain(5);
  const recent: RoadmapDriftInput = { ...missing, milestones: [{ ...input.milestones[0]!, tasks: [{ ...task(9, 3000), unchangedSpecs: undefined }] }] };
  expect(checkRoadmap(recent).unknown).toContain(5);
});
