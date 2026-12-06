import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stageCurrentRuntime } from "../src/cli/recovery-package.ts";
import { realPath } from "../src/hub/project.ts";
import { recordProjectRuntime } from "../src/hub/project-runtime.ts";
import { projectRuntimeFile } from "../src/hub/project-runtime-state.ts";
import { Registry } from "../src/hub/registry.ts";
import { SESSION_CONTRACT, VERSION } from "../src/version.ts";

test("retargeting to N-1 writes a runtime record its published reader accepts", () => {
  const root = realPath(mkdtempSync(join(tmpdir(), "ahub-runtime-contract-")));
  const home = join(root, "home"), cwd = join(root, "project");
  mkdirSync(home); mkdirSync(cwd);
  const registry = new Registry(join(home, "registry.db"));
  try {
    const project = registry.register(cwd);
    const current = stageCurrentRuntime(realPath(join(import.meta.dir, "..")), VERSION, home, registry);
    recordProjectRuntime(project, { ...current, kind: "restart" }, null, registry);
    const stateFile = projectRuntimeFile(project);
    expect(JSON.parse(readFileSync(stateFile, "utf8")).sessionContract).toEqual(SESSION_CONTRACT);

    const previousRoot = realPath(join(import.meta.dir, "fixtures/release-n-1/node_modules/@staix/agent-hub"));
    const { version, sessionContract: previousContract } = JSON.parse(readFileSync(join(previousRoot, "package.json"), "utf8"));
    const previous = stageCurrentRuntime(previousRoot, version, home, registry);
    recordProjectRuntime(project, { ...previous, kind: "restart" }, null, registry);
    expect(Object.keys(JSON.parse(readFileSync(stateFile, "utf8"))).sort()).toEqual(
      // N-1 carries sessionContract only when its published package declares one (0.53.0 and later).
      ["digest", "instanceId", "kind", "projectId", "projectRoot", "root", "schema", ...(previousContract ? ["sessionContract"] : []), "stateDir", "version"],
    );
    const reader = join(previous.root, "src/hub/project-runtime-state.ts");
    const probe = Bun.spawnSync([process.execPath, "-e",
      `import { readProjectRuntimeReference } from ${JSON.stringify(reader)};
       console.log(JSON.stringify(readProjectRuntimeReference(${JSON.stringify(project)})));`],
    { cwd, env: { PATH: process.env.PATH } });
    expect(probe.exitCode, probe.stderr.toString()).toBe(0);
    expect(JSON.parse(probe.stdout.toString())).toMatchObject({ version, root: previous.root, digest: previous.digest });
  } finally {
    registry.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);
