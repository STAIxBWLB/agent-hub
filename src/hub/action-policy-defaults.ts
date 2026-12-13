import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync, type Stats } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { canonicalPath } from "./project.ts";
import { insideRoot } from "./path-policy.ts";

const FILE = "action-policy-default.json";
const MAX_BYTES = 4096;
export const ACTION_POLICY_HOME_SCOPE_REFUSAL = "the hub home must be outside the project folder; run ahub setup from another folder; nothing was written";
export const ACTION_POLICY_HOME_SCOPE_NOTICE = "the hub home is inside the project folder; no machine preference was read";

export interface MachineActionPolicyDefault {
  enabled: boolean;
  source: "machine" | "unset" | "untrusted";
  fingerprint: string;
  notice?: string;
}

interface Snapshot { stat?: Stats; text?: string; fingerprint: string }
interface Document { enabled: boolean | null }

const refusal = () => new Error("machine action-policy default is unsafe or changed; nothing was written");
const same = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
const safeFile = (stat: Stats) => stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid?.() && (stat.mode & 0o777) === 0o600 && stat.size <= MAX_BYTES;

function location(home: string, roots: readonly string[], create: boolean): Stats | undefined {
  if (!isAbsolute(home)) throw refusal();
  if (roots.some(root => insideRoot(relative(canonicalPath(root), canonicalPath(home))))) throw new Error(ACTION_POLICY_HOME_SCOPE_REFUSAL);
  let parent = lstatSync(home, { throwIfNoEntry: false });
  if (!parent && create) { mkdirSync(home, { recursive: true, mode: 0o700 }); parent = lstatSync(home); }
  if (parent && (!parent.isDirectory() || parent.isSymbolicLink() || parent.uid !== process.getuid?.() || (parent.mode & 0o022) !== 0)) throw refusal();
  return parent;
}

function capture(home: string, roots: readonly string[]): Snapshot {
  if (!location(home, roots, false)) return { fingerprint: "absent" };
  const file = join(home, FILE);
  let fd: number;
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return { fingerprint: "absent" }; throw refusal(); }
  try {
    const before = fstatSync(fd);
    if (!safeFile(before)) throw refusal();
    const text = readFileSync(fd, "utf8"), after = fstatSync(fd), named = lstatSync(file);
    if (Buffer.byteLength(text) > MAX_BYTES || !same(before, after) || !same(after, named)) throw refusal();
    return { stat: after, text, fingerprint: createHash("sha256").update(`${after.dev}:${after.ino}:${after.ctimeMs}:`).update(text).digest("hex") };
  } finally { closeSync(fd); }
}

function parse(text: string): Document {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { throw refusal(); }
  const document = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : undefined;
  if (!document || Object.keys(document).some(key => key !== "schema" && key !== "enabled") || document.schema !== 1
    || (document.enabled !== null && typeof document.enabled !== "boolean")) throw refusal();
  return { enabled: document.enabled as boolean | null };
}

/** Missing and explicitly unset preferences keep the shipped enabled=true behavior. */
export function readMachineActionPolicyDefault(home: string, roots: readonly string[] = []): MachineActionPolicyDefault {
  try {
    const held = capture(home, roots);
    if (held.text === undefined) return { enabled: true, source: "unset", fingerprint: held.fingerprint };
    const document = parse(held.text);
    if (document.enabled === null) return { enabled: true, source: "unset", fingerprint: held.fingerprint };
    return { enabled: document.enabled, source: "machine", fingerprint: held.fingerprint };
  } catch (error) {
    const notice = error instanceof Error && error.message === ACTION_POLICY_HOME_SCOPE_REFUSAL
      ? ACTION_POLICY_HOME_SCOPE_NOTICE
      : `${FILE} is unsafe or has an invalid schema; action prompts stay enabled.`;
    return { enabled: true, source: "untrusted", fingerprint: "untrusted", notice };
  }
}

/** Person-only caller. The new sidecar leaves defaults.json readable by older clients. */
export function writeMachineActionPolicyDefault(home: string, enabled: boolean | undefined, expectedFingerprint: string, roots: readonly string[] = []): void {
  const before = capture(home, roots);
  if (before.fingerprint !== expectedFingerprint) throw refusal();
  if (before.text !== undefined) parse(before.text);
  const parent = location(home, roots, true)!;
  const file = join(home, FILE), temporary = join(home, `.action-policy-default.${randomUUID()}.tmp`);
  try {
    const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { writeFileSync(fd, `${JSON.stringify({ schema: 1, enabled: enabled ?? null }, null, 2)}\n`); fsyncSync(fd); }
    finally { closeSync(fd); }
    const current = lstatSync(home);
    if (current.dev !== parent.dev || current.ino !== parent.ino || capture(home, roots).fingerprint !== expectedFingerprint) throw refusal();
    renameSync(temporary, file);
  } finally { try { unlinkSync(temporary); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; } }
}
