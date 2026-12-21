// #2357: measure the AOT-compiled whole CLI and one daemon against the JIT run of the same commit.
// Every run uses a private HOME and AGENTHUB_HOME inside one temporary directory and a private disposable
// project, so no compiled executable touches a real hub, home or board.
//
//   bun build --compile --aot src/cli/main.js --outfile /tmp/ahub-aot
//   bun scripts/benchmarks/aot-cli-daemon.ts cli    --exe /tmp/ahub-aot [--runs 30]
//   bun build --compile --aot scripts/benchmarks/aot-daemon-entry.ts --asset templates --asset package.json --asset plugins \
//     --asset scripts/check-docs.mjs --asset src/ui/index.html --outfile /tmp/daemon-aot
//   bun scripts/benchmarks/aot-cli-daemon.ts daemon --exe /tmp/ahub-aot --daemon-exe /tmp/daemon-aot [--idle-seconds 3600] [--ops 40]
//
// The compiled whole CLI cannot start a daemon (`ahub up` captures and spawns the package tree, see the receipt), so the
// daemon legs run scripts/benchmarks/aot-daemon-entry.ts, compiled and under the JIT, and drive both with the JIT CLI.
//
// Output is one JSON document on stdout. Peak RSS comes from the child's rusage (Bun normalizes it to bytes).
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const [mode, ...rest] = process.argv.slice(2);
function flag(name: string, fallback?: string): string | undefined {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 ? rest[i + 1] : fallback;
}
const exe = flag("exe");
if ((mode !== "cli" && mode !== "daemon" && mode !== "equiv") || !exe) {
  console.error("usage: aot-cli-daemon.ts cli|daemon|equiv --exe <compiled ahub> [--runs N] [--ops N] [--idle-seconds S]");
  process.exit(2);
}
const root = resolve(import.meta.dir, "../..");
const variants: Record<string, string[]> = { jit: [process.execPath, join(root, "src/cli/main.js")], compiled: [resolve(exe)] };
const daemonExe = flag("daemon-exe");
const daemonEntries: Record<string, string[]> = { jit: [process.execPath, join(root, "scripts/benchmarks/aot-daemon-entry.ts")], ...(daemonExe ? { compiled: [resolve(daemonExe)] } : {}) };
const scratch = mkdtempSync(join(tmpdir(), "ahub-aot-bench-"));

function envFor(dir: string): Record<string, string> {
  const home = join(dir, "home"), hub = join(dir, "hub");
  mkdirSync(home, { recursive: true }); mkdirSync(hub, { recursive: true });
  return { PATH: process.env.PATH ?? "", HOME: home, AGENTHUB_HOME: hub, TMPDIR: join(dir, "tmp"), NO_COLOR: "1" };
}
function pct(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(p / 100 * sorted.length) - 1)]!;
}
const round = (n: number) => Math.round(n * 100) / 100;
const summary = (values: number[]) => ({ n: values.length, p50: round(pct(values, 50)), p95: round(pct(values, 95)) });

async function timed(argv: string[], env: Record<string, string>, cwd: string): Promise<{ ms: number; rssMb: number; code: number | null; stdout: string }> {
  const start = performance.now();
  const proc = Bun.spawn(argv, { env, cwd, stdout: "pipe", stderr: "pipe" });
  const [stdout] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  const code = await proc.exited;
  const ms = performance.now() - start;
  return { ms, rssMb: (proc.resourceUsage()?.maxRSS ?? 0) / 1048576, code, stdout };
}
async function ps(pid: number, column: string): Promise<string> {
  const proc = Bun.spawn(["ps", "-o", `${column}=`, "-p", String(pid)], { stdout: "pipe", stderr: "ignore" });
  const text = (await new Response(proc.stdout).text()).trim();
  await proc.exited;
  return text;
}
/** ps cputime is [[dd-]hh:]mm:ss[.ss] on macOS and Linux. */
function cpuSeconds(text: string): number {
  const [days, clock] = text.includes("-") ? text.split("-") as [string, string] : ["0", text];
  return clock.split(":").reduce((total, part) => total * 60 + Number(part), 0) + Number(days) * 86400;
}
const header = async () => ({
  commit: (await new Response(Bun.spawn(["git", "rev-parse", "HEAD"], { cwd: root, stdout: "pipe" }).stdout).text()).trim(),
  bun: Bun.version, platform: `${process.platform}-${process.arch}`, ahubVersion: (await timed(variants.jit!.concat("--version"), envFor(join(scratch, "v")), root)).stdout.trim(),
});

