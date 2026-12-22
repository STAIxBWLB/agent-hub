import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { changedFiles, selectTests } from "../scripts/changed-tests.mjs";

// #610: `scripts/check.sh --changed` runs only the tests a change touches; anything that can move every test is ALL.
test("#610 changed-files selection: importing tests, changed tests, docs only, gate changes and unmapped code", () => {
  const repo = mkdtempSync(join(tmpdir(), "ahub-changed-tests-"));
  const git = (...args: string[]) => {
    const run = Bun.spawnSync(["git", ...args], { cwd: repo, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
    if (run.exitCode !== 0) throw new Error(run.stderr.toString());
    return run.stdout.toString().trim();
  };
  try {
    for (const dir of ["src/hub", "test", "docs", "scripts"]) mkdirSync(join(repo, dir), { recursive: true });
    writeFileSync(join(repo, "src/hub/a.ts"), "export const a = 1;\n");
    writeFileSync(join(repo, "src/hub/lonely.ts"), "export const b = 1;\n");
    writeFileSync(join(repo, "test/a.test.ts"), 'import { a } from "../src/hub/a.ts";\n');
    writeFileSync(join(repo, "test/b.test.ts"), "// unrelated\n");
    git("init", "-q"); git("-c", "user.name=t", "-c", "user.email=t@t", "add", "-A");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "base");
    const base = git("rev-parse", "HEAD");

    expect(selectTests(["src/hub/a.ts"], repo)).toEqual(["test/a.test.ts"]);
    expect(selectTests(["test/b.test.ts", "src/hub/a.ts"], repo)).toEqual(["test/a.test.ts", "test/b.test.ts"]);
    expect(selectTests(["docs/x.md"], repo)).toEqual([]);
    expect(selectTests(["src/hub/lonely.ts"], repo)).toBe("ALL"); // code no test imports is unknown, not nothing
    // review of #611: nested suites count, and code outside src/ maps the same way or runs everything
    mkdirSync(join(repo, "test/conformance"), { recursive: true });
    writeFileSync(join(repo, "test/conformance/a.test.ts"), 'import { a } from "../../src/hub/a.ts";\n');
    writeFileSync(join(repo, "scripts/gate.mjs"), "export const g = 1;\n");
    writeFileSync(join(repo, "test/gate.test.ts"), 'import { g } from "../scripts/gate.mjs";\n');
    expect(selectTests(["src/hub/a.ts"], repo)).toEqual(["test/a.test.ts", "test/conformance/a.test.ts"]);
    expect(selectTests(["scripts/gate.mjs"], repo)).toEqual(["test/gate.test.ts"]);
    expect(selectTests(["scripts/unused.mjs"], repo)).toBe("ALL");
    expect(selectTests(["src/hub/a.ts", "src/hub/lonely.ts"], repo)).toBe("ALL"); // one unmapped file is enough
    for (const gate of ["bunfig.toml", "package.json", "scripts/check.sh", "test/hub-home.ts"]) expect(selectTests([gate, "docs/x.md"], repo)).toBe("ALL");

    writeFileSync(join(repo, "src/hub/a.ts"), "export const a = 2;\n"); // unstaged
    writeFileSync(join(repo, "test/c.test.ts"), "// new, untracked\n");
    expect(changedFiles(base, repo).sort()).toEqual(["scripts/gate.mjs", "src/hub/a.ts", "test/c.test.ts", "test/conformance/a.test.ts", "test/gate.test.ts"]);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

// The environment scripts/check.sh pins for the test runner; meaningful only inside the gate, which sets AHUB_CHECK_RUN_ROOT.
test.skipIf(!process.env.AHUB_CHECK_RUN_ROOT)("#610 the gate pins git config, color and temp root for every test", () => {
  expect(process.env.GIT_CONFIG_GLOBAL).toBe("/dev/null");
  expect(process.env.NO_COLOR).toBeUndefined();
  expect(process.env.TERM).toBe("xterm-256color");
  if (process.platform === "darwin" && process.env.HOME) expect(process.env.TMPDIR?.startsWith(process.env.HOME)).toBe(false);
});

for (const file of ["src/adapters/conformance/kit.ts", "src/adapters/conformance/fakes/acp-server.ts"]) test("#135 shared packaged conformance edit selects ALL despite a direct importing test: " + file, () => {
  const repo = mkdtempSync(join(tmpdir(), "ahub-conformance-selection-"));
  try {
    mkdirSync(join(repo, "test"), { recursive: true });
    mkdirSync(dirname(join(repo, file)), { recursive: true });
    writeFileSync(join(repo, file), "export const fixture = true;\n");
    writeFileSync(join(repo, "test/direct.test.ts"), 'import "../' + file + '";\n');
    writeFileSync(join(repo, "test/transitive.test.ts"), "// A wrapper may reach the shared public fixture without naming it directly.\n");
    expect(selectTests([file], repo)).toBe("ALL");
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

// #2400: a changed module no test names is followed through static imports before the selection falls back to ALL.
function fixtureRepo(files: Record<string, string>) {
  const repo = mkdtempSync(join(tmpdir(), "ahub-changed-closure-"));
  for (const [file, text] of Object.entries(files)) { mkdirSync(dirname(join(repo, file)), { recursive: true }); writeFileSync(join(repo, file), text); }
  return repo;
}

const STATIC_FILES = {
  "src/leaf.ts": "export const leaf = 1;\n",
  "src/mid.ts": 'import { leaf } from "./leaf.ts";\nexport const mid = leaf;\n',
  "src/top.ts": 'import { mid } from "./mid.js";\nexport const top = mid;\n',
  "test/chain.test.ts": 'import { top } from "../src/top.ts";\n',
  "src/lib/a.ts": "export const a = 1;\n",
  "src/lib/index.ts": 'export * from "./a.ts";\n',
  "test/barrel.test.ts": 'import { a } from "../src/lib";\n',
  "src/cyc1.ts": 'import "./cyc2.ts";\nexport const c1 = 1;\n',
  "src/cyc2.ts": 'import "./cyc1.ts";\nexport const c2 = 1;\n',
  "test/cycle.test.ts": 'import "../src/cyc1.ts";\n',
  "src/orphan.ts": "export const o = 1;\n",
  "src/side.ts": 'export const s = () => import("./late.ts");\n',
  "src/late.ts": "export const late = 1;\n",
  "test/side.test.ts": 'import "../src/side.ts";\n',
  "test/fixtures/data.json": "{}\n",
};

test("#2400 indirect selection: import chain, barrel, cycle, deletion, literal import(), orphan and reasons", () => {
  const repo = fixtureRepo(STATIC_FILES);
  try {
    expect(selectTests(["src/leaf.ts"], repo)).toEqual(["test/chain.test.ts"]); // depth 3, one .js spelling
    expect(selectTests(["src/lib/a.ts"], repo)).toEqual(["test/barrel.test.ts"]); // barrel re-export, index resolution
    expect(selectTests(["src/cyc2.ts"], repo)).toEqual(["test/cycle.test.ts"]);
    expect(selectTests(["src/late.ts"], repo)).toEqual(["test/side.test.ts"]); // a literal import() is an edge
    rmSync(join(repo, "src/leaf.ts")); // a deleted module still selects the tests that imported it
    expect(selectTests(["src/leaf.ts"], repo)).toEqual(["test/chain.test.ts"]);
    expect(selectTests(["src/orphan.ts"], repo)).toBe("ALL"); // nothing reaches it
    expect(selectTests(["test/fixtures/data.json"], repo)).toBe("ALL"); // shared fixture, a full trigger
    expect(selectTests(["src/mid.ts", "src/orphan.ts"], repo)).toBe("ALL");

    const reasons: string[] = [];
    expect(selectTests(["docs/x.md", "src/lib/a.ts"], repo, reasons)).toEqual(["test/barrel.test.ts"]);
    expect(reasons).toEqual(["docs/x.md: docs", "src/lib/a.ts: closure: 1 test(s)"]);
    const explained: string[] = [];
    selectTests(["src/orphan.ts"], repo, explained);
    expect(explained).toEqual(["src/orphan.ts: unmapped: no test reaches it"]);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

// The coverage loss codex reproduced at bbe46abae: a module reached statically through a barrel by one test and
// through a computed dynamic import by another. Base selects ALL (no test names it), so a narrowed pick would skip the second.
test("#2400 a dynamic import that could name the changed module selects ALL, even when a static test also reaches it", () => {
  const repo = fixtureRepo({
    "src/shared/thing.ts": "export const thing = 1;\n",
    "src/shared/index.ts": 'export * from "./thing.ts";\n',
    "test/static.test.ts": 'import { thing } from "../src/shared/index.ts";\n',
    "test/computed.test.ts": "const name = process.env.WHICH ?? 'thing';\nawait import(`../src/shared/${name}.ts`);\n",
  });
  try {
    expect(selectTests(["src/shared/thing.ts"], repo)).toBe("ALL");
    const reasons: string[] = [];
    selectTests(["src/shared/thing.ts"], repo, reasons);
    expect(reasons).toEqual(["src/shared/thing.ts: unmapped: dynamic import in test/computed.test.ts may reach it"]);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test("#2400 dynamic import bounds: a fully computed or unresolvable specifier selects ALL, only a bare package name is bounded", () => {
  const base = { ...STATIC_FILES };
  const cases: [string, string, "ALL" | string[]][] = [
    ["variable", "export const load = (name: string) => import(name);\n", "ALL"],
    ["require variable", "export const load = (name: string) => require(name);\n", "ALL"],
    ["absolute prefix", "export const load = (dir: string) => import(`/${dir}/x.ts`);\n", "ALL"],
    ["prefix over the changed directory", 'export const load = (n: string) => import("../../src/" + n);\n', "ALL"],
    ["relative prefix elsewhere can still climb out", 'export const load = (n: string) => import("../fixtures-elsewhere/" + n);\n', "ALL"],
    ["node scheme prefix", 'export const load = (n: string) => import("node:" + n);\n', "ALL"],
    ["data scheme prefix", 'export const load = (n: string) => import("data:text/javascript," + n);\n', "ALL"],
    ["bare package prefix", 'export const load = (n: string) => import("lodash/" + n);\n', ["test/chain.test.ts"]],
    ["file URL prefix", 'export const load = (n: string) => import("file:///repo/src/" + n);\n', "ALL"],
  ];
  for (const [name, text, expected] of cases) {
    const repo = fixtureRepo({ ...base, "test/helpers/loader.ts": text });
    try { expect([name, selectTests(["src/leaf.ts"], repo)]).toEqual([name, expected]); }
    finally { rmSync(repo, { recursive: true, force: true }); }
  }
});

// No test the base selector picked may drop out: for every changed file a test names directly, the pick contains
// exactly those direct tests (as at base), with or without an unrelated dynamic edge elsewhere.
test("#2400 every direct pick stays selected", () => {
  const files = { ...STATIC_FILES, "test/direct.test.ts": 'import "../src/mid.ts";\n', "test/helpers/loader.ts": "export const load = (name: string) => import(name);\n" };
  const repo = fixtureRepo(files);
  try {
    for (const file of Object.keys(files).filter(name => name.startsWith("src/"))) {
      const direct = Object.entries(files).filter(([name, text]) => /^test\/.*\.test\.ts$/.test(name) && text.includes(`/${file}"`)).map(([name]) => name).sort();
      if (!direct.length) continue;
      expect([file, selectTests([file], repo)]).toEqual([file, direct]);
    }
    expect(selectTests(["src/mid.ts", "docs/x.md"], repo)).toEqual(["test/direct.test.ts"]);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

// Review of #2426 (record 4dd20e91): a commented-out import names no edge, and an escaped specifier or prefix is never read as written.
test("#2400 comments name no module edge and an escaped specifier or dynamic prefix selects ALL", () => {
  const files = {
    "src/real.ts": "export const real = 1;\n",
    "src/ghost.ts": "export const ghost = 1;\n",
    "test/real.test.ts": 'import { real } from "../src/real.ts";\n',
    "test/commented.test.ts": '// import { ghost } from "../src/ghost";\n/*\n import "../src/ghost";\n*/\nimport "../src/real.ts";\n',
    "test/trailing.test.ts": 'import "../src/real.ts"; // import "../src/ghost";\nconst x = 1; /* import("../src/ghost") */ const url = "http://example.com//a";\nconst t = `${x} // not a comment ${"//"}`; const re = /\\/\\/ghost/;\n',
  };
  const repo = fixtureRepo(files);
  try {
    expect(selectTests(["src/ghost.ts"], repo)).toBe("ALL"); // only comments mention it: no test reaches it
    expect(selectTests(["src/real.ts"], repo)).toEqual(["test/commented.test.ts", "test/real.test.ts", "test/trailing.test.ts"]); // trailing, mid-line and string "//" lexed correctly
  } finally { rmSync(repo, { recursive: true, force: true }); }
  for (const [name, text] of [
    ["escaped prefix", 'export const load = (n: string) => import("..\\/..\\/src\\/" + n);\n'],
    ["unicode escape prefix", 'export const load = (n: string) => import("../../\\u0073rc/" + n);\n'],
    ["escaped static specifier", 'import "../../\\u0073rc/real.ts";\n'],
  ] as const) {
    const other = fixtureRepo({ ...files, "test/helpers/loader.ts": text });
    try { expect([name, selectTests(["src/ghost.ts"], other)]).toEqual([name, "ALL"]); }
    finally { rmSync(other, { recursive: true, force: true }); }
  }
});

// Review of #2426 (advisory explain-stops-after-first-fallback): every changed file keeps its own reason after a fallback.
test("#2400 --explain gives one reason per changed file even after the first fallback", () => {
  const repo = fixtureRepo({ ...STATIC_FILES, "src/orphan2.ts": "export const o2 = 1;\n" });
  try {
    const reasons: string[] = [];
    expect(selectTests(["src/orphan.ts", "docs/x.md", "src/leaf.ts", "src/orphan2.ts"], repo, reasons)).toBe("ALL");
    expect(reasons).toEqual(["src/orphan.ts: unmapped: no test reaches it", "docs/x.md: docs", "src/leaf.ts: closure: 1 test(s)", "src/orphan2.ts: unmapped: no test reaches it"]);
    const gate: string[] = [];
    expect(selectTests(["package.json", "src/leaf.ts"], repo, gate)).toBe("ALL");
    expect(gate).toEqual(["package.json: full-suite trigger", "src/leaf.ts: not read: a full-suite trigger already selects ALL"]);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

// Review of #2426 (record e7779caf): a comment inside a template interpolation names no edge, and a computed file: URL import is unbounded.
test("#2400 a comment inside a template interpolation names no edge", () => {
  const repo = fixtureRepo({
    "src/real.ts": "export const real = 1;\n",
    "src/ghost.ts": "export const ghost = 1;\n",
    "test/real.test.ts": 'import "../src/real.ts";\n',
    "test/templated.test.ts": 'const note = `a ${/* import "../src/ghost" */ 1} b ${ // import("../src/ghost")\n 2} c`;\nimport "../src/real.ts";\n',
  });
  try {
    expect(selectTests(["src/ghost.ts"], repo)).toBe("ALL"); // only comments inside the template name it
    expect(selectTests(["src/real.ts"], repo)).toEqual(["test/real.test.ts", "test/templated.test.ts"]);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});
