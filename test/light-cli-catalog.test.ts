import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROTOCOL, stateDirFor } from "../src/hub/control-client.ts";
import { createProjectDeclarationCatalog } from "../src/adapters/declaration-catalog.ts";
import { createProjectAdapterCatalog } from "../src/adapters/registry.ts";
import type { AdapterDefinition } from "../src/adapters/registry-types.ts";
import { realPath } from "../src/hub/project.ts";

const project = realPath(join(import.meta.dir, ".."));
const cli = join(project, "src/cli/main.js");
const guard = `
import { plugin } from "bun";
import { readFileSync } from "node:fs";
const root = ${JSON.stringify(project)};
const blocked = ["src/adapters/registry.ts", "src/adapters/definitions/builtin-metadata.ts", "src/hub/daemon.ts", "src/cli/console.ts"].map(path => root + "/" + path);
plugin({ name: "light-catalog-guard", setup(build) {
  build.onLoad({ filter: /(?:registry|builtin-metadata|daemon|console)\\.ts$/ }, ({ path }) => {
    if (blocked.includes(path)) {
      console.error("Forbidden startup load: " + path);
      throw new Error("Forbidden startup load");
    }
    return { contents: readFileSync(path, "utf8"), loader: "ts" };
  });
} });
if (process.env.FIXTURE_TTY === "1") {
  for (const stream of [process.stdin, process.stdout]) Object.defineProperty(stream, "isTTY", { value: true });
}
`;

test("main.js light entries and fake native launches never load the runtime adapter registry", async () => {
  const root = realPath(mkdtempSync(join(tmpdir(), "ahub-light-catalog-")));
  const preload = join(root, "guard.ts"), bin = join(root, "bin"), home = join(root, "home");
  const homeEnv = { HOME: home, AGENTHUB_HOME: join(root, "hub"), AMEM_HOME: join(root, "amem"),
    CLAUDE_CONFIG_DIR: join(root, "claude-home"), CODEX_HOME: join(root, "codex-home"), PATH: `${bin}:${process.env.PATH ?? ""}` };
  mkdirSync(bin); mkdirSync(home); writeFileSync(preload, guard);
  for (const name of ["claude", "codex", "jcode"]) {
    const file = join(bin, name);
    writeFileSync(file, `#!/bin/sh\n echo ran-fake-${name}\n`);
    chmodSync(file, 0o700);
  }
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0,
    fetch: (request, hub) => hub.upgrade(request) ? undefined : new Response("fixture"),
    websocket: { message(socket, data) {
      const { rid, t } = JSON.parse(String(data));
      const result = t === "hello" ? { t: "welcome", cwd: root, projectId: "fixture", instanceId: "fixture",
        protocol: PROTOCOL, features: ["native_tui_launch"] }
        : t === "status" ? { status: { roster: [{ peer: "jcode", on: true }] } }
        : t === "native_tui_launch" ? { state: "ready", binding: { launchId: "fixture", sessionId: "fixture" },
          launch: { cmd: join(bin, "jcode"), args: [], env: {} } }
        : t === "start" ? { proxyUrl: "ws://127.0.0.1:1", retainedLaunchConfig: { codex_bin: join(bin, "codex") } } : {};
      socket.send(JSON.stringify({ rid, ok: true, ...result }));
    } },
  });
  const stateDir = stateDirFor(root);
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, "control-token"), "fixture-token\n");
  writeFileSync(join(stateDir, "status.json"), JSON.stringify({ controlPort: server.port, protocol: PROTOCOL, projectId: "fixture", instanceId: "fixture", cwd: root }));
  async function run(entry: string, args: string[], code: number, stdout?: string, tty = false, stdin = "") {
    const child = Bun.spawn([process.execPath, "--preload", preload, entry, ...args], {
      cwd: root, env: { ...homeEnv, ...(tty ? { FIXTURE_TTY: "1" } : {}) },
      stdin: Buffer.from(stdin), stdout: "pipe", stderr: "pipe", timeout: 8000,
    });
    const [status, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(err).not.toContain("Forbidden startup load:");
    expect(status, err).toBe(code);
    if (stdout) expect(out).toContain(stdout);
  }
  try {
    await run(cli, ["version"], 0);
    await run(cli, ["help"], 0, "ahub");
    await run(cli, ["instruction-hook"], 0);
    for (const hook of ["facts-hook", "statusline-tee", "claude-profile-hook"]) {
      await run(cli, [hook], 2);
      await run(join(project, "src/cli", hook + ".ts"), hook === "claude-profile-hook" ? ["--run"] : [], 0, undefined, false, "{}");
    }
    for (const name of ["claude", "codex", "jcode"]) {
      await run(cli, [name, "--dry-run"], 0, name);
      await run(cli, name === "jcode" ? [name, "--mode", "tui"] : [name], 0, `ran-fake-${name}`, name === "jcode");
    }
  } finally {
    server.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

test("startup catalog preserves native validation, eligibility and refusal metadata", () => {
  const project = createProjectDeclarationCatalog();
  const runtime = createProjectAdapterCatalog();
  function validation(definition: AdapterDefinition) {
    return {
      kind: definition.kind, displayName: definition.displayName, roles: definition.roles,
      flags: [definition.optional, definition.tasks, definition.defaultOnRoster, definition.enabledSwitchStartOnly],
      identity: definition.identity, transport: definition.transport, trust: definition.trust,
      projection: definition.projection, instances: definition.instances, permission: definition.permission,
      form: definition.start.defaultForm, forms: definition.start.forms, port: definition.start.daemonPort,
      upStart: definition.start.upStart, passthrough: definition.start.passthrough, startable: definition.start.conductorStartable,
      pullOnly: definition.attach?.pullOnlyForms, configDirEnv: definition.session.configDirEnv,
      launchRecord: definition.session.launchRecord, reviewer: definition.reviewer?.declaration,
      unavailable: definition.reviewer?.unavailable, reviewOnly: definition.routing?.reviewOnly,
      launchConfigKeys: definition.cli.launchConfigKeys, personOnlyFlags: definition.cli.personOnlyFlags,
    };
  }
  expect(project.definitions.map(row => row.kind)).toEqual(runtime.definitions.map(row => row.kind));
  for (const runtimeBase of runtime.definitions) {
    const declaredBase = project.definitionOf(runtimeBase.kind)!;
    const actual = [declaredBase, declaredBase.reviewerVariant, declaredBase.headlessVariant];
    const expected = [runtimeBase, runtimeBase.reviewerVariant, runtimeBase.headlessVariant];
    for (const [index, row] of expected.entries()) {
      const declaration = actual[index];
      expect(declaration !== undefined).toBe(row !== undefined);
      if (!declaration || !row) continue;
      expect(validation(declaration), row.displayName).toEqual(validation(row));
      expect(project.declaredHeadlessFactory?.(declaration)).toBe(row.start.create !== undefined);
    }
  }
});
