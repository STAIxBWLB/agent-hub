import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { VERSION } from "../version.ts";
import { AGENT_MEM_VERSION } from "./memory-profile.ts";

/**
 * #2483: bump with any change to what a memory sync screen decides (`createMemorySyncPolicy`, `withoutPii`, the daemon's
 * `memorySyncHostScreen` or the CLI's host screen). `test/memory-sync-identity-2483.test.ts` pins the sources it covers.
 */
// used-by: test/memory-sync-identity-2483.test.ts
export const SYNC_SCREEN_REVISION = 7;

/** The bound agent-mem itself puts on a config file; a larger file is an input this identity cannot cover. */
const CONFIG_BYTES = 64 * 1024;
const unreadable = () => new Error("memory sync policy input unreadable");
const sha = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");

/** The digest of one config file's bytes, or "absent". Always read from the file: a stat tuple can miss a same-size rewrite inside one clock tick. */
function fileDigest(path: string): string {
  let stat;
  try { stat = lstatSync(path, { bigint: true, throwIfNoEntry: false }); } catch { throw unreadable(); }
  if (!stat) return "absent";
  if (!stat.isFile() || stat.size > BigInt(CONFIG_BYTES)) throw unreadable();
  try { return sha(readFileSync(path)); } catch { throw unreadable(); }
}

/** Whether `<dir>/.git` exists: agent-mem 0.67.0 reads the repository config only at the nearest ancestor that holds a `.git` entry, by lstat. */
function gitMark(dir: string): string {
  try { return lstatSync(join(dir, ".git"), { throwIfNoEntry: false }) ? "git" : "no git"; } catch { throw unreadable(); }
}

/**
 * Machine and repository agent-mem policy. The machine file is `<home>/amem.config.json`; a repository narrows through
 * `<root>/.amem/config`, where the root is the nearest ancestor with a `.git` entry (none without one). agent-mem keeps that rule
 * private, so every ancestor of `cwd` is covered with both its config bytes and its `.git` presence: adding or removing a `.git`
 * entry alone moves which file governs, and so the identity. A file that is not the one agent-mem reads only costs a cache miss.
 */
function configDigest(home: string, cwd: string): string {
  const entries = [fileDigest(join(home, "amem.config.json"))];
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    entries.push(`${gitMark(dir)}:${fileDigest(join(dir, ".amem", "config"))}`);
    if (dirname(dir) === dir) break;
  }
  return sha(JSON.stringify(entries));
}

// used-by: test/memory-sync-identity-2483.test.ts
export interface SyncScreenIdentityInput {
  /** The daemon and the CLI have separate screen implementations over one home, so they never share a result. */
  tag: "daemon" | "cli";
  home: string;
  cwd: string;
  project: string;
  /** The host policy version: profile, generation, deny paths, PII paths and patterns. */
  host: () => string;
  /** Content digest of the task paths the screen reads. */
  board: () => string;
}

/**
 * The cross-run identity of a memory sync screen: a digest of every input its verdict reads, so it repeats only for equal inputs,
 * across restarts, rollbacks and restores. It throws when an input cannot be read; it never returns a partial value.
 */
export function syncScreenIdentity(input: SyncScreenIdentityInput): string {
  return sha(JSON.stringify(["agent-hub.memory-sync-screen/v1", SYNC_SCREEN_REVISION, VERSION, AGENT_MEM_VERSION, input.tag, input.project, input.cwd,
    input.host(), configDigest(input.home, input.cwd), input.board()]));
}

/**
 * Read the identity once, before the policy is built, and return a reader that refuses when any input has moved since. `undefined`
 * when the identity cannot be read now: the caller then passes the plain screen. A refusal names no value or path.
 */
export function pinSyncIdentity(read: () => string, moved?: () => void): (() => string) | undefined {
  let pinned: string;
  try { pinned = read(); } catch { return undefined; }
  return () => {
    let now: string;
    // A read that fails later is a move too: the refusal must not leave the pass blocked once the input is repaired.
    try { now = read(); } catch { moved?.(); throw unreadable(); }
    if (now !== pinned) { moved?.(); throw new Error("memory sync policy inputs changed"); }
    return now;
  };
}
