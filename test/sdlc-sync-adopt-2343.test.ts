import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realPath } from "../src/hub/project.ts";
import { Board } from "../src/hub/board.ts";
import { ControlClient } from "../src/hub/control-client.ts";
import { DEFAULT_CONFIG, startDaemon } from "../src/hub/daemon.ts";
import { hubGitSync } from "../src/hub/git.ts";

const head = "b".repeat(40);
const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function rig() {
  const pr = 17;
  const root = realPath(mkdtempSync(join(tmpdir(), "ahub-sdlc-sync-"))), project = join(root, "project"), bin = join(root, "bin"), stateDir = join(project, "state");
  mkdirSync(stateDir, { recursive: true }); mkdirSync(bin);
  const oldPath = process.env.PATH;
  let stop: (() => Promise<void>) | undefined;
  cleanup.push(async () => { try { await stop?.(); await sleep(200); rmSync(root, { recursive: true, force: true }); } finally { if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath; } });
  const git = (args: string[]) => expect(hubGitSync(args, { cwd: project, encoding: "utf8", timeout: 5000 }).status).toBe(0);
  git(["init", "-q"]); writeFileSync(join(project, "package.json"), "{}");
  git(["add", "package.json"]); git(["-c", "user.name=F", "-c", "user.email=f@example.invalid", "commit", "-qm", "fixture"]);
  git(["remote", "add", "origin", "https://github.com/o/r.git"]);
  mkdirSync(join(project, ".agenthub")); writeFileSync(join(project, ".agenthub", "sdlc.toml"), `mode = "advise"\nrequired_checks = ["check"]\n`);
  const board = new Board(join(stateDir, "hub.db"));
  const staleHead = "a".repeat(40), squash = "c".repeat(40);
  const merged = board.propose("user", { title: "rebased and merged", class: "implement", refs: { commit: staleHead } });
  board.update(merged.id, "user", "accepted", { owner: "codex", reviewer: "pi", state: "in_progress", sdlc: { stage: "build", repo: "o/r", pr, localHead: head, reviewedHead: head } });
  board.update(merged.id, "codex", "done", { state: "in_review" });
  board.close();
  const shim = `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === "api" && args.some(a => a.includes("states:OPEN"))) process.stdout.write(JSON.stringify({ data: { repository: { pullRequests: { nodes: [] } } } }));
else if (args[0] === "pr" && args[1] === "list" && args.includes("merged")) process.stdout.write(JSON.stringify([{ number: ${pr}, headRefOid: ${JSON.stringify(head)} }]));
else if (args[0] === "api" && args.some(a => a.includes("costCommits:commits"))) {
  const empty = { nodes: [], pageInfo: { hasNextPage: false } };
  const oid = ${JSON.stringify(head)};
  const contexts = { ...empty, nodes: [{ name: "check", status: "COMPLETED", conclusion: "SUCCESS" }] };
  const pullRequest = { number: ${pr}, headRefOid: oid, state: "MERGED", mergeCommit: { oid: ${JSON.stringify(squash)} }, isDraft: false,
    reviewDecision: "APPROVED", reviewRequests: empty, reviewThreads: empty, commits: { nodes: [{ commit: { oid, statusCheckRollup: { contexts } } }] } };
  process.stdout.write(JSON.stringify({ data: { repository: { pullRequest } } }));
}
else process.stdout.write("{}");
`;
  const ghFile = join(bin, "gh"); writeFileSync(ghFile, shim); chmodSync(ghFile, 0o755);
  process.env.PATH = `${bin}:${oldPath ?? ""}`;
  const daemon = await startDaemon({ cwd: project, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0, notifier: () => {}, ciWatch: { pollMs: 40, deadlineMs: 20_000 }, config: {
    ...DEFAULT_CONFIG, roles: { codex: ["implementer"], pi: ["reviewer"], claude: ["planner"] }, roster: { ...DEFAULT_CONFIG.roster, codex: true, pi: true, claude: false, kimi: false, qwen: false, jcode: false, local: false }, batch_ms: 0,
    memory: { ...DEFAULT_CONFIG.memory, enabled: false, native: false }, inference: { ...DEFAULT_CONFIG.inference, enabled: false }, mlx: { ...DEFAULT_CONFIG.mlx, enabled: false },
    snapshots: { enabled: false, keep: 1 }, pi: { ...DEFAULT_CONFIG.pi, enabled: false, auto_start: false }, research: { ...DEFAULT_CONFIG.research, enabled: false } } });
  stop = daemon.stop;
  const person = await ControlClient.connect(stateDir, { role: "console", projectRoot: project }); cleanup.push(() => person.close());
  const historyOf = (id: number) => { const reader = new Board(join(stateDir, "hub.db")); try { return reader.get(id)!; } finally { reader.close(); } };
  return { person, merged, squash, historyOf };
}

test("#2343: sync apply adopts a squash merge at the recorded PR head despite stale owner refs", async () => {
  const { person, merged, squash, historyOf } = await rig();
  const id = merged.id;
  const preview = await person.request({ t: "sdlc", op: "sync" });
  expect(preview.ok, JSON.stringify(preview)).toBe(true);
  expect(preview.operations).toContainEqual(expect.objectContaining({ task: id, kind: "adopt", pr: 17 }));
  expect(historyOf(id).refs.commit).toBe(merged.refs.commit);
  const applied = await person.request({ t: "sdlc", op: "sync", apply: true, confirm: preview.fingerprint });
  expect(applied.ok, JSON.stringify(applied)).toBe(true);
  expect(applied.results).toContainEqual({ task: id, kind: "adopt", ok: true });
  expect(historyOf(id)).toMatchObject({ state: "approved", refs: merged.refs, sdlc: { head, mergeReadback: { head, mergeCommit: squash } } });
});
