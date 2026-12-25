import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { resolveCoordinator } from "../src/cli/upgrade-coordinator.ts";
import { realPath } from "../src/hub/project.ts";
import { VERSION } from "../src/version.ts";

const stores: string[] = [];
afterEach(() => { for (const store of stores.splice(0)) rmSync(store, { recursive: true, force: true }); });

function fixture() {
  const store = realPath(mkdtempSync(join(tmpdir(), "ahub-coordinator-")));
  stores.push(store);
  const root = join(store, "pkgs/ahub", VERSION), pkg = "node_modules/@staix/agent-hub";
  const binary = join(root, "compiled/ahub"), target = join(root, pkg), receipt = join(root, ".suite.json");
  const put = (file: string, value: string) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, value);
  };
  const data = { source: "@staix/agent-hub", version: VERSION, binaries: { ahub: "compiled/ahub" }, resolved_versions: { [pkg]: VERSION } };
  put(binary, "fixture");
  put(receipt, JSON.stringify(data));
  put(join(target, "package.json"), JSON.stringify({ name: data.source, version: VERSION }));
  put(join(target, "plugins/agent-hub/.claude-plugin/plugin.json"), JSON.stringify({ version: VERSION }));
  put(join(target, "src/cli/main.js"), 'process.kill(process.ppid, "SIGINT"); await Bun.sleep(30); console.log(JSON.stringify([process.argv.slice(2), process.cwd(), process.env.AGENTHUB_UPGRADE_HANDOVER]));process.exit(17);');
  for (const dir of [".claude-plugin", "templates"]) mkdirSync(join(target, dir));
  return { store, root, target, receipt, binary, data };
}

test("Suite coordinator binds the running version even after current moves", () => {
  const { root, binary, target, data, receipt, store } = fixture();
  symlinkSync("another-version", join(dirname(root), "current"));
  expect(resolveCoordinator(binary)).toBe(join(target, "src/cli/main.js"));
  expect(resolveCoordinator(join(store, "standalone"))).toBeUndefined();
  for (const patch of [{ source: "other" }, { version: "0.0.1" }, { resolved_versions: {} },
    { binaries: { ahub: "compiled/other" } }, { binaries: { ahub: binary } }]) {
    writeFileSync(receipt, JSON.stringify({ ...data, ...patch }));
    expect(resolveCoordinator(binary)).toBeUndefined();
  }
  writeFileSync(receipt, "{");
  expect(resolveCoordinator(binary)).toBeUndefined();
  rmSync(receipt);
  expect(resolveCoordinator(binary)).toBeUndefined();
});

test("Suite coordinator refuses public store, missing, linked and invalid packages", () => {
  const { store, binary, target } = fixture();
  chmodSync(store, 0o755);
  expect(resolveCoordinator(binary)).toBeUndefined();
  chmodSync(store, 0o700);
  const outside = join(store, "outside");
  renameSync(target, outside);
  expect(resolveCoordinator(binary)).toBeUndefined();
  symlinkSync(outside, target);
  expect(resolveCoordinator(binary)).toBeUndefined();
  rmSync(target);
  renameSync(outside, target);
  writeFileSync(join(target, "package.json"), "{}");
  expect(resolveCoordinator(binary)).toBeUndefined();
});

test("delegation preserves project selectors, cwd, flags and exit status through SIGINT without marking target handover", () => {
  const { binary, store } = fixture();
  writeFileSync(join(store, "bunfig.toml"), 'preload = ["./forbidden.ts"]');
  writeFileSync(join(store, "forbidden.ts"), "process.exit(51);");
  writeFileSync(join(store, ".env"), "AGENTHUB_UPGRADE_HANDOVER=1");
  const module = join(import.meta.dir, "../src/cli/upgrade-coordinator.ts");
  for (const args of [["--project", "a b", "upgrade", "--to", VERSION, "--json", "--yes"], ["upgrade", "--all-stopped", "--dry-run"]]) {
    const script = `import {delegateUpgrade} from ${JSON.stringify(module)}; process.exit(await delegateUpgrade(${JSON.stringify(binary)},process.argv.slice(1),process.cwd()));`;
    const result = Bun.spawnSync([process.execPath, "--config=/dev/null", "--no-env-file", "-e", script, "--", ...args], { cwd: store, env: { HOME: store, AGENTHUB_HOME: store } });
    expect(result.exitCode).toBe(17);
    expect(JSON.parse(result.stdout.toString())).toEqual([args, store, null]);
  }
});
