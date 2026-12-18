import { expect, test } from "bun:test";
import { lifecycleDisplay } from "../src/hub/lifecycle-display.ts";
import type { SdlcReceipt, SdlcStatus } from "../src/hub/sdlc.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import { Tasks } from "../src/hub/tasks.ts";
import { loadRouting } from "../src/hub/routing.ts";
import { sdlcConfig } from "../src/hub/sdlc.ts";
import { renderSdlcStatus } from "../src/cli/sdlc-output.ts";

const head = "a".repeat(40), mergedHead = "b".repeat(40), commit = "c".repeat(40);
const status = (actor: string = "person"): SdlcStatus => ({ mode: "enforce", stage: "merge", actor, next: "wait", blockers: ["current PR evidence unknown"], ready: false });
const receipt = (patch: Partial<SdlcReceipt> = {}): SdlcReceipt => ({ stage: "merge", repo: "Org/Repo", pr: 7, head, reviewedHead: head, ...patch });
const mergedReceipt = (patch: Record<string, unknown> = {}): SdlcReceipt => receipt({ mergeReadback: {
  repo: "org/repo", pr: 7, head, at: 1_800_000_000_000, state: "merged", mergeCommit: commit, ...patch,
} as SdlcReceipt["mergeReadback"] });

test("#2310 D3: all 57 synthetic merged approvals hide the waiting actor for both former actor categories", () => {
  const records = Array.from({ length: 57 }, (_, index) => ({
    id: 1540 + index,
    actor: index % 2 ? "reviewer/person" : "person",
    receipt: index % 2 ? mergedReceipt() : receipt({ merge: {
      repo: "org/repo", pr: 7, head, at: 1_800_000_000_000, state: "merged", exit: 0, cleanup: "already_gone", ownerNotice: "sent", mergeCommit: commit,
    } }),
  }));
  for (const row of records) {
    const before = status(row.actor);
    const after = lifecycleDisplay({ state: "approved", approvedHead: head, latestHead: head }, row.receipt, before);
    expect(after.display).toEqual({ stage: "merged", next: "none", blockers: [], mergeCommit: commit.slice(0, 12) });
    expect({ stage: after.stage, actor: after.actor, blockers: after.blockers, ready: after.ready }).toEqual({ stage: before.stage, actor: before.actor, blockers: before.blockers, ready: before.ready });
  }
  expect(records).toHaveLength(57);
});

test("#2310 D3 refuses stale, mismatched, unknown or malformed merge evidence", () => {
  const cases: [string, SdlcReceipt, { approvedHead?: string; latestHead?: string }?][] = [
    ["new local push", { ...mergedReceipt(), localHead: mergedHead }, undefined],
    ["stale approved head", mergedReceipt({ head: mergedHead }), { approvedHead: head, latestHead: head }],
    ["mismatched repo", receipt({ mergeReadback: { ...mergedReceipt().mergeReadback!, repo: "elsewhere/repo" } }), undefined],
    ["mismatched PR", receipt({ mergeReadback: { ...mergedReceipt().mergeReadback!, pr: 8 } }), undefined],
    ["not merged", receipt({ merge: { repo: "org/repo", pr: 7, head, at: 1_800_000_000_000, state: "not_merged", exit: 1, cleanup: "not_started", ownerNotice: "not_started" } }), undefined],
    ["unknown", receipt({ merge: { repo: "org/repo", pr: 7, head, at: 1_800_000_000_000, state: "unknown", exit: 1, cleanup: "unknown", ownerNotice: "unknown" } }), undefined],
    ["malformed sha", receipt({ mergeReadback: { ...mergedReceipt().mergeReadback!, mergeCommit: "bad" } }), undefined],
    ["conflicting merge SHAs", receipt({ mergeReadback: { ...mergedReceipt().mergeReadback!, mergeCommit: mergedHead }, merge: {
      repo: "org/repo", pr: 7, head, at: 1_800_000_000_000, state: "merged", exit: 0, cleanup: "already_gone", ownerNotice: "sent", mergeCommit: commit,
    } }), undefined],
  ];
  for (const [name, evidence, identity] of cases) {
    const before = status("person");
    const after = lifecycleDisplay({ state: "approved", ...identity }, evidence, before);
    expect(after.display?.stage, name).toBe("merge");
    expect(after.display?.actor, name).toBe("person");
    expect(after.display?.blockers, name).toEqual(before.blockers);
  }
  const pushed = lifecycleDisplay({ state: "approved", approvedHead: head, latestHead: mergedHead }, mergedReceipt(), status());
  expect(pushed.display?.stage).toBe("merge");
});

