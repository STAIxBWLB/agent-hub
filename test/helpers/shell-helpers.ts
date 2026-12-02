// #1830 S5b: byte-identical `tick` and `git` helpers that test files used to repeat, one export per shape.
// A test imports its shape as `tick` or `git`; nothing here unifies the variants.
import { expect } from "bun:test";
import { hubGitSync } from "../../src/hub/git.ts";

export const gitBunSpawnTrim = (cwd: string, ...args: string[]) => { const r = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" }); if (r.exitCode !== 0) throw new Error(r.stderr.toString()); return r.stdout.toString().trim(); };

export const tickMicrotasks20 = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

export const tickMicrotasks25Sleep5 = async () => { for (let i = 0; i < 25; i++) await Promise.resolve(); await Bun.sleep(5); };

export const gitHubGitSyncExpectOk = (cwd: string, ...args: string[]) => { const r = hubGitSync(args, { cwd, encoding: "utf8" }); expect(r.status, `git ${args.join(" ")}: ${r.stderr}`).toBe(0); };

export const tickTimeout15 = () => new Promise((r) => setTimeout(r, 15));
