import { expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inspectSavedTerminal, type TerminalBinding } from "../src/cli/terminal-recovery.ts";
import { readOrcaProbe } from "../src/cli/orca-probe.ts";
import { makeUpgradePlan } from "../src/cli/upgrade-runtime.ts";
import { processSignature } from "../src/pi/process-signature.ts";
import { Registry } from "../src/hub/registry.ts";
import { PROTOCOL } from "../src/hub/control-client.ts";
import { recoverySandbox } from "./helpers/recovery-sandbox.ts";

const launch = { packageEntrypoint: "/fixture/main.js", command: "unused", argv: [], env: {} };
const binding: TerminalBinding = {
  peer: "pi", handle: "saved", incarnationId: "saved-generation", worktreeId: "worktree",
  projectRoot: "/fixture/project", sessionId: "saved-session", launch, launchMetadata: launch,
};
const pane = { handle: "other", incarnationId: "other-generation", worktreeId: "worktree", worktreePath: binding.projectRoot, connected: true };
const listing = (terminals: unknown[]) => JSON.stringify({ ok: true, result: { terminals } });

async function inspect(rows: unknown[]) {
  return (await inspectSavedTerminal(binding, async argv => {
    if (argv[1] === "show") return { status: 1, stdout: JSON.stringify({ error: { code: "terminal_handle_stale" } }) };
    if (argv[1] === "list") return { status: 0, stdout: listing(rows) };
    throw new Error("unexpected terminal command");
  })).state;
}

test("#2403 a typed stale handle is absent amid legacy foreign and disconnected rows", async () => {
  expect(await inspect([
    { connected: false, worktreePath: "/other/project" },
    { connected: false, worktreePath: binding.projectRoot },
    { connected: true, worktreePath: "/elsewhere" },
    pane,
  ])).toBe("missing");
});

test("#2403 malformed in-scope rows, duplicate ids and incomplete saved identities refuse absence", async () => {
  for (const rows of [
    [{ ...pane, worktreeId: undefined }],
    [{ ...pane, worktreePath: "../project", projectRoot: binding.projectRoot, incarnationId: undefined }],
    [pane, { ...pane, incarnationId: "different" }],
    [pane, { ...pane, handle: "different" }],
    [{ handle: binding.handle, worktreePath: "/elsewhere", connected: false }],
    [{ incarnationId: binding.incarnationId, worktreePath: "/elsewhere", connected: true }],
  ]) expect(await inspect(rows)).toBe("unknown");
});

test("#2403 a relative preferred path cannot prove a malformed row belongs elsewhere", async () => {
  const row = { ...pane, worktreePath: "../project", projectRoot: binding.projectRoot, incarnationId: undefined };
  const result = await readOrcaProbe(async argv => argv[0] === "terminal"
    ? { code: 0, stdout: listing([row]) }
    : { code: 1, stdout: "" }, [binding.projectRoot]);
  expect(result.problems).toEqual(["orca terminal list --json: field incarnationId is missing or not text on 1 of 1 rows"]);
});

test("#2403 an upgrade skips disconnected panes and blames only the project with a malformed Orca row", async () => {
  const sandbox = recoverySandbox("ahub-orca-2403-");
  const version = "0.68.0";
  const servers: { stop(closeActiveConnections?: boolean): unknown }[] = [];
  const ok = (result: unknown) => ({ code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: "" });
  try {
    const registry = new Registry(join(sandbox.home, "registry.db"));
    const projects = ["healthy", "affected"].map(name => {
      const root = join(sandbox.root, name);
      mkdirSync(root);
      const project = registry.register(root);
      const instanceId = `instance-${name}`, threadId = `thread-${name}`;
      registry.claim(project.id, instanceId, process.pid, processSignature(process.pid));
      const identity = { projectId: project.id, instanceId, cwd: project.root, protocol: PROTOCOL, version };
      const server = Bun.serve({
        hostname: "127.0.0.1", port: 0,
        fetch(request, srv) { return srv.upgrade(request) ? undefined : new Response(null, { status: 400 }); },
        websocket: { message(ws, data) {
          const msg = JSON.parse(String(data));
          const reply = msg.t === "hello" ? { t: "welcome", ...identity }
            : msg.t === "status" ? { t: "status", status: identity }
            : msg.t === "recovery" && msg.op === "inspect"
              ? { t: "recovery", recovery: { peers: { codex: { id: "codex", state: "idle", threadId } } } }
              : { error: "only inspection is permitted" };
          ws.send(JSON.stringify({ rid: msg.rid, ok: !("error" in reply), ...reply }));
        } },
      });
      servers.push(server);
      mkdirSync(project.stateDir, { recursive: true });
      writeFileSync(join(project.stateDir, "control-token"), "fixture-token\n");
      writeFileSync(join(project.stateDir, "status.json"), JSON.stringify({ ...identity, controlPort: server.port }));
      const codexHome = join(root, "codex-home");
      mkdirSync(join(codexHome, "sessions"), { recursive: true });
      writeFileSync(join(codexHome, "sessions", `rollout-${threadId}.jsonl`), "{}\n");
      return { project, terminal: {
        handle: `terminal-${name}`, incarnationId: `generation-${name}`, worktreeId: `worktree-${name}`, worktreePath: project.root,
        connected: true, agentIdentity: "codex", sessionId: threadId, env: { CODEX_HOME: codexHome },
      } };
    });
    registry.close();
    const [healthy, affected] = projects as [typeof projects[number], typeof projects[number]];
    const disconnected = { handle: "disconnected-here", connected: false, worktreePath: healthy.project.root };
    const malformed = { handle: "malformed-here", connected: true, worktreePath: affected.project.root };
    const shown: string[] = [];
    const run = async ([program, command, action, , handle]: string[]) => {
      if (program === "npm" && command === "view") return { code: 0, stdout: JSON.stringify({ version, "dist.integrity": "sha512-fixture" }), stderr: "" };
      if (command === "--version") return { code: 0, stdout: "1.4.250", stderr: "" };
      if (command === "worktree" && action === "list") return ok({ worktrees: [] });
      if (command === "terminal" && action === "list") return ok({ terminals: [disconnected, healthy.terminal, affected.terminal, malformed] });
      if (command === "terminal" && action === "show") {
        shown.push(handle!);
        const item = projects.find(({ terminal }) => terminal.handle === handle);
        return item ? ok({ terminal: item.terminal }) : { code: 1, stdout: "", stderr: "unavailable fixture terminal" };
      }
      throw new Error("unexpected command in upgrade fixture");
    };

    const one = await makeUpgradePlan("upgrade", version, healthy.project.root, run);
    expect(one.blockers).toEqual([]);
    expect(one.projects.map(row => row.blockers)).toEqual([[]]);
    expect(one.projects[0]?.terminals).toEqual([expect.objectContaining({ handle: healthy.terminal.handle })]);
    expect(shown).toEqual([healthy.terminal.handle]);

    const both = await makeUpgradePlan("upgrade", version, undefined, run);
    expect(both.blockers).toEqual([]);
    expect(both.projects).toHaveLength(2);
    expect(both.projects.find(row => row.project.id === healthy.project.id)?.blockers).toEqual([]);
    expect(both.projects.find(row => row.project.id === affected.project.id)?.blockers)
      .toContainEqual(expect.stringContaining("field incarnationId is missing or not text on 1 of 2 rows"));
    expect(shown).not.toContain(disconnected.handle);
  } finally {
    for (const server of servers) server.stop(true);
    sandbox.restoreEnv();
    rmSync(sandbox.root, { recursive: true, force: true });
  }
});
