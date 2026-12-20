import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import { Tasks } from "../src/hub/tasks.ts";
import { loadRouting } from "../src/hub/routing.ts";
import { DAEMON_FEATURES } from "../src/hub/control-client.ts";
import { MILESTONE_HISTORY_LIMIT, milestoneHistory, type MilestoneHistoryEntry } from "../src/hub/roadmap.ts";
import { exactForm, instructedExecution, parseExactInstruction, type InstructedExecution } from "../src/hub/instructed-exact.ts";
import { intentForm, intentRefusal, literalInstructionIds } from "../src/hub/instructed-intent.ts";

// #1622 family 4 (hub task 1081): an instructed milestone verdict carries the same three provenance keys task history does.
const RECEIPT = "3004bef3-8884-4e54-bbf2-c5c760a52090";
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function rig() {
  const root = mkdtempSync(join(tmpdir(), "ahub-roadmap-instructed-")); roots.push(root);
  const board = new Board(join(root, "hub.db")), bus = new Bus({ batchMs: 0 });
  const tasks = new Tasks({ cwd: root, board, bus, project: "project", routing: () => loadRouting(root), notify: () => {} });
  return { root, board, tasks, file: join(root, "hub.db") };
}
const binding = (over: Partial<InstructedExecution> = {}): InstructedExecution => ({ peer: "claude", receipt: RECEIPT, active: true, current: () => {}, ...over });
const created = (board: Board, state: "active" | "proposed" = "active") => board.newMilestone({ title: "Goal", outcome: "Outcome", state }, "user", 1000);

test("the history parser accepts exactly the three task-history keys together, on a verdict, a creation or a link, and nothing wider", () => {
  const verdict = { at: 1, by: "user", event: "state" as const, fields: ["state"], instructed: true as const, instructedPeer: "claude", instructionReceipt: RECEIPT };
  const made = { at: 1, by: "user", event: "created" as const, instructed: true as const, instructedPeer: "claude", instructionReceipt: RECEIPT };
  const linked = { at: 1, by: "user", event: "linked" as const, kind: "issue" as const, instructed: true as const, instructedPeer: "claude", instructionReceipt: RECEIPT };
  for (const row of [verdict, made, linked]) expect(milestoneHistory([row])[0]).toEqual(row);
  const bad: Record<string, unknown>[] = [
    { ...verdict, event: "edited" }, { ...verdict, fields: ["title"] }, { ...verdict, fields: undefined }, { ...verdict, fields: ["state", "title"] }, { ...verdict, kind: "issue" },
    { ...made, event: "unlinked" }, { ...made, event: "ordered" }, { ...made, fields: ["title"] }, { ...made, kind: "issue" },
    { ...linked, kind: undefined }, { ...linked, fields: ["title"] }, { ...linked, event: "unlinked" },
    { ...verdict, instructed: false }, { ...verdict, instructed: "true" }, { ...verdict, instructedPeer: undefined }, { ...verdict, instructionReceipt: undefined },
    { ...verdict, instructedPeer: "Claude" }, { ...verdict, instructedPeer: "x".repeat(65) }, { ...verdict, instructionReceipt: "not-a-uuid" }, { ...verdict, extra: 1 },
  ];
  for (const row of bad) expect(() => milestoneHistory([row])).toThrow();
  const legacy = { at: 1, by: "user", event: "state" as const, fields: ["state"] };
  expect(milestoneHistory([legacy])[0]).toEqual(legacy); // an old-format row still parses
});

test("an instructed done or dropped verdict writes the provenance; ordinary and non-final writes never do", () => {
  const { board, tasks } = rig();
  const done = created(board), dropped = created(board), plain = created(board), planned = created(board, "proposed");
  instructedExecution.run(binding(), () => {
    tasks.milestoneState("user", done.id, "done"); tasks.milestoneState("user", dropped.id, "dropped"); tasks.milestoneState("user", planned.id, "planned");
  });
  tasks.milestoneState("user", plain.id, "done"); // the person's own terminal run
  const last = (id: number) => board.milestone(id)!.history.at(-1)!;
  expect(last(done.id)).toMatchObject({ by: "user", event: "state", fields: ["state"], instructed: true, instructedPeer: "claude", instructionReceipt: RECEIPT });
  expect(last(dropped.id)).toMatchObject({ instructed: true, instructedPeer: "claude", instructionReceipt: RECEIPT });
  expect(last(planned.id)).not.toHaveProperty("instructed"); // a non-final state stays person-only and unmarked
  expect(last(plain.id)).not.toHaveProperty("instructed");
  expect(JSON.stringify(board.milestone(done.id)!.history)).not.toMatch(/prompt|transcript|session/);
});

