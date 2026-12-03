import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { hubGitSync } from "../src/hub/git.ts";

const script = join(import.meta.dir, "../scripts/check-roadmap.mjs");
test("roadmap validator accepts valid tracked spec paths and refuses missing ids and paths", async () => {
  const root = mkdtempSync(join(tmpdir(), "roadmap-ci-"));
  const run = async (committed = false) => {
    const env = { ...process.env }; delete env.GH_TOKEN; delete env.GITHUB_TOKEN;
    const proc = Bun.spawn(["node", script, root, ...(committed ? ["--committed"] : [])], { stdout: "pipe", stderr: "pipe", env });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]); return { out, err, code };
  };
  try {
    expect(hubGitSync(["-C", root, "init", "-q"], { encoding: "utf8" }).status).toBe(0);
    mkdirSync(join(root, "docs/design"), { recursive: true }); mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src/a.ts"), "export {};\n");
    writeFileSync(join(root, "docs/design/a.md"), "---\nid: a\ntype: module\ntitle: A\nstatus: active\npaths:\n  - src/a.ts\n---\n\n# A\n");
    expect(hubGitSync(["-C", root, "add", "src/a.ts", "docs/design/a.md"], { encoding: "utf8" }).status).toBe(0);
    const progress = { tasks: { approved: 0, total: 0 }, issues: { closed: 0, total: 0, unknown: 0 }, specs: { fresh: 0, stale: 0, unverified: 0, unknown: 1, total: 1 }, releases: { shipped: 0, total: 0, unknown: 0 } };
    const row = { id: 1, title: "A", outcome: "A", state: "active", horizon: "now", order: 0, target: null, parent: null, issues: [], specs: [{ id: "a", state: "unknown" }], progress, withheld: 0 };
    const save = () => writeFileSync(join(root, "docs/roadmap.json"), JSON.stringify({ version: 1, milestones: [row] }));
    save(); expect(await run()).toMatchObject({ code: 0 });
    writeFileSync(join(root, "docs/design/a.md"), "---\nid: a\ntype: module\ntitle: A\nstatus: active\npaths:\n  - src/**\n---\n\n# A\n");
    expect(hubGitSync(["-C", root, "add", "docs/roadmap.json", "docs/design/a.md"], { encoding: "utf8" }).status).toBe(0);
    expect(hubGitSync(["-C", root, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "fixture"], { encoding: "utf8" }).status).toBe(0);
    expect(await run(true)).toMatchObject({ code: 0 });
    row.specs[0]!.id = "missing"; save(); expect((await run()).err).toContain("unknown roadmap spec");
    row.specs[0]!.id = "a"; save(); writeFileSync(join(root, "docs/design/a.md"), "---\nid: a\ntype: module\ntitle: A\nstatus: active\npaths:\n  - src/missing.ts\n---\n\n# A\n");
    const missing = await run(); expect(missing.code).not.toBe(0); expect(missing.err).toContain("missing roadmap spec path");
    rmSync(join(root, "docs/roadmap.json")); symlinkSync(join(root, "src/a.ts"), join(root, "docs/roadmap.json"));
    expect((await run()).err).toContain("bounded plain file");
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 20_000);

