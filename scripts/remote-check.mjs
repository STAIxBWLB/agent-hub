#!/usr/bin/env node
// #2401: two remote pre-PR verifications with equivalent inputs should cost one remote run. This entry point computes
// an identity for the verification, coordinates callers on this machine through the git common dir (every worktree of
// the repository sees it), and publishes one immutable result receipt that each caller replays with its own exit code
// and the producer's provenance. An identity it cannot establish is never a reason to wait: the caller runs alone.
import { spawn, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const IDENTITY_KIND = "remote-verification/1";
// A caller writes its request before it decides, so a peer that starts within this window is visible to both. The rule
// is then deterministic (earliest request wins), and the loser waits for the winner instead of launching a second run.
const SETTLEMENT_MS = 300;
const POLL_MS = 200;
// A finished receipt answers only briefly: the image identity already pins a rebuild, and this bound keeps a forgotten
// pass from answering a run that starts much later.
const RESULT_TTL_MS = 60 * 60 * 1000;
// A request whose pid still lives is not trusted forever: a runaway holder loses the role once its request is this old.
const REQUEST_MAX_AGE_MS = 6 * 60 * 60 * 1000;
const SUMMARY_LIMIT = 40;
const SUMMARY_LINE_MAX = 300;
// Settings that change what the gate does, not how the machine behaves. Values are recorded; no environment is dumped.
const SETTINGS = ["AHUB_CHECK_SHARD", "AHUB_CHECK_SHARDS", "AHUB_CHECK_HANG_S", "AHUB_CHECK_QUIET_S", "AHUB_CHECK_LOCK_WAIT_S"];

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function sha256(input) {
  return createHash("sha256").update(input).digest("hex");
}

/** The repository identity every worktree of one clone shares: the git common dir. */
function commonDir(cwd) {
  return git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
}

/** The gate is the repository's own check.sh, called directly or through an interpreter. */
function gateInvocation(command) {
  return command.slice(0, 2).some(token => /(^|\/)scripts\/check\.sh$/.test(token));
}

/** `--changed [<base>]`: the same base token scripts/check.sh would pass to changed-tests.mjs. */
function changedBase(command) {
  const index = command.indexOf("--changed");
  if (index < 0) return { changed: false, base: undefined };
  const next = command[index + 1];
  return { changed: true, base: next && !next.startsWith("-") ? next : undefined };
}

/** The base the selection is cut from, resolved to a commit: the same rule changed-tests.mjs applies. */
function resolvedBase(cwd, base) {
  return base ? git(cwd, ["rev-parse", "--verify", base]) : git(cwd, ["merge-base", "origin/main", "HEAD"]);
}

/** The selection the gate would run, by the resolver the gate itself calls, so the two cannot drift. */
function gateSelection(cwd, base) {
  const args = ["scripts/changed-tests.mjs"];
  if (base) args.push(base);
  const output = execFileSync(process.execPath, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const files = output === "ALL" || output === "" ? [] : output.split("\n").filter(Boolean);
  return { kind: output === "ALL" ? "all" : files.length ? "files" : "none", digest: sha256(output), count: files.length };
}

/** Working-tree state. Reuse needs it recorded, because the gate's selection includes uncommitted files. */
function worktreeState(cwd) {
  const status = git(cwd, ["status", "--porcelain=v1", "--untracked-files=all"]);
  if (!status) return { kind: "clean" };
  const diff = execFileSync("git", ["diff", "HEAD", "--binary"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const untracked = git(cwd, ["ls-files", "--others", "--exclude-standard"]).split("\n").filter(Boolean);
  const hashes = untracked.map(file => {
    try { return `${file}:${sha256(readFileSync(join(cwd, file)))}`; }
    catch { return `${file}:unreadable`; }
  });
  return { kind: "dirty", digest: sha256([diff, ...hashes].join("\n")) };
}

/** The platform and image the runner will use, read from the runner's own status surface. */
function runnerPlatform(runner, cwd) {
  const status = JSON.parse(execFileSync(runner, ["remote", "status", "--json"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
  const host = typeof status.host === "string" ? status.host : "";
  const runtime = typeof status.runtime === "string" ? status.runtime : "";
  const image = typeof status.image === "string" ? status.image : "";
  const created = typeof status.image_created === "string" ? status.image_created : "";
  const cpus = typeof status.load?.cpus === "number" ? status.load.cpus : 0;
  if (!host || !runtime || !image || !created || !cpus) return { uncertain: "the runner reports no platform or image identity" };
  // dot 2.100.0 exposes the image tag and its creation time, not a registry digest. A rebuild moves the creation time,
  // which is what makes an earlier pass unusable for the new image; both are recorded verbatim.
  return { platform: { host, runtime, cpus }, image: { name: image, created } };
}

function settings(env) {
  const out = {};
  for (const name of SETTINGS) if (typeof env[name] === "string" && env[name] !== "") out[name] = env[name];
  return out;
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  return value;
}

/**
 * The identity of one verification. Two callers that produce the same identity are equivalent: same repository, tree,
 * base, gate selection, command, settings, platform and image. `historySensitive` adds the commit, which a check that
 * reads commit identity needs; until the gate declares otherwise (scripts/check.sh --gate-identity, after #2399 lands),
 * a gate call is history-sensitive and only another call at the same commit is equivalent.
 */
export async function readVerificationIdentity(cwd, invocation, options = {}) {
  const env = options.env ?? process.env;
  const runner = options.runner ?? "dot";
  const command = invocation.command;
  if (!Array.isArray(command) || !command.length) return { uncertain: "no command to verify" };
  const worktree = worktreeState(cwd);
  if (worktree.kind === "dirty" && !invocation.dirty) return { uncertain: "the working tree is not clean, so the pushed commit and the gate selection disagree" };
  const gate = gateInvocation(command);
  const { changed, base } = changedBase(command);
  const identity = {
    kind: IDENTITY_KIND,
    repository: commonDir(cwd),
    tree: git(cwd, ["rev-parse", "HEAD^{tree}"]),
    base: resolvedBase(cwd, base),
    command,
    settings: settings(env),
    worktree,
  };
  if (!gate || invocation.historySensitive !== false) identity.commit = git(cwd, ["rev-parse", "HEAD"]);
  if (gate) {
    if (changed) {
      let selection;
      try { selection = gateSelection(cwd, base); }
      catch (error) { return { uncertain: `the gate selection could not be resolved: ${error.message}` }; }
      identity.selection = selection;
    } else {
      identity.selection = { kind: "all", digest: sha256("ALL"), count: 0 };
    }
  }
  let platform;
  try { platform = runnerPlatform(runner, cwd); }
  catch (error) { return { uncertain: `the runner platform could not be read: ${error.message}` }; }
  if (platform.uncertain) return { uncertain: platform.uncertain };
  identity.platform = platform.platform;
  identity.image = platform.image;
  return { identity, digest: sha256(JSON.stringify(canonical(identity))) };
}

function processStart(pid) {
  try {
    const out = execFileSync("ps", ["-p", String(pid), "-o", "lstart="], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return out || null;
  } catch { return null; }
}

/** A request holder is live only while its pid still carries the start time recorded with it. */
function live(request) {
  return typeof request.started === "string" && processStart(request.pid) === request.started;
}

function readRequests(dir) {
  let names;
  try { names = readdirSync(dir); } catch { return []; }
  const rows = [];
  for (const name of names) {
    if (!/^request\.\d+\.\d+\.json$/.test(name)) continue;
    try {
      const request = JSON.parse(readFileSync(join(dir, name), "utf8"));
      if (typeof request.pid === "number" && typeof request.requestedAt === "number") rows.push(request);
    } catch { /* an unreadable request is not a live holder */ }
  }
  return rows;
}

function earliest(requests, now) {
  const candidates = requests.filter(request => live(request) && now - request.requestedAt < REQUEST_MAX_AGE_MS);
  candidates.sort((a, b) => a.requestedAt - b.requestedAt || a.pid - b.pid);
  return candidates[0];
}

function readResult(dir) {
  try {
    const result = JSON.parse(readFileSync(join(dir, "result.json"), "utf8"));
    return result && typeof result === "object" ? result : undefined;
  } catch { return undefined; }
}

/** A receipt answers only its own identity, and only while it is still recent. */
function adopt(dir, digest, now, ttlMs) {
  const result = readResult(dir);
  if (!result || result.kind !== IDENTITY_KIND || result.digest !== digest) return undefined;
  if (typeof result.exit !== "number" || typeof result.finishedAt !== "number") return undefined;
  if (now - result.finishedAt > ttlMs) return undefined;
  return result;
}

/** Publish whole: a temp file of our own name and link(2), which fails when a receipt already exists. */
function publishResult(dir, result, ttlMs, at) {
  const temp = join(dir, `.result.${process.pid}.${Date.now()}.tmp`);
  writeFileSync(temp, `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      try { linkSync(temp, join(dir, "result.json")); return; }
      catch (error) {
        if (error.code !== "EEXIST") throw error;
        // The first receipt stands, except an expired one: it can never answer a caller, so it is replaced once.
        const existing = readResult(dir);
        if (existing && typeof existing.finishedAt === "number" && at - existing.finishedAt <= ttlMs) return;
        try { unlinkSync(join(dir, "result.json")); } catch { /* another producer moved it */ }
      }
    }
  } finally {
    try { unlinkSync(temp); } catch { /* the temp name is ours alone */ }
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// ponytail: one directory per identity accumulates in the git common dir and nothing prunes it. Move it under the hub's
// state dir, or prune directories older than the request age bound, if a long-lived clone collects enough to matter.
function identityDir(identity) {
  return join(identity.repository, "ahub-remote", sha256(JSON.stringify(canonical(identity))).slice(0, 16));
}

/**
 * Run one verification as the earliest live caller, or wait for the caller that is. `launch` runs the verification and
 * answers `{ exit, summary }`. A follower never signals a producer, a killed producer leaves no receipt, and the next
 * caller becomes the producer: recovery needs no lock to be removed by anyone else.
 */
export async function coordinateVerification(identity, launch, options = {}) {
  const now = options.now ?? Date.now;
  const waitMs = options.waitMs ?? 30 * 60 * 1000;
  const ttlMs = options.resultTtlMs ?? RESULT_TTL_MS;
  const settleMs = options.settleMs ?? SETTLEMENT_MS;
  const digest = options.digest ?? sha256(JSON.stringify(canonical(identity)));
  const dir = options.dir ?? identityDir(identity);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const done = adopt(dir, digest, now(), ttlMs);
  if (done) return { reused: true, exit: done.exit, result: done };
  const started = processStart(process.pid);
  if (!started) throw new Error("this process has no readable start time, so no other caller can tell it is alive; run the verification alone");
  const request = { pid: process.pid, started, requestedAt: now(), command: identity.command };
  const own = join(dir, `request.${request.pid}.${request.requestedAt}.json`);
  writeFileSync(own, `${JSON.stringify(request, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  const deadline = now() + waitMs;
  try {
    await sleep(settleMs);
    for (;;) {
      // Before deciding anything: the producer we were waiting on finishes by publishing, then dropping its request, so
      // its receipt must be read at the same point the holder test runs, or the next poll would launch a second run.
      const receipt = adopt(dir, digest, now(), ttlMs);
      if (receipt) return { reused: true, exit: receipt.exit, result: receipt };
      const winner = earliest(readRequests(dir), now());
      if (winner && winner.pid !== request.pid) {
        if (now() + POLL_MS > deadline) return { deferred: true, exit: 75, holder: winner };
        await sleep(POLL_MS);
        continue;
      }
      const outcome = await launch();
      const finishedAt = now();
      const result = {
        kind: IDENTITY_KIND,
        digest,
        identity,
        exit: outcome.exit,
        verdict: outcome.exit === 0 ? "passed" : "failed",
        // The top-level timestamp is what a later caller ages the receipt by; the producer's copy is provenance only.
        finishedAt,
        producer: { pid: request.pid, started: request.started, startedAt: request.requestedAt, finishedAt },
        summary: (outcome.summary ?? []).slice(-SUMMARY_LIMIT).map(line => line.slice(0, SUMMARY_LINE_MAX)),
      };
      publishResult(dir, result, ttlMs, finishedAt);
      return { reused: false, exit: outcome.exit, result };
    }
  } finally {
    try { unlinkSync(own); } catch { /* our own request */ }
  }
}

/** Stream the runner's output while keeping the lines that state the verdict. */
function launchRunner(invocation, options) {
  return new Promise(resolve => {
    const runner = options.runner ?? "dot";
    const args = ["remote", "verify", "."];
    if (invocation.dirty) args.push("--dirty");
    if (options.remoteWait) args.push("--wait", options.remoteWait);
    args.push("--", ...invocation.command);
    const child = spawn(runner, args, { stdio: ["inherit", "pipe", "pipe"] });
    const summary = [];
    const tails = { out: "", err: "" };
    const keep = (stream, chunk) => {
      const text = tails[stream] + chunk;
      const lines = text.split("\n");
      tails[stream] = lines.pop() ?? "";
      for (const line of lines) if (/^check: |^dot remote: /.test(line)) summary.push(line);
    };
    child.stdout.on("data", chunk => { process.stdout.write(chunk); keep("out", chunk.toString("utf8")); });
    child.stderr.on("data", chunk => { process.stderr.write(chunk); keep("err", chunk.toString("utf8")); });
    const stop = signal => { try { child.kill(signal); } catch { /* already gone */ } };
    const onInt = () => stop("SIGINT"), onTerm = () => stop("SIGTERM");
    process.once("SIGINT", onInt);
    process.once("SIGTERM", onTerm);
    const settle = (exit, extra) => {
      process.removeListener("SIGINT", onInt);
      process.removeListener("SIGTERM", onTerm);
      resolve({ exit, summary: extra ? [...summary, extra] : summary });
    };
    child.on("error", error => settle(127, `remote-check: the runner failed: ${error.message}`));
    child.on("close", (code, signal) => settle(signal ? 143 : code ?? 1));
  });
}

function durationMs(value) {
  const match = /^(\d+)(ms|s|m|h)$/.exec(value);
  if (!match) throw new Error(`--wait takes a duration such as 30m (got '${value}')`);
  return Number(match[1]) * { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[match[2]];
}

function parseArgs(argv) {
  const options = { waitMs: 30 * 60 * 1000, remoteWait: undefined, dirty: false, runner: "dot", historySensitive: true, command: [] };
  let index = 0;
  for (; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--") { index++; break; }
    if (arg === "--dirty") { options.dirty = true; continue; }
    if (arg === "--history-sensitive=false") { options.historySensitive = false; continue; }
    if (arg === "--runner" || arg === "--wait" || arg === "--remote-wait") {
      const value = argv[++index];
      if (!value) throw new Error(`${arg} needs a value`);
      if (arg === "--runner") options.runner = value;
      if (arg === "--wait") options.waitMs = durationMs(value);
      if (arg === "--remote-wait") options.remoteWait = value;
      continue;
    }
    throw new Error(`unknown option '${arg}'`);
  }
  options.command = argv.slice(index);
  if (!options.command.length) throw new Error("usage: node scripts/remote-check.mjs [--wait <duration>] [--remote-wait <duration>] [--dirty] [--history-sensitive=false] [--runner <path>] -- <command> [args...]");
  return options;
}

/** One verification from the caller's side: identity, coordination, the runner, the receipt. */
export async function runRemoteVerification(invocation, options = {}) {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const identity = await readVerificationIdentity(cwd, invocation, { env, runner: options.runner, dirty: invocation.dirty });
  if (identity.uncertain) {
    // The issue's own rule for uncertain inputs: run independently rather than wait on or feed a shared receipt.
    console.error(`remote-check: no shared identity (${identity.uncertain}); this run stands alone`);
    const outcome = await launchRunner(invocation, options);
    return { reused: false, independent: true, exit: outcome.exit };
  }
  const outcome = await coordinateVerification(identity.identity, () => launchRunner(invocation, options), { ...options, digest: identity.digest });
  if (outcome.deferred) {
    console.error(`remote-check: another caller (pid ${outcome.holder.pid}) holds this verification and has not finished within the wait; deferring (exit 75)`);
    return { deferred: true, exit: 75 };
  }
  if (outcome.reused) {
    const producer = outcome.result.producer ?? {};
    console.error(`remote-check: reused ${outcome.result.verdict} (exit ${outcome.exit}) from pid ${producer.pid} for ${String(identity.digest).slice(0, 16)}: ${outcome.result.identity?.tree} on ${outcome.result.identity?.platform?.host} image ${outcome.result.identity?.image?.name} created ${outcome.result.identity?.image?.created}`);
    for (const line of outcome.result.summary ?? []) console.error(`  ${line}`);
  }
  return { reused: outcome.reused, exit: outcome.exit, result: outcome.result };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  let options;
  try { options = parseArgs(process.argv.slice(2)); }
  catch (error) { console.error(`remote-check: ${error.message}`); process.exit(2); }
  const outcome = await runRemoteVerification({ command: options.command, dirty: options.dirty, historySensitive: options.historySensitive }, options);
  process.exit(outcome.exit);
}
