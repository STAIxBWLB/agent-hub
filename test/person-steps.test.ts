import { expect, test } from "bun:test";
import { personSteps, type StepTask } from "../src/hub/person-steps.ts";
import { summarize, summarizeByTask } from "../src/hub/report.ts";
import type { StampedEvent } from "../src/hub/events.ts";
import { taskEvent as researchTaskEvent } from "./helpers/research-fixture.ts";
import frozen from "./fixtures/person-steps-2304.json";

const from = 100, to = 200;
const spec = "issue #7, body last edited never";
const held = { event: "ready held", by: "hub", note: "spec not accepted (person: ahub sdlc accept 1 --issue 7)" };
const accepted = { event: "spec accepted", by: "user", note: spec };
const run = (history: StepTask["history"]) => personSteps({ tasks: [{ id: 1, created: 1, history }], from, to, events: [] }, true);
const measuredTaskEvent = (event: string) => researchTaskEvent(0, 1, event, "proposed", { by: "user", at: new Date(150).toISOString() });

test("#2304 event-only reports keep their original shape and ignore task actors", () => {
  const events = [measuredTaskEvent("spec accepted")];
  expect(summarize(events).tasks).toEqual({ "spec accepted": 1 });
  expect(summarize(events)).not.toHaveProperty("personSteps");
  expect(summarizeByTask(events)).not.toHaveProperty("personSteps");
});

test("#2304 93-task history, interpolated waits and cross-actor repeats at the fixed cutoff", () => {
  expect(new Set(frozen.tasks.map(t => t.id)).size).toBe(93);
  const r = personSteps({ ...frozen, events: [] }, true);
  expect(r.byKind?.["spec-accept"]).toMatchObject({ person: 38, conductor: 7, repeats: 12 });
  expect(Object.values(r.byKind!).reduce((n, k) => n + (k?.person ?? 0), 0)).toBe(59);
  expect(r.byKind).toMatchObject({ cancel: { person: 9 }, "departure-accept": { person: 5 }, assign: { person: 4 }, "plan-review": { person: 2 }, record: { person: 1 } });
  const rows = r.byTask!.flatMap(t => t.steps);
  for (const [actor, repeats] of [["person", 7], ["conductor", 5]] as const)
    expect(rows.filter(s => s.kind === "spec-accept" && s.actor === actor && s.repeat)).toHaveLength(repeats);
  const w = r.waits!["spec-accept"]!;
  expect(w).toMatchObject({ n: 10, open: 2, holds: 22, tasks: 12 });
  expect([w.sumMs, w.p50Ms, w.p90Ms].map(n => (n! / 3600000).toFixed(2))).toEqual(["15.74", "1.16", "3.64"]);
});

test("#2304 waits use the first matching hold across the window, approvals use lifetime effort", () => {
  const p = run([{ at: 10, ...accepted }, { at: 30, ...held }, { at: 120, ...held }, { at: 130, ...accepted },
    { at: 140, event: "approved", by: "worker" }, { at: 150, event: "cancelled", by: "user" }]);
  expect(p.waits?.["spec-accept"]).toMatchObject({ n: 1, open: 0, p50Ms: 100, p90Ms: 100 });
  expect(p.perApprovedTask).toMatchObject({ tasks: 1, steps: 2, p50: 2, zeroStepShare: 0 });
  expect(run([]).waits?.["spec-accept"]).toMatchObject({ n: 0, p50Ms: null, p90Ms: null });
});

