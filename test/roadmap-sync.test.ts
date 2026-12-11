import { expect, test } from "bun:test";
import { classifyAction } from "../src/hub/action-class.ts";
import { planRoadmapMirror, recoverMirrorBinding, readMirrorSnapshot } from "../src/hub/roadmap-sync.ts";
import { roadmapConfig, specAckSinceEpoch } from "../src/hub/roadmap.ts";

test("mirror config is disabled by default and refuses unknown fields or authority values", () => {
  expect(roadmapConfig(undefined)).toEqual({ github_mirror: false, github_write: "off" });
  expect(roadmapConfig({ github_mirror: true, github_write: "conductor" })).toEqual({ github_mirror: true, github_write: "conductor" });
  for (const bad of [{ github_write: "planner" }, { github_mirror: "true" }, { unknown: true }]) expect(() => roadmapConfig(bad)).toThrow();
});

/** #2118: the rule 5 cutoff is a validated ISO-8601 UTC date; an offset, an impossible date or a non-string is a config error. */
test("roadmap.spec_ack_since takes an ISO-8601 UTC date and refuses anything else", () => {
  expect(roadmapConfig({ spec_ack_since: "2026-01-01" })).toEqual({ github_mirror: false, github_write: "off", spec_ack_since: "2026-01-01" });
  expect(roadmapConfig({ github_mirror: true, spec_ack_since: "2026-01-01T00:00:00Z" })).toEqual({ github_mirror: true, github_write: "off", spec_ack_since: "2026-01-01T00:00:00Z" });
  // A leap day is accepted only in a leap year, and an out-of-range day or hour is refused rather than rolled forward by Date.parse.
  expect(roadmapConfig({ spec_ack_since: "2024-02-29" }).spec_ack_since).toBe("2024-02-29");
  // The fraction is the digits the person wrote: .050 is 50 ms, not 500.
  expect(specAckSinceEpoch("2026-01-01T00:00:00.050Z")).toBe(Date.UTC(2026, 0, 1, 0, 0, 0, 50));
  expect(specAckSinceEpoch("2026-01-01T00:00:00.500Z")).toBe(Date.UTC(2026, 0, 1, 0, 0, 0, 500));
  expect(specAckSinceEpoch("2026-01-01T00:00:00.050Z")).not.toBe(specAckSinceEpoch("2026-01-01T00:00:00.500Z"));
  expect(specAckSinceEpoch("2026-02-30")).toBeUndefined();
  for (const bad of ["2026-13-01", "2026-01-32", "2026-02-29", "2026-02-30", "2026-04-31", "2026-01-01T24:00:00Z", "2026-01-01T00:00:00+09:00", "yesterday", "", 20260101])
    expect(() => roadmapConfig({ spec_ack_since: bad })).toThrow(/roadmap\.spec_ack_since must be an ISO-8601 UTC date/);
});

test("recovery binds only an unambiguous marker, never a matching title", () => {
  const marker = "<!-- ahub-roadmap:project:4 -->";
  const row = { number: 8, title: "Outcome", description: null };
  expect(recoverMirrorBinding(marker, "Outcome", [])).toEqual({ kind: "create", titleConflicts: [] });
  expect(recoverMirrorBinding(marker, "Outcome", [row])).toEqual({ kind: "create", titleConflicts: [8] });
  expect(recoverMirrorBinding(marker, "Outcome", [{ ...row, description: marker }])).toEqual({ kind: "bind", number: 8, titleConflicts: [] });
  expect(recoverMirrorBinding(marker, "Outcome", [{ ...row, description: marker }, { ...row, number: 2, description: marker }])).toEqual({ kind: "ambiguous", numbers: [2, 8], titleConflicts: [] });
  expect(() => recoverMirrorBinding("", "Outcome", [row])).toThrow("invalid roadmap marker");
});

test("new milestone preview contains creation only, with a separately bound membership preview", () => {
  const desired = { title: "Outcome", state: "open" as const, issues: [4], marker: "<!-- ahub-roadmap:project:4 -->" };
  const create = planRoadmapMirror("example/repo", desired, null, []);
  expect(create.calls).toEqual([["api", "repos/example/repo/milestones", "--hostname", "github.com", "--method", "POST", "-f", "title=Outcome", "-f", "state=open", "-f", "description=<!-- ahub-roadmap:project:4 -->"]]);
  const next = planRoadmapMirror("example/repo", desired, { number: 7, title: "Outcome", state: "open" }, [{ number: 4, milestone: null }]);
  expect(next.calls).toEqual([["api", "repos/example/repo/issues/4", "--hostname", "github.com", "--method", "PATCH", "-F", "milestone=7"]]);
  expect(next.fingerprint).not.toBe(create.fingerprint);
  expect(planRoadmapMirror("example/repo", desired, { number: 7, title: "Outcome", state: "open" }, [{ number: 4, milestone: 7 }]).calls).toEqual([]);
});

