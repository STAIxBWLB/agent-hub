import { afterEach, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { realPath } from "../src/hub/project.ts";
import type { CommandResult } from "../scripts/compat-receipts/types.ts";

// #2466: proof groups run in separate worker processes under one run root, so ownership of a survivor cannot be per-process state.
const roots: string[] = [], pids: number[] = [];
afterEach(() => {
  for (const pid of pids.splice(0)) try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const root = realPath(mkdtempSync(join(tmpdir(), "ahub-compat-receipt-groups-"))); roots.push(root);
  const home = join(root, "home"), hubHome = join(root, "hub-home"), temp = join(root, "tmp");
  for (const directory of [home, hubHome, temp]) mkdirSync(directory, { mode: 0o700 });
  const env = { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, AGENTHUB_HOME: hubHome, TMPDIR: temp, LC_ALL: "C", LANG: "C", TZ: "UTC" };
  const worker = join(root, "worker.ts");
  // One group's worker: its producer is a command that names the group's own directory, like the real producers name their output.
  writeFileSync(worker, `import {runBoundedReceiptCommand} from ${JSON.stringify(resolve(import.meta.dir, "../scripts/compat-receipts/runner.ts"))};
const [mode, marker, ms, useMarker] = process.argv.slice(2);
const helper = "setInterval(()=>{},1000); // " + marker;
const script = mode === "leftover"
  ? "const {spawn}=require('node:child_process');const c=spawn(process.execPath,['-e'," + JSON.stringify(helper) + "],{detached:true,stdio:'ignore'});c.unref();process.stdout.write(String(c.pid))"
  : "setTimeout(()=>{}, " + Number(ms) + "); // " + marker;
const result = await runBoundedReceiptCommand([process.execPath, "-e", script], {
  cwd: process.cwd(), env: process.env, signal: AbortSignal.timeout(10000), timeoutMs: 10000, maxBytes: 1024,
  ...(useMarker === "marker" ? { ownedMarker: marker } : {}) });
process.stdout.write(JSON.stringify(result));\n`);
  return { root, env, worker };
}
function work(f: ReturnType<typeof fixture>, args: string[]): Promise<CommandResult> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [f.worker, ...args], { cwd: f.root, env: f.env, stdio: ["ignore", "pipe", "pipe"] });
    let out = ""; child.stdout.on("data", chunk => { out += chunk.toString(); }); child.once("error", fail);
    const deadline = setTimeout(() => child.kill("SIGKILL"), 12_000);          // bounded below the test timeout; kills only the worker this call started
    child.once("close", () => { clearTimeout(deadline); try { done(JSON.parse(out) as CommandResult); } catch (error) { fail(error as Error); } });
  });
}

test("a group's command in its own worker process never reports a sibling worker's live command under the same run root as its survivor", async () => {
  const f = fixture(), [a, b] = [join(f.root, "group-a"), join(f.root, "group-b")];
  const [first, second] = await Promise.all([work(f, ["wait", a, "300", "marker"]), work(f, ["wait", b, "2500", "marker"])]);
  expect(first.survivorDetected).toBe(false); expect(first.ownedStopConfirmed).toBe(true);
  expect(second.survivorDetected).toBe(false); expect(second.ownedStopConfirmed).toBe(true);
}, 20_000);

test("without an owned marker the same two workers still judge by the whole run root, so the marker is what separates the groups", async () => {
  const f = fixture(), [a, b] = [join(f.root, "group-a"), join(f.root, "group-b")];
  const [first] = await Promise.all([work(f, ["wait", a, "300", "plain"]), work(f, ["wait", b, "2500", "plain"])]);
  expect(first.survivorDetected).toBe(true);
}, 20_000);

test("a real leftover carrying the group's own marker is still a survivor", async () => {
  const f = fixture(), marker = join(f.root, "group-a");
  const result = await work(f, ["leftover", marker, "0", "marker"]);
  const pid = Number(result.stdout); if (Number.isInteger(pid) && pid > 0) pids.push(pid);
  expect(result.survivorDetected).toBe(true); expect(result.ownedStopConfirmed).toBe(false);
}, 20_000);
