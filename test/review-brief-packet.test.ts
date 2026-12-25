import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildPacket } from "@staix/agent-review/core";
import { buildReviewBrief, type ReviewBrief } from "../src/hub/review-brief.ts";
import { reviewBriefFixture, reviewScratch } from "./helpers/review-fixture.ts";

// #1874 V4: the brief's file list, exclusions and rule groups are the AREV packet's for the same head and merge base.
const cleanup: (() => void)[] = [];
afterEach(() => { for (const f of cleanup.splice(0).reverse()) f(); });
const scratch = reviewScratch(cleanup);
const policy = { privatePath: (path: string) => path === "private.txt", nameable: () => true };

const fixture = () => reviewBriefFixture(scratch, "packet");

test("the brief's files and exclusions equal the AREV packet's units and excluded for the same head and merge base", () => {
  const { dir, head } = fixture();
  const brief = buildReviewBrief(dir, head, policy) as ReviewBrief;
  expect("unavailable" in brief).toBe(false);
  const packet = buildPacket(dir, { kind: "range", base: brief.base, head }).packet;
  expect(packet.subject.head).toBe(brief.head);
  expect(packet.subject.mergeBase).toBe(brief.mergeBase);
  // The hub withholds `private.txt` by policy; everything else is the packet's list, in the packet's order.
  const visible = <T extends { path: string }>(rows: T[]) => rows.filter(row => row.path !== "private.txt");
  expect(brief.reviewable.map(file => [file.path, file.insertions, file.deletions])).toEqual(visible(packet.units).map(unit => [unit.path, unit.insertions, unit.deletions]));
  expect(brief.excluded.map(item => item.path)).toEqual(visible(packet.excluded).map(item => item.path));
  // The packet's reason names, verbatim, for the binary, the lockfile and the linguist-generated file.
  expect(packet.excluded.map(item => item.reason).sort()).toEqual(["binary", "generated", "generated"]);
  expect(brief.excluded.map(item => [item.path, item.reason])).toEqual(visible(packet.excluded).map(item => [item.path, item.reason]));
  expect(brief.excluded.find(item => item.path === "bun.lock")!.reason).toBe(packet.excluded.find(item => item.path === "bun.lock")!.reason);
  expect(brief.excluded.find(item => item.path === "gen.js")!.reason).toBe(packet.excluded.find(item => item.path === "gen.js")!.reason);
  expect(brief.withheld).toBe(1);
  // Rule groups are the packet's `appliesTo`, with REVIEW.md first.
  const scoped = packet.rules.find(rule => rule.name === "src-rules.md")!;
  expect(brief.ruleGroups.find(group => group.sources.includes("src-rules.md"))!.paths.sort()).toEqual([...scoped.appliesTo].sort());
  expect(brief.ruleGroups.every(group => group.sources[0] === "REVIEW.md")).toBe(true);
});

test("a PR-linked brief builds its AREV packet with that PR (#1983)", () => {
  const { dir, head } = fixture();
  const home = scratch("ahub-brief-home-");
  const saved = process.env.AGENTHUB_HOME;
  process.env.AGENTHUB_HOME = home;
  try {
    const subjects: Array<ReturnType<typeof buildPacket>["packet"]["subject"]> = [];
    const capture: typeof buildPacket = (cwd, request) => {
      const bundle = buildPacket(cwd, request);
      subjects.push(bundle.packet.subject);
      return bundle;
    };
    expect(buildReviewBrief(dir, head, policy, { pr: 42, buildPacket: capture })).toMatchObject({ head });
    expect(buildReviewBrief(dir, head, policy, { buildPacket: capture })).toMatchObject({ head });
    expect(buildReviewBrief(dir, head, policy, { pr: 42, private: true, buildPacket: capture })).toMatchObject({ head });
    expect(subjects.map(subject => subject.pr)).toEqual([42, undefined]);
  } finally {
    if (saved === undefined) delete process.env.AGENTHUB_HOME; else process.env.AGENTHUB_HOME = saved;
  }
});

test("a private task builds no packet and the review home stays unchanged", () => {
  const { dir, head } = fixture();
  const home = scratch("ahub-brief-home-");
  const saved = process.env.AGENTHUB_HOME;
  process.env.AGENTHUB_HOME = home;
  try {
    const before = readdirSync(home);
    const brief = buildReviewBrief(dir, head, policy, { private: true }) as ReviewBrief;
    const publicBrief = buildReviewBrief(dir, head, policy) as ReviewBrief;
    expect("unavailable" in brief).toBe(false);
    // The hub-local classification is what a private task keeps, and it agrees with the packet's on the public fixture.
    expect(brief.reviewable).toEqual(publicBrief.reviewable);
    // A private brief keeps the hub's own labels ("lockfile", "generated (linguist-generated)"); the paths agree.
    expect(brief.excluded.map(item => item.path)).toEqual(publicBrief.excluded.map(item => item.path));
    expect(brief.ruleGroups).toEqual(publicBrief.ruleGroups);
    expect(readdirSync(home)).toEqual(before);
    expect(existsSync(join(home, "review"))).toBe(false);
  } finally {
    if (saved === undefined) delete process.env.AGENTHUB_HOME; else process.env.AGENTHUB_HOME = saved;
  }
});