test("incomplete or duplicate remote membership cannot become a write plan", () => {
  const desired = { title: "Outcome", state: "open" as const, issues: [4], marker: "<!-- ahub-roadmap:project:4 -->" };
  const remote = { number: 7, title: "Outcome", state: "open" as const };
  expect(() => planRoadmapMirror("example/repo", desired, remote, [])).toThrow("incomplete");
  expect(() => planRoadmapMirror("example/repo", desired, remote, [{ number: 4, milestone: null }, { number: 4, milestone: null }])).toThrow("duplicate");
});

test("scoped mirror reads member issues per milestone and desired issues by graphql, never unfiltered all-state issues", async () => {
  const calls: string[][] = [];
  const run = async (args: string[]) => {
    calls.push(args);
    if (args[1] === "graphql") {
      const query = args.find(a => a.startsWith("query="))!;
      const nodes = [...query.matchAll(/i(\d+):issue/g)].map(m => Number(m[1]));
      const repository = Object.fromEntries(nodes.map(n => [`i${n}`, n === 6 ? null : { number: n, url: `https://github.com/example/repo/issues/${n}`, state: "OPEN", milestone: null }]));
      // As gh does: a null node exits 1 with the data and a NOT_FOUND error.
      return nodes.includes(6) ? { code: 1, stdout: JSON.stringify({ data: { repository }, errors: [{ type: "NOT_FOUND", path: ["repository", "i6"] }] }) } : { code: 0, stdout: JSON.stringify({ data: { repository } }) };
    }
    return { code: 0, stdout: JSON.stringify(args[1]?.includes("/milestones?")
      ? [{ number: 7, title: "Outcome", state: "closed", description: "<!-- ahub-roadmap:project:4 -->", html_url: "https://github.com/example/repo/milestone/7" }]
      : [{ number: 4, milestone: { number: 7 }, html_url: "https://github.com/example/repo/issues/4", pull_request: false }, { number: 5, milestone: null, pull_request: true }]) };
  };
  const scope = { boundNumbers: [], markers: [{ marker: "<!-- ahub-roadmap:project:4 -->", title: "Outcome" }], desiredIssues: [4, 8, 6] };
  const snapshot = await readMirrorSnapshot("example/repo", scope, run);
  expect(snapshot.milestones).toMatchObject([{ number: 7, state: "closed" }]);
  expect(snapshot.issues).toEqual([{ number: 4, milestone: 7 }, { number: 8, milestone: null }]);   // 6 resolved to null: omitted
  expect(calls.some(args => /issues\?(?!milestone=)/.test(args[1] ?? "") && args[1]?.includes("issues?state="))).toBe(false);
  expect(calls.some(args => args[1] === "repos/example/repo/issues?milestone=7&state=all&per_page=100&page=1")).toBe(true);
  for (const args of calls.filter(a => a[1] === "graphql")) expect(classifyAction("bash", { command: `gh ${args.map(a => `'${a.replaceAll("'", "'\\''")}'`).join(" ")}` }, "/work/project")).toEqual([]);
  const dup = { boundNumbers: [], markers: [], desiredIssues: [] };
  await expect(readMirrorSnapshot("example/repo", dup, async () => ({ code: 0, stdout: JSON.stringify(Array.from({ length: 100 }, (_, i) => ({ number: i + 1 }))) }))).rejects.toThrow("duplicated");
  await expect(readMirrorSnapshot("example/repo", dup, async () => ({ code: 1, stdout: "" }))).rejects.toThrow("unavailable");
  await expect(readMirrorSnapshot("example/repo", { ...scope, desiredIssues: [4, 8] }, async a => a[1] === "graphql" ? { code: 1, stdout: "" } : run(a))).rejects.toThrow("unavailable");
  await expect(readMirrorSnapshot("example/repo", { ...scope, desiredIssues: [8] }, async a => a[1] === "graphql" ? { code: 0, stdout: JSON.stringify({ data: { repository: { i8: { number: 8, url: "https://github.com/example/repo/issues/9", state: "OPEN", milestone: null } } } }) } : run(a))).rejects.toThrow("unavailable");
  const full = (args: string[]) => args[1]?.includes("/milestones?") ? run(args) : Promise.resolve({ code: 0, stdout: JSON.stringify(Array.from({ length: 100 }, (_, i) => ({ number: i + 1 + 100 * (Number(/&page=(\d+)/.exec(args[1]!)![1]) - 1), milestone: { number: 7 }, html_url: `https://github.com/example/repo/issues/${i + 1 + 100 * (Number(/&page=(\d+)/.exec(args[1]!)![1]) - 1)}`, pull_request: false }))) });
  await expect(readMirrorSnapshot("example/repo", scope, full)).rejects.toThrow("incomplete");
  expect(() => planRoadmapMirror("example/repo", { title: "Outcome", state: "closed", issues: [6], marker: "<!-- ahub-roadmap:project:4 -->" }, { number: 7, title: "Outcome", state: "closed" }, snapshot.issues)).toThrow("incomplete");
});