test("the board refuses provenance on any write that is not a done or dropped verdict or the import's own link", () => {
  const { board } = rig(), m = created(board);
  const forged = { at: 2000, by: "user", event: "state" as const, fields: ["state"], instructed: true as const, instructedPeer: "claude", instructionReceipt: RECEIPT };
  expect(() => board.updateMilestone(m.id, { state: "planned" }, m.revision, forged)).toThrow(/done or dropped/);
  expect(() => board.updateMilestone(m.id, { title: "T" }, m.revision, { ...forged, event: "edited" })).toThrow();
  // Only `linkMilestone` writes a `linked` entry, so the same shape through `updateMilestone` is a forgery, not a link.
  expect(() => board.updateMilestone(m.id, { title: "T" }, m.revision, { ...forged, event: "linked", kind: "issue", fields: undefined })).toThrow(/done or dropped/);
  expect(board.milestone(m.id)).toEqual(m);
  expect(board.updateMilestone(m.id, { state: "done" }, m.revision, forged).history.at(-1)).toMatchObject({ instructed: true });
});

test("the board refuses an instructed creation or link the import did not make, and the import's own writes carry it", () => {
  const { board } = rig();
  // #2254: only the GitHub import's own milestone and link may claim the instruction that admitted it.
  expect(() => instructedExecution.run(binding(), () => board.newMilestone({ title: "Imported", outcome: "Outcome" }, "user", 1000))).toThrow(/GitHub import/);
  expect(board.milestones()).toEqual([]);
  const m = created(board);
  expect(() => instructedExecution.run(binding(), () => board.linkMilestone(m.id, "issue", "entelecheia/agent-hub#2254", "user", m.revision, 2000))).toThrow(/GitHub import/);
  expect(board.milestone(m.id)).toEqual(m);
  expect(board.milestoneLinks()).toEqual([]);
  const made = instructedExecution.run(binding(), () => board.newMilestone({ title: "Imported", outcome: "Outcome" }, "user", 1000, true));
  expect(made.history).toEqual([{ at: 1000, by: "user", event: "created", instructed: true, instructedPeer: "claude", instructionReceipt: RECEIPT }]);
  const linked = instructedExecution.run(binding(), () => board.linkMilestone(made.id, "issue", "entelecheia/agent-hub#2254", "user", made.revision, 2000, true));
  expect(linked.history.at(-1)).toEqual({ at: 2000, by: "user", event: "linked", kind: "issue", instructed: true, instructedPeer: "claude", instructionReceipt: RECEIPT });
  const repeat = instructedExecution.run(binding(), () => board.linkMilestone(made.id, "issue", "entelecheia/agent-hub#2254", "user", linked.revision, 3000, true));
  expect(repeat).toEqual(linked); // the existing link row is returned as is, so the history gains nothing
  const plain = board.linkMilestone(made.id, "spec", "docs/design/roadmap.md", "user", repeat.revision, 4000);
  expect(plain.history.at(-1)).toEqual({ at: 4000, by: "user", event: "linked", kind: "spec" });
  expect(created(board).history).toEqual([{ at: 1000, by: "user", event: "created" }]); // the person's own creation carries no instruction
});

test("a revoked or stale instruction leaves the milestone and its history unchanged", () => {
  const { board } = rig(), m = created(board);
  const before = board.milestone(m.id);
  expect(() => instructedExecution.run(binding({ current: () => { throw new Error("instruction authority revoked"); } }), () => { binding().current(); throw new Error("instruction authority revoked"); })).toThrow(/revoked/);
  expect(board.milestone(m.id)).toEqual(before);
  // A stale revision (another writer changed it first) refuses and writes nothing.
  board.updateMilestone(m.id, { title: "Moved" }, m.revision, { at: 3000, by: "user", event: "edited", fields: ["title"] });
  expect(() => board.updateMilestone(m.id, { state: "done" }, m.revision, { at: 3001, by: "user", event: "state", fields: ["state"], instructed: true, instructedPeer: "claude", instructionReceipt: RECEIPT })).toThrow(/revision changed/);
  expect(board.milestone(m.id)!.state).toBe("active");
  expect(board.milestone(m.id)!.history.some(entry => entry.instructed)).toBe(false);
});

