#!/usr/bin/env node
// #2401: coordinate overlapping `dot remote verify` runs of equivalent inputs on one machine, before a remote slot is used.
//   node scripts/remote-check.mjs [--dirty] [--wait <duration>] [--history-sensitive] [-- <command> [<arg>...]]
// The default command is `scripts/check.sh --changed`. Equivalent callers share ONE remote job; each gets that job's real
// result and provenance. This is a local pre-submission aid only: it never stands in for hosted exact-head CI or review
// (scripts/ci-reuse.mjs keeps the hosted full-gate proof), and anything uncertain runs independently.
import { createHash, randomUUID } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { arch, hostname, platform, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const VERSION = 1;
const GATE_ENV = /^AHUB_CHECK_[A-Z0-9_]+$/;
const DEFAULT_COMMAND = ["scripts/check.sh", "--changed"];
const sha = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const gitOut = (cwd, args, env = process.env) => execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/** The tree a verification would see: HEAD's, or with `dirty` the working tree (tracked plus unignored untracked), via a throwaway index. */
function treeOf(root, dirty) {
  if (!dirty) return gitOut(root, ["rev-parse", "HEAD^{tree}"]);
  const scratch = mkdtempSync(join(tmpdir(), "ahub-vid-"));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: join(scratch, "index") };
    gitOut(root, ["read-tree", "HEAD"], env);
    gitOut(root, ["add", "-A"], env);
    return gitOut(root, ["write-tree"], env);
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

/**
 * Identity of one verification: repository, tree, resolved base, selected tests, command, gate settings, platform, image
 * digest, and the commit only for a history-sensitive check. `eligible` is false while any input is unknown (`missing`
 * names them): such a caller runs independently. `looseHash` leaves the image out, to diagnose a potential duplicate.
 * Returns undefined outside a git checkout.
 */
export async function readVerificationIdentity(cwd, invocation = {}, deps = {}) {
  let root, common;
  try {
    root = gitOut(cwd, ["rev-parse", "--show-toplevel"]);
    common = resolve(cwd, gitOut(cwd, ["rev-parse", "--git-common-dir"]));
  } catch { return undefined; }
  const command = invocation.command?.length ? invocation.command : DEFAULT_COMMAND;
  const missing = [];
  const attempt = (name, read) => { try { return read(); } catch { missing.push(name); return undefined; } };
  const tree = attempt("tree", () => treeOf(root, !!invocation.dirty));
  const base = attempt("base", () => invocation.base ?? gitOut(root, ["merge-base", "origin/main", "HEAD"]));
  const commit = invocation.historySensitive ? attempt("commit", () => gitOut(root, ["rev-parse", "HEAD"])) : null;
  const selection = command.includes("--changed")
    ? attempt("selection", () => deps.readSelection ? deps.readSelection(root, base) : execFileSync("node", [join(root, "scripts/changed-tests.mjs"), ...(base ? [base] : [])], { cwd: root, encoding: "utf8" }).trim())
    : "not-selected";
  const image = attempt("image digest", () => { const value = deps.readImage?.(root); if (!/^sha256:[0-9a-f]{64}$/.test(value ?? "")) throw new Error("no digest"); return value; });
  const env = Object.fromEntries(Object.entries(invocation.env ?? {}).filter(([key, value]) => GATE_ENV.test(key) && typeof value === "string").sort(([a], [b]) => a < b ? -1 : 1));
  const parts = { version: VERSION, repo: common, tree, base, commit, command, selection, env, platform: `${platform()}-${arch()}`, dirty: !!invocation.dirty };
  return { hash: sha({ ...parts, image }), looseHash: sha(parts), parts: { ...parts, image }, missing, eligible: missing.length === 0, common };
}

const isAliveDefault = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error?.code === "EPERM"; } };
const sleep = (ms, signal) => new Promise(done => { const timer = setTimeout(done, ms); signal?.addEventListener("abort", () => { clearTimeout(timer); done(); }, { once: true }); });
const readJson = path => { try { return JSON.parse(readFileSync(path, "utf8")); } catch { return undefined; } };
const generations = dir => readdirSync(dir).map(name => /^gen-(\d+)$/.exec(name)?.[1]).filter(Boolean).map(Number).sort((a, b) => a - b);

/** Publish a whole file at `path` or leave an existing one alone (temp file + link(2)); never replaces. */
function publish(path, value) {
  const temp = `${path}.${process.pid}.${randomUUID()}`;
  writeFileSync(temp, JSON.stringify(value), { mode: 0o600 });
  try { linkSync(temp, path); return true; } catch (error) { if (error?.code === "EEXIST") return false; throw error; } finally { rmSync(temp, { force: true }); }
}

