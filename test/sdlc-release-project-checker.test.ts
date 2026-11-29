import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ReleaseAuthorizations } from "../src/hub/sdlc-release-authorization.ts";
import { readCommittedReleasePolicy } from "../src/hub/sdlc-release-policy.ts";
import { readDocEvidenceDetailed, readReleaseReadiness, type ReleaseGit } from "../src/hub/sdlc-release.ts";

const REPO = "example/repo";
const VERSION = "1.2.3";
const CHECKER = "scripts/project-checker.mjs";
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function project(docs: unknown = { command: CHECKER }) {
  const root = mkdtempSync(join(tmpdir(), "ahub-project-checker-"));
  roots.push(root);
  const git: ReleaseGit = args => {
    const result = spawnSync("git", args, {
      cwd: root, encoding: "utf8", timeout: 2000,
      env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    });
    return { code: result.status ?? 1, stdout: result.stdout ?? "" };
  };
  const run = (...args: string[]) => {
    const result = git(args);
    if (result.code !== 0) throw new Error(`fixture git failed: ${args.join(" ")}`);
    return result.stdout.trim();
  };
  const write = (file: string, contents: string) => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), contents);
  };
  const commit = () => {
    run("add", "--all");
    run("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "candidate");
    return run("rev-parse", "HEAD");
  };
  run("init", "-q");
  run("remote", "add", "origin", `https://github.com/${REPO}.git`);
  write(".agenthub/config.json", JSON.stringify({ release: { docs } }));
  write("package.json", JSON.stringify({ version: VERSION }));
  const host = new ReleaseAuthorizations(root, {
    git, policy: (head, reader) => readCommittedReleasePolicy(reader, head), record: () => true,
  });
  return { root, git, run, write, commit, host };
}

const evidenceProgram = (expression = "evidence") => `
import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
const [root, ...flags] = process.argv.slice(2);
if (realpathSync(root) !== realpathSync(process.cwd()) || flags.join(" ") !== "--json --committed")
  process.exit(2);
const evidence = {
  schemaVersion: 1, head: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
  version: "${VERSION}", documents: [{ state: "fresh", dirty: false }], errors: 0, fresh: true,
};
if (existsSync("checker-stale")) {
  evidence.documents[0].state = "stale";
  evidence.fresh = false;
}
console.log(JSON.stringify(${expression}));
`;

test("#1775 project checker authorization binds the committed path and blob; readiness and publish guard use that checker", async () => {
  const f = project();
  f.write(CHECKER, evidenceProgram());
  const head = f.commit();
  const receipt = await f.host.authorize("user", VERSION, head);
  expect(receipt.docs).toMatchObject({
    checker: `command:${CHECKER}@${f.run("rev-parse", `HEAD:${CHECKER}`)}`,
    fresh: true, errors: 0, documents: 1,
  });

  const readiness = () => readReleaseReadiness(f.root, REPO, [], {
    git: f.git, gh: async () => ({ code: 1, stdout: "" }),
    reportPolicy: (candidate, repo) => f.host.reportPolicy(candidate, repo),
  });
  expect(await readiness()).toMatchObject({
    releasePolicy: { docsSource: "command", authorization: "matched" },
    documents: { head, version: VERSION, fresh: true },
  });
  expect(await f.host.guardRequest({ kind: "npm-publish" })).toEqual({ ok: true, receipts: [receipt] });

  f.write("checker-stale", "");
  const stale = await readiness();
  expect(stale.documents).toMatchObject({ fresh: false, documents: [{ state: "stale" }] });
  expect(stale.blockers.join(" ")).toContain(`project checker ${CHECKER}`);
  expect(await f.host.guardRequest({ kind: "npm-publish" })).toMatchObject({
    ok: false, error: expect.stringContaining(`project checker ${CHECKER}`),
  });

  rmSync(join(f.root, "checker-stale"));
  f.write(CHECKER, evidenceProgram() + "// replacement checker\n");
  const next = f.commit();
  expect((await readiness()).releasePolicy).toMatchObject({ docsSource: "command", authorization: "stale" });
  expect(await f.host.guardRequest({ kind: "npm-publish" })).toMatchObject({ ok: false });
  const nextReceipt = await f.host.authorize("user", VERSION, next);
  expect(nextReceipt.docs).toMatchObject({ checker: `command:${CHECKER}@${f.run("rev-parse", `HEAD:${CHECKER}`)}` });
  expect(nextReceipt.docs).not.toEqual(receipt.docs);
});

