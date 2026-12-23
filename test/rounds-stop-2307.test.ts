import { shellQuote } from "../src/primitives.ts";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArevReviewer } from "../src/hub/arev-review.ts";
import { Board } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import { HUB, USER } from "../src/hub/envelope.ts";
import { BasePeer } from "../src/hub/peers.ts";
import { activeReviewStop, roundsAction } from "../src/hub/review-stop.ts";
import { loadRouting } from "../src/hub/routing.ts";
import { Tasks } from "../src/hub/tasks.ts";
import type { HubRounds, LedgerOutcome } from "../src/hub/review-ledger.ts";

class RoundsStopPeer extends BasePeer {
  async deliver() {}
  async start() { this.setState("idle"); }
  async stop() {}
}

const boards: Board[] = [];
afterEach(() => { for (const board of boards.splice(0)) board.close(); });
const HEAD = "a".repeat(40);
const OTHER_HEAD = "b".repeat(40);

async function rig(rounds: HubRounds) {
  const dir = mkdtempSync(join(tmpdir(), "agenthub-rounds-stop-"));
  const bus = new Bus({ batchMs: 0 });
  for (const id of ["claude", "codex", "local"]) { const peer = new RoundsStopPeer(id); bus.add(peer); await peer.start(); }
  const board = new Board(join(dir, "hub.db")); boards.push(board);
  const notices: string[] = [];
  const makeTasks = () => new Tasks({
    escalateAfter: () => 1,
    board,
    bus,
    routing: () => loadRouting(dir),
    cwd: dir,
    project: "agent-hub",
    notify: line => notices.push(line),
    reviewLedger: (): LedgerOutcome => ({ kind: "recorded", id: "record-1", rounds }),
  });
  const tasks = makeTasks();
  await tasks.propose("claude", { title: "fix the parser", class: "implement", refs: {} });
  board.update(1, HUB, "link PR", { sdlc: { stage: "implement", repo: "owner/repo", issue: 1, pr: 7 } });
  await tasks.assignTo(1, "claude", USER, true, "reviewer");
  tasks.accept("local", 1);
  return { dir, tasks, makeTasks, board, bus, notices };
}

async function reject(tasks: Tasks, id: number) {
  await tasks.done("local", id, "v1", { commit: HEAD, branch: "work" });
  return tasks.review("claude", id, "changes_requested", "review requested changes", undefined, HEAD);
}

test("#2307 a latched round stop survives restart and releases only on explicit person escalation", async () => {
  const rounds: HubRounds = { round: 5, changesRequested: 5, stop: false, latched: true, blockingIds: 7, paths: ["src/a.ts"] };
  const { dir, tasks: first, makeTasks, board, bus, notices } = await rig(rounds);
  const rejected = await reject(first, 1);
  const stopEntry = rejected.history.find(entry => entry.reviewStop !== undefined)!;
  expect(stopEntry.reviewStop).toEqual({ task: 1, created: rejected.created, head: HEAD, pr: 7, repo: "owner/repo", round: 5, record: "record-1" });
  expect(activeReviewStop(rejected)).toEqual(stopEntry.reviewStop);

  await first.propose("claude", { title: "unrelated task", class: "implement", refs: {} });
  expect(activeReviewStop(board.get(2)!)).toBeUndefined();
  expect(activeReviewStop({ ...rejected, refs: { ...rejected.refs, commit: OTHER_HEAD } })).toEqual(stopEntry.reviewStop);
  expect(activeReviewStop({ ...rejected, sdlc: { ...rejected.sdlc!, pr: 8 } })).toEqual(stopEntry.reviewStop);

  // A new Tasks instance models daemon recovery from the persisted board history.
  const tasks = makeTasks();
  await tasks.escalate(HUB, 1, "automatic escalation").catch(() => board.get(1)!);
  expect(activeReviewStop(board.get(1)!)).toMatchObject({ task: 1, created: rejected.created, head: HEAD, pr: 7, round: 5 });
  expect(board.get(1)!.history.some(entry => entry.reviewRelease !== undefined)).toBe(false);

  // Reassignment and a normal review reopen do not act as a disposition of the stop.
  await tasks.assignTo(1, "codex", USER);
  expect(activeReviewStop(board.get(1)!)).toEqual(stopEntry.reviewStop);
  expect(board.get(1)!.history.some(entry => entry.reviewRelease !== undefined)).toBe(false);
  await tasks.done("codex", 1, "v2", { commit: HEAD, branch: "work" });

  // A later automated review pass is held before a new AREV job starts.
  let runs = 0;
  const reviewer = new ArevReviewer({
    tasks: () => board.list().filter(task => task.state === "in_review"),
    get: id => board.get(id),
    root: () => dir,
    isPrivate: () => false,
    privatePath: () => false,
    apply: async () => undefined,
    notice: (_task, line) => notices.push(line),
    log: () => undefined,
    executable: () => "fake-arev",
    outRoot: () => dir,
    run: async () => { runs++; return { code: 0, stderr: "" }; },
    slot: async () => () => undefined,
    headOf: () => HEAD,
    baseOf: async () => HEAD,
  });
  expect(() => reviewer.retry(board.get(1)!)).toThrow("ahub task escalate 1");
  reviewer.pass();
  await reviewer.stop();
  expect(runs).toBe(0);
  expect(notices.some(line => line.includes("rounds stop is latched"))).toBe(true);
  expect(notices.find(line => line.includes("rounds stop is latched"))).toContain("ahub task escalate 1");
  expect(notices.find(line => line.includes("reason: rounds"))).toContain("arev decide --pr 7");

  // A generic person review reopen does not dispose of the stop either.
  await tasks.review(USER, 1, "changes_requested", "person reopened the review", undefined, HEAD);
  expect(activeReviewStop(board.get(1)!)).toBeDefined();
  expect(board.get(1)!.history.some(entry => entry.reviewRelease !== undefined)).toBe(false);

  const beforeRelease = board.get(1)!;
  const released = await tasks.escalate(USER, 1, "person chose a split");
  const releaseEntry = released.history.find(entry => entry.reviewRelease !== undefined)!;
  expect(releaseEntry.reviewRelease).toEqual({ task: 1, created: beforeRelease.created, head: HEAD, pr: 7, repo: "owner/repo", round: 5, record: "record-1" });
  expect(activeReviewStop(released)).toBeUndefined();
});