async function cli(): Promise<unknown> {
  const runs = Number(flag("runs", "30"));
  const dir = join(scratch, "cli"), env = envFor(dir), cwd = join(dir, "cwd");
  mkdirSync(cwd, { recursive: true }); mkdirSync(env.TMPDIR!, { recursive: true });
  const ops: Record<string, string[]> = { help: ["--help"], version: ["--version"] };
  const result: Record<string, Record<string, unknown>> = {};
  for (const [op, args] of Object.entries(ops)) {
    const wall: Record<string, number[]> = { jit: [], compiled: [] }, rss: Record<string, number[]> = { jit: [], compiled: [] };
    const failures: string[] = [];
    for (let i = -2; i < runs; i++) {
      for (const name of Object.keys(variants)) {
        const r = await timed([...variants[name]!, ...args], env, cwd);
        if (r.code !== 0) failures.push(`${name} exit ${r.code}`);
        if (i >= 0) { wall[name]!.push(r.ms); rss[name]!.push(r.rssMb); }
      }
    }
    result[op] = { jit: { wallMs: summary(wall.jit!), rssMb: summary(rss.jit!) }, compiled: { wallMs: summary(wall.compiled!), rssMb: summary(rss.compiled!) },
      p50WallReductionPct: round((1 - pct(wall.compiled!, 50) / pct(wall.jit!, 50)) * 100), failures };
  }
  return result;
}

/** Same exit code and stdout, JIT vs compiled, for read-only commands and an init in a private project. */
async function equiv(): Promise<unknown> {
  const dir = join(scratch, "equiv");
  const run = async (name: string, args: string[], payload?: string) => {
    const env = envFor(join(dir, name)), cwd = join(dir, name, "project");
    mkdirSync(join(cwd, ".agenthub/state"), { recursive: true }); mkdirSync(env.TMPDIR!, { recursive: true });
    await Bun.spawn(["git", "init", "-q"], { cwd, env, stdout: "ignore", stderr: "ignore" }).exited;
    const steps: string[][] = [["init", "--no-specs"], ...args.length ? [args] : []];
    const out: { code: number | null; stdout: string }[] = [];
    for (const step of steps) {
      const proc = Bun.spawn([...variants[name]!, ...step], { env, cwd, stdout: "pipe", stderr: "pipe", stdin: payload && step === args ? new Blob([payload]) : "ignore" });
      const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      out.push({ code: await proc.exited, stdout: (stdout + stderr).replaceAll(join(dir, name), "<dir>").replace(/p_[0-9a-f]{24}/g, "<id>").replace(/\.\.\.[A-Za-z0-9]{1,3}\/home/g, "<dir>/home") });
    }
    return out;
  };
  const hook = JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Edit", tool_input: { file_path: "/tmp/outside.ts" }, cwd: "/tmp" });
  const cases: { label: string; args: string[]; payload?: string }[] = [
    { label: "--version", args: ["--version"] }, { label: "--help", args: ["--help"] }, { label: "help task", args: ["help", "task"] },
    { label: "help daemon", args: ["help", "daemon"] }, { label: "specs", args: ["specs", "list"] }, { label: "status (no hub)", args: ["status"] },
    { label: "board (no hub)", args: ["board"] }, { label: "doctor", args: ["doctor"] }, { label: "unknown command", args: ["no-such-command"] },
    { label: "check-path --hook outside hub", args: ["check-path", "--hook"], payload: hook },
  ];
  const results: unknown[] = [];
  for (const c of cases) {
    const a = await run("jit", c.args, c.payload), b = await run("compiled", c.args, c.payload);
    const same = JSON.stringify(a) === JSON.stringify(b);
    results.push({ case: c.label, equal: same, ...(same ? {} : { jit: a.map(x => ({ code: x.code, stdout: x.stdout.slice(0, 300) })), compiled: b.map(x => ({ code: x.code, stdout: x.stdout.slice(0, 300) })) }) });
  }
  return results;
}