test("the last of the 256 history slots stays available to an instructed settlement", () => {
  const { board, tasks } = rig(), m = created(board);
  let revision = 0;
  for (let n = 0; n < MILESTONE_HISTORY_LIMIT - 2; n++) revision = board.updateMilestone(m.id, { order: n % 2 }, revision, { at: 2000 + n, by: "user", event: "ordered" }).revision;
  expect(board.milestone(m.id)!.history).toHaveLength(MILESTONE_HISTORY_LIMIT - 1);
  expect(() => board.updateMilestone(m.id, { order: 5 }, revision, { at: 9000, by: "user", event: "ordered" })).toThrow(/reserves its last slot/);
  instructedExecution.run(binding(), () => tasks.milestoneState("user", m.id, "done"));
  const row = board.milestone(m.id)!;
  expect(row.state).toBe("done"); expect(row.history).toHaveLength(MILESTONE_HISTORY_LIMIT);
  expect(row.history.at(-1)).toMatchObject({ instructed: true, instructionReceipt: RECEIPT });
});

test("intent form admits only roadmap state done or dropped for one literal positive id", () => {
  expect(intentForm(["roadmap", "state", "12", "done"])).toEqual({ argv: ["roadmap", "state", "12", "done"], verdictIds: ["12"] });
  expect(intentForm(["roadmap", "state", "12", "dropped"])).toEqual({ argv: ["roadmap", "state", "12", "dropped"], verdictIds: ["12"] });
  for (const args of [["roadmap", "state", "12", "active"], ["roadmap", "state", "12", "planned"], ["roadmap", "state", "12", "proposed"], ["roadmap", "state", "0", "done"], ["roadmap", "state", "-1", "done"],
    ["roadmap", "state", "1.5", "done"], ["roadmap", "state", "012", "done"], ["roadmap", "state", "12"], ["roadmap", "state", "12", "done", "extra"], ["roadmap", "state", "12", "done", "--json"],
    ["roadmap", "state", "done", "12"], ["roadmap", "edit", "12"], ["roadmap", "state", "12", "done", "--as-user"], ["roadmap", "--json", "state", "12", "done"]]) expect(intentForm(args)).toBeUndefined();
  expect(intentRefusal(["roadmap", "state", "12", "active"])).toContain("done or dropped");
  // #2254: the applying import names no milestone, so intent refuses it and only the person's exact command carries it.
  expect(intentForm(["roadmap", "import-github", "--apply"])).toBeUndefined();
  expect(intentForm(["roadmap", "import-github", "--apply", "--repo", "example/repo"])).toBeUndefined();
  // #2254: the refusal names the exact form the person can type, so that hint is itself parseable and admitted, with no shell prefix to strip.
  expect(intentRefusal(["roadmap", "import-github", "--apply"])).toContain("type it as run roadmap import-github --apply");
  const hinted = parseExactInstruction("run roadmap import-github --apply");
  expect(hinted).toBeDefined();
  expect(exactForm(hinted!)).toEqual({ argv: ["roadmap", "import-github", "--apply"], importApply: true });
  // The literal-id rule the daemon applies to verdictIds.
  expect(literalInstructionIds("mark milestone 12 as done", ["12"])).toBe(true);
  expect(literalInstructionIds("mark milestone as done", ["12"])).toBe(false);
  expect(literalInstructionIds("mark milestone 123 as done", ["12"])).toBe(false);
  expect(literalInstructionIds("mark milestone v12 as done", ["12"])).toBe(false);
});