test.each([
  ["stale", '{ ...evidence, fresh: false, documents: [{ state: "stale", dirty: false }] }'],
  ["nonancestor", '{ ...evidence, documents: [{ state: "nonancestor", dirty: false }] }'],
  ["different head", `{ ...evidence, head: "${"a".repeat(40)}" }`],
  ["different version", '{ ...evidence, version: "1.2.4" }'],
])("#1775 project checker evidence refuses %s", async (_name, expression) => {
  const f = project();
  f.write(CHECKER, evidenceProgram(expression));
  await expect(f.host.authorize("user", VERSION, f.commit())).rejects.toThrow(`project checker ${CHECKER}`);
});

test.each([
  ["malformed JSON", 'console.log("{broken");'],
  ["too many messages", evidenceProgram('{ ...evidence, messages: ["a", "b", "c", "d"] }')],
  ["an oversized message", evidenceProgram('{ ...evidence, messages: ["a".repeat(301)] }')],
  ["a non-string message", evidenceProgram('{ ...evidence, messages: [1] }')],
])("#1775 project checker rejects %s", async (_name, program) => {
  const f = project();
  f.write(CHECKER, program);
  await expect(f.host.authorize("user", VERSION, f.commit())).rejects.toThrow("printed unreadable output");
});

test("#1775 project checker times out within the reader's bound", async () => {
  const f = project();
  f.write(CHECKER, "setInterval(() => {}, 1000);");
  const docs = readCommittedReleasePolicy(f.git, f.commit()).docs;
  if (docs.source !== "command") throw new Error("expected committed project checker");
  expect(await readDocEvidenceDetailed(f.root, 250, docs)).toMatchObject({
    unavailable: expect.stringContaining("it timed out"),
  });
});

test.each(["missing", "symlink", "outside repository"] as const)("#1775 refuses a %s project checker", async (cause) => {
  const f = project({ command: cause === "outside repository" ? "../project-checker.mjs" : CHECKER });
  if (cause === "symlink") {
    f.write("scripts/target.mjs", evidenceProgram());
    symlinkSync("target.mjs", join(f.root, CHECKER));
  }
  const failure = cause === "outside repository" ? /release.docs.*path/ : /must be a regular file at the candidate commit/;
  await expect(f.host.authorize("user", VERSION, f.commit())).rejects.toThrow(failure);
});

test("#1775 refuses a working-tree checker that differs from the candidate blob", async () => {
  const f = project();
  f.write(CHECKER, evidenceProgram());
  const head = f.commit();
  f.write(CHECKER, evidenceProgram() + "// uncommitted\n");
  await expect(f.host.authorize("user", VERSION, head)).rejects.toThrow(
    `project documentation checker ${CHECKER} differs from the candidate commit`,
  );
});

test("#1775 bundled checker supplies a bounded error and authorization names the checker", async () => {
  const f = project("checker");
  f.write("docs/verified.json", "{malformed JSON");
  const head = f.commit();
  const result = await readDocEvidenceDetailed(f.root);
  expect(result).toMatchObject({ evidence: { fresh: false, errors: 1 } });
  if (!("evidence" in result)) throw new Error("expected bundled checker evidence");
  const [message] = result.evidence.messages ?? [];
  if (typeof message !== "string") throw new Error("expected bundled checker error message");
  expect(message.length).toBeLessThanOrEqual(300);
  await expect(f.host.authorize("user", VERSION, head)).rejects.toThrow(`bundled checker: ${message}`);
});
