import { expect, test } from "bun:test";
import { lifecycleDisplay, listDisplayNext, listNextText } from "../src/hub/lifecycle-display.ts";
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

test("#2310 a host-adopted merge settles the observed head without a reviewer verdict", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "display-adopted-2310-"));
  const board = new Board(join(cwd, "hub.db")), bus = new Bus({ batchMs: 0 });
  const empty = { nodes: [], pageInfo: { hasNextPage: false } };
  const contexts = { ...empty, nodes: [{ name: "gate", __typename: "CheckRun", conclusion: "SUCCESS", status: "COMPLETED" }] };
  try {
    const tasks = new Tasks({ cwd, board, bus, project: "fixture", repository: "owner/repo",
      routing: () => loadRouting(cwd), notify() {}, sdlc: { config: () => sdlcConfig({ mode: "enforce", required_checks: ["gate"] }),
        gh: async args => {
          expect(args.slice(0, 2)).toEqual(["api", "graphql"]);
          return { code: 0, stdout: JSON.stringify({ data: { repository: { pullRequest: {
            headRefOid: head, state: "MERGED", reviewDecision: "APPROVED", isDraft: false, mergeCommit: { oid: commit },
            commits: { nodes: [{ commit: { oid: head, statusCheckRollup: { contexts } } }] },
            reviewRequests: empty, reviewThreads: empty,
          } } } }) };
        } } });
    const row = board.propose("user", { title: "outside merge", class: "implement", refs: { commit: head } });
    board.update(row.id, "user", "accepted", { state: "in_progress" });
    await tasks.adoptMerge("user", row.id, 7);
    const adopted = board.get(row.id)!;
    expect(adopted.history.at(-1)?.event).toBe("merged outside the hub");
    expect(adopted.sdlc?.reviewedHead).toBeUndefined();
    expect(adopted.history.some(h => h.event === "approved")).toBe(false);
    const display = { stage: "merged", next: "none", blockers: [], mergeCommit: commit.slice(0, 12) };
    const listed = await tasks.lifecycleStatus(row.id, false);
    expect(listed.display).toEqual(display);
    expect(listed.ready).toBe(false);
    expect(tasks.publicView(adopted).lifecycle).toMatchObject({ display });
    const oldVerdict = { at: 1, event: "approved", by: "user", reviewedHead: mergedHead };
    const reopened = { ...adopted, history: [oldVerdict, ...adopted.history] };
    expect(tasks.publicView(reopened).lifecycle).toMatchObject({ display });
    for (const invalid of [
      { ...reopened, refs: { commit: mergedHead } },
      { ...reopened, sdlc: { ...adopted.sdlc!, head: mergedHead } },
      { ...reopened, sdlc: { ...adopted.sdlc!, mergeReadback: undefined } },
      { ...reopened, history: adopted.history.slice(0, -1) },
    ]) expect((tasks.publicView(invalid).lifecycle as SdlcStatus).display?.stage).not.toBe("merged");
  } finally { bus.closeJournal(); board.close(); rmSync(cwd, { recursive: true, force: true }); }
});

test("#2395: a list row's display next step says the PR was not read, and only that field moves", () => {
  const view = { id: 128, state: "in_progress", lifecycle: { stage: "review", actor: "reviewer", next: "current PR evidence unknown", blockers: ["current PR evidence unknown"], display: { stage: "review", actor: "reviewer", next: "current PR evidence unknown", blockers: ["current PR evidence unknown"], evidenceRead: "not_read" } } };
  const shown = listDisplayNext(view) as typeof view;
  expect(shown.lifecycle.display.next).toBe("PR not read here: ahub sdlc status 128");
  // the gate fields and blockers are what the gate computed, and every other field is untouched
  expect(shown.lifecycle.display.blockers).toEqual(["current PR evidence unknown"]);
  expect(shown.lifecycle.next).toBe("current PR evidence unknown");
  expect(shown.lifecycle.display.stage).toBe("review");
  expect(listNextText("current PR evidence unknown", "unavailable", 128)).toBe("PR read failed");
  expect(listNextText("current PR evidence unknown", "observed", 128)).toBe("current PR evidence unknown");
  // a row with no PR or no spec issue yet, and a view without a display projection, are left as they are
  expect(listNextText("PR identity missing: record the pull request", "not_read", 128)).toBe("no PR yet");
  expect(listNextText("issue identity missing: name one issue", "not_read", 128)).toBe("no spec issue");
  const noDisplay = { id: 7, lifecycle: { stage: "intent", next: "current PR evidence unknown" } };
  expect(listDisplayNext(noDisplay)).toEqual(noDisplay);
});
