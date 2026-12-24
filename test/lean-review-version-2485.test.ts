import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Task } from "../src/hub/board.ts";
import { CodeFacts, type CodeFactResult, type CodeSymbol } from "../src/hub/code-facts.ts";
import { LeanReview } from "../src/hub/lean-review.ts";
import type { ReviewBrief } from "../src/hub/review-brief.ts";

// #2485 review findings: the alean version is read once per review, through the managed query slot, and never leaves an answer behind.
const cleanup: (() => void)[] = [];
afterEach(() => { for (const dispose of cleanup.splice(0).reverse()) dispose(); });
const unknown = { state: "unknown", provider: "alean" } as const;

const alean = `#!${process.execPath}
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2), dir = process.env.FAKE_DIR!;
const mode = readFileSync(dir + "/mode", "utf8").trim();
appendFileSync(dir + "/record", JSON.stringify(args[0] === "--version" ? "version" : "facts") + "\\n");
if (args[0] === "--version") {
  if (mode === "fail") process.exit(1);
  if (mode === "hang") { writeFileSync(dir + "/pid", String(process.pid)); await Bun.sleep(30000); }
  console.log("alean " + mode); process.exit(0);
}
const root = args[args.indexOf("--root") + 1], base = args[2], head = args[args.indexOf("--rev") + 1];
while (existsSync(dir + "/gate")) await Bun.sleep(20);
const skipped = { unsupported_language: 0, unsupported_kind: 0, size: 0, encoding: 0, python_indentation: 0 };
console.log(JSON.stringify({ v: 1, kind: "lean.facts", query: { verb: "pr-context", arg: base, scope: "changed-lines" }, status: "known", root, head,
  engine: "native " + mode, symbols: [{ name: "added_" + mode, kind: "fn", path: "a.ts", line: 2, end_line: 2, ambiguous: false }], floor: true, base, skipped }));
`;

function fixture(options: { alean?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "ahub-lean-version-")), repo = join(root, "repo"), bin = join(root, "bin"), dir = join(root, "state");
  mkdirSync(repo); mkdirSync(bin); mkdirSync(dir); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) => {
    const result = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
    expect(result.status).toBe(0); return result.stdout.trim();
  };
  git("init", "-qb", "main"); writeFileSync(join(repo, "a.ts"), "export function retained() {}\n"); git("add", "."); git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(repo, "a.ts"), "export function retained() {}\nexport function added() {}\n"); git("add", "."); git("commit", "-qm", "head");
  const head = git("rev-parse", "HEAD");
  writeFileSync(join(dir, "mode"), "0.5.0");
  if (options.alean !== false) { const target = join(bin, "alean"); writeFileSync(target, alean); chmodSync(target, 0o755); }
  const env = { ...process.env, PATH: `${bin}:/usr/bin:/bin`, FAKE_DIR: dir };
  const facts = new CodeFacts({ env });
  const brief: ReviewBrief = { head, base: "origin/main", mergeBase: base, reviewable: [{ path: "a.ts", status: "M" }], excluded: [], withheld: 0, rules: [], rulesMissing: [], ruleGroups: [], unlisted: [] };
  const task: Task = { id: 1, created: 1, updated: 2, title: "t", detail: "", class: "implement", owner: "codex", reviewer: null, state: "in_review", refs: { commit: head }, rejections: 0, signals: [], history: [] };
  // No background quality delta: it would start a child after the test removed its directory.
  const review = (tasks: Map<number, Task>, wrapped: Partial<CodeFacts> = {}) =>
    new LeanReview({ facts: { leanIdentity: facts.leanIdentity.bind(facts), changedSymbolsLean: facts.changedSymbolsLean.bind(facts), selectLeanVersion: facts.selectLeanVersion.bind(facts), ...wrapped }, get: id => tasks.get(id), observations: new Map(), allowed: () => true, policy: () => 1, eligible: () => true });
  const lean = review(new Map([[1, task]]));
  const mode = (value: string) => writeFileSync(join(dir, "mode"), value);
  const calls = () => existsSync(join(dir, "record")) ? readFileSync(join(dir, "record"), "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as string) : [];
  const direct = () => facts.changedSymbolsLean(repo, repo, base, head, ["a.ts"]);
  return { repo, base, head, facts, brief, task, lean, mode, calls, direct, dir, review };
}
const names = (result: CodeFactResult<CodeSymbol[]>) => result.state === "known" ? result.value.map(symbol => symbol.name) : [];

