import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ledgerPath } from "@staix/agent-review/core";
import { recordHubReview, type HubReviewRecord } from "../src/hub/review-ledger.ts";
import { reviewScratch } from "./helpers/review-fixture.ts";

// #2018: a person's `arev decide` restarts the hub's round count. The hub reads `rounds.stop` from the pinned AREV core, so a core that
// ignores `decision` events keeps holding a task the person already decided to continue: at 0.20.1 this test reports round 4 with stop true.
const cleanups: (() => void)[] = [];
const savedHome = process.env.AGENTHUB_HOME;
afterEach(() => { for (const f of cleanups.splice(0).reverse()) f(); if (savedHome === undefined) delete process.env.AGENTHUB_HOME; else process.env.AGENTHUB_HOME = savedHome; });

function repoWithHeads(stopAfter: number, count: number) {
  const scratch = reviewScratch(cleanups);
  process.env.AGENTHUB_HOME = scratch("ahub-decision-home-");
  const dir = scratch("ahub-decision-repo-");
  // The fixture's own commits are unsigned: this file must run where the host has no signing key configured, and the pin's behaviour does not depend on it.
  const git = (...args: string[]): string => {
    const result = spawnSync("git", ["-C", dir, "-c", "commit.gpgsign=false", ...args], {
      encoding: "utf8",
      env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
    });
    if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
    return result.stdout.trim();
  };
  git("init", "-q", "-b", "main");
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "REVIEW.md"), `# Review\n\n[review]\nstop_after = ${stopAfter}\n`);
  writeFileSync(join(dir, "src/a.ts"), "export const a = 0;\n");
  git("add", "."); git("commit", "-qm", "base");
  git("update-ref", "refs/remotes/origin/main", "main");
  git("checkout", "-qb", "work");
  const heads: string[] = [];
  for (let i = 1; i <= count; i++) { writeFileSync(join(dir, "src/a.ts"), `export const a = ${i};\n`); git("add", "."); git("commit", "-qm", `c${i}`); heads.push(git("rev-parse", "HEAD")); }
  git("checkout", "-q", "main");
  return { dir, heads };
}
const record = (dir: string, head: string, ids: string[]): HubReviewRecord => ({
  task: 1, head, pr: 9, reviewer: "claude", family: "claude", implementer: "codex", implementerFamily: "codex", verdict: "changes_requested",
  findings: ids.map(id => ({ id, pass: "bugs" as const, severity: "important" as const, disposition: "open" as const, rationale: `${id} text`, path: "src/a.ts" })),
  unmet: [], coverage: { reviewed: ["src/a.ts"] }, person: false,
});
/**
 * The event `arev decide --pr 9 --as continue` appends (record.ts, `appendEvent(cwd, { v: 1, type: "decision", at, pr, as, rationale })`):
 * one JSON line in this project's ledger. `arev decide` refuses outside an interactive terminal, so the test writes the line it would.
 */
const decide = (dir: string, as: "continue" | "redesign" | "narrow" | "split") =>
  appendFileSync(ledgerPath(dir), JSON.stringify({ v: 1, type: "decision", at: new Date().toISOString(), pr: 9, as, rationale: "the person chose to go on" }) + "\n");

test("#2018 a person's decision after a stop restarts the hub round count, so the next rejection does not hold the task again", () => {
  const { dir, heads } = repoWithHeads(3, 4);
  const target = { cwd: dir, base: "origin/main", privatePath: () => false };
  const first = recordHubReview(record(dir, heads[0]!, ["bugs:one"]), target);
  expect(first).toMatchObject({ kind: "recorded", rounds: { round: 1, changesRequested: 1, stop: false } });
  const second = recordHubReview(record(dir, heads[1]!, ["bugs:two"]), target);
  expect(second).toMatchObject({ kind: "recorded", rounds: { round: 2, changesRequested: 2, stop: false } });
  const third = recordHubReview(record(dir, heads[2]!, ["bugs:three"]), target);
  expect(third).toMatchObject({ kind: "recorded", rounds: { round: 3, changesRequested: 3, stop: true } });

  decide(dir, "continue");
  // After the decision the same three heads no longer count, so this fourth rejection is round 1 again and does not stop: the task stays with
  // its owner instead of being held and asking the person a second time.
  const fourth = recordHubReview(record(dir, heads[3]!, ["bugs:four"]), target);
  expect(fourth).toMatchObject({ kind: "recorded", rounds: { round: 1, changesRequested: 1, stop: false } });
});

test("#2018 a decision restarts the count but a stop that fires again still stops, and the latch survives later records", () => {
  const { dir, heads } = repoWithHeads(2, 4);
  const target = { cwd: dir, base: "origin/main", privatePath: () => false };
  recordHubReview(record(dir, heads[0]!, ["bugs:one"]), target);
  expect(recordHubReview(record(dir, heads[1]!, ["bugs:two"]), target)).toMatchObject({ kind: "recorded", rounds: { stop: true } });

  decide(dir, "narrow");
  expect(recordHubReview(record(dir, heads[2]!, ["bugs:three"]), target)).toMatchObject({ kind: "recorded", rounds: { round: 1, stop: false } });
  expect(recordHubReview(record(dir, heads[3]!, ["bugs:four"]), target)).toMatchObject({ kind: "recorded", rounds: { round: 2, stop: true } });
});