test("#2304 no cross-incarnation repeats or double counting of instructed batches and mirrored task telemetry", () => {
  const receipt = { instructed: true, instructedPeer: "fixture", instructionReceipt: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa" };
  const tasks = [{ id: 2, created: 80, history: [{ at: 110, ...accepted, ...receipt }] },
    { id: 1, created: 10, history: [{ at: 110, ...accepted, ...receipt }, { at: 120, ...accepted, note: "issue #7, body last edited 2026-12-12T00:00:00Z" }] },
    { id: 1, created: 140, history: [{ at: 150, ...accepted }] }];
  const r = personSteps({ tasks, from, to, events: [measuredTaskEvent("spec accepted")] }, true);
  expect(r.byKind?.["spec-accept"]).toEqual({ person: 2, conductor: 1, repeats: 0 });
  expect(r.byTask!.flatMap(t => t.steps)).toHaveLength(4);
  expect(JSON.stringify(r)).not.toContain(receipt.instructionReceipt);
});

test("#2304 one instruction receipt can authorize independent steps; only same-subject multi-task batches deduplicate", () => {
  const receipt = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
  const instructed = { instructed: true, instructedPeer: "fixture", instructionReceipt: receipt };
  const p = personSteps({ from, to, events: [], tasks: [
    { id: 1, created: 1, history: [
      { at: 110, event: "spec accepted", by: "user", note: spec, ...instructed },
      { at: 120, event: "plan reviewed", by: "user", ...instructed, personStep: { instructed: true }, personStepSubject: { kind: "plan-review", id: "fp-a" } },
      { at: 140, event: "approved", by: "reviewer" },
    ] },
    { id: 2, created: 2, history: [
      { at: 110, event: "spec accepted", by: "user", note: spec, ...instructed },
      { at: 130, event: "spec accepted", by: "user", note: spec, ...instructed },
      { at: 150, event: "approved", by: "reviewer" },
    ] },
  ] }, true);
  expect(p.byKind?.["spec-accept"]).toEqual({ person: 0, conductor: 2, repeats: 1 });
  expect(p.byKind?.["plan-review"]?.conductor).toBe(1);
  expect(p.byTask?.map(t => t.steps.length)).toEqual([2, 2]);
  expect(p.perApprovedTask?.steps).toBe(3);
});

test("#2304 structured and legacy subjects normalize safely without erasing repository identity", () => {
  const legacy = { at: 110, event: "plan reviewed", by: "user", planRevision: { revision: 1, fingerprint: "fp-a" } };
  const structured = { at: 120, event: "plan reviewed", by: "user", personStepSubject: { kind: "plan-review", id: "fp-a" } };
  const plan = run([legacy, structured]);
  expect(plan.byKind?.["plan-review"]).toEqual({ person: 2, conductor: 0, repeats: 1 });

  expect(run([{ ...structured, at: 105 }, legacy]).byTask?.[0]?.steps.map(step => step.repeat)).toEqual([false, true]);
  const legacySpec = { at: 110, ...accepted, note: "issue #7, body last edited 2026-12-12T00:00:00Z" };
  const repoA = { at: 120, event: "spec accepted", by: "user", personStepSubject: { kind: "spec-accept", id: "org/a#7@2026-12-12T00:00:00Z" } };
  const repoB = { at: 130, event: "spec accepted", by: "user", personStepSubject: { kind: "spec-accept", id: "org/b#7@2026-12-12T00:00:00Z" } };
  const specResult = run([legacySpec, repoA, { ...repoA, at: 125 }, repoB]);
  expect(specResult.byTask?.[0]?.steps.map(step => step.repeat)).toEqual([false, null, true, false]);
  expect(specResult.byKind?.["spec-accept"]?.repeats).toBe(1);
  expect(specResult.unknown).toContain("spec-accept subject unknown");
});

test("#2304 no untrusted text, stale approval, anonymous receipt or peer suffix becomes proof", () => {
  const r = run([{ at: 110, event: "plan reviewed", by: "worker", note: "secret (run by the conductor on the person's instruction)" },
    { at: 120, ...accepted, note: "secret" }, { at: 130, ...accepted, withheld: true },
    { at: 140, event: "cancelled", by: "user", instructed: true }, { at: 150, ...accepted }]);
  expect(r.byKind?.["spec-accept"]).toMatchObject({ person: 2, repeats: 0 });
  expect(r.byKind?.["plan-review"]?.conductor).toBe(0);
  expect(r.unknown.length).toBeGreaterThan(0);
  expect(JSON.stringify(r)).not.toMatch(/secret|fixture|instructionReceipt|body last edited/);
  for (const row of r.byTask!.flatMap(t => t.steps)) expect(Object.keys(row).sort()).toEqual(["actor", "at", "kind", "repeat"]);
});

test("#2304 event denominators, off-board sources and unknown evidence", () => {
  const events: StampedEvent[] = [...Array.from({ length: 754 }, () => measuredTaskEvent("assigned")), ...Array.from({ length: 395 }, () => measuredTaskEvent("declined")), measuredTaskEvent("reassigned"),
    { v: 1, at: new Date(150).toISOString(), type: "person_op", op: "trust", actor: "user", target: "private-name" },
    { v: 1, at: new Date(150).toISOString(), type: "settings", key: "private-name", source: "conductor", from: false, to: true }];
  const r = personSteps({ from, to, tasks: [], events });
  expect(r.assignments).toMatchObject({ assigned: 754, declined: 395, declinesPer100: 52.39, reassignments: 1 });
  expect(r.offBoard).toMatchObject({ trust: { person: 1 }, settings: { conductor: 1 } });
  expect(JSON.stringify(r)).not.toContain("private-name");
  expect(personSteps({ from, to })).toMatchObject({ byKind: null, waits: null, assignments: null, offBoard: null });
  expect(run([]).assignments?.declinesPer100).toBeNull();
});

test("#2304 ready handoff counts only an observed transition at the approved PR and head", () => {
  const handoff = { repo: "O/R", pr: 1, head: "a".repeat(40) };
  const approved = { at: 100, by: "arev", event: "approved", draft: true, ...handoff };
  const ready = { at: 123, by: "hub", event: "ready confirmed", ...handoff, repo: "o/r" };
  const w = run([approved, ready, ready]);
  expect(w.ready).toMatchObject({ n: 1, open: 0, sumMs: 23 });
  expect(w.byTask?.flatMap(t => t.steps)).toHaveLength(0);
  expect(run([approved, { ...ready, head: "b".repeat(40) }]).ready).toMatchObject({ n: 0, open: 1, oldestOpenMs: 100 });
  expect(run([approved, { at: 110, event: "done", by: "worker", requestHead: "b".repeat(40) }, ready]).ready?.n).toBe(0);
});

test("#2304 the published row keys exclude notes, receipts, titles and actor identifiers", () => {
  const p = run([{ at: 110, ...held }, { at: 115, ...accepted }, { at: 117, event: "done", by: "worker", approvedOnDone: true }]);
  const keys = (row: object) => Object.keys(row).sort();
  expect(keys(p)).toEqual(["assignments", "byKind", "byTask", "from", "offBoard", "perApprovedTask", "ready", "to", "unknown", "waits"]);
  for (const row of Object.values(p.byKind!)) expect(keys(row!)).toEqual(["conductor", "person", "repeats"]);
  for (const row of Object.values(p.waits!)) expect(keys(row)).toEqual(["holds", "maxMs", "n", "oldestOpenMs", "open", "p50Ms", "p90Ms", "sumMs", "tasks"]);
  expect(keys(p.assignments!)).toEqual(["assigned", "cancellationCoverage", "confirmedDeliveredPersonCancels", "declined", "declinesPer100", "reassignments"]);
  expect(keys(p.assignments!.cancellationCoverage!)).toEqual(["total", "verified"]);
  expect(keys(p.perApprovedTask!)).toEqual(["p50", "p90", "steps", "tasks", "zeroStepShare"]);
  expect(keys(p.ready!)).toEqual(["maxMs", "n", "oldestOpenMs", "open", "p50Ms", "p90Ms", "sumMs"]);
  for (const row of Object.values(p.offBoard!)) if (row) expect(keys(row)).toEqual(["conductor", "person"]);
  expect(keys(p.byTask![0]!)).toEqual(["created", "id", "steps", "throughApproval"]);
  expect(p.byTask![0]!.throughApproval).toBe(1);
  expect(p.offBoard?.restart).toBeNull();
});

test("#2304 reset acceptance, withheld provenance, automatic carry, and invalid receipt leave no inferred repeat", () => {
  const p = run([{ at: 102, ...accepted }, { at: 110, by: "hub", event: "spec acceptance carried" },
    { at: 120, ...accepted }, { at: 130, ...accepted, instructed: true, instructedPeer: "peer", instructionReceipt: "invalid" },
    { at: 140, ...accepted }, { at: 150, event: "approved", by: "reviewer" }]);
  expect(p.byKind?.["spec-accept"]).toEqual({ person: 3, conductor: 0, repeats: 0 });
  expect(p.perApprovedTask?.tasks).toBe(0);
  expect(p.ready).toBeNull();
  expect(p.unknown).toContain("step actor unknown");
});

test("#2304 an odd wait sample preserves the middle observation and a free-text delivery claim proves nothing", () => {
  const p = run([{ at: 101, ...held }, { at: 102, ...accepted }, { at: 110, ...held }, { at: 115, ...accepted },
    { at: 120, ...held }, { at: 130, ...accepted }, { at: 140, event: "cancelled", by: "user", note: "merged", deliveredVerified: true }]);
  expect(p.waits?.["spec-accept"]).toMatchObject({ n: 3, p50Ms: 5, p90Ms: 9, sumMs: 16 });
  expect(p.assignments).toMatchObject({ confirmedDeliveredPersonCancels: null, cancellationCoverage: { total: 1, verified: 0 } });
});

test("#2304 a ready readback cannot settle an earlier incarnation even at the same repository, PR and head", () => {
  const pr = { repo: "o/r", pr: 10, head: "b".repeat(40) };
  const p = personSteps({ from, to, events: [], tasks: [
    { id: 7, created: 50, history: [{ ...pr, at: 110, event: "approved", draft: true, by: "reviewer" }] },
    { id: 7, created: 140, history: [{ ...pr, at: 160, event: "ready confirmed", by: "hub" }] },
  ] });
  expect(p.ready).toMatchObject({ n: 0, open: 1, oldestOpenMs: 90 });
  expect(p.unknown).toContain("ready start unknown");
});

test("#2304 one execution spans sibling writes while separate uses of one receipt can share a timestamp", async () => {
  const { instructedExecution, instructedHistory } = await import("../src/hub/instructed-exact.ts");
  const shared = crypto.randomUUID();
  const use = () => instructedExecution.run({ peer: "fixture", receipt: shared, active: true, current() {} },
    () => {
      expect(instructedHistory("user")).not.toHaveProperty("instructionUse");
      return [instructedHistory("user", "task"), instructedHistory("user", "task")] as const;
    });
  const [first, sibling] = use(), [second] = use();
  expect(first.instructionUse).toBeString();
  expect(first.instructionUse).toBe(sibling.instructionUse);
  expect(first.instructionUse).not.toBe(second.instructionUse);
  const pair = (at: number, other: typeof first) => personSteps({ from, to, events: [], tasks: [
    { id: 1, created: 1, history: [{ at: 110, ...accepted, ...first }] },
    { id: 2, created: 2, history: [{ at, ...accepted, ...other }] },
  ] }).byKind?.["spec-accept"]?.conductor;
  expect(pair(115, sibling)).toBe(1);
  expect(pair(110, second)).toBe(2);
  const p = personSteps({ from, to, events: [], tasks: [
    { id: 1, created: 1, history: [{ at: 110, ...accepted, ...first }] },
    { id: 2, created: 2, history: [{ at: 115, ...accepted, ...sibling }] },
    { id: 3, created: 3, history: [{ at: 110, ...accepted, ...second }] },
  ] }, true);
  expect(p.byKind?.["spec-accept"]?.conductor).toBe(2);
  expect(p.byTask?.map(t => t.steps.length)).toEqual([1, 1, 1]);
  expect(JSON.stringify(p)).not.toContain(shared);
  expect(JSON.stringify(p)).not.toContain(first.instructionUse!);
});

test("#2304 changing the issue or edit is a fresh decision even across legacy and qualified subjects", () => {
  const result = run([{ at: 110, ...accepted },
    { at: 120, event: "spec accepted", by: "user", personStepSubject: { kind: "spec-accept", id: "org/a#8@never" } },
    { at: 125, ...accepted, note: "issue #8, body last edited never" },
    { at: 130, ...accepted, note: "issue #8, body last edited never" }]);
  expect(result.byTask?.[0]?.steps.map(step => step.repeat)).toEqual([false, false, null, true]);
});

test("#2304 a legacy departure needs the host suffix and complete PR identity, never a caller flag alone", () => {
  const planDeparture = { repo: "Owner/Repo", pr: 8, head: "a".repeat(40) };
  const legacy = { at: 110, by: "worker", event: "plan departure accepted", planDeparture,
    note: "private reason (run by the conductor on the person's instruction)" };
  const structured = { at: 120, by: "worker", event: legacy.event, planDeparture,
    personStep: { instructed: true }, personStepSubject: { kind: "departure-accept", id: "Owner/Repo#8@" + planDeparture.head } };
  const result = run([legacy, structured]);
  expect(result.byKind?.["departure-accept"]).toMatchObject({ person: 0, conductor: 2, repeats: 1 });
  expect(result.byTask?.[0]?.steps.map(s => [s.actor, s.repeat])).toEqual([["conductor", false], ["conductor", true]]);
  expect(result.unknown).not.toContain("step actor unknown");
  expect(JSON.stringify(result)).not.toMatch(/worker|private reason|Owner|instruction/);
  for (const bad of [{ note: "unmarked" }, { withheld: true }, { planDeparture: undefined },
    { planDeparture: { conductorRun: true } }, { planDeparture: { ...planDeparture, head: "short" } },
    { planDeparture: { ...planDeparture, pr: 0 } }, { planDeparture: { ...planDeparture, repo: "no slug" } }]) {
    const missing = run([{ ...legacy, ...bad }]);
    expect(missing.byKind?.["departure-accept"]?.conductor).toBe(0);
    expect(missing.unknown).toContain("step actor unknown");
  }
});
