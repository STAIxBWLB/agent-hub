import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { daemonMcpTarget } from "../src/adapters/definitions/native-cli-mcp-target.ts";
import { agyMcpReady, ensureAgyMcp } from "../src/cli/agy-mcp.ts";
import { configureKimiMcp, KIMI_MCP_FILE } from "../src/cli/kimi-mcp.ts";
import { realPath } from "../src/hub/project.ts";
import { VERSION } from "../src/version.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

for (const peer of ["kimi", "agy"] as const) {
  test(`${peer} writes the authenticated daemon target from either CLI before launch (#2501)`, () => {
    const root = realPath(mkdtempSync(join(tmpdir(), "mcp-target-")));
    roots.push(root);
    const stateDir = join(root, "state"), bundle = join(root, "plugins/agent-hub/server.js");
    const hook = join(root, "src/cli/facts-hook.ts"), dir = join(root, ".agents/plugins/agent-hub");
    const files = peer === "kimi" ? [join(root, KIMI_MCP_FILE)] : ["mcp_config.json", "plugin.json", "hooks.json"].map(name => join(dir, name));
    const snapshot = () => files.map(file => readFileSync(file, "utf8"));
    for (const file of [bundle, hook]) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, "");
    }
    const apply = (compiled: boolean, fields: Record<string, unknown>, bun: string | undefined = "/bin/bun") => {
      const target = daemonMcpTarget({ version: VERSION, pluginBundle: bundle, ...fields }, peer, { compiled, bun: () => bun || undefined });
      const executable = target.executable;
      if (peer === "kimi") configureKimiMcp(root, stateDir, target.bundle ?? bundle, "tui", executable ?? null);
      else {
        const options = { projectRoot: root, stateDir, serverJs: target.bundle ?? bundle, hookScript: target.hookScript ?? hook,
          executable, peer, instanceId: "fixture", launchId: "current" };
        ensureAgyMcp(options);
        expect(agyMcpReady(options)).toBe(true);
      }
      return JSON.parse(snapshot()[0]!).mcpServers["agent-hub"];
    };
    for (const compiled of [true, false]) {
      expect(apply(compiled, { mcpExecutable: "/old/ahub" })).toMatchObject({ command: "/old/ahub", args: ["mcp-server"] });
      expect(apply(compiled, {})).toEqual({ command: "bun", args: ["run", bundle],
        env: { AGENTHUB_PEER_ID: peer, AGENTHUB_PROJECT_DIR: root, AGENTHUB_STATE_DIR: stateDir } });
      if (peer === "agy") expect(snapshot()[2]).toContain(hook);
      for (const mcpExecutable of ["", null, 5, "relative"]) {
        const before = snapshot();
        expect(() => apply(compiled, { mcpExecutable })).toThrow("MCP executable");
        expect(snapshot()).toEqual(before);
      }
    }
    const before = snapshot();
    expect(() => apply(true, {}, "")).toThrow("Bun was not found");
    expect(() => apply(true, { version: "0.0.1" })).toThrow("version");
    for (const pluginBundle of [undefined, "/$bunfs/plugins/agent-hub/server.js", join(root, "absent/plugins/agent-hub/server.js")]) {
      expect(() => apply(true, { pluginBundle })).toThrow("project file was not changed");
    }
    for (const file of peer === "agy" ? [hook, bundle] : [bundle]) {
      rmSync(file);
      expect(() => apply(true, {})).toThrow("readable file");
      mkdirSync(file);
      expect(() => apply(true, {})).toThrow("readable file");
      rmSync(file, { recursive: true });
      writeFileSync(file, "");
    }
    expect(snapshot()).toEqual(before);
    if (peer === "agy") {
      apply(true, { mcpExecutable: "/old/ahub" });
      const hooks = files[2]!;
      writeFileSync(hooks, readFileSync(hooks, "utf8").replaceAll("/old/ahub", "/other/tool"));
      const mismatched = snapshot();
      expect(() => apply(true, {})).toThrow("foreign MCP entry");
      expect(snapshot()).toEqual(mismatched);
    }
  });
}

test("agy replaces the stale compiled entry after a project move with a symlink (#2501)", () => {
  const base = realPath(mkdtempSync(join(tmpdir(), "mcp-move-")));
  roots.push(base);
  const old = join(base, "old project"), current = join(base, "new project");
  mkdirSync(join(old, "state"), { recursive: true });
  const options = { projectRoot: old, stateDir: join(old, "state"), serverJs: "/installed/plugins/agent-hub/server.js",
    hookScript: "/installed/src/cli/facts-hook.ts", peer: "agy", instanceId: "fixture", launchId: "first" };
  ensureAgyMcp({ ...options, executable: "/old/ahub" });
  renameSync(old, current);
  symlinkSync(current, old, "dir");
  const next = { ...options, projectRoot: current, stateDir: join(current, "state"), launchId: "next" };
  ensureAgyMcp(next);
  expect(agyMcpReady(next)).toBe(true);
  const dir = join(current, ".agents/plugins/agent-hub");
  expect(JSON.parse(readFileSync(join(dir, "mcp_config.json"), "utf8")).mcpServers["agent-hub"]).toEqual({
    command: "bun", args: ["run", next.serverJs],
    env: { AGENTHUB_PEER_ID: "agy", AGENTHUB_PROJECT_DIR: current, AGENTHUB_STATE_DIR: next.stateDir },
  });
  const hooks = readFileSync(join(dir, "hooks.json"), "utf8");
  expect(hooks).toContain(next.hookScript);
  expect(hooks).not.toContain(old);
});