test("scoped mirror succeeds on a repository with more than 2,000 closed rows without an unfiltered issues read", async () => {
  const calls: string[][] = [];
  const members = Array.from({ length: 30 }, (_, i) => i + 1);
  const run = async (args: string[]) => {
    calls.push(args);
    if (args[1] === "graphql") {
      const nodes = [...args.find(a => a.startsWith("query="))!.matchAll(/i(\d+):issue/g)].map(m => Number(m[1]));
      return { code: 0, stdout: JSON.stringify({ data: { repository: Object.fromEntries(nodes.map(n => [`i${n}`, { number: n, url: `https://github.com/example/repo/issues/${n}`, state: "CLOSED", milestone: null }])) } }) };
    }
    if (args[1]?.includes("/milestones?")) return { code: 0, stdout: JSON.stringify([{ number: 7, title: "Outcome", state: "open", description: "", html_url: "https://github.com/example/repo/milestone/7" }]) };
    if (args[1]!.startsWith("repos/example/repo/issues?milestone=7&")) return { code: 0, stdout: JSON.stringify(members.map(n => ({ number: n, milestone: { number: 7 }, html_url: `https://github.com/example/repo/issues/${n}`, pull_request: false }))) };
    throw new Error(`unfiltered read ${args[1]} (2,500 rows would exceed the old ceiling)`);
  };
  const desired = [...members, ...Array.from({ length: 120 }, (_, i) => 1000 + i)];
  const snapshot = await readMirrorSnapshot("example/repo", { boundNumbers: [7], markers: [], desiredIssues: desired }, run);
  expect(snapshot.issues).toHaveLength(150);
  expect(calls.filter(a => a[1] === "graphql")).toHaveLength(3);   // 120 non-members, chunks of 50
  expect(calls.some(a => /issues\?state=/.test(a[1] ?? ""))).toBe(false);
  await expect(readMirrorSnapshot("example/repo", { boundNumbers: [], markers: [], desiredIssues: Array.from({ length: 1001 }, (_, i) => i + 1) }, run)).rejects.toThrow("exceeds 1,000 desired issues; narrow the roadmap");
});