test("live roadmap validation blocks changed exports and warns on unrelated drift", async () => {
  const root = mkdtempSync(join(tmpdir(), "roadmap-live-ci-"));
  try {
    expect(hubGitSync(["-C", root, "init", "-q"], { encoding: "utf8" }).status).toBe(0);
    mkdirSync(join(root, "docs/design"), { recursive: true });
    const ref = "example/project#123";
    const save = (state: string, valid = true) => {
      const progress = { tasks: { approved: 0, total: 0 }, issues: { closed: 0, total: 1, unknown: Number(state === "unknown") },
        specs: { fresh: 0, stale: 0, unverified: 0, unknown: 0, total: 0 }, releases: { shipped: 0, total: 0, unknown: 0 } };
      writeFileSync(join(root, "docs/roadmap.json"), JSON.stringify({ version: valid ? 1 : 2, milestones: [{
        id: 1, title: "A", outcome: "A", state: "active", horizon: "now", order: 0, target: null, parent: null,
        issues: [{ ref, state }], specs: [], progress, withheld: 0,
      }] }));
    };
    writeFileSync(join(root, "gh"), `#!/bin/sh
[ "$1" = api ] && [ "$2" = graphql ] || exit 2
[ "$FAKE_ISSUE_STATE" != unavailable ] || exit 1
state=$(printf "%s" "$FAKE_ISSUE_STATE" | tr a-z A-Z)
printf '{"data":{"repository":{"i123":{"number":123,"url":"https://github.com/example/project/issues/123","state":"%s"}}}}\\n' "$state"
`, { mode: 0o700 });
    const run = (warn: boolean, state = "closed", preload?: string) => Bun.spawnSync(["node", ...(preload ? ["--require", preload] : []), script, ...(warn ? ["--warn-drift"] : []), root], {
      env: { ...process.env, PATH: `${root}:${process.env.PATH}`, GH_TOKEN: "fixture", FAKE_ISSUE_STATE: state },
    });
    save("open");
    const drift = run(true);
    expect(drift.exitCode).toBe(0);
    expect(drift.stderr.toString().trim()).toBe(`::warning::roadmap issue state differs: ${ref}`);
    const blocking = run(false);
    expect(blocking.exitCode).toBe(1);
    expect(blocking.stderr.toString()).toContain(`roadmap issue state differs: ${ref}`);
    const unavailable = run(true, "unavailable");
    expect(unavailable.exitCode).toBe(0);
    expect(unavailable.stderr.toString().trim()).toBe(`::warning::roadmap issue state unavailable: ${ref}`);

    save("unknown");
    const staleUnknown = run(false);
    expect(staleUnknown.exitCode).toBe(1);
    expect(staleUnknown.stderr.toString()).toContain(`roadmap issue state differs: ${ref}`);
    expect(run(false, "unavailable").exitCode).toBe(0);

    // Complete structural reads, then expire the deadline at the next subprocess call.
    const clock = join(root, "clock.cjs");
    writeFileSync(clock, `const child = require("node:child_process");
const spawnSync = child.spawnSync;
const now = Date.now;
child.spawnSync = (command, args, options) => {
  const result = spawnSync(command, args, options);
  if (command === "git" && args.includes("ls-files")) Date.now = () => now() + 30_000;
  return result;
};
require("node:module").syncBuiltinESMExports();
`);
    const expired = run(false, "closed", clock);
    expect(expired.exitCode).toBe(1);
    expect(expired.stderr.toString()).toContain("roadmap validation deadline expired");
    const warnedExpiry = run(true, "closed", clock);
    expect(warnedExpiry.exitCode).toBe(0);
    expect(warnedExpiry.stderr.toString()).toContain(`::warning::roadmap issue state unavailable: ${ref}`);

    save("open", false);
    for (const warn of [false, true]) {
      const structural = run(warn);
      expect(structural.exitCode).toBe(1);
      expect(structural.stderr.toString()).not.toContain("::warning");
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("live roadmap validation reads more than 100 issues in 50-issue chunks, tolerates a NOT_FOUND node, and enforces the 1,000 ceiling", async () => {
  const root = mkdtempSync(join(tmpdir(), "roadmap-chunks-ci-"));
  try {
    expect(hubGitSync(["-C", root, "init", "-q"], { encoding: "utf8" }).status).toBe(0);
    mkdirSync(join(root, "docs/design"), { recursive: true });
    const log = join(root, "chunks.log");
    // A fake gh that answers as the real one does: a null node exits 1 with the data and a NOT_FOUND error.
    writeFileSync(join(root, "gh"), `#!/usr/bin/env node
const args = process.argv.slice(2), query = args.find(a => a.startsWith("query=")) ?? "";
if (args[0] !== "api" || args[1] !== "graphql") process.exit(2);
const numbers = [...query.matchAll(/i(\\d+):issue/g)].map(m => Number(m[1]));
require("node:fs").appendFileSync(${JSON.stringify(log)}, numbers.length + "\\n");
const repository = {}, errors = [];
for (const n of numbers) {
  if (n === 7) { repository["i" + n] = null; errors.push({ type: "NOT_FOUND", path: ["repository", "i" + n], message: "missing" }); }
  else repository["i" + n] = { number: n, url: "https://github.com/example/project/issues/" + n, state: "CLOSED" };
}
process.stdout.write(JSON.stringify(errors.length ? { data: { repository }, errors } : { data: { repository } }));
process.exit(errors.length ? 1 : 0);
`, { mode: 0o700 });
    const save = (count: number) => {
      const issues = Array.from({ length: count }, (_, i) => ({ ref: `example/project#${i + 1}`, state: i + 1 === 7 ? "unknown" : "closed" }));
      const progress = { tasks: { approved: 0, total: 0 }, issues: { closed: count - 1, total: count, unknown: 1 }, specs: { fresh: 0, stale: 0, unverified: 0, unknown: 0, total: 0 }, releases: { shipped: 0, total: 0, unknown: 0 } };
      writeFileSync(join(root, "docs/roadmap.json"), JSON.stringify({ version: 1, milestones: [{ id: 1, title: "A", outcome: "A", state: "active", horizon: "now", order: 0, target: null, parent: null, issues, specs: [], progress, withheld: 0 }] }));
    };
    const run = () => Bun.spawnSync(["node", script, root], { env: { ...process.env, PATH: `${root}:${process.env.PATH}`, GH_TOKEN: "fixture" } });
    save(150);
    const started = performance.now(), many = run();
    expect(many.stderr.toString()).toBe(""); expect(many.exitCode).toBe(0);
    expect(performance.now() - started).toBeLessThan(5000);
    expect(readFileSync(log, "utf8").trim().split("\n").map(Number)).toEqual([50, 50, 50]);
    save(1000); expect(run().exitCode).toBe(0);
    save(1001);
    const over = run();
    expect(over.exitCode).toBe(1); expect(over.stderr.toString()).toContain("exceeds the GitHub read bound");
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 30_000);
