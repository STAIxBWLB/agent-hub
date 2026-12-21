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
test("#2400 indirect selection: import chain, barrel, cycle, deletion, unbounded edges and reasons", () => {
  const repo = mkdtempSync(join(tmpdir(), "ahub-changed-closure-"));
  const put = (file: string, text: string) => { mkdirSync(dirname(join(repo, file)), { recursive: true }); writeFileSync(join(repo, file), text); };
  try {
    put("src/leaf.ts", "export const leaf = 1;\n");
    put("src/mid.ts", 'import { leaf } from "./leaf.ts";\nexport const mid = leaf;\n');
    put("src/top.ts", 'import { mid } from "./mid.js";\nexport const top = mid;\n');
    put("test/chain.test.ts", 'import { top } from "../src/top.ts";\n');
    put("src/lib/a.ts", "export const a = 1;\n");
    put("src/lib/index.ts", 'export * from "./a.ts";\n');
    put("test/barrel.test.ts", 'import { a } from "../src/lib";\n');
    put("src/cyc1.ts", 'import "./cyc2.ts";\nexport const c1 = 1;\n');
    put("src/cyc2.ts", 'import "./cyc1.ts";\nexport const c2 = 1;\n');
    put("test/cycle.test.ts", 'import "../src/cyc1.ts";\n');
    put("src/dyn.ts", "export const d = 1;\n");
    put("src/loader.ts", 'import "./dyn.ts";\nexport const load = (name: string) => import(name);\n');
    put("test/dyn.test.ts", 'import "../src/loader.ts";\n');
    put("src/orphan.ts", "export const o = 1;\n");
    put("src/side.ts", 'export const s = () => import("./late.ts");\n');
    put("src/late.ts", "export const late = 1;\n");
    put("test/side.test.ts", 'import "../src/side.ts";\n');
    put("test/fixtures/data.json", "{}\n");

    expect(selectTests(["src/leaf.ts"], repo)).toEqual(["test/chain.test.ts"]); // depth 3, one .js spelling
    expect(selectTests(["src/lib/a.ts"], repo)).toEqual(["test/barrel.test.ts"]); // barrel re-export, index resolution
    expect(selectTests(["src/cyc2.ts"], repo)).toEqual(["test/cycle.test.ts"]);
    rmSync(join(repo, "src/leaf.ts")); // a deleted module still selects the tests that imported it
    expect(selectTests(["src/leaf.ts"], repo)).toEqual(["test/chain.test.ts"]);
    expect(selectTests(["src/dyn.ts"], repo)).toBe("ALL"); // non-literal import() on the path is unbounded
    expect(selectTests(["src/late.ts"], repo)).toEqual(["test/side.test.ts"]); // a literal import() is an edge
    expect(selectTests(["src/orphan.ts"], repo)).toBe("ALL"); // nothing reaches it
    expect(selectTests(["test/fixtures/data.json"], repo)).toBe("ALL"); // shared fixture, a full trigger
    expect(selectTests(["src/mid.ts", "src/orphan.ts"], repo)).toBe("ALL");

    const reasons: string[] = [];
    expect(selectTests(["docs/x.md", "src/lib/a.ts"], repo, reasons)).toEqual(["test/barrel.test.ts"]);
    expect(reasons).toEqual(["docs/x.md: docs", "src/lib/a.ts: closure: 1 test(s)"]);
    const explained: string[] = [];
    selectTests(["src/orphan.ts"], repo, explained);
    expect(explained).toEqual(["src/orphan.ts: unmapped: no test reaches it"]);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