test("a failed first version probe leaves no key, and a later success never revives an old answer across a version switch (#2485)", async () => {
  const f = fixture();
  try {
    f.mode("fail");
    await f.lean.prepare(f.task, f.repo, f.brief);
    expect(f.lean.lookup(f.task, f.repo, f.brief)).toEqual(unknown);
    expect(f.calls()).toEqual(["version"]);                                                      // no facts read after the failed probe
    f.mode("0.5.0");
    expect(names(await f.direct())).toEqual(["added_0.5.0"]);                                    // a call that selects its own version is answered once, never retained
    f.mode("fail");
    expect(await f.direct()).toEqual(unknown);                                                   // the failed probe is not answered from a cache
    await f.lean.prepare(f.task, f.repo, f.brief);
    expect(f.lean.lookup(f.task, f.repo, f.brief)).toEqual(unknown);
    f.mode("0.6.0");
    await f.lean.prepare(f.task, f.repo, f.brief);                                               // a version selected for this review is read and served
    expect(names(f.lean.lookup(f.task, f.repo, f.brief))).toEqual(["added_0.6.0"]);
    f.mode("fail");
    await f.lean.prepare(f.task, f.repo, f.brief);
    expect(f.lean.lookup(f.task, f.repo, f.brief)).toEqual(unknown);
    expect(await f.direct()).toEqual(unknown);
  } finally { await f.facts.close(); }
}, 30000);

test("alean absent from PATH leaves the review guard live, so the ripwire and memory evidence is not skipped (#2485)", async () => {
  const f = fixture({ alean: false });
  try {
    expect(["/usr/bin", "/bin"].some(dir => existsSync(join(dir, "alean")))).toBe(false);
    const current = await f.lean.prepare(f.task, f.repo, f.brief);
    expect(current()).toBe(true);                                                                // the daemon's prepare path continues past this guard
    expect(f.lean.lookup(f.task, f.repo, f.brief)).toEqual(unknown);
    // The daemon's prepare path stops at `current && !current()`: a live guard is what lets it go on to the ripwire symbols and the memory nodes.
    expect(current()).toBe(true);
    expect(f.calls()).toEqual([]);                                                               // no alean process ran
  } finally { await f.facts.close(); }
}, 30000);

test("close() during a hanging version command waits until the child has stopped (#2485)", async () => {
  const f = fixture();
  f.mode("hang");
  const pending = f.lean.prepare(f.task, f.repo, f.brief);
  for (let i = 0; i < 400 && !existsSync(join(f.dir, "pid")); i++) await Bun.sleep(10);
  expect(existsSync(join(f.dir, "pid"))).toBe(true);
  const pid = Number(readFileSync(join(f.dir, "pid"), "utf8"));
  await f.facts.close();
  const stat = spawnSync("ps", ["-p", String(pid), "-o", "stat="], { encoding: "utf8" }).stdout.trim();
  expect(stat === "" || stat.startsWith("Z")).toBe(true);                                        // stopped before close() returned
  expect((await pending)()).toBe(true);
  expect(f.lean.lookup(f.task, f.repo, f.brief)).toEqual(unknown);
}, 30000);

test("a busy probe of one review leaves another review's selection and guard alone (#2485)", async () => {
  const f = fixture(), other: Task = { ...f.task, id: 2 }, lean = f.review(new Map([[1, f.task], [2, other]]));
  try {
    writeFileSync(join(f.dir, "gate"), "");                                                      // review A's facts read stays open
    const first = lean.prepare(f.task, f.repo, f.brief);
    for (let i = 0; i < 400 && !f.calls().includes("facts"); i++) await Bun.sleep(10);
    expect(f.calls()).toContain("facts");
    const second = await lean.prepare(other, f.repo, f.brief);                                   // the slot is busy: B's version is unknown, for B only
    expect(second()).toBe(true);
    expect(lean.lookup(other, f.repo, f.brief)).toEqual(unknown);
    unlinkSync(join(f.dir, "gate"));
    const current = await first;
    expect(current()).toBe(true);                                                                // A's key never changed, so its observation is stored
    expect(names(lean.lookup(f.task, f.repo, f.brief))).toEqual(["added_0.5.0"]);
  } finally { await f.facts.close(); }
}, 30000);

test("a change to the task during the version probe revokes the old submission instead of becoming its baseline (#2485)", async () => {
  const f = fixture(), stored: Task = { ...f.task, history: [] };
  let probe!: () => void;
  const waiting = new Promise<void>(resolve => { probe = resolve; });
  const lean = f.review(new Map([[1, stored]]), {
    selectLeanVersion: async (root: string, head: string) => { const selection = await f.facts.selectLeanVersion(root, head); await waiting; return selection; },
  });
  try {
    const pending = lean.prepare(f.task, f.repo, f.brief);
    for (let i = 0; i < 400 && !f.calls().includes("version"); i++) await Bun.sleep(10);
    stored.history = [{ at: 3, event: "accepted", by: "hub" } as Task["history"][number]];       // the stored history changes while the owner stays eligible
    probe();
    const current = await pending;
    expect(current()).toBe(false);
    expect(f.calls()).toEqual(["version"]);                                                      // no facts read for the old submission
    expect(lean.lookup(f.task, f.repo, f.brief)).toEqual(unknown);
    expect(lean.quality(f.task, f.repo, f.brief)).toBeUndefined();
  } finally { await f.facts.close(); }
}, 30000);
