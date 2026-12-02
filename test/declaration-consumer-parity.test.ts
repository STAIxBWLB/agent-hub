import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProjectDeclarationCatalog } from "../src/adapters/declaration-catalog.ts";
import { createProjectAdapterCatalog } from "../src/adapters/registry.ts";
import type { AdapterDefinition } from "../src/adapters/registry-types.ts";
import { PROTOCOL, stateDirFor } from "../src/hub/control-client.ts";
import { loadConfig, loadConductorPolicy } from "../src/hub/config.ts";
import { realPath } from "../src/hub/project.ts";

const cli = join(import.meta.dir, "../src/cli/main.js");

async function scratch(run: (root: string) => Promise<void> | void) {
  const root = realPath(mkdtempSync(join(tmpdir(), "ahub-declaration-consumers-")));
  try { await run(root); } finally { rmSync(root, { recursive: true, force: true }); }
}

async function runCli(root: string, ...args: string[]) {
  const child = Bun.spawn([process.execPath, cli, ...args], {
    cwd: root, env: { HOME: root, AGENTHUB_HOME: join(root, "hub"), AMEM_HOME: join(root, "amem"), PATH: process.env.PATH ?? "" },
    stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 8000,
  });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, stdout, stderr };
}

test("CLI watch recognizes Kimi and Qwen before checking for the hub", () => scratch(async root => {
  for (const kind of ["kimi", "qwen"]) {
    const result = await runCli(root, "watch", kind);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("no hub running");
    expect(result.stderr).not.toContain("usage:");
  }
}));

test("CLI budget renewal renders the Codex restart sequence and same-home relaunch", () => scratch(async root => {
  const projectId = "p_1234abcd", instanceId = "fixture";
  let different = true;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request, hub) => hub.upgrade(request) ? undefined : new Response("fixture"),
    websocket: { message(socket, raw) {
      const { rid, t } = JSON.parse(String(raw));
      const data = t === "hello" ? { t: "welcome", cwd: root, projectId, instanceId, protocol: PROTOCOL, features: [] }
        : t === "status" ? { t, status: { projectId, peers: { codex: { state: "idle" } } } }
        : different ? { t, ok: false, homes: [{ peer: "codex", result: "different" }] }
          : { t, ok: true, account: "codex", homeComparison: "same", pending: ["codex"] };
      socket.send(JSON.stringify({ rid, ok: true, ...data }));
    } },
  });
  try {
    const state = stateDirFor(root);
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, "control-token"), "fixture-token\n");
    writeFileSync(join(state, "status.json"), JSON.stringify({ cwd: root, controlPort: server.port, protocol: PROTOCOL, projectId, instanceId }));
    const scope = "ahub --project " + projectId;
    const first = await runCli(root, "budget", "renew", "codex", "--switched");
    expect(first.code).toBe(1);
    expect(first.stdout.replace(/\s+/g, " ")).toContain(`${scope} down && ${scope} up --no-agents --no-console && ${scope} budget renew codex --switched && ${scope} codex`);
    different = false;
    const second = await runCli(root, "budget", "renew", "codex", "--switched");
    expect(second.code).toBe(0);
    expect(second.stdout.replace(/\s+/g, " ")).toContain(`Then run: ${scope} codex`);
  } finally { server.stop(true); }
}));

test("loadConfig applies the Antigravity role ceiling", () => scratch(root => {
  mkdirSync(join(root, ".agenthub"));
  writeFileSync(join(root, ".agenthub", "config.json"), JSON.stringify({ roles: { agy: ["implementer", "reviewer"] } }));
  expect(loadConfig(root).roles.agy).toEqual(["implementer"]);
  expect(loadConductorPolicy(root).notices).toContain("roles.agy: ignored roles outside the adapter ceiling");
}));

test("declaration consumers retain runtime routing, capabilities, CLI entry and budget policy", () => {
  const catalog = createProjectDeclarationCatalog();
  function viewed(definition: AdapterDefinition) {
    const budget = definition.budget;
    return { routing: definition.routing, capabilities: definition.capabilities, cliEntry: definition.cli.entry?.lifecycleAdmission,
      budget: budget && { account: budget.account, quotaExempt: budget.quotaExempt, checkpoint: budget.checkpoint,
        instrumented: budget.instrumented, noQuotaReason: budget.noQuotaReason, resetSoftTokensOnResume: budget.resetSoftTokensOnResume } };
  }
  for (const base of createProjectAdapterCatalog().definitions) {
    const policy = catalog.definitionOf(base.kind)!;
    expect(viewed(policy), base.kind).toEqual(viewed(base));
    if (base.headlessVariant) expect(viewed(policy.headlessVariant!), base.kind).toEqual(viewed(base.headlessVariant));
    if (base.reviewerVariant) expect(viewed(policy.reviewerVariant!), base.kind).toEqual(viewed(base.reviewerVariant));
  }
});
