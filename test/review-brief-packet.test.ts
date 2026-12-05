import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPacket } from "@staix/agent-review/core";
import { buildReviewBrief, type ReviewBrief } from "../src/hub/review-brief.ts";

// #1874 V4: the brief's file list, exclusions and rule groups are the AREV packet's for the same head and merge base.
const cleanup: (() => void)[] = [];
afterEach(() => { for (const f of cleanup.splice(0).reverse()) f(); });
const scratch = (prefix: string) => { const dir = mkdtempSync(join(tmpdir(), prefix)); cleanup.push(() => rmSync(dir, { recursive: true, force: true })); return dir; };
const policy = { privatePath: (path: string) => path === "private.txt", nameable: () => true };

function fixture() {
  const dir = scratch("ahub-brief-packet-");
  const git = (...args: string[]) => {
    const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    return r.stdout.trim();
  };
  git("init", "-q", "-b", "main");
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "REVIEW.md"), "# Review\nROOT_RULES\n");
  writeFileSync(join(dir, "src-rules.md"), "SRC_RULES\n");
  writeFileSync(join(dir, ".gitattributes"), "gen.js linguist-generated\nsrc/** ahub-review-rules=src-rules.md\n");
  writeFileSync(join(dir, "src/a.ts"), "export const a = 1;\n");
  writeFileSync(join(dir, "old-name.md"), "moved text that stays the same across the rename\n".repeat(4));
  git("add", "."); git("commit", "-qm", "base");
  git("update-ref", "refs/remotes/origin/main", "main");
  git("checkout", "-qb", "work");
  writeFileSync(join(dir, "src/a.ts"), "export const a = 2;\nexport const b = 3;\n");
  writeFileSync(join(dir, "src/b.ts"), "export const b = 1;\n");
  writeFileSync(join(dir, "gen.js"), "generated();\n");
  writeFileSync(join(dir, "bun.lock"), "{}\n");
  writeFileSync(join(dir, "private.txt"), "PRIVATE\n");
  writeFileSync(join(dir, "blob.bin"), Buffer.from([0, 1, 2, 0, 255, 0]));
  git("mv", "old-name.md", "new-name.md");
  git("add", "."); git("commit", "-qm", "work");
  const head = git("rev-parse", "HEAD");
  git("checkout", "-q", "main");
  return { dir, head };
}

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
