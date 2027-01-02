import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore, memoryProjectKey } from "@staix/agent-mem";
import { memoryStaleAnchorsCommand } from "../src/cli/memory.ts";
import { CodeFacts } from "../src/hub/code-facts.ts";
import { decodeLeanLookup, leanLookup } from "../src/hub/lean-memory-facts.ts";
import { hubGitSync } from "../src/hub/git.ts";
import { deriveMemoryCodeOverlay } from "../src/hub/memory-code-overlay.ts";
import { resolveMemorySymbolNodes } from "../src/hub/memory-symbols.ts";

const head = "a".repeat(40), cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

function fixture(version = "0.5.0", engine = version, leanMemory = false) {
  const root = mkdtempSync(join(tmpdir(), "ahub-memory-facts-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo"), log = join(root, "calls"), bin = join(root, "bin");
  mkdirSync(bin); mkdirSync(repo);
  expect(hubGitSync(["-C", repo, "init", "-q"], { encoding: "utf8" }).status).toBe(0);
  const script = [
    "#!" + process.execPath,
    "import { appendFileSync } from 'node:fs';",
    "const args = process.argv.slice(2);",
    "appendFileSync(" + JSON.stringify(log) + ", JSON.stringify(args)+'\\n');",
    "if (args[0] === '--version') { console.log('alean " + version + "'); process.exit(0); }",
    "const [,verb] = args, scoped = args[2] === '--in', arg = args[scoped ? 4 : 2];",
    "const query = {verb, arg, ...(scoped && {in:args[3]})};",
    "const skipped = {unsupported_language:0,unsupported_kind:0,size:0,encoding:0,python_indentation:0};",
    "const answer = {kind:'lean.facts',v:1,query,root:args.at(-1),head:args.at(-3),engine:'native " + engine + "',skipped};",
    "if (arg.includes('partial')) skipped.size++;",
    "if (arg.includes('nested')) skipped.nesting = 1;",
    "if (arg.includes('incomplete')) delete skipped.encoding;",
    "if (arg.includes('wrong')) answer.head = 'b'.repeat(40);",
    "if (arg.includes('miss')) { console.log(JSON.stringify({...answer,status:'unknown',reason:'symbol-not-found'})); process.exit(3); }",
    "const path = arg.includes('moved') ? 'hidden.ts' : 'a.ts';",
    "const def = {path,owner:arg==='plain'?null:'Box',kind:'method',line:3,end_line:7};",
    "const definitions = arg.includes('duplicates') ? [def,{...def,line:8,end_line:9}] : [def];",
    "const edge = {path:'b.ts',line:1,name:verb==='callers'?'before':'after',kind:'fn',owner:null,ambiguous:false};",
    "const symbols = [edge,{...edge,name:'maybe',ambiguous:true}];",
    "if (arg.includes('crossed') && verb==='callees') def.line = 4;",
    "if (arg.includes('badfile')) edge.path = '../outside';",
    "const bounds = {bounded:{total:5,has_more:true},totalonly:{total:5},moreonly:{has_more:true},notmore:{total:5,has_more:false},small:{total:2,has_more:true},zero:{total:0,has_more:true},fraction:{total:5.5,has_more:true}};",
    "const extra = Object.entries(bounds).find(([name]) => arg.includes(name))?.[1] ?? {};",
    "if (verb !== (arg.includes('callee') ? 'callees' : 'callers')) Object.keys(extra).forEach(key => delete extra[key]);",
    "console.log(JSON.stringify({...answer,status:'known',floor:true,defs:definitions.length,definitions,symbols,...extra}));",
  ];
  writeFileSync(join(bin, "alean"), script.join("\n"), { mode: 0o755 });
  const facts = new CodeFacts({ leanMemory, env: { ...process.env, PATH: bin + ":" + process.env.PATH } });
  cleanup.push(() => facts.close());
  const calls = (): string[][] => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
  return { root, repo, facts, calls };
}

test("#2652 nested files leave known callers and callees as lower bounds", async () => {
  const { repo, facts } = fixture("0.10.0");
  const result = await facts.neighbours(repo, head, "a.ts:Box.nested", 1, { lean: true });
  expect(result).toMatchObject({ state: "known", value: {
    countsFloor: true, callers: [{ name: "before" }], callees: [{ name: "after" }],
  } });
});

test("doctor opts in to file evidence, preserves incomplete misses and never discloses another definition", async () => {
  const { root, repo, facts, calls } = fixture();
  const store = new MemoryStore({ home: join(root, "home") }); cleanup.push(() => store.close());
  const about = ["Box#run", "Box::moved", "Box.miss", "Box.misspartial", "Box.missincomplete", "Box->run"].map(name => "symbol:" + name + "@a.ts");
  store.note({ op: "note", project: memoryProjectKey(repo), scope: "project", tier: "long", kind: "decision", peer: "person", source: "person", text: "public fixture", about });
  const inspect = () => memoryStaleAnchorsCommand(repo, { store, facts, head: () => head, now: () => 0 });
  mkdirSync(join(repo, ".agenthub"), { recursive: true });
  writeFileSync(join(repo, ".agenthub/sdlc.toml"), '[lean]\nmode = "advise"\n');
  const report = await inspect();
  expect(report).toMatchObject({ stale: 1, unknown: 4, queried: 5 });
  const rows = Object.fromEntries(report.rows.map(row => [row.anchor, row]));
  expect(rows[about[0]!]).toMatchObject({ state: "present", reason: "defined-in-file" });
  expect(rows[about[1]!]).toMatchObject({ state: "unknown", reason: "present-path-unverified" });
  expect(rows[about[2]!]).toMatchObject({ state: "stale", reason: "absent" });
  for (const key of about.slice(3)) expect(rows[key]?.state).toBe("unknown");
  expect(JSON.stringify(report)).not.toContain("hidden.ts");
  expect(calls().flat()).not.toContain("Box->run");
});

test("file-scoped callers and callees keep the qualified selector, direction and lower bound", async () => {
  const { repo, facts, calls } = fixture("0.6.1", "0.6.1", true);
  const result = await deriveMemoryCodeOverlay(["symbol:Box::run@a.ts"], {
    lean: facts.leanMemory, valid: () => true, head: () => head, publicMetadataText: () => true,
    context: () => ({ cwd: repo, project: "fixture", repo: "example/repo" }),
    neighbours: (root, at, selector, depth, current) => facts.neighbours(root, at, selector, depth, { current }),
  });
  expect(result).toMatchObject({ queried: 1, unknown: 1, countsFloor: true });
  expect(result.edges).toMatchObject([
    { from: "symbol:before@b.ts", to: "symbol:Box::run@a.ts" },
    { from: "symbol:Box::run@a.ts", to: "symbol:after@b.ts" },
  ]);
  expect(calls().filter(args => args[0] === "facts").map(args => args.slice(0, -1))).toEqual(
    ["callers", "callees"].map(verb => ["facts", verb, "--in", "a.ts", "Box::run", "--rev", head, "--root"]));
});

test("plain completion lookups check each file and reject an out-of-scope definition", async () => {
  const { repo, facts, calls } = fixture();
  const result = await resolveMemorySymbolNodes(["symbol:plain@a.ts", "symbol:plain@b.ts"],
    { cwd: repo, project: "fixture", repo: "example/repo", allowed: () => true },
    (name, file) => facts.exists(repo, head, name, { lean: true, file }), () => 0, true);
  expect(result).toMatchObject({ nodes: ["symbol:plain@a.ts"], unknown: 1 });
  expect(calls().filter(args => args.includes("--in")).map(args => args[3])).toEqual(["a.ts", "b.ts"]);
});

const text = (value: unknown): value is string => typeof value === "string";
const limits = { text, pathName: text, maxOutput: 256 * 1024, maxSymbols: 256 };

for (const verb of ["callers", "callees"] as const) {
  const lookup = leanLookup("missing", "a.ts", true, limits);
  const skipped = { unsupported_language: 0, unsupported_kind: 0, size: 0, encoding: 0, python_indentation: 0 };
  const miss = (fields: Record<string, unknown>) => decodeLeanLookup({ code: 3, out: JSON.stringify({
    kind: "lean.facts", v: 1, root: "/fixture", head, engine: "native 0.8.0", query: { verb, arg: lookup.name, in: lookup.scope },
    status: "unknown", reason: "symbol-not-found", skipped, ...fields,
  }) }, lookup, verb, "/fixture", head, "0.8.0", limits);
  const hints = { similar: ["a", "b", "c", "d", "e"], similar_complete: false, calls_by_name: Number.MAX_SAFE_INTEGER };

  test(`#2652 ${verb} cannot establish absence with a nested file`, () => {
    expect(() => miss({ skipped: { ...skipped, nesting: 1 } })).toThrow();
  });

  test(`#2542 ${verb} validates and discards optional miss hints`, () => {
    for (const fields of [{}, { similar: [] }, { similar: ["a"] }, { similar_complete: true }, { calls_by_name: 0 }, hints]) {
      expect(miss(fields)).toBeUndefined();
    }
  });

  test(`#2542 ${verb} refuses malformed hints, extra keys and skipped input`, () => {
    for (const fields of [
      { similar: "a" }, { similar: [""] }, { similar: [null] }, { similar: [...hints.similar, "f"] },
      { similar_complete: 0 }, { similar_complete: null }, { calls_by_name: -1 }, { calls_by_name: 1.5 },
      { calls_by_name: "1" }, { calls_by_name: Number.MAX_SAFE_INTEGER + 1 }, { extra: true }, { skipped: { ...skipped, size: 1 } },
    ]) expect(() => miss({ ...hints, ...fields })).toThrow();
  });
}

test("raw Rust identifiers and JS private names keep their own delimiters", () => {
  for (const name of ["r#match", "#private"]) {
    expect(leanLookup(name, "a.ts", false, limits)).toMatchObject({ name, scope: "a.ts" });
  }
  expect(leanLookup("r#type::r#match", "a.rs", false, limits).owner).toBe("r#type");
  expect(leanLookup("Box.#run", "a.ts", false, limits).owner).toBe("Box");
});

test("old CLI and engine versions are unknown for both memory lookups", async () => {
  for (const f of [fixture("0.4.9"), fixture("0.5.0", "0.4.9")]) {
    expect(await f.facts.exists(f.repo, head, "Box.run", { lean: true })).toEqual({ state: "unknown" });
    expect(await f.facts.neighbours(f.repo, head, "a.ts:Box.run", 1, { lean: true })).toEqual({ state: "unknown" });
  }
});

test("private, revoked, unsupported, unbound or conflicting answers cannot supply edges", async () => {
  const { repo, facts, calls } = fixture();
  const ask = (name: string, options = {}) => facts.neighbours(repo, head, "a.ts:" + name, 1, { lean: true, ...options });
  for (const promise of [ask("Box.run", { private: true }), ask("Box->run"), ask("Box.run", { current: () => false })]) {
    expect(await promise).toEqual({ state: "unknown" });
  }
  expect(calls()).toEqual([]);
  for (const name of ["Box.moved", "Box.wrong", "Box.duplicates", "Box.crossed", "Box.badfile"]) {
    expect(await ask(name)).toEqual({ state: "unknown" });
  }
  const current = () => !calls().some(args => args.includes("Box#run"));
  expect(await ask("Box#run", { current })).toEqual({ state: "unknown" });
  expect(calls().filter(args => args.includes("Box#run"))).toHaveLength(1);
});

test("a bounded callers answer counts the rows it left out, and only that exact shape is read", async () => {
  const { repo, facts } = fixture();
  const ask = (name: string) => facts.neighbours(repo, head, "a.ts:" + name, 1, { lean: true });
  const bounded = await ask("Box.bounded");
  expect(bounded).toMatchObject({ state: "known", value: { hiddenAmbiguous: 5 } });                       // callers: total 5 minus the one row that is not ambiguous, plus the one ambiguous callee
  expect(await ask("Box.run")).toMatchObject({ state: "known", value: { hiddenAmbiguous: 2 } });        // without the fields, read as before: one ambiguous row each way
  for (const name of ["Box.totalonly", "Box.moreonly", "Box.notmore", "Box.small", "Box.zero", "Box.fraction", "Box.calleebounded"]) expect(await ask(name)).toEqual({ state: "unknown" });
});
