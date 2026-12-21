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

const scratchRepo = (files: Record<string, string>) => {
  const repo = mkdtempSync(join(tmpdir(), "ahub-changed-tests-2400-"));
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, rel)), { recursive: true });
    writeFileSync(join(repo, rel), text);
  }
  return repo;
};

// #2400: a change reached through a relative import or a re-export still selects the tests that use it; every case the
// selector cannot prove keeps running the full suite.
test("#2400 characterization: direct names, changed tests, docs and every full-suite trigger stay as they are", () => {
  const repo = scratchRepo({
    "src/hub/a.ts": "export const a = 1;\n",
    "test/a.test.ts": 'import { a } from "../src/hub/a.ts";\n',
    "test/hub-home.ts": "export const home = 1;\n",
    "docs/x.md": "# x\n",
    "LICENSE": "MIT\n",
  });
  try {
    expect(selectTests(["src/hub/a.ts"], repo)).toEqual(["test/a.test.ts"]);
    expect(selectTests(["test/a.test.ts"], repo)).toEqual(["test/a.test.ts"]);
    expect(selectTests(["docs/x.md"], repo)).toEqual([]);
    expect(selectTests(["LICENSE"], repo)).toEqual([]);
    for (const gate of ["scripts/check.sh", "scripts/changed-tests.mjs", "scripts/record-test-process.mjs", "scripts/hang-watch.sh",
      "scripts/progress-tee.sh", "scripts/check-owned-processes.mjs", "package.json", "bun.lock", "bunfig.toml", "tsconfig.json",
      ".bun-version", "test/hub-home.ts"]) expect(selectTests([gate, "docs/x.md"], repo)).toBe("ALL");
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test("#2400 an import chain carries a change to the tests that reach it at any depth", () => {
  const repo = scratchRepo({
    "src/hub/deep.ts": "export const deep = 1;\n",
    "src/hub/mid.ts": 'export { deep } from "./deep.ts";\n',
    "src/hub/top.ts": 'import { deep } from "./mid.ts";\nexport const top = deep;\n',
    "test/top.test.ts": 'import { top } from "../src/hub/top.ts";\n',
    "test/other.test.ts": "// unrelated\n",
  });
  try {
    expect(selectTests(["src/hub/deep.ts"], repo)).toEqual(["test/top.test.ts"]);
    expect(selectTests(["src/hub/mid.ts"], repo)).toEqual(["test/top.test.ts"]);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test("#2400 a re-export barrel and a cycle still select the importing test once", () => {
  const repo = scratchRepo({
    "src/leaf.ts": 'export const leaf = 1;\nexport { hub } from "./barrel.ts";\n',
    "src/barrel.ts": 'export * from "./leaf.ts";\n',
    "test/barrel.test.ts": 'import { leaf } from "../src/barrel.ts";\n',
  });
  try {
    expect(selectTests(["src/leaf.ts"], repo)).toEqual(["test/barrel.test.ts"]);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

// A wrapped import list is still one statement: the walk reads it, so the chain behind it is followed.
test("#2400 a multi-line import list carries the change it names", () => {
  const repo = scratchRepo({
    "src/hub/deep.ts": "export const deep = 1;\n",
    "src/hub/wrapped.ts": 'import {\n  deep,\n} from "./deep.ts";\nexport const wrapped = deep;\n',
    "test/wrapped.test.ts": 'import { wrapped } from "../src/hub/wrapped.ts";\n',
  });
  try {
    expect(selectTests(["src/hub/deep.ts"], repo)).toEqual(["test/wrapped.test.ts"]);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

// A test may reach a module through the package's own subpath export instead of a relative path.
test("#2400 a package subpath import reaches the file package.json maps it to", () => {
  const repo = scratchRepo({
    "package.json": JSON.stringify({ name: "@staix/agent-hub", exports: { "./adapter": "./src/adapters/public.ts" } }),
    "src/adapters/public.ts": "export const adapter = 1;\n",
    "test/subpath.test.ts": 'import { adapter } from "@staix/agent-hub/adapter";\n',
  });
  try {
    expect(selectTests(["src/adapters/public.ts"], repo)).toEqual(["test/subpath.test.ts"]);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test("#2400 a directly named change and an indirectly reached one are both selected", () => {
  const repo = scratchRepo({
    "src/hub/a.ts": "export const a = 1;\n",
    "src/hub/mid.ts": 'export { a } from "./a.ts";\n',
    "test/direct.test.ts": 'const source = import.meta.dir + "/src/hub/a.ts";\n',
    "test/indirect.test.ts": 'import { a } from "../src/hub/mid.ts";\n',
  });
  try {
    expect(selectTests(["src/hub/a.ts"], repo)).toEqual(["test/direct.test.ts", "test/indirect.test.ts"]);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test("#2400 a deleted module, a module nothing imports and a dynamic-only reference run everything", () => {
  const repo = scratchRepo({
    "src/hub/lonely.ts": "export const lonely = 1;\n",
    "src/hub/dyn.ts": "export const dyn = 1;\n",
    "test/dyn.test.ts": 'const name = "./dyn";\nawait import(name);\n',
  });
  try {
    expect(selectTests(["src/hub/gone.ts"], repo)).toBe("ALL"); // deleted or never existed: no importer to read
    expect(selectTests(["src/hub/lonely.ts"], repo)).toBe("ALL"); // nothing imports it: an unproved empty impact
    expect(selectTests(["src/hub/dyn.ts"], repo)).toBe("ALL"); // reached only through a computed dynamic import
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test("#2400 a changed fixture and an unresolved import in an importer run everything", () => {
  const repo = scratchRepo({
    "test/fixtures/x.json": "{}\n",
    "src/target.ts": "export const target = 1;\n",
    "src/broken.ts": 'import { target } from "./target.ts";\nimport { missing } from "./missing.ts";\nexport const broken = target;\n',
    "test/broken.test.ts": 'import { broken } from "../src/broken.ts";\n',
  });
  try {
    expect(selectTests(["test/fixtures/x.json"], repo)).toBe("ALL");
    expect(selectTests(["src/target.ts"], repo)).toBe("ALL"); // the importer's graph is incomplete, so nothing is proved
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test("#2400 the opt-in explanation names each classification and the CLI keeps stdout machine-readable", () => {
  const repo = scratchRepo({
    "src/hub/deep.ts": "export const deep = 1;\n",
    "src/hub/top.ts": 'export { deep } from "./deep.ts";\n',
    "test/top.test.ts": 'import { deep } from "../src/hub/top.ts";\n',
    "docs/x.md": "# x\n",
  });
  try {
    const lines: string[] = [];
    expect(selectTests(["src/hub/deep.ts", "docs/x.md"], repo, line => lines.push(line))).toEqual(["test/top.test.ts"]);
    expect(lines.some(line => line.includes("src/hub/deep.ts") && line.includes("test/top.test.ts"))).toBe(true);
    expect(lines.some(line => line.includes("docs/x.md"))).toBe(true);

    const git = (...args: string[]) => {
      const run = Bun.spawnSync(["git", ...args], { cwd: repo, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
      if (run.exitCode !== 0) throw new Error(run.stderr.toString());
      return run.stdout.toString().trim();
    };
    git("init", "-q"); git("-c", "user.name=t", "-c", "user.email=t@t", "add", "-A");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "base");
    writeFileSync(join(repo, "src/hub/deep.ts"), "export const deep = 2;\n");
    const script = join(import.meta.dir, "..", "scripts", "changed-tests.mjs");
    const run = Bun.spawnSync(["node", script, "HEAD", "--explain"], { cwd: repo, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
    expect(run.exitCode).toBe(0);
    expect(run.stdout.toString()).toBe("test/top.test.ts\n");
    expect(run.stderr.toString()).toContain("src/hub/deep.ts");
    expect(run.stderr.toString()).toContain("test/top.test.ts");
  } finally { rmSync(repo, { recursive: true, force: true }); }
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
