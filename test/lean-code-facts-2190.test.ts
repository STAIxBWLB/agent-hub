import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodeFacts, type CodeFactResult, type CodeSymbol } from "../src/hub/code-facts.ts";
import { decodeLeanPrContext, prepareLeanPrContext } from "../src/hub/lean-code-facts.ts";
import { buildReviewBrief, renderReviewBrief, withCodeSymbols, type ReviewBrief } from "../src/hub/review-brief.ts";
import { sdlcConfig } from "../src/hub/sdlc.ts";
import { until5000MsAt10Ms } from "./helpers/until.ts";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const dispose of cleanup.splice(0).reverse()) dispose(); });
const SHA = /^[a-f0-9]{40}$/;
const skipped = { unsupported_language: 0, unsupported_kind: 0, size: 0, encoding: 0, python_indentation: 0 };
const primitives = {
  maxOutput: 256 * 1024, maxSymbols: 256,
  text: (value: unknown, cap = 512): value is string => typeof value === "string" && !!value && Buffer.byteLength(value) <= cap && !/[\p{Cc}\p{Cf}]/u.test(value),
  pathName: (value: unknown): value is string => primitives.text(value, 2048) && !value.includes("\\") && !value.startsWith("/") && !value.split("/").some(part => !part || [".", "..", ".git"].includes(part)),
};

function answer(root: string, base: string, head: string, symbols: unknown[] = [{ name: "added", kind: "fn", path: "a.ts", line: 2, end_line: 2, ambiguous: false }]) {
  return { v: 1, kind: "lean.facts", query: { verb: "pr-context", arg: base, scope: "changed-lines" }, status: "known", root, head, engine: "native 0.5.0", symbols, floor: true, base, skipped };
}

function fixture(options: { large?: boolean; suite?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "ahub-lean-facts-")), repo = join(root, "repo"), bin = join(root, "bin"), record = join(root, "record.jsonl");
  mkdirSync(repo); mkdirSync(bin); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) => {
    const result = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
    expect(result.status).toBe(0); return result.stdout.trim();
  };
  git("init", "-qb", "main"); writeFileSync(join(repo, "a.ts"), "export function retained() {}\n"); git("add", "."); git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD"); git("update-ref", "refs/remotes/origin/main", base); git("checkout", "-qb", "work");
  writeFileSync(join(repo, "a.ts"), "export function retained() {}\nexport function added() {}\n");
  if (options.large) writeFileSync(join(repo, "large.bin"), Buffer.alloc(33 * 1024 * 1024, 7));
  git("add", "."); git("commit", "-qm", "head"); const head = git("rev-parse", "HEAD"); git("checkout", "-q", "main");
  const target = join(root, options.suite ? "suite" : "alean-target");
  const script = `#!${process.execPath}\nimport { appendFileSync, readFileSync, writeFileSync } from "node:fs";\nconst args=process.argv.slice(2);appendFileSync(${JSON.stringify(record)},JSON.stringify({args,cwd:process.cwd()})+"\\n");\nif(args[0]==="--version"){console.log(process.env.FAKE_ALEAN_MODE==="obsolete"?"alean 0.4.9":process.env.FAKE_ALEAN_MODE==="malformed"?"alean 0.5":"alean "+(process.env.FAKE_ALEAN_POINTER?readFileSync(process.env.FAKE_ALEAN_POINTER,"utf8").trim():process.env.FAKE_ALEAN_VERSION||"0.5.0"));process.exit(0);}\nconst root=args[args.indexOf("--root")+1],base=args[2],head=args[args.indexOf("--rev")+1];\nif(["timeout","priority"].includes(process.env.FAKE_ALEAN_MODE)&&process.env.FAKE_ALEAN_HANG_HEAD===head){writeFileSync(process.env.FAKE_ALEAN_MARKER,String(process.pid));await Bun.sleep(30000);}\nconst skipped={unsupported_language:0,unsupported_kind:0,size:0,encoding:0,python_indentation:0};\nlet symbols=[{name:"added"+(process.env.FAKE_ALEAN_POINTER?"_"+readFileSync(process.env.FAKE_ALEAN_POINTER,"utf8").trim():""),kind:"fn",path:"a.ts",line:2,end_line:2,ambiguous:false}];\nif(process.env.FAKE_ALEAN_MODE==="symbols-256"||process.env.FAKE_ALEAN_MODE==="symbols-257"){const n=process.env.FAKE_ALEAN_MODE==="symbols-256"?256:257;symbols=Array.from({length:n},(_,i)=>({name:"s"+i,kind:"fn",path:"a.ts",line:i+1,end_line:i+1,ambiguous:false}));}\nconst out={v:1,kind:"lean.facts",query:{verb:"pr-context",arg:base,scope:"changed-lines"},status:"known",root,head,engine:"native "+(process.env.FAKE_ALEAN_MODE==="obsolete"?"0.4.9":process.env.FAKE_ALEAN_MODE==="engine-differs"?"0.5.9":process.env.FAKE_ALEAN_POINTER?readFileSync(process.env.FAKE_ALEAN_POINTER,"utf8").trim():process.env.FAKE_ALEAN_VERSION||"0.5.0"),symbols,floor:true,base,skipped};\nif(process.env.FAKE_ALEAN_MODE==="wrong-root")out.root="/private";\nif(process.env.FAKE_ALEAN_MODE==="wrong-head")out.head="0".repeat(40);\nif(process.env.FAKE_ALEAN_MODE==="wrong-base")out.base="0".repeat(40);\nif(process.env.FAKE_ALEAN_MODE==="wrong-scope")out.query.scope="file";\nif(process.env.FAKE_ALEAN_MODE==="invalid-json"){console.log("not json");process.exit(0);}\nif(process.env.FAKE_ALEAN_MODE==="overflow"){console.log(" ".repeat(256*1024+1));process.exit(0);}\nconsole.log(JSON.stringify(out));\n`;
  writeFileSync(target, script); chmodSync(target, 0o755);
  const command = join(bin, "alean"); if (options.suite) symlinkSync(target, command); else writeFileSync(command, script), chmodSync(command, 0o755);
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
  const facts = (mode?: string, timeoutMs?: number) => new CodeFacts({ env: { ...env, ...(mode ? { FAKE_ALEAN_MODE: mode } : {}) }, timeoutMs });
  return { root, repo, bin, record, base, head, git, env, facts, target };
}

