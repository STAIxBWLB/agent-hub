import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findProcessIdentityReads, staleAllowed } from "../scripts/check-process-identity.ts";

test("the tree passes and no allow-list entry is stale", () => {
  expect(findProcessIdentityReads(process.cwd())).toEqual([]);
  expect(staleAllowed(process.cwd())).toEqual([]);
});

test("a planted read in src/hub fails, a comment does not", () => {
  const root = mkdtempSync(join(tmpdir(), "pid-check-"));
  try {
    mkdirSync(join(root, "src/hub"), { recursive: true });
    writeFileSync(join(root, "src/hub/planted.ts"), "// process.cwd() in a comment\nexport const here = process.cwd();\nexport const s = process.env.AGENTHUB_STATE_DIR;\n");
    expect(findProcessIdentityReads(root, [])).toEqual(["src/hub/planted.ts:2", "src/hub/planted.ts:3"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a child started through the project context gets the variable set it got from the process (#1779 T2)", async () => {
  const { AcpPeer } = await import("../src/adapters/acp.ts");
  const { daemonProjectContext, projectChildEnv } = await import("../src/hub/project.ts");
  const { peerChildEnv } = await import("../src/hub/child-process.ts");
  const dir = mkdtempSync(join(tmpdir(), "pid-child-"));
  const out = join(dir, "keys.json"), script = join(dir, "child.ts");
  writeFileSync(script, `import { writeFileSync } from "node:fs"; writeFileSync(process.env.PID_CHILD_OUT!, JSON.stringify(Object.keys(process.env).sort())); process.exit(0);\n`);
  const saved = { ...process.env };
  try {
    Object.assign(process.env, { PID_CHILD_OUT: out, AGENTHUB_STATE_DIR: join(dir, "state"), AGENTHUB_PROJECT_DIR: dir });
    const ctx = daemonProjectContext(dir, join(dir, "state"), process.env);
    expect(Object.keys(projectChildEnv(ctx)).sort()).toEqual(["AGENTHUB_PROJECT_DIR", "AGENTHUB_STATE_DIR"]);
    const before = Object.keys(peerChildEnv("kimi", { ...process.env })).sort();
    const peer = new AcpPeer("kimi", { cmd: ["bun", script], cwd: dir, env: ctx.env });
    await peer.start().catch(() => {});
    await peer.stop().catch(() => {});
    expect(JSON.parse(await Bun.file(out).text())).toEqual(before);
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    rmSync(dir, { recursive: true, force: true });
  }
});