async function daemon(): Promise<unknown> {
  const idle = Number(flag("idle-seconds", "3600")), opsCount = Number(flag("ops", "40"));
  const out: Record<string, unknown> = {};
  for (const name of Object.keys(daemonEntries)) {
    const dir = join(scratch, `daemon-${name}`), env = envFor(dir), project = join(dir, "project");
    mkdirSync(env.TMPDIR!, { recursive: true }); mkdirSync(join(project, ".agenthub/state"), { recursive: true });
    for (const argv of [["init", "-q"], ["-c", "user.name=bench", "-c", "user.email=b@b", "commit", "-q", "--allow-empty", "-m", "init"]])
      await Bun.spawn(["git", ...argv], { cwd: project, env, stdout: "ignore", stderr: "ignore" }).exited;
    const client = (...args: string[]) => timed([...variants.jit!, "--project", project, ...args], env, project);
    const log = join(dir, "daemon.log");
    const init = await client("init", "--no-specs");
    if (init.code !== 0) { out[name] = { ready: false, error: `init exit ${init.code}` }; continue; }
    const proc = Bun.spawn([...daemonEntries[name]!, project], { env, cwd: project, stdout: Bun.file(log), stderr: Bun.file(log) });
    const pid = proc.pid;
    let ready = false;
    for (let i = 0; i < 60 && !ready; i++) { await Bun.sleep(500); ready = (await client("board")).code === 0; }
    const record: Record<string, unknown> = { ready };
    if (ready) {
      const rounds: Record<string, number[]> = { propose: [], list: [], show: [] };
      const failures: string[] = [];
      for (let i = -3; i < opsCount; i++) {
        const propose = await client("task", "propose", "--class", "implement", `bench task ${name} ${i}`);
        const id = /#?(\d+)/.exec(propose.stdout)?.[1];
        const list = await client("board"), show = await client("task", "show", id ?? "1");
        for (const [op, r] of [["propose", propose], ["list", list], ["show", show]] as const) {
          if (r.code !== 0) failures.push(`${op} exit ${r.code}`);
          if (i >= 0) rounds[op]!.push(r.ms);
        }
      }
      const rssKb = async () => Number(await ps(pid, "rss"));
      const warm = await rssKb(), cpuBefore = cpuSeconds(await ps(pid, "cputime"));
      await Bun.sleep(idle * 1000);
      const after = await rssKb(), cpuAfter = cpuSeconds(await ps(pid, "cputime"));
      Object.assign(record, {
        rssMbAfterWarmup: round(warm / 1024), rssMbAfterIdle: round(after / 1024), idleSeconds: idle,
        idleCpuPct: round((cpuAfter - cpuBefore) / Math.max(idle, 1) * 100),
        boardRoundTripMs: { propose: summary(rounds.propose!), list: summary(rounds.list!), show: summary(rounds.show!) },
        boardRoundTripP95Ms: round(pct([...rounds.propose!, ...rounds.list!, ...rounds.show!], 95)), failures,
      });
    }
    proc.kill(); await proc.exited;
    out[name] = record;
  }
  return out;
}

try {
  const body = mode === "cli" ? await cli() : mode === "equiv" ? await equiv() : await daemon();
  console.log(JSON.stringify({ mode, ...(await header()), result: body }, null, 2));
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