function known(result: CodeFactResult<CodeSymbol[]>): CodeSymbol[] {
  expect(result.state).toBe("known"); return result.state === "known" ? result.value : [];
}

test("lean SDLC mode is additive, off by default and closed", () => {
  expect(sdlcConfig(undefined)).toEqual({ mode: "off", requiredChecks: [], stages: ["spec", "plan", "implement", "review", "verify", "merge", "release"] });
  expect(sdlcConfig({ mode: "advise" }).lean).toBeUndefined();
  expect(sdlcConfig({ lean: {} }).lean).toEqual({ mode: "off" });
  expect(sdlcConfig({ lean: { mode: "advise" } }).lean).toEqual({ mode: "advise" });
  expect(() => sdlcConfig({ lean: { mode: "enforce" } })).toThrow("expected off or advise");
  expect(() => sdlcConfig({ lean: { mode: "off", path: "alean" } })).toThrow("unknown field");
});

test("alean changed-line facts need no tree and ignore a dirty checkout at another commit", async () => {
  const f = fixture({ large: true }), facts = f.facts();
  try {
    const brief: ReviewBrief = { head: f.head, base: f.base, mergeBase: f.base, reviewable: [{ path: "a.ts", status: "M" }], excluded: [], withheld: 0, rules: [], rulesMissing: [], ruleGroups: [], unlisted: [] };
    writeFileSync(join(f.repo, "a.ts"), "dirty and untracked input\n");
    const result = await facts.changedSymbolsLean(f.repo, f.repo, f.base, f.head, ["a.ts"]);
    expect(known(result)).toMatchObject([{ name: "added", path: "a.ts", line: 2, endLine: 2 }]);
    expect(result).toMatchObject({ provider: "alean", complete: true });
    expect(f.git("worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
    expect(readFileSync(f.record, "utf8")).toContain("pr-context");
    expect(readFileSync(f.record, "utf8")).toContain("--changed-lines");
    const rendered = renderReviewBrief(withCodeSymbols(brief, result, [], () => true));
    expect(rendered).toContain("alean 0.5.0, changed-lines; advisory"); expect(rendered).toContain("added (fn, lines 2..2"); expect(rendered).toContain("Coverage: pass hub_review");
  } finally { await facts.close(); }
});

test("off-style private input, a missing binary and a repository-local alias launch no alean", async () => {
  const f = fixture(), missing = new CodeFacts({ env: { ...f.env, PATH: f.root } });
  try {
    expect(await f.facts().changedSymbolsLean(f.repo, f.repo, f.base, f.head, ["a.ts"], { private: true })).toEqual({ state: "unknown", provider: "alean" });
    expect(existsSync(f.record)).toBe(false);
    expect(await missing.changedSymbolsLean(f.repo, f.repo, f.base, f.head, ["a.ts"])).toEqual({ state: "unknown", provider: "alean" });
    expect(existsSync(f.record)).toBe(false);
    symlinkSync(f.target, join(f.repo, "alean"));
    const local = new CodeFacts({ env: { ...f.env, PATH: f.repo } });
    expect(await local.changedSymbolsLean(f.repo, f.repo, f.base, f.head, ["a.ts"])).toEqual({ state: "unknown", provider: "alean" });
    expect(existsSync(f.record)).toBe(false);
  } finally { await missing.close(); }
});

test("a Suite-style external launcher works and cache identity includes head and scope", async () => {
  const f = fixture({ suite: true }), facts = f.facts();
  try {
    expect(known(await facts.changedSymbolsLean(f.repo, f.repo, f.base, f.head, ["a.ts"]))).toHaveLength(1);
    const before = readFileSync(f.record, "utf8");
    expect((await facts.changedSymbols(f.repo, f.base, f.head)).state).toBe("unknown");
    expect(known(await facts.changedSymbolsLean(f.repo, f.repo, f.base, f.head, ["a.ts"]))).toHaveLength(1);
    expect(readFileSync(f.record, "utf8")).toBe(before);
    const other = f.git("commit", "-qm", "empty", "--allow-empty"), next = f.git("rev-parse", "HEAD");
    expect(other).not.toBe(next); expect(SHA.test(next)).toBe(true);
    expect(await facts.changedSymbolsLean(f.repo, f.repo, f.base, next, ["b.ts"])).toEqual({ state: "unknown", provider: "alean" });
    expect(readFileSync(f.record, "utf8").trim().split("\n").length).toBeGreaterThan(before.trim().split("\n").length);
  } finally { await facts.close(); }
});

for (const mode of ["wrong-root", "wrong-head", "wrong-base", "wrong-scope", "invalid-json", "obsolete", "overflow"]) {
  test(`alean ${mode} is coarse unavailable evidence`, async () => {
    const f = fixture(), facts = f.facts(mode);
    try {
      expect(await facts.changedSymbolsLean(f.repo, f.repo, f.base, f.head, ["a.ts"])).toEqual({ state: "unknown", provider: "alean" });
      expect(f.git("worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
      if (mode === "obsolete") expect(readFileSync(f.record, "utf8")).not.toContain("pr-context");   // refused on the version, before the facts command
    } finally { await facts.close(); }
  });
}

test("closing cancels an active alean process without retaining a tree", async () => {
  const f = fixture(), marker = join(f.root, "active.pid");
  const facts = new CodeFacts({ env: { ...f.env, FAKE_ALEAN_MODE: "timeout", FAKE_ALEAN_HANG_HEAD: f.head, FAKE_ALEAN_MARKER: marker } });
  let pending: Promise<CodeFactResult<CodeSymbol[]>> | undefined;
  try {
    pending = facts.changedSymbolsLean(f.repo, f.repo, f.base, f.head, ["a.ts"]);
    await until5000MsAt10Ms(() => existsSync(marker));
    await facts.close();
    expect(await pending).toEqual({ state: "unknown", provider: "alean" });
    const pid = readFileSync(marker, "utf8"), stat = spawnSync("ps", ["-p", pid, "-o", "stat="], { encoding: "utf8" });
    expect(stat.stdout.trim() === "" || stat.stdout.trim().startsWith("Z")).toBe(true);
    expect(f.git("worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
  } finally { await facts.close(); if (pending) await pending; }
});

test("ordinary review evidence preempts an optional alean lookup and preserves the new query", async () => {
  const f = fixture(), marker = join(f.root, "optional.pid"); f.git("commit", "-qm", "next", "--allow-empty"); const next = f.git("rev-parse", "HEAD");
  const facts = new CodeFacts({ env: { ...f.env, FAKE_ALEAN_MODE: "priority", FAKE_ALEAN_HANG_HEAD: f.head, FAKE_ALEAN_MARKER: marker } });
  let optional: Promise<CodeFactResult<CodeSymbol[]>> | undefined;
  try {
    optional = facts.changedSymbolsLean(f.repo, f.repo, f.base, f.head, ["a.ts"], { priority: "optional" });
    await until5000MsAt10Ms(() => existsSync(marker));
    const required = await facts.changedSymbolsLean(f.repo, f.repo, f.base, next, ["a.ts"]);
    expect(known(required)).toHaveLength(1);
    expect(await optional).toEqual({ state: "unknown", provider: "alean" });
  } finally { await facts.close(); if (optional) await optional; }
});

test("alean keeps the 5 s process ceiling when configured above it", async () => {
  const f = fixture(), facts = f.facts(undefined, 5001), realSetTimeout = globalThis.setTimeout, deadlines: (number | undefined)[] = [];
  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => { deadlines.push(ms); return realSetTimeout(fn, ms, ...args); }) as unknown as typeof setTimeout;
  try {
    expect(known(await facts.changedSymbolsLean(f.repo, f.repo, f.base, f.head, ["a.ts"]))).toHaveLength(1);
    expect(deadlines.filter(ms => ms === 5000).length).toBeGreaterThanOrEqual(2);
    expect(deadlines).not.toContain(5001);
  } finally { globalThis.setTimeout = realSetTimeout; await facts.close(); }
});

test("alean accepts 256 symbols and rejects 257 without changing review coverage", async () => {
  for (const [mode, state] of [["symbols-256", "known"], ["symbols-257", "unknown"]] as const) {
    const f = fixture(), facts = f.facts(mode);
    try { expect((await facts.changedSymbolsLean(f.repo, f.repo, f.base, f.head, ["a.ts"])).state).toBe(state); }
    finally { await facts.close(); }
  }
});

test("decoder enforces the byte boundary, spans, paths and skipped completeness", () => {
  const f = fixture(), input = prepareLeanPrContext(f.repo, f.repo, f.base, f.head, ["a.ts"], f.env, primitives);
  const valid = JSON.stringify(answer(f.repo, f.base, f.head)), raw = valid + " ".repeat(256 * 1024 - Buffer.byteLength(valid));
  expect(Buffer.byteLength(raw)).toBe(256 * 1024); expect(decodeLeanPrContext(raw, input, f.base, f.head, primitives, "0.5.0").complete).toBe(true);
  expect(() => decodeLeanPrContext(raw + " ", input, f.base, f.head, primitives, "0.5.0")).toThrow();
  const partial = answer(f.repo, f.base, f.head); partial.skipped = { ...skipped, size: 1 };
  expect(decodeLeanPrContext(JSON.stringify(partial), input, f.base, f.head, primitives, "0.5.0").complete).toBe(false);
  const omitted = answer(f.repo, f.base, f.head), incomplete: Record<string, unknown> = { ...skipped }; delete incomplete.encoding; omitted.skipped = incomplete as typeof omitted.skipped;
  expect(() => decodeLeanPrContext(JSON.stringify(omitted), input, f.base, f.head, primitives, "0.5.0")).toThrow();
  for (const symbol of [
    { name: "bad", kind: "fn", path: "../a.ts", line: 1, end_line: 1, ambiguous: false },
    { name: "bad", kind: "fn", path: "b.ts", line: 1, end_line: 1, ambiguous: false },
    { name: "bad", kind: "fn", path: "a.ts", line: 2, end_line: 1, ambiguous: false },
  ]) expect(() => decodeLeanPrContext(JSON.stringify(answer(f.repo, f.base, f.head, [symbol])), input, f.base, f.head, primitives, "0.5.0")).toThrow();
});

test("#2652 a positive nesting count keeps PR symbols as partial evidence", () => {
  const f = fixture(), input = prepareLeanPrContext(f.repo, f.repo, f.base, f.head, ["a.ts"], f.env, primitives);
  const decode = (counts: Record<string, unknown>) => decodeLeanPrContext(JSON.stringify({
    ...answer(f.repo, f.base, f.head), engine: "native 0.10.0", skipped: counts,
  }), input, f.base, f.head, primitives, "0.10.0");
  const legacy = decode(skipped);
  expect(legacy.complete).toBe(true);
  expect(legacy.items.map(item => item.name)).toEqual(["added"]);
  for (const nesting of [0, -1, 1.5, "1", null, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => decode({ ...skipped, nesting })).toThrow();
  }
  expect(() => decode({ ...skipped, other: 1 })).toThrow();
  expect(() => decode({ ...skipped, nesting: 1, other: 0 })).toThrow();
  const missing: Record<string, unknown> = { ...skipped, nesting: 1 };
  delete missing.encoding;
  expect(() => decode(missing)).toThrow();
  for (const nesting of [1, Number.MAX_SAFE_INTEGER]) {
    expect(decode({ ...skipped, nesting })).toEqual({ ...legacy, complete: false });
  }
});

test("alean metadata screening preserves the file brief and marks completeness unknown", () => {
  const f = fixture();
  const brief = buildReviewBrief(f.repo, f.head, { privatePath: () => false, nameable: () => true }) as ReviewBrief;
  const result: CodeFactResult<CodeSymbol[]> = { state: "known", provider: "alean", complete: false, value: [{ name: "added", kind: "fn", path: "a.ts", line: 2, endLine: 2, ambiguous: false, change: "unknown" }] };
  const projected = withCodeSymbols(brief, result, [], name => name !== "added"), out = renderReviewBrief(projected);
  expect(projected.reviewable).toEqual(brief.reviewable); expect(out).toContain("Evidence completeness: unknown"); expect(out).not.toContain("added (fn"); expect(out).toContain("Coverage: pass hub_review");
});

test("the review reader takes alean 0.5.0 or later, names the version in the brief, and refuses the rest", async () => {
  for (const version of ["0.5.0", "0.6.0", "0.7.0", "1.0.0"]) {
    const f = fixture(), facts = new CodeFacts({ env: { ...f.env, FAKE_ALEAN_VERSION: version } });
    try {
      const result = await facts.changedSymbolsLean(f.repo, f.repo, f.base, f.head, ["a.ts"]);
      expect(result).toMatchObject({ state: "known", provider: "alean", version });
      const brief: ReviewBrief = { head: f.head, base: f.base, mergeBase: f.base, reviewable: [{ path: "a.ts", status: "M" }], excluded: [], withheld: 0, rules: [], rulesMissing: [], ruleGroups: [], unlisted: [] };
      expect(renderReviewBrief(withCodeSymbols(brief, result, [], () => true))).toContain(`alean ${version}, changed-lines; advisory`);
    } finally { await facts.close(); }
  }
  for (const [mode, version] of [["obsolete", "0.4.9"], ["malformed", "0.5.0"], ["engine-differs", "0.6.0"]] as const) {
    const f = fixture(), facts = new CodeFacts({ env: { ...f.env, FAKE_ALEAN_MODE: mode, FAKE_ALEAN_VERSION: version } });
    try { expect(await facts.changedSymbolsLean(f.repo, f.repo, f.base, f.head, ["a.ts"])).toEqual({ state: "unknown", provider: "alean" }); } finally { await facts.close(); }
  }
  const f = fixture(), input = prepareLeanPrContext(f.repo, f.repo, f.base, f.head, ["a.ts"], f.env, primitives);
  expect(() => decodeLeanPrContext(JSON.stringify(answer(f.repo, f.base, f.head)), input, f.base, f.head, primitives, "0.6.0")).toThrow();   // engine says 0.5.0
});

test("moving pkgs/alean/current behind an unchanged Suite launcher changes the identity and refuses a stale answer", async () => {
  const f = fixture(), suite = join(f.root, "asuite"), pointer = join(f.root, "pointer");
  const script = readFileSync(join(f.bin, "alean"), "utf8");
  mkdirSync(join(suite, "bin"), { recursive: true }); mkdirSync(join(suite, "pkgs", "alean", "v5"), { recursive: true }); mkdirSync(join(suite, "pkgs", "alean", "v6"), { recursive: true });
  writeFileSync(join(suite, "bin", ".asuite-launcher"), script); chmodSync(join(suite, "bin", ".asuite-launcher"), 0o755);
  const cmd = join(f.bin, "alean"); rmSync(cmd); symlinkSync(join(suite, "bin", ".asuite-launcher"), cmd);
  const current = join(suite, "pkgs", "alean", "current"), move = (to: string) => { rmSync(current, { force: true }); symlinkSync(to, current); };
  writeFileSync(pointer, "0.5.0"); move(join(suite, "pkgs", "alean", "v5"));
  const env = { ...f.env, FAKE_ALEAN_POINTER: pointer };
  const identity = () => prepareLeanPrContext(f.repo, f.repo, f.base, f.head, ["a.ts"], env, primitives).identity;
  const names = (r: CodeFactResult<CodeSymbol[]>) => r.state === "known" ? r.value.map(s => s.name) : [];
  const before = identity(), facts = new CodeFacts({ env });
  try {
    expect(identity()).toBe(before);
    expect(existsSync(f.record)).toBe(false);                                // building the identity starts no process
    expect(names(await facts.changedSymbolsLean(f.repo, f.repo, f.base, f.head, ["a.ts"]))).toEqual(["added_0.5.0"]);
    const launcher = readFileSync(join(suite, "bin", ".asuite-launcher"));
    writeFileSync(pointer, "0.6.0"); move(join(suite, "pkgs", "alean", "v6"));       // launcher and alean link bytes are untouched
    expect(readFileSync(join(suite, "bin", ".asuite-launcher")).equals(launcher)).toBe(true);
    expect(identity()).not.toBe(before);
    const after = await facts.changedSymbolsLean(f.repo, f.repo, f.base, f.head, ["a.ts"]);
    expect(after).toMatchObject({ state: "known", version: "0.6.0" }); expect(names(after)).toEqual(["added_0.6.0"]);
    rmSync(current);                                                                  // an unreadable link gives unknown
    expect(() => identity()).toThrow();
    expect(await facts.changedSymbolsLean(f.repo, f.repo, f.base, f.head, ["a.ts"])).toEqual({ state: "unknown", provider: "alean" });
  } finally { await facts.close(); }
});

test("a move of pkgs/alean/current during a read gives unknown", async () => {
  const f = fixture(), suite = join(f.root, "asuite"), gate = join(f.root, "gate");
  mkdirSync(join(suite, "bin"), { recursive: true }); mkdirSync(join(suite, "pkgs", "alean", "a"), { recursive: true }); mkdirSync(join(suite, "pkgs", "alean", "b"), { recursive: true });
  const script = readFileSync(join(f.bin, "alean"), "utf8").replace('const root=', `while(await Bun.file(${JSON.stringify(gate)}).exists())await Bun.sleep(20);\nconst root=`);
  writeFileSync(join(suite, "bin", ".asuite-launcher"), script); chmodSync(join(suite, "bin", ".asuite-launcher"), 0o755);
  const cmd = join(f.bin, "alean"); rmSync(cmd); symlinkSync(join(suite, "bin", ".asuite-launcher"), cmd);
  const current = join(suite, "pkgs", "alean", "current"); symlinkSync(join(suite, "pkgs", "alean", "a"), current);
  writeFileSync(gate, "");
  const facts = new CodeFacts({ env: f.env });
  try {
    const pending = facts.changedSymbolsLean(f.repo, f.repo, f.base, f.head, ["a.ts"]);
    await until5000MsAt10Ms(() => existsSync(f.record) && readFileSync(f.record, "utf8").includes("pr-context"));
    rmSync(current); symlinkSync(join(suite, "pkgs", "alean", "b"), current); rmSync(gate);
    expect(await pending).toEqual({ state: "unknown", provider: "alean" });
  } finally { await facts.close(); }
});
