import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { preflightConductorRecovery } from "../src/cli/conductor-recovery.ts";
import type { UpgradePlan } from "../src/cli/upgrade.ts";
import { realPath } from "../src/hub/project.ts";
import { authorizeConductorRecovery, issueConductorRecoveryAuthority, type ConductorRecoveryBinding } from "../src/hub/recovery-authority.ts";
import { recoveryDenial } from "../src/hub/recovery-refusal.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture(): ConductorRecoveryBinding {
  const root = realPath(mkdtempSync(join(tmpdir(), "recovery-proof-")));
  roots.push(root);
  const stateDir = join(root, "state");
  mkdirSync(stateDir, { mode: 0o700 });
  return {
    schema: 1, kind: "upgrade", peer: "claude", operationId: crypto.randomUUID(),
    projectId: "fixture", projectRoot: root, stateDir, sourceInstanceId: crypto.randomUUID(),
    targetRoot: root, targetDigest: "a".repeat(64), planFingerprint: "b".repeat(64),
    policyDigest: "c".repeat(64), boardDigest: "d".repeat(64),
  };
}

test("#2531 a missing key or grant never provisions a replacement", () => {
  const grant = fixture();
  const verify = () => authorizeConductorRecovery(grant.stateDir, grant, () => true);
  expect(verify).toThrow("[cause: grant-missing]");
  expect(readdirSync(grant.stateDir)).toEqual([]);
  issueConductorRecoveryAuthority(grant.stateDir, grant, () => true);
  unlinkSync(join(grant.stateDir, `conductor-recovery.${grant.operationId}.json`));
  expect(verify).toThrow("[cause: grant-missing]");
  expect(readdirSync(grant.stateDir)).toEqual(["conductor-recovery.key"]);
});

for (const [field, cause] of [
  ["policyDigest", "policy-changed"], ["boardDigest", "board-changed"], ["planFingerprint", "binding"],
] as const) test(`#2531 changing ${field} after issue refuses resume with its own cause`, () => {
  const grant = fixture();
  issueConductorRecoveryAuthority(grant.stateDir, grant, () => true);
  let checked = false;
  const resume = () => authorizeConductorRecovery(grant.stateDir, { ...grant, [field]: "f".repeat(64) }, () => {
    checked = true;
    return true;
  });
  expect(resume).toThrow(`[cause: ${cause}]`);
  expect(checked).toBe(false);
});

test("#2531 a failure outside any named check does not blame the caller or reveal the error", () => {
  const failure = recoveryDenial(Error("PRIVATE_PACKAGE_CANARY"));
  expect(failure.recoveryCause).toBe("unknown");
  expect(JSON.stringify(failure)).not.toContain("PRIVATE_PACKAGE_CANARY");
});

test("#2531 preflight identifies the conductor's own terminal before any control call", async () => {
  const grant = fixture();
  const projects = [{ project: { id: grant.projectId, root: grant.projectRoot, stateDir: grant.stateDir },
    terminals: [{ peer: grant.peer, projectRoot: grant.projectRoot }] }] as UpgradePlan["projects"];
  await expect(preflightConductorRecovery({ kind: "restart", projects }, grant.peer)).rejects.toThrow("[cause: own-terminal]");
  expect(readdirSync(grant.stateDir)).toEqual([]);
});

test("#2531 only exact restart applies can enter the compiled conductor proof route", async () => {
  const { Registry } = await import("../src/hub/registry.ts");
  const { writeProjectRuntimeState } = await import("../src/hub/project-runtime-state.ts");
  const { VERSION } = await import("../src/version.ts");
  const { compiledRestartRoute } = await import("../src/cli/upgrade-coordinator.ts");
  const { projectRoot: root, stateDir: home } = fixture();
  const prior = process.env.AGENTHUB_HOME;
  process.env.AGENTHUB_HOME = home;
  const registry = new Registry(join(home, "registry.db"));
  try {
    const project = registry.register(root);
    const select = (version: string) => registry.runtimeCaptureLocked(() =>
      writeProjectRuntimeState(project, { root, version, digest: "a".repeat(64), kind: "restart" }, "fixture"));
    select(VERSION);
    const route = (args: string[]) => compiledRestartRoute(root, "tools", false, args, "claude");
    expect(route(["--yes"])).toBe("prove");
    expect(route(["--yes", "--json"])).toBe("prove");
    expect(route(["--dry-run"])).toBe("delegate");
    for (const args of [[], ["--yes", "--yes"], ["--yes", "--dry-run"], ["--yes", "--recreate"]]) {
      expect(route(args)).toContain("own terminal");
    }
    expect(compiledRestartRoute(root, "tools", true, ["--yes"], "claude")).toBeUndefined();
    expect(compiledRestartRoute(root, "tools", false, ["--yes"])).toContain("own terminal");
    select("0.0.1");
    expect(route(["--yes"])).toBeUndefined();
  } finally {
    registry.close();
    if (prior === undefined) delete process.env.AGENTHUB_HOME;
    else process.env.AGENTHUB_HOME = prior;
  }
});