/**
 * Run `launch` once for every equivalent concurrent caller. The first caller to rename a complete generation directory
 * into place owns it and runs `launch({signal})` (resolving `{code, signal}`); the others follow that generation and
 * receive its receipt. A receipt is `passed` only for exit code 0. A killed, stalled, cancelled or lost owner leaves no
 * passing receipt: followers move to a NEW generation, and nothing is ever unlinked from an old one. A follower that is
 * cancelled stops waiting and never touches the producer. Returns the receipt plus `role`.
 */
export async function coordinateVerification(identity, launch, options = {}) {
  const now = options.now ?? Date.now, isAlive = options.isAlive ?? isAliveDefault, log = options.log ?? (() => {});
  const heartbeatMs = options.heartbeatMs ?? 2000, staleMs = options.staleMs ?? 15000, pollMs = options.pollMs ?? 250, graceMs = options.graceMs ?? 5000;
  const maxAttempts = options.maxAttempts ?? 4, signal = options.signal;
  const independent = async role => {
    const startedAt = now();
    const done = await launch({ signal }).catch(() => ({ code: undefined, signal: "launch" }));
    return receiptOf({ generation: 0, token: "", startedAt, done, status: statusOf(done, signal), role, provenance: "independent" });
  };
  const statusOf = (done, abort) => abort?.aborted ? "cancelled" : done.code === 0 && !done.signal ? "passed" : typeof done.code === "number" && !done.signal ? "failed" : "incomplete";
  const receiptOf = ({ generation, token, startedAt, done, status, role, provenance }) => ({ version: VERSION, identity: identity.hash, generation, token, status, exitCode: done.code ?? null, signal: done.signal ?? null, startedAt, finishedAt: now(), ownerPid: process.pid, host: hostname(), provenance, role });
  if (!identity.eligible) return independent("independent");

  const root = options.stateDir ?? join(identity.common, "ahub-verify");
  const dir = join(root, identity.hash);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (process.getuid && statSync(dir).uid !== process.getuid()) throw new Error("state not owned by this user");
  } catch (error) { log(`remote-check: coordination unavailable (${error.message}); running independently`); return independent("independent"); }

  const stale = gen => {
    const owner = readJson(join(gen, "owner.json")), beat = (() => { try { return statSync(join(gen, "heartbeat")).mtimeMs; } catch { return 0; } })();
    if (!owner) return true;
    return now() - beat > staleMs || (owner.host === hostname() && !isAlive(owner.pid));
  };
  const validReceipt = (gen, number) => {
    const owner = readJson(join(gen, "owner.json")), receipt = readJson(join(gen, "receipt.json"));
    if (!receipt) return undefined;
    return owner && receipt.identity === identity.hash && receipt.generation === number && receipt.token === owner.token ? receipt : null;
  };
  const claim = number => {
    const scratch = mkdtempSync(join(dir, ".claim-"));
    const owner = { pid: process.pid, host: hostname(), token: randomUUID(), generation: number, startedAt: now() };
    writeFileSync(join(scratch, "owner.json"), JSON.stringify(owner), { mode: 0o600 });
    writeFileSync(join(scratch, "heartbeat"), "", { mode: 0o600 });
    try { renameSync(scratch, join(dir, `gen-${number}`)); return owner; } catch (error) { rmSync(scratch, { recursive: true, force: true }); if (["EEXIST", "ENOTEMPTY"].includes(error?.code)) return undefined; throw error; }
  };
  const produce = async (number, owner) => {
    const gen = join(dir, `gen-${number}`), beat = setInterval(() => { try { const at = new Date(now()); utimesSync(join(gen, "heartbeat"), at, at); } catch { /* the directory is gone; the next read sees a stale owner */ } }, heartbeatMs);
    beat.unref?.();
    log(`remote-check: producing generation ${number} for ${identity.hash.slice(0, 12)}`);
    try {
      const done = await launch({ signal }).catch(() => ({ code: undefined, signal: "launch" }));
      const receipt = receiptOf({ generation: number, token: owner.token, startedAt: owner.startedAt, done, status: statusOf(done, signal), role: "producer", provenance: "produced" });
      publish(join(gen, "receipt.json"), receipt);
      return receipt;
    } finally { clearInterval(beat); }
  };
  const follow = async (number) => {
    const gen = join(dir, `gen-${number}`);
    log(`remote-check: an equivalent verification is running (generation ${number}); waiting for its result`);
    for (;;) {
      if (signal?.aborted) return { ...receiptOf({ generation: number, token: "", startedAt: now(), done: {}, status: "cancelled", role: "follower", provenance: "followed" }) };
      const receipt = validReceipt(gen, number);
      if (receipt && ["passed", "failed"].includes(receipt.status)) return { ...receipt, role: "follower", provenance: "followed" };
      if (receipt !== undefined || stale(gen)) return undefined;
      await sleep(pollMs, signal);
    }
  };

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const last = generations(dir).at(-1);
    const gen = last === undefined ? undefined : join(dir, `gen-${last}`);
    const receipt = gen ? validReceipt(gen, last) : undefined;
    const deliverable = receipt && ["passed", "failed"].includes(receipt.status) && now() - receipt.finishedAt <= graceMs;
    const open = gen && receipt === undefined && !stale(gen);
    if (open || deliverable) { const result = await follow(last); if (result) return result; continue; }
    const owner = claim((last ?? 0) + 1);
    if (owner) return produce(owner.generation, owner);
  }
  log("remote-check: coordination did not settle; running independently");
  return independent("independent");
}