test("a subject over AREV's packet limit gives an unavailable brief that names AREV's cause, screened by the hub policy", () => {
  const { dir } = fixture();
  const git = (...args: string[]) => spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
  git("checkout", "-qb", "big", "main");
  // 45 files of about 190 KiB each: each fits the per-file limit, together they exceed the packet's 8 MiB.
  for (let i = 0; i < 45; i++) writeFileSync(join(dir, `big${i}.txt`), Array.from({ length: 4000 }, (_, n) => `line ${i} ${n} ${"x".repeat(36)}`).join("\n") + "\n");
  git("add", "."); git("commit", "-qm", "big");
  const head = git("rev-parse", "HEAD").stdout.trim();
  git("checkout", "-q", "main");
  const brief = buildReviewBrief(dir, head, policy);
  expect("unavailable" in brief).toBe(true);
  const reason = (brief as { unavailable: string }).unavailable;
  expect(reason).toContain("could not be built:");
  expect(reason).toMatch(/exceed|limit|MiB/i);
  // A cause the policy will not name falls back to the fixed text with the next step.
  const screened = buildReviewBrief(dir, head, { ...policy, nameable: text => !/MiB|exceed/i.test(text) }) as { unavailable: string };
  expect(screened.unavailable).toContain("run arev packet for that range");
  expect(screened.unavailable).toMatch(/origin\/main\.\.[a-f0-9]{40}/);
  expect(screened.unavailable).not.toContain("<n>");
});

test("#2461 default-target and unlinked brief packets retain their original IDs", () => {
  const { dir, head, git } = fixture();
  const baseHead = git("rev-parse", "origin/main");
  for (const pr of [undefined, 42]) {
    const ids: string[] = [];
    const expected = buildPacket(dir, { kind: "range", base: "origin/main", head, pr }).packet.id;
    const brief = buildReviewBrief(dir, head, policy, {
      pr, target: pr === undefined ? undefined : { baseHead, baseRef: "main" },
      buildPacket(cwd, request) {
        const bundle = buildPacket(cwd, request);
        ids.push(bundle.packet.id);
        return bundle;
      },
    });
    expect(brief).toMatchObject({ head, mergeBase: baseHead });
    expect(ids).toEqual([expected]);
  }
});

test("#2461 a linked brief with an unknown or unfetched target cannot fall back to main", () => {
  const { dir, head } = fixture();
  for (const target of [null, { baseHead: "d".repeat(40), baseRef: "stack" }]) {
    expect(buildReviewBrief(dir, head, policy, { pr: 42, target })).toHaveProperty("unavailable");
  }
});

test("#2461 an invalid target names the branch correction and refresh", () => {
  const { dir, head, git } = fixture();
  const target = { baseHead: git("rev-parse", "origin/main"), baseRef: "bad..branch" };
  expect(buildReviewBrief(dir, head, policy, { pr: 42, target })).toMatchObject({
    unavailable: expect.stringMatching(/correct the PR base branch.*ahub sdlc status/i),
  });
});

for (const baseRef of ["-topic", "topic/token=" + "x".repeat(12)]) {
  test("#2461 a full Git ref rejected by AREV cannot supply a brief for " + baseRef.split("=")[0], () => {
    const { dir, head, git } = fixture();
    const baseHead = git("rev-parse", "origin/main");
    git("update-ref", "refs/remotes/origin/" + baseRef, baseHead);
    const brief = buildReviewBrief(dir, head, policy, { pr: 42, target: { baseHead, baseRef } });
    expect(brief).toMatchObject({ unavailable: expect.stringContaining("invalid PR target branch") });
  });
}

test("#2478 the stricter hub screen explains a valid branch without disclosing it", () => {
  const { dir, head, git } = fixture();
  // AREV 0.25 exempts a lowercase word with trailing prose punctuation.
  const baseRef = "topic/token=abcdefgh,", baseHead = git("rev-parse", "origin/main");
  git("update-ref", "refs/remotes/origin/" + baseRef, baseHead);
  const brief = buildReviewBrief(dir, head, policy, { pr: 42, target: { baseRef, baseHead } });
  expect(brief).toMatchObject({ unavailable: expect.stringMatching(/hub.*stricter.*AREV/i) });
  expect(JSON.stringify(brief)).not.toContain(baseRef);
});

test("#2461 a stacked review brief pins the reported target and its tracked branch", () => {
  const { dir, head, git } = fixture();
  const baseHead = git("rev-parse", "origin/main");
  git("update-ref", "refs/remotes/origin/topic/stack", baseHead);
  const target = { baseHead, baseRef: "topic/stack" };
  const brief = buildReviewBrief(dir, head, policy, { pr: 42, target });
  expect(brief).toMatchObject({ base: baseHead, baseRef: target.baseRef, mergeBase: baseHead });
  git("update-ref", "-d", "refs/remotes/origin/topic/stack");
  expect(buildReviewBrief(dir, head, policy, { pr: 42, target })).toHaveProperty("unavailable");
});