test("exact mode admits the same form with the person's typed operands executed once, and nothing wider", () => {
  expect(exactForm(["roadmap", "state", "12", "done"])).toEqual({ argv: ["roadmap", "state", "12", "done"] });
  expect(exactForm(["roadmap", "state", "12", "dropped"])).toEqual({ argv: ["roadmap", "state", "12", "dropped"] });
  for (const args of [["roadmap", "state", "12", "active"], ["roadmap", "state", "12"], ["roadmap", "state", "0", "done"], ["roadmap", "state", "12", "done", "x"], ["roadmap", "edit", "12"], ["roadmap", "state", "12", "done", "--as-user"], ["roadmap", "state", "12", "done", "--project", "/x"]]) expect(exactForm(args)).toBeUndefined();
  // #2254: the applying import is admitted with its literal repo and display flag; the listing form needs no instruction because it writes nothing.
  expect(exactForm(["roadmap", "import-github", "--apply"])).toEqual({ argv: ["roadmap", "import-github", "--apply"], importApply: true });
  expect(exactForm(["roadmap", "import-github", "--repo", "example/repo", "--apply", "--json"])).toEqual({ argv: ["roadmap", "import-github", "--repo", "example/repo", "--apply", "--json"], importApply: true });
  for (const args of [["roadmap", "import-github"], ["roadmap", "import-github", "--repo", "example/repo", "--json"], ["roadmap", "import-github", "--apply", "--repo", "example"],
    ["roadmap", "import-github", "--apply", "--repo"], ["roadmap", "import-github", "--apply", "--repo", "example/repo", "--repo", "example/repo"], ["roadmap", "import-github", "--apply", "--apply"],
    ["roadmap", "import-github", "--apply", "--verbose"], ["roadmap", "import-github", "--apply", "--as-user"], ["roadmap", "--json", "import-github", "--apply"]]) expect(exactForm(args)).toBeUndefined();
});

test("recovery floor: roadmap_instructed covers verdicts and roadmap_import_instructed the import shapes, each retained only while such an entry exists", () => {
  expect(DAEMON_FEATURES).toContain("roadmap_instructed");
  expect(DAEMON_FEATURES).toContain("roadmap_import_instructed");
  const { board, tasks, file } = rig(), a = created(board), b = created(board);
  expect(board.hasInstructedMilestoneHistory()).toBe(false); // none yet: a target without the feature is accepted
  expect(board.hasInstructedImportHistory()).toBe(false);
  tasks.milestoneState("user", a.id, "done"); // the person's own run
  expect(board.hasInstructedMilestoneHistory()).toBe(false);
  instructedExecution.run(binding(), () => tasks.milestoneState("user", b.id, "dropped"));
  expect(board.hasInstructedMilestoneHistory()).toBe(true); // retained: a target without the feature is refused
  expect(board.hasInstructedImportHistory()).toBe(false); // a verdict is not an import entry
  board.close();
  const reopened = new Board(file);
  try {
    expect(reopened.hasInstructedMilestoneHistory()).toBe(true);
    expect(reopened.hasInstructedImportHistory()).toBe(false);
    expect(reopened.milestone(a.id)!.history.at(-1)).not.toHaveProperty("instructed"); // the old-format row still parses
    expect(reopened.milestone(b.id)!.history.at(-1)).toMatchObject({ instructed: true });
    expect(reopened.roadmapIntegrity().milestones).toBe(2);
  } finally { reopened.close(); }
  const raw = new Database(file); // a daemon that predates the field throws on this row: that is why the floor exists
  try { expect(String((raw.query("SELECT history FROM milestones WHERE id=?").get(b.id) as { history: string }).history)).toContain("\"instructionReceipt\""); } finally { raw.close(); }
});

// #2254 AC1: the import's own writes carry the peer that actually executed the instruction, and its second run writes nothing at all.
function importGh(calls: string[][] = [], extraIssues: number[] = []) {
  return async (args: string[]) => {
    calls.push(args);
    if (args[0] === "repo") return { code: 0, stdout: JSON.stringify({ nameWithOwner: "example/repo" }) };
    const path = args[1] ?? "";
    const rows = path.includes("/milestones?")
      ? [{ number: 2, title: "Beta", description: "Ship the beta", due: null, url: "https://github.com/example/repo/milestone/2" }]
      : [10, ...extraIssues].map(number => ({ number, title: `Issue ${number} export`, url: `https://github.com/example/repo/issues/${number}`, pr: false, milestone: 2 }));
    return { code: 0, stdout: JSON.stringify(/[?&]page=1(?:&|$)/.test(path) ? rows : []) };
  };
}