test("#2307 a mismatched head or PR cannot release the latched stop", async () => {
  const rounds: HubRounds = { round: 3, changesRequested: 3, stop: true, blockingIds: 2, paths: ["src/a.ts"] };
  const { tasks, board } = await rig(rounds);
  const rejected = await reject(tasks, 1);
  const stop = activeReviewStop(rejected)!;
  board.update(1, USER, "head changed", { refs: { ...rejected.refs, commit: OTHER_HEAD } });
  await tasks.escalate(USER, 1, "head mismatch cannot dispose stop").catch(() => board.get(1)!);
  expect(activeReviewStop(board.get(1)!)).toEqual(stop);
  expect(board.get(1)!.history.some(entry => entry.reviewRelease !== undefined)).toBe(false);

  const current = board.get(1)!;
  board.update(1, USER, "PR changed", { refs: { ...current.refs, commit: HEAD }, sdlc: { ...current.sdlc!, pr: 8 } });
  await tasks.escalate(USER, 1, "PR mismatch cannot dispose stop").catch(() => board.get(1)!);
  expect(activeReviewStop(board.get(1)!)).toEqual(stop);
  expect(board.get(1)!.history.some(entry => entry.reviewRelease !== undefined)).toBe(false);

  const relinked = board.get(1)!;
  board.update(1, USER, "restore review binding", { refs: { ...relinked.refs, commit: HEAD }, sdlc: { ...relinked.sdlc!, pr: 7 } });
  expect(activeReviewStop(rejected)).toMatchObject({ head: HEAD, pr: 7, round: 3 });
  const released = await tasks.escalate(USER, 1, "person chose a split");
  expect(released.history.find(entry => entry.reviewRelease !== undefined)?.reviewRelease).toEqual(stop);
  expect(activeReviewStop(released)).toBeUndefined();
});

test("#2307 AREV stop evidence is on the rejection before the notice and untrusted history cannot release it", async () => {
  const rounds: HubRounds = { round: 4, changesRequested: 4, stop: false, latched: true, blockingIds: 2, paths: [], record: "observed" };
  const { tasks, board, makeTasks } = await rig(rounds);
  await tasks.done("local", 1, "review", { commit: HEAD, branch: "work" });
  const rejected = await tasks.applyArevVerdict({ task: 1, head: HEAD, verdict: "changes_requested", blockingIds: ["bugs:block"],
    coverage: { reviewed: [], skipped: [] }, host: "fixture", model: "fixture", record: "observed", rounds });
  const stop = rejected.history.find(entry => entry.event === "changes_requested")?.reviewStop;
  expect(stop).toMatchObject({ head: HEAD, pr: 7, round: 4, record: "observed" });
  expect(() => board.update(1, USER, "review released", {}, undefined, { reviewRelease: stop } as never)).toThrow("host-only");
  board.update(1, HUB, "unrelated", {});
  const recovered = makeTasks();
  expect(activeReviewStop(await recovered.escalate(HUB, 1))).toEqual(stop);
  const released = await recovered.escalate(USER, 1);
  expect(activeReviewStop(released)).toBeUndefined();
  expect(activeReviewStop(await makeTasks().escalate(HUB, 1))).toBeUndefined();
  expect(board.get(1)!.history.filter(h => h.reviewRelease)).toHaveLength(1);
});