test("#2531 a conductor request from another root or a delegated run fails before connection", async () => {
  const { projectRoot: root, stateDir } = fixture();
  const { projectRoot: other } = fixture();
  const cli = join(import.meta.dir, "../src/cli/main.js");
  for (const [flags, command, expected] of [
    [["--project", other], ["restart", "--yes"], "project-scope"],
    [["--project", other], ["upgrade", "--yes", "--to", "99.0.0"], "project-scope"],
    [["--project", other], ["recovery", "resume"], "project-scope"],
    [["--project", other], ["recovery", "abort"], "project-scope"],
    [["--live-test"], ["restart", "--yes"], "caller-authority"],
  ] as const) {
    const result = Bun.spawnSync([process.execPath, cli, ...flags, ...command], {
      cwd: root, env: { PATH: process.env.PATH, HOME: root, AGENTHUB_HOME: stateDir,
        AGENTHUB_PROJECT_DIR: root, AGENTHUB_PEER_ID: "codex", BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" },
    });
    expect(result.exitCode).toBe(1);
    const message = result.stderr.toString();
    expect(message).toContain(`[cause: ${expected}]`);
    expect(message).not.toContain(other);
    expect(message).not.toContain(root);
  }
}, 20_000);

for (const mode of ["admitted", "unsupported", "registry", "revoked", "changed"] as const) {
  test(`#2531 checks the exact newer coordinator before a tools handover (${mode})`, async () => {
    const { withVerifiedCoordinator } = await import("../src/cli/recovery-handover.ts");
    const calls: string[] = [];
    const version = "99.0.0", integrity = "sha512-fixture";
    let root: string | undefined;
    const pending = withVerifiedCoordinator(version, async () => {
      calls.push("authorize");
      if (root && mode === "changed") writeFileSync(join(root, "src/cli/main.js"), "changed");
      return root && mode === "revoked" ? "replacement" : "source";
    }, async entry => {
      calls.push("handover");
      expect(entry).toBe(join(root!, "src/cli/main.js"));
      expect(existsSync(entry)).toBe(true);
      return 17;
    }, async argv => {
      if (argv[0] === "npm") {
        calls.push("registry");
        if (mode === "registry") throw Error("PRIVATE_REGISTRY_CANARY");
        return { code: 0, stdout: JSON.stringify({ version, "dist.integrity": integrity }), stderr: "" };
      }
      calls.push("install");
      expect(argv).toContain("--ignore-scripts");
      expect(argv).toContain("--cwd");
      const work = argv[argv.indexOf("--cwd") + 1]!;
      root = join(work, "node_modules/@staix/agent-hub");
      for (const dir of ["src/hub", "src/cli", "plugins/agent-hub/.claude-plugin", "templates", ".claude-plugin"])
        mkdirSync(join(root, dir), { recursive: true });
      writeFileSync(join(root, "package.json"), JSON.stringify({ name: "@staix/agent-hub", version }));
      writeFileSync(join(root, "src/cli/main.js"), 'throw Error("never execute this fixture")');
      const features = mode === "unsupported" ? ["conductor_recovery"] : ["conductor_recovery", "conductor_project_lifecycle"];
      writeFileSync(join(root, "src/hub/control-client.ts"), `export const DAEMON_FEATURES = ${JSON.stringify(features)};`);
      writeFileSync(join(root, "plugins/agent-hub/.claude-plugin/plugin.json"), JSON.stringify({ version }));
      writeFileSync(join(work, "bun.lock"), JSON.stringify({ packages: { "@staix/agent-hub": [integrity] } }));
      root = join(work, "../", version, "node_modules/@staix/agent-hub");
      return { code: 0, stdout: "", stderr: "" };
    });
    if (mode === "admitted") {
      expect(await pending).toBe(17);
      expect(calls).toEqual(["authorize", "registry", "authorize", "install", "authorize", "handover"]);
    } else {
      const cause = { unsupported: "target-feature", registry: "registry", revoked: "source-instance", changed: "target-digest" }[mode];
      await expect(pending).rejects.toThrow(`[cause: ${cause}]`);
      expect(calls).not.toContain("handover");
    }
    if (root) expect(existsSync(root)).toBe(false);
  });
}

test("#2531 the conductor gets the same direct-instruction rule in its role, prompt and managed block", async () => {
  const { CONDUCTOR_RECOVERY_INSTRUCTION, PERSON_COMMAND_INSTRUCTION } = await import("../src/hub/envelope.ts");
  const { ROLE_TEXT } = await import("../src/hub/hub-tools.ts");
  const block = await Bun.file(join(import.meta.dir, "../templates/AGENTS.block.md")).text();
  for (const text of [block.replaceAll("`", ""), ROLE_TEXT.conductor!, PERSON_COMMAND_INSTRUCTION]) {
    expect(text).toContain(CONDUCTOR_RECOVERY_INSTRUCTION);
    expect(text).toContain("direct instruction in its own session from the person");
    expect(text).toContain("exact upgrade version");
  }
});

test("#2531 a matching compiled installation passes the tools identity only to a supported package", async () => {
  const { VERSION } = await import("../src/version.ts");
  const { projectRoot: store } = fixture();
  const root = join(store, "pkgs/ahub", VERSION), pkg = "node_modules/@staix/agent-hub";
  const executable = join(root, "compiled/ahub"), target = join(root, pkg);
  mkdirSync(join(root, "compiled"), { recursive: true });
  writeFileSync(executable, "fixture");
  writeFileSync(join(root, ".suite.json"), JSON.stringify({ source: "@staix/agent-hub", version: VERSION,
    binaries: { ahub: "compiled/ahub" }, resolved_versions: { [pkg]: VERSION } }));
  for (const dir of ["src/hub", "src/cli", "plugins/agent-hub/.claude-plugin", "templates", ".claude-plugin"])
    mkdirSync(join(target, dir), { recursive: true });
  writeFileSync(join(target, "package.json"), JSON.stringify({ name: "@staix/agent-hub", version: VERSION }));
  writeFileSync(join(target, "plugins/agent-hub/.claude-plugin/plugin.json"), JSON.stringify({ version: VERSION }));
  writeFileSync(join(target, "src/cli/main.js"), 'console.log(JSON.stringify([process.argv.slice(2),process.env.AGENTHUB_PEER_ID,process.env.AGENTHUB_SUITE_COORDINATOR]))');
  const module = join(import.meta.dir, "../src/cli/upgrade-coordinator.ts");
  const script = 'import {delegateUpgrade} from ' + JSON.stringify(module) + '; process.exit(await delegateUpgrade('
    + JSON.stringify(executable) + ',["restart","--yes"],process.cwd(),"codex"));';
  for (const supported of [false, true]) {
    const features = ["conductor_recovery"];
    if (supported) features.push("conductor_project_lifecycle");
    writeFileSync(join(target, "src/hub/control-client.ts"), "export const DAEMON_FEATURES = " + JSON.stringify(features) + ";");
    const result = Bun.spawnSync([process.execPath, "--config=/dev/null", "--no-env-file", "-e", script],
      { cwd: store, env: { HOME: store, AGENTHUB_HOME: store, AGENTHUB_PEER_ID: "codex", PATH: process.env.PATH } });
    if (supported) {
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout.toString())).toEqual([["restart", "--yes"], "codex", "1"]);
    } else {
      expect(result.exitCode).toBe(1);
      expect(result.stderr.toString()).toContain("[cause: target-feature]");
      expect(result.stdout.toString()).toBe("");
    }
  }
});
