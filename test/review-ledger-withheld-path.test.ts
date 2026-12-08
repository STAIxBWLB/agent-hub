import { afterEach, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { buildReviewBrief, recordHubReviewFromBrief } from "../src/hub/review-brief.ts";
import { join } from "node:path";
import { Board } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import { loadRouting } from "../src/hub/routing.ts";
import { sdlcConfig } from "../src/hub/sdlc.ts";
import { Tasks } from "../src/hub/tasks.ts";
import { inReview, reviewBriefFixture, reviewScratch } from "./helpers/review-fixture.ts";

const cleanup: (() => void)[] = [];
const originalHome = process.env.AGENTHUB_HOME;
afterEach(() => {
  for (const remove of cleanup.splice(0).reverse()) remove();
  if (originalHome === undefined) delete process.env.AGENTHUB_HOME;
  else process.env.AGENTHUB_HOME = originalHome;
});

test("an advise-mode approval leaves the ledger empty when the brief withholds a path", async () => {
  const scratch = reviewScratch(cleanup);
  const home = scratch("ahub-withheld-ledger-");
  process.env.AGENTHUB_HOME = home;
  const { dir, head } = reviewBriefFixture(scratch, "packet");
  const board = new Board(join(scratch("ahub-withheld-board-"), "hub.db"));
  cleanup.push(() => board.close());
  const routing = loadRouting(dir);
  routing.signals.pii_patterns = ["src/b[.]ts"];
  const tasks: Tasks = new Tasks({
    board, bus: new Bus({ batchMs: 0 }), cwd: dir, project: "fixture", routing: () => routing, notify: () => {},
    sdlc: { config: () => sdlcConfig({ mode: "advise" }) },
    reviewBrief: () => buildReviewBrief(dir, head, policy()),
    reviewLedger: (_task, input) => recordHubReviewFromBrief(dir, input, policy()),
  });
  const policy = () => ({ privatePath: () => false, nameable: tasks.nameable });
  const task = inReview(board, head);
  const brief = buildReviewBrief(dir, head, policy());
  if ("unavailable" in brief) throw new Error(brief.unavailable);
  expect(brief.withheld).toBe(1);
  expect(brief.reviewable.map(file => file.path)).not.toContain("src/b.ts");

  await tasks.review("claude", task.id, "approved", "fine", undefined, undefined, {
    reviewed: brief.reviewable.map(file => file.path),
  });

  expect(board.get(task.id)?.state).toBe("approved");
  expect(readdirSync(home)).toEqual([]);
});