test("mirror binding reuses import marks, is idempotent and refuses either identity collision", async () => {
  const { Board } = await import("../src/hub/board.ts");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "roadmap-binding-")), board = new Board(join(dir, "hub.db"));
  try {
    const a = board.newMilestone({ title: "A", outcome: "One" }, "user");
    const b = board.newMilestone({ title: "B", outcome: "Two" }, "user");
    board.bindMirrorMilestone("Example/Repo", a.id, 7);
    board.bindMirrorMilestone("example/repo", a.id, 7);
    expect(board.mirrorMilestone("example/repo", a.id)).toBe(7);
    expect(board.importedMilestone("example/repo", 7)).toBe(a.id);
    expect(() => board.bindMirrorMilestone("example/repo", b.id, 7)).toThrow("conflicts");
    expect(() => board.bindMirrorMilestone("example/repo", a.id, 8)).toThrow("conflicts");
    const imported = board.importMilestone("example/repo", 9, { title: "C", outcome: "Three" }, "user");
    expect(board.mirrorMilestone("example/repo", imported.milestone.id)).toBe(9);
  } finally { board.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("Tasks previews fixed writes, requires confirmation and persists a two-phase mirror without real GitHub", async () => {
  const { Board } = await import("../src/hub/board.ts");
  const { Bus } = await import("../src/hub/bus.ts");
  const { Tasks } = await import("../src/hub/tasks.ts");
  const { loadRouting } = await import("../src/hub/routing.ts");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "roadmap-sync-")), board = new Board(join(dir, "hub.db")), bus = new Bus({ batchMs: 0 });
  const remote: any[] = [], issues = [{ number: 4, milestone: null as null | { number: number }, html_url: "https://github.com/example/repo/issues/4", pull_request: false }], writes: string[][] = [];
  let origin: string | undefined = "example/repo";
  const gh = async (args: string[]) => {
    if (args[1] === "graphql") {
      const numbers = [...(args.find(a => a.startsWith("query="))?.matchAll(/i(\d+):issue/g) ?? [])].map(m => Number(m[1]));
      return { code: 0, stdout: JSON.stringify({ data: { repository: Object.fromEntries(numbers.map(n => { const row = issues.find(i => i.number === n); return [`i${n}`, row ? { number: n, url: row.html_url, state: "OPEN", milestone: row.milestone } : null]; })) } }) };
    }
    if (args[1]?.includes("/milestones?")) return { code: 0, stdout: JSON.stringify(remote) };
    if (args[1]?.includes("/issues?")) return { code: 0, stdout: JSON.stringify(issues.filter(i => args[1]!.includes(`milestone=${i.milestone?.number}&`))) };
    writes.push(args);
    if (args[1] === "repos/example/repo/milestones") {
      const created = { number: 7, title: "Outcome", state: "open", description: args.find(s => s.startsWith("description="))!.slice(12), html_url: "https://github.com/example/repo/milestone/7" };
      remote.push(created); return { code: 0, stdout: JSON.stringify(created) };
    }
    if (args[1] === "repos/example/repo/issues/4") { issues[0]!.milestone = { number: 7 }; return { code: 0, stdout: "{}" }; }
    return { code: 1, stdout: "" };
  };
  const tasks = new Tasks({ cwd: dir, board, bus, project: "project", repository: "example/repo", routing: () => loadRouting(dir),
    roadmapGh: gh, roadmapOrigin: () => origin, roadmapConfig: () => ({ github_mirror: true, github_write: "off" }), notify: () => {} });
  try {
    const milestone = board.newMilestone({ title: "Outcome", outcome: "Deliver" }, "user");
    board.linkMilestone(milestone.id, "issue", "example/repo#4", "user", milestone.revision);
    const first = await tasks.roadmapSync("user");
    expect(first.calls).toHaveLength(1); expect(first.calls[0]).toContain(`description=<!-- ahub-roadmap:project:${milestone.id} -->`);
    origin = "other/repo"; await expect(tasks.roadmapSync("user", { apply: true, confirm: first.fingerprint })).rejects.toThrow("origin"); origin = "example/repo";
    await expect(tasks.roadmapSync("user", { apply: true })).rejects.toThrow("preview changed"); expect(writes).toHaveLength(0);
    await expect(tasks.roadmapSync("codex", { apply: true, confirm: first.fingerprint })).rejects.toThrow("require the person"); expect(writes).toHaveLength(0);
    await tasks.roadmapSync("user", { apply: true, confirm: first.fingerprint }); expect(board.mirrorMilestone("example/repo", milestone.id)).toBe(7);
    const second = await tasks.roadmapSync("user"); expect(second.calls).toHaveLength(1);
    await tasks.roadmapSync("user", { apply: true, confirm: second.fingerprint });
    expect((await tasks.roadmapSync("user")).calls).toEqual([]); expect(writes).toHaveLength(2);
    const other = board.newMilestone({ title: "Other", outcome: "Deliver" }, "user");
    board.bindMirrorMilestone("example/repo", other.id, 8);
    remote.push({ number: 8, title: "Other", state: "open", description: "", html_url: "https://github.com/example/repo/milestone/8" });
    const current = board.milestone(milestone.id)!;
    board.unlinkMilestone(milestone.id, "issue", "example/repo#4", "user", current.revision);
    board.linkMilestone(other.id, "issue", "example/repo#4", "user", other.revision);
    const moved = await tasks.roadmapSync("user");
    expect(moved.calls).toEqual([["api", "repos/example/repo/issues/4", "--hostname", "github.com", "--method", "PATCH", "-F", "milestone=8"]]);
    const privateTask = board.propose("user", { title: "PRIVATE_CANARY", class: "plan", signals: ["pii"] });
    board.linkMilestone(other.id, "task", String(privateTask.id), "user", board.milestone(other.id)!.revision);
    await expect(tasks.roadmapSync("user")).rejects.toThrow("withheld");
    expect(JSON.stringify(writes)).not.toContain("PRIVATE_CANARY");
  } finally { bus.closeJournal(); board.close(); rmSync(dir, { recursive: true, force: true }); }
});
