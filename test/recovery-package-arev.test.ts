import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { packageDigest, preserveRuntimePackage } from "../src/cli/recovery-package.ts";

test("a recovery capture imports the AREV core without its CLI dependencies", () => {
  const temp = mkdtempSync(join(tmpdir(), "ahub-recovery-arev-"));
  try {
    const source = join(import.meta.dir, ".."), destination = join(temp, "capture");
    const digest = packageDigest(source);
    expect(preserveRuntimePackage(source, destination, digest).digest).toBe(digest);
    const review = join(destination, "node_modules", "@staix", "agent-review");
    expect(readdirSync(review).sort()).toEqual(["package.json", "src"]);
    expect(JSON.parse(readFileSync(join(review, "package.json"), "utf8")).version).toBe("0.17.1");
    const probe = join(destination, "probe.ts");
    writeFileSync(probe, 'import { CORE_CONTRACT } from "@staix/agent-review/core"; console.log(CORE_CONTRACT);');
    const result = spawnSync(process.execPath, [probe], { cwd: destination, env: { PATH: process.env.PATH }, encoding: "utf8", timeout: 10_000 });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe("1.0.0");
  } finally { rmSync(temp, { recursive: true, force: true }); }
}, 20_000);
