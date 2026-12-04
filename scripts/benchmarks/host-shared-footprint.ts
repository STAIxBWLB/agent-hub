import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { platform, release, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { realPath } from "../../src/hub/project.ts";
import { processLiveness, processSignature } from "../../src/pi/process-signature.ts";
import { VERSION } from "../../src/version.ts";

const settleMs = 5000;
const root = realPath(mkdtempSync(join(tmpdir(), "ahub-host-footprint-")));
const fixture = resolve(import.meta.dir, "../../test/fakes/host-receipt.ts");
const owns = new Map<number, string>();

async function measure(mode: "shared" | "standalone", projectsPerProcess: number, processes: number) {
  const children = Array.from({ length: processes }, (_, index) => {
    const cwd = join(root, `${mode}-${index}`), home = join(cwd, "home");
    mkdirSync(home, { recursive: true });
    const child = Bun.spawn([process.execPath, fixture, mode, cwd, String(projectsPerProcess)], {
      env: { PATH: process.env.PATH, HOME: home, TMPDIR: cwd, AGENTHUB_HOME: join(home, "hub"),
        AMEM_HOME: join(home, "amem"), CLAUDE_CONFIG_DIR: join(home, "claude"), CODEX_HOME: join(home, "codex") },
      stdin: "ignore", stdout: "ignore", stderr: "inherit",
    });
    const signature = processSignature(child.pid);
    if (signature) owns.set(child.pid, signature);
    return { child, ready: Bun.file(join(cwd, "ready.json")) };
  });
  try {
    const deadline = Date.now() + 20_000;
    for (const { child, ready } of children) {
      while (!(await ready.exists())) {
        if (child.exitCode !== null || Date.now() >= deadline) throw new Error(`${mode} fixture did not become ready`);
        await Bun.sleep(20);
      }
      const signature = processSignature(child.pid);
      if (!signature) throw new Error(`${mode} fixture has no verifiable process identity`);
      owns.set(child.pid, signature);
    }
    await Bun.sleep(settleMs);
    return children.map(({ child }) => {
      if (processLiveness(child.pid, owns.get(child.pid)) !== "live") throw new Error(`${mode} fixture disappeared before sampling`);
      const sample = platform() === "darwin"
        ? spawnSync("/usr/bin/footprint", ["--noCategories", "--format", "bytes", "--pid", String(child.pid)], { encoding: "utf8", timeout: 10_000 })
        : spawnSync("ps", ["-o", "rss=", "-p", String(child.pid)], { encoding: "utf8", timeout: 10_000 });
      if (sample.status !== 0) throw new Error(`${mode} footprint sample failed: ${sample.stderr.trim()}`);
      return { pid: child.pid, stdout: sample.stdout.trim() };
    });
  } finally {
    for (const { child } of children) {
      const signature = owns.get(child.pid);
      if (signature && processLiveness(child.pid, signature) === "live") child.kill("SIGTERM");
    }
    await Promise.all(children.map(async ({ child }) => {
      const ended = await Promise.race([child.exited.then(() => true), Bun.sleep(16_000).then(() => false)]);
      const signature = owns.get(child.pid);
      if (!ended && signature && processLiveness(child.pid, signature) === "live") child.kill("SIGKILL");
      const reaped = ended || await Promise.race([child.exited.then(() => true), Bun.sleep(2000).then(() => false)]);
      if (!reaped) throw new Error(`fixture process ${child.pid} could not be safely reaped; scratch state is retained`);
      owns.delete(child.pid);
    }));
  }
}

try {
  const shared = await measure("shared", 5, 1), standalone = await measure("standalone", 1, 3);
  console.log(JSON.stringify({ version: VERSION, bun: Bun.version, os: platform(), release: release(),
    settleMs, metric: platform() === "darwin" ? "physical footprint (bytes)" : "RSS (KiB)",
    shared, standalone }, null, 2));
} finally {
  if (!owns.size) rmSync(root, { recursive: true, force: true });
}