test("#2310 D3 settles cancelled and evidence-only work, while build tasks without a PR stay unresolved", () => {
  const cancelled = lifecycleDisplay({ state: "cancelled" }, receipt(), status());
  expect(cancelled.display).toEqual({ stage: "cancelled", next: "none", blockers: [] });
  const evidenceOnly = lifecycleDisplay({ state: "approved", evidenceOnly: true }, receipt({ pr: undefined }), status());
  expect(evidenceOnly.display).toEqual({ stage: "evidence-only", next: "none", blockers: [] });
  const build = lifecycleDisplay({ state: "in_progress", latestHead: head }, receipt({ pr: undefined }), status(), "unavailable");
  expect(build.display).toMatchObject({ stage: "merge", actor: "person", blockers: ["current PR evidence unknown"], evidenceRead: "unavailable" });
  expect(lifecycleDisplay({ state: "in_progress" }, receipt(), status(), "not_read").display?.evidenceRead).toBe("not_read");
});

test("#2310 conflicting fresh evidence invalidates the stored display without editing gate facts", () => {
  for (const live of [
    { state: "OPEN", head }, { state: "CLOSED", head }, { state: "MERGED", head: mergedHead },
    { state: "MERGED", head, mergeCommit: mergedHead },
  ] as const) {
    const gate = status();
    const projected = lifecycleDisplay({ state: "approved" }, mergedReceipt(), gate, "observed", live);
    expect(projected.display?.actor).toBe("person");
    expect(projected.blockers).toEqual(gate.blockers);
    expect(projected.ready).toBe(false);
  }
  expect(lifecycleDisplay({ state: "approved" }, { ...mergedReceipt(), reviewedHead: undefined }, status()).display?.actor).toBe("person");
});


test("#2310 board and status agree, preserve gate blockers, and keep private data out of the display", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "display-2310-"));
  const board = new Board(join(cwd, "hub.db")), bus = new Bus({ batchMs: 0 });
  let reads = 0;
  try {
    const tasks = new Tasks({ cwd, board, bus, project: "fixture", routing: () => loadRouting(cwd), notify() {},
      sdlc: { config: () => sdlcConfig({ mode: "advise" }), gh: async () => { reads++; return { code: 1, stdout: "" }; } } });
    const make = (kind: "implement" | "test", value: SdlcReceipt, signals: string[] = []) => {
      const row = board.propose("user", { title: "fixture", class: kind, signals });
      board.update(row.id, "user", "accepted", { state: "in_progress", sdlc: value });
      board.update(row.id, "user", "done", { state: "in_review" });
      return board.update(row.id, "user", "approved", { state: "approved" });
    };
    const done = make("implement", mergedReceipt());
    const listed = await tasks.lifecycleStatus(done.id, false);
    expect(listed.display?.stage).toBe("merged");
    expect(listed.blockers).toContain("current PR evidence unknown");
    expect(tasks.publicView(done).lifecycle).toMatchObject({ display: listed.display });
    const printed = renderSdlcStatus({ rows: [{ id: done.id, ...listed }] }, 120).map(row => row.map(cell => cell.text).join("")).join("\n");
    expect(printed).toContain("merged");
    expect(printed).toContain(commit.slice(0, 12));
    expect(printed).not.toContain("current PR evidence unknown");
    const confidential = make("implement", mergedReceipt(), ["pii"]);
    expect(tasks.publicView(confidential)).not.toHaveProperty("lifecycle");
    expect(JSON.stringify(tasks.publicView(confidential))).not.toContain(commit.slice(0, 12));
    const proof = make("test", { stage: "review" });
    const missing = make("implement", { stage: "merge" });
    expect((await tasks.lifecycleStatus(proof.id, false)).display?.stage).toBe("evidence-only");
    expect((await tasks.lifecycleStatus(missing.id, false)).display?.actor).toBeDefined();
    const open = make("implement", receipt());
    expect((await tasks.lifecycleStatus(open.id, false)).display?.evidenceRead).toBe("not_read");
    expect(reads).toBe(0);
    expect((await tasks.lifecycleStatus(open.id)).display?.evidenceRead).toBe("unavailable");
    expect(reads).toBeGreaterThan(0);
  } finally { bus.closeJournal(); board.close(); rmSync(cwd, { recursive: true, force: true }); }
});