/** The dev image's content id on the verification host, observed through the host's own runtime (the tag alone is mutable). */
export function readRemoteImage() {
  const status = JSON.parse(execFileSync("dot", ["remote", "status", "--json"], { encoding: "utf8", timeout: 30000, stdio: ["ignore", "pipe", "ignore"] }));
  if (!/^[\w.-]+$/.test(status.runtime ?? "") || !/^[\w.:/-]+$/.test(status.image ?? "") || !/^[\w.-]+$/.test(status.ssh ?? "")) throw new Error("unexpected status");
  const id = execFileSync("ssh", ["-o", "BatchMode=yes", status.ssh, status.runtime, "image", "inspect", "--format", "{{.Id}}", status.image], { encoding: "utf8", timeout: 30000, stdio: ["ignore", "pipe", "ignore"] }).trim();
  return id;
}

/** Run `dot remote verify` for `invocation` under coordination. `deps.launch` replaces the real runner (tests). */
export async function runRemoteVerification(invocation = {}, options = {}) {
  const cwd = invocation.cwd ?? process.cwd();
  const command = invocation.command?.length ? invocation.command : DEFAULT_COMMAND;
  const launch = options.launch ?? (({ signal } = {}) => new Promise(done => {
    const args = ["remote", "verify", cwd, ...(invocation.dirty ? ["--dirty"] : []), ...(invocation.wait ? ["--wait", invocation.wait] : []), "--", ...command];
    const child = spawn("dot", args, { cwd, stdio: "inherit" });
    signal?.addEventListener("abort", () => child.kill("SIGTERM"), { once: true });
    child.on("error", () => done({ code: undefined, signal: "spawn" }));
    child.on("exit", (code, sig) => done({ code, signal: sig }));
  }));
  const deps = { readImage: readRemoteImage, ...options.deps };
  const identity = await readVerificationIdentity(cwd, { ...invocation, command, env: invocation.env ?? process.env }, deps);
  if (!identity) return coordinateVerification({ eligible: false, hash: "none", common: cwd }, launch, options);
  if (!identity.eligible) options.log?.(`remote-check: running independently, unknown input: ${identity.missing.join(", ")}`);
  // The image is observed, not bound to the launched container: a rebuild while the job ran makes its result unverified.
  const checked = async args => {
    const done = await launch(args);
    if (identity.eligible && identity.parts.image) {
      let after; try { after = deps.readImage(cwd); } catch { /* unknown after the run */ }
      if (after !== identity.parts.image) return { code: undefined, signal: "image-changed" };
    }
    return done;
  };
  return coordinateVerification(identity, checked, options);
}

const exitCodeOf = receipt => receipt.status === "passed" ? 0 : receipt.status === "failed" ? (receipt.exitCode || 1) : 75;   // 75: unverified

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2), split = argv.indexOf("--"), flags = split < 0 ? argv : argv.slice(0, split);
  const invocation = { dirty: flags.includes("--dirty"), historySensitive: flags.includes("--history-sensitive"), wait: flags.includes("--wait") ? flags[flags.indexOf("--wait") + 1] : undefined, command: split < 0 ? undefined : argv.slice(split + 1) };
  const abort = new AbortController();
  for (const name of ["SIGINT", "SIGTERM"]) process.once(name, () => abort.abort());
  const receipt = await runRemoteVerification(invocation, { signal: abort.signal, log: line => console.error(line) });
  console.error(`remote-check: ${receipt.role} ${receipt.status} (generation ${receipt.generation}, ${receipt.provenance}, owner pid ${receipt.ownerPid}@${receipt.host}, ${new Date(receipt.startedAt).toISOString()} to ${new Date(receipt.finishedAt).toISOString()})`);
  process.exit(exitCodeOf(receipt));
}