test("#2307 only a person can dispose of the original stop after a new head is filed", async () => {
  const { tasks, board, makeTasks } = await rig({ round: 5, changesRequested: 5, stop: false, latched: true, blockingIds: 2, paths: [] });
  const stop = activeReviewStop(await reject(tasks, 1))!;
  await tasks.done("local", 1, "new work", { commit: OTHER_HEAD, branch: "work" });
  board.update(1, HUB, "unrelated", {});
  const recovered = makeTasks();
  expect(activeReviewStop(await recovered.escalate(HUB, 1))).toEqual(stop);
  const filed = board.get(1)!;
  expect(filed.refs.commit).toBe(OTHER_HEAD);
  expect(filed.history.findLast(h => h.event === "done")?.requestHead).toBe(OTHER_HEAD);
  board.update(1, USER, "other PR", { sdlc: { ...filed.sdlc!, pr: 8 } });
  await expect(recovered.escalate(USER, 1)).rejects.toThrow("PR");
  expect(activeReviewStop(board.get(1)!)).toEqual(stop);
  board.update(1, USER, "original PR", { sdlc: filed.sdlc });
  const released = await recovered.escalate(USER, 1, "person chose to narrow the change");
  expect(released.refs.commit).toBe(OTHER_HEAD);
  expect(released.state).toBe("in_review");
  expect(released.history.flatMap(h => h.reviewRelease ? [h.reviewRelease] : [])).toEqual([stop]);
  expect(activeReviewStop(board.get(1)!)).toBeUndefined();
  expect(makeTasks().escalationNeeds()).toEqual([]);
});

test("#2307 a filing made for another PR cannot authorize release after relinking", async () => {
  const { tasks, board } = await rig({ round: 3, changesRequested: 3, stop: true, blockingIds: 1, paths: [] });
  const rejected = await reject(tasks, 1);
  const stop = activeReviewStop(rejected)!;
  board.update(1, USER, "other PR", { sdlc: { ...rejected.sdlc!, pr: 8 } });
  await tasks.done("local", 1, "different PR", { commit: OTHER_HEAD, branch: "work" });
  board.update(1, USER, "original PR", { sdlc: rejected.sdlc });
  expect(() => board.update(1, HUB, "done", {}, undefined, { refiledUnderStop: true } as never)).toThrow("host-only");
  await expect(tasks.escalate(USER, 1)).rejects.toThrow("file the current head");
  expect(activeReviewStop(board.get(1)!)).toEqual(stop);
  expect(board.get(1)!.history.some(h => h.reviewRelease)).toBe(false);
});

test("#2307 a conductor cannot report success for a person-held escalation", async () => {
  const { tasks, board, notices } = await rig({ round: 4, changesRequested: 4, stop: true, blockingIds: 2, paths: [] });
  const held = await reject(tasks, 1);
  await expect(tasks.escalate("codex", 1, undefined, undefined, true)).rejects.toThrow("ahub task escalate 1");
  expect(board.get(1)!.history).toEqual(held.history);
  expect(notices.find(line => line.includes("reason: rounds"))).toContain("ahub task escalate 1");
});

test("#2307 a ledger-only stop names the PR decision without asking to release a board hold", async () => {
  const { board } = await rig({ round: 4, changesRequested: 4, stop: false, latched: true, blockingIds: 2, paths: [] });
  const action = roundsAction(board.get(1)!, false);
  expect(action).toContain("arev decide --pr 7");
  expect(action).toContain("--as");
  expect(action).toContain("--rationale");
  expect(action).not.toContain("ahub task escalate");
});

test("#2454 the board release command carries the quoted project directory only where the text stays local (AC1)", async () => {
  const { board } = await rig({ round: 4, changesRequested: 4, stop: true, blockingIds: 2, paths: [] });
  const task = board.get(1)!;
  const root = "/work/my project's hub";
  expect(roundsAction(task, true, root)).toContain(`cd ${shellQuote(root)} && ahub task escalate 1.`);   // a space and a quote survive
  expect(roundsAction(task, true)).toContain("with ahub task escalate 1.");                               // published or remote text: the bare command
  expect(roundsAction(task, true)).not.toContain("cd ");
  expect(roundsAction(task, false, root)).not.toContain(root);                                            // the PR decision names no hub path
});

test("#2454 the AREV retry refusal carries the quoted project directory for a local caller and the bare command otherwise (AC1)", async () => {
  const { dir, tasks, board } = await rig({ round: 4, changesRequested: 4, stop: true, blockingIds: 2, paths: [] });
  await reject(tasks, 1);
  const reviewer = new ArevReviewer({
    tasks: () => [], get: id => board.get(id), root: () => dir, isPrivate: () => false, privatePath: () => false, apply: async () => undefined,
    notice: () => undefined, log: () => undefined, executable: () => "fake-arev", outRoot: () => dir,
    run: async () => ({ code: 0, stderr: "" }), slot: async () => () => undefined, headOf: () => HEAD, baseOf: async () => HEAD,
  });
  const root = "/work/my project's hub";
  const message = (call: () => unknown) => { try { call(); } catch (error) { return (error as Error).message; } return ""; };
  const held = { ...board.get(1)!, state: "in_review" as const, refs: { ...board.get(1)!.refs, commit: HEAD } };
  const local = message(() => reviewer.retry(held, root)), remote = message(() => reviewer.retry(held));
  expect(local).toContain(`cd ${shellQuote(root)} && ahub task escalate 1`);          // a space and a quote survive
  expect(remote).toContain("with ahub task escalate 1");                                // a remote caller gets the bare command
  expect(remote).not.toContain("cd ");
  await reviewer.stop();
});
