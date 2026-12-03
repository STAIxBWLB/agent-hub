import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { startMcpEndpoint } from "../src/hub/mcp-endpoint.ts";

// #1780 T2a-2, the 1280 review nits: a probe that cannot judge the socket names its result and the check to make, and says "another hub already serves" only for an actual connect.
const TOKEN = "t".repeat(48);
const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
function homeDir(): string { const dir = mkdtempSync("/tmp/ahd-"); cleanup.push(() => rmSync(dir, { recursive: true, force: true })); return dir; }
const start = (home: string, extra: Record<string, unknown> = {}) => startMcpEndpoint({ home, projectId: "p1", token: TOKEN, log: () => {}, accountLabel: () => undefined, ...extra });
function leaveStaleSocket(path: string) {
  const stale = Bun.spawnSync([process.execPath, "-e", `const net=require("node:net");const s=net.createServer();s.listen(${JSON.stringify(path)},()=>process.exit(0));`]);
  expect(stale.exitCode).toBe(0);
  expect(existsSync(path)).toBe(true);
}

// Root ignores a mode-000 socket file, so on a privileged runner the probe would not fail with EACCES.
test.skipIf(process.getuid?.() === 0)("a probe that fails with EACCES names the errno and what to check, and does not claim another hub serves the socket", async () => {
  const home = homeDir();
  const first = await start(home);
  if (!first.ok) throw new Error(first.refusal);
  const path = first.endpoint.path;
  await first.endpoint.stop();
  leaveStaleSocket(path);
  chmodSync(path, 0o000);
  const result = await start(home, { exclusiveOwner: true });
  chmodSync(path, 0o600);
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.refusal).toContain("EACCES");
    expect(result.refusal).toContain("permissions");
    expect(result.refusal).toContain("which process listens");
    expect(result.refusal).not.toContain("another hub already serves");
  }
});

test("a live hub on the path is still reported as another hub serving it", async () => {
  const home = homeDir();
  const first = await start(home);
  if (!first.ok) throw new Error(first.refusal);
  cleanup.push(() => first.endpoint.stop());
  const second = await start(home, { exclusiveOwner: true });
  expect(second.ok).toBe(false);
  if (!second.ok) expect(second.refusal).toContain("another hub already serves");
});