test("an instructed import stamps created and linked with the executing peer, and a repeat import writes neither a row nor an entry", async () => {
  const { board, tasks } = rig();
  const first = await instructedExecution.run(binding(), () => tasks.roadmapImportGitHub("user", { repo: "example/repo", apply: true }, importGh()));
  expect(first).toMatchObject({ repo: "example/repo", apply: true, created: 1, linked: 1, withheld: 0 });
  // #2254: the created and linked rows raise the import floor only; a daemon advertising roadmap_instructed alone still throws on them.
  expect(board.hasInstructedImportHistory()).toBe(true);
  expect(board.hasInstructedMilestoneHistory()).toBe(false);
  const made = board.milestones()[0]!;
  expect(made.history).toHaveLength(2);
  expect(made.history[0]).toEqual({ at: expect.any(Number), by: "user", event: "created", instructed: true, instructedPeer: "claude", instructionReceipt: RECEIPT });
  const links = board.milestoneLinks();
  expect(links.map(link => [link.kind, link.ref])).toEqual([["issue", "example/repo#10"]]);
  expect(made.history.at(-1)).toEqual({ at: expect.any(Number), by: "user", event: "linked", kind: "issue", instructed: true, instructedPeer: "claude", instructionReceipt: RECEIPT });
  // The same instruction run again finds the mark and the link, so no milestone, link or history entry is added.
  const before = JSON.stringify([board.milestones(), board.milestoneLinks()]);
  const historyBefore = board.milestone(made.id)!.history.length;
  const second = await instructedExecution.run(binding(), () => tasks.roadmapImportGitHub("user", { repo: "example/repo", apply: true }, importGh()));
  expect(second).toMatchObject({ created: 0, linked: 0 });
  expect(JSON.stringify([board.milestones(), board.milestoneLinks()])).toBe(before);
  expect(board.milestone(made.id)!.history).toHaveLength(historyBefore);
}, 20_000);

test("an import outside a live instruction writes the plain history, and an inactive binding stamps nothing", async () => {
  const { board, tasks } = rig();
  const own = await tasks.roadmapImportGitHub("user", { repo: "example/repo", apply: true }, importGh());
  expect(own.created).toBe(1);
  expect(board.hasInstructedImportHistory()).toBe(false); // the person's own apply raises no floor
  const made = board.milestones()[0]!;
  const plain: MilestoneHistoryEntry[] = [{ at: expect.any(Number), by: "user", event: "created" }, { at: expect.any(Number), by: "user", event: "linked", kind: "issue" }];
  expect(made.history).toEqual(plain); // the person's own apply writes the plain history on both the creation and the link
  const other = rig();
  // A second instruction-closed fixture: the binding exists but is no longer active, so nothing widens.
  const inactive = await instructedExecution.run(binding({ active: false }), () => other.tasks.roadmapImportGitHub("user", { repo: "example/repo", apply: true }, importGh()));
  expect(inactive.created).toBe(1);
  expect(other.board.milestones()[0]!.history).toEqual(plain);
  expect(other.board.milestones()[0]!.history.some(entry => entry.instructed)).toBe(false);
}, 20_000);

test("an instructed import leaves a settled milestone settled: it adds no second link and no second settlement", async () => {
  const { board, tasks } = rig();
  await instructedExecution.run(binding(), () => tasks.roadmapImportGitHub("user", { repo: "example/repo", apply: true }, importGh()));
  const made = board.milestones()[0]!, settledRevision = made.revision;
  tasks.milestoneState("user", made.id, "done");
  const settled = board.milestone(made.id)!;
  expect(settled.history.at(-1)).toMatchObject({ event: "state", fields: ["state"] });
  // A later import finds the mark and plans the new issue, then stops at the settled state: no link, no entry.
  const again = await instructedExecution.run(binding(), () => tasks.roadmapImportGitHub("user", { repo: "example/repo", apply: true }, importGh([], [11])));
  expect(again.created).toBe(0);
  expect(again.milestones[0]!.newLinks).toBe(1);
  expect(again.linked).toBe(0);
  expect(board.milestoneLinks().map(link => link.ref)).toEqual(["example/repo#10"]);
  const after = board.milestone(made.id)!;
  expect(after.state).toBe("done");
  expect(after.history).toEqual(settled.history);
  expect(after.revision).toBe(settledRevision + 1);
  expect(after.history.at(-1)).not.toHaveProperty("instructed"); // the person's own verdict stays the only settlement
}, 20_000);
