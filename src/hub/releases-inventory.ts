import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, renameSync, rmSync, type Stats } from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { currentRuntimeRoot } from "../cli/self-command.ts";
import { inspectExecutableRuntime } from "../cli/recovery-executable.ts";
import { realPath } from "./project.ts";
import type { Registry } from "./registry.ts";
import { isExecutableCapture, observeRuntimeReferences, openRuntimeRegistry, runtimeCaptureName, underRuntimeReferences, type RuntimeReferences } from "./runtime-capture-prune.ts";

/** #1781: what lives under `$AGENTHUB_HOME/releases`, who refers to it, and the explicit removal of what nothing refers to. */
export const RELEASE_KINDS = ["capture", "coordinator-source", "registry-install"] as const;
export type ReleaseKind = typeof RELEASE_KINDS[number] | "unknown";
export interface ReleaseEntry {
  path: string; name: string; kind: ReleaseKind; version: string | null; digest: string | null; bytes: number;
  /** Newest mtime anywhere in the entry's tree, so a file written inside a parent keeps it young. */
  modified: number;
  /** Scan-time identity and direct children, compared again under the lock. */
  identity: { dev: number; ino: number; mtimeMs: number }; children: string[];
  /** Who refers to it (`project <root>`, `recovery operation <id>`, `live manager`, `running process`, `this CLI`). Empty when nothing does. */
  referencedBy: string[];
  /** Why it stays; absent when it is removable. */
  kept?: string;
}
export interface ReleaseInventory {
  home: string; entries: ReleaseEntry[]; complete: boolean; cause?: string; next?: string;
  /** #2245: the preview of an agent shell reads no process table, so an entry a running process holds may look removable; the caller discloses this. */
  processTableSkipped?: boolean;
}
interface InventoryDeps { processTable?: () => string; now?: () => number; executingRoot?: string; /** #2245: read no process table at all (`--orphans` and `releases prune` previews); `complete` stays true and `processTableSkipped` says so */ skipProcessTable?: boolean; /** test seam: runs after the scan and before each entry's locked recheck */ beforeRecheck?: (entry: ReleaseEntry) => void }
interface PruneOptions { kinds?: readonly ReleaseKind[]; /** Default: one hour. `0` removes entries of any age. */ olderThanDays?: number; apply: boolean }
/** An entry written by an upgrade or a stage before its receipt or runtime.json exists has no referrer yet; keep anything this young unless --older-than says otherwise. */
const DEFAULT_MIN_AGE_MS = 60 * 60 * 1000;
export interface PruneResult extends ReleaseInventory { candidates: string[]; removed: string[]; quarantined: string[]; skipped: { path: string; why: string }[]; applied: boolean }

const VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/;
const SOURCE = /^source-([a-f0-9]{64})$/;
const MAX_WALK = 200_000;
const RECOVERY_NEXT = "run ahub doctor, fix what it names (ahub recovery status shows an open operation), then run the command again";

const contains = (parent: string, child: string) => { const inside = relative(parent, child); return inside === "" || inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside); };
function optional(path: string): Stats | undefined {
  try { return lstatSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
}
function measure(path: string): { bytes: number; newest: number } {
  let bytes = 0, seen = 0;
  const root = lstatSync(path); bytes += root.size;
  let newest = root.mtimeMs;
  const walk = (directory: string) => {
    for (const name of readdirSync(directory)) {
      if (++seen > MAX_WALK) throw new Error("release entry is too large to measure");
      const info = lstatSync(join(directory, name));
      bytes += info.size; newest = Math.max(newest, info.mtimeMs);
      if (info.isDirectory() && !info.isSymbolicLink()) walk(join(directory, name));
    }
  };
  if (root.isDirectory() && !root.isSymbolicLink()) walk(path);
  return { bytes, newest };
}
/** One `ps` read. A failed or empty read is an error: an unknown process table never means "no process". */
function readProcessTable(): string {
  const result = Bun.spawnSync(["ps", "-axo", "command="], { stdout: "pipe", stderr: "pipe" });
  const text = result.stdout.toString();
  if (result.exitCode !== 0 || !text.trim()) throw new Error("the process table could not be read");
  return text;
}

interface Raw { path: string; name: string; kind: ReleaseKind; version: string | null; digest: string | null; info: Stats; note?: string }
function scan(home: string): Raw[] {
  const releases = join(home, "releases"), info = optional(releases);
  if (!info) return [];
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("the releases directory is a symlink or not a directory");
  const rows: Raw[] = [];
  const add = (path: string, name: string, kind: ReleaseKind, version: string | null, digest: string | null, note?: string) =>
    rows.push({ path, name, kind, version, digest, info: lstatSync(path), ...(note ? { note } : {}) });
  for (const name of readdirSync(releases).sort()) {
    const path = join(releases, name), info = lstatSync(path);
    if (info.isSymbolicLink() || !info.isDirectory()) { add(path, name, "unknown", null, null, info.isSymbolicLink() ? "a symlink is never followed" : "not a directory"); continue; }
    const source = SOURCE.exec(name);
    if (source) { add(path, name, "coordinator-source", null, source[1]!); continue; }
    if (!VERSION.test(name)) { add(path, name, "unknown", null, null, "unrecognized layout"); continue; }
    const children = readdirSync(path).sort();
    const installed = children.includes("verified.json") || children.includes("node_modules");
    const held: string[] = [];
    for (const child of children) {
      const childPath = join(path, child), childInfo = lstatSync(childPath), match = runtimeCaptureName(child);
      if (match) {
        const valid = match.kind === "executable" ? isExecutableCapture(childInfo) : childInfo.isDirectory();
        if (!valid) add(childPath, `${name}/${child}`, "unknown", name, null, childInfo.isSymbolicLink() ? "a symlink is never followed" : "unrecognized capture layout");
        else { add(childPath, `${name}/${child}`, "capture", name, match.digest); held.push(child); }
      } else if (child === "registry") {
        if (childInfo.isSymbolicLink() || !childInfo.isDirectory()) add(childPath, `${name}/${child}`, "unknown", name, null, "a symlink is never followed");
        else add(childPath, `${name}/${child}`, "registry-install", name, null);
      } else if (!installed || !["verified.json", "node_modules", "package.json", "bun.lock", "bun.lockb"].includes(child)) {
        add(childPath, `${name}/${child}`, "unknown", name, null, "unrecognized layout");
      }
    }
    if (installed) add(path, name, "registry-install", name, null, held.length ? "holds captures; remove those first" : undefined);
  }
  return rows;
}

function holders(row: Raw, references: RuntimeReferences | undefined, table: string | undefined, executing: string): string[] {
  const who: string[] = [];
  if (references) {
    for (const [root, names] of references.referrers) if (contains(row.path, root) || contains(root, row.path)) for (const name of names) who.push(name);
    if (references.managerRoot && (contains(row.path, references.managerRoot) || contains(references.managerRoot, row.path))) who.push("live manager");
  }
  if (contains(row.path, executing)) who.push("this CLI");
  if (table !== undefined && table.includes(row.path)) who.push("running process");
  return [...new Set(who)].sort();
}

/** Classification and references only; nothing is changed. A reference check that cannot complete keeps every entry and says why. */
export function listReleases(homeInput: string, deps: InventoryDeps = {}): ReleaseInventory {
  let home = homeInput;
  try { home = realPath(homeInput); } catch { /* the registry open below names the cause */ }
  let rows: Raw[];
  try { rows = scan(home); }
  catch (error) { return { home, entries: [], complete: false, cause: `the releases directory could not be read completely: ${(error as Error).message}`, next: "inspect the directory with ls -la, then run the command again" }; }
  let references: RuntimeReferences | undefined, table: string | undefined, cause: string | undefined, next: string | undefined;
  let registry: Registry | undefined;
  try {
    if (rows.length) {
      const opened = openRuntimeRegistry(home); registry = opened.registry;
      references = observeRuntimeReferences(opened.home, registry);
    }
  } catch (error) { cause = `references could not be read completely: ${(error as Error).message}`; next = RECOVERY_NEXT; }
  finally { registry?.close(); }
  // A skipped table is not a failed read: `complete` stays true, `holders` omits "running process", and the flag below discloses the gap.
  if (!cause && rows.length && !deps.skipProcessTable) {
    try { table = (deps.processTable ?? readProcessTable)(); }
    catch (error) { cause = `references could not be read completely: ${(error as Error).message}`; next = "check that ps works for this user, then run the command again"; }
  }
  const executing = deps.executingRoot ?? currentRuntimeRoot(resolve(import.meta.dir, "../.."));
  const entries = rows.map((row): ReleaseEntry => {
    const referencedBy = holders(row, references, table, executing);
    let bytes = 0, newest = row.info.mtimeMs, kept: string | undefined = row.note, children: string[] = [];
    try { const measured = measure(row.path); bytes = measured.bytes; newest = measured.newest; } catch (error) { kept ??= `size unreadable: ${(error as Error).message}`; }
    if (row.info.isDirectory()) try { children = readdirSync(row.path).sort(); } catch (error) { kept ??= `entries unreadable: ${(error as Error).message}`; }
    if (row.kind === "unknown") kept ??= "unknown layout";
    else if (cause) kept ??= cause;
    else if (referencedBy.length) kept ??= `referenced by ${referencedBy.join(", ")}`;
    return { path: row.path, name: row.name, kind: row.kind, version: row.version, digest: row.digest, bytes, modified: newest,
      identity: { dev: row.info.dev, ino: row.info.ino, mtimeMs: row.info.mtimeMs }, children, referencedBy, ...(kept ? { kept } : {}) };
  });
  // AC5: an entry that holds an unknown or kept entry (a legacy install with a quarantine, a symlinked source, a referenced capture) stays whole.
  for (const entry of entries) {
    if (entry.kept) continue;
    const inside = entries.find(other => other !== entry && other.path.startsWith(entry.path + sep) && (other.kind === "unknown" || other.kept));
    if (inside) entry.kept = `holds ${inside.kind === "unknown" ? "an unknown entry" : "a kept entry"}: ${relative(entry.path, inside.path)}`;
  }
  return { home, entries, complete: !cause, ...(cause ? { cause } : {}), ...(next ? { next } : {}),
    ...(deps.skipProcessTable && rows.length && !cause ? { processTableSkipped: true } : {}) };
}

/** Entries the rule allows removing, after the kind and age filters. `unknown` never qualifies. */
function pruneCandidates(inventory: ReleaseInventory, options: Pick<PruneOptions, "kinds" | "olderThanDays">, now: number): ReleaseEntry[] {
  const floor = options.olderThanDays === undefined ? DEFAULT_MIN_AGE_MS : options.olderThanDays * 86_400_000;
  return inventory.entries.filter(entry => entry.kind !== "unknown" && !entry.kept && (!options.kinds?.length || options.kinds.includes(entry.kind))
    && entry.modified <= now - floor);
}

/**
 * Preview by default. With `apply`, each entry is rechecked immediately before it moves: fresh references and process table, then, under the
 * registry writer lock the background worker uses, the observed references are re-proved unchanged and the entry's identity is confirmed.
 * Only the atomic rename is locked; recursive removal runs on the reserved quarantine name outside it. Never touches a path that is not a
 * direct, non-symlink child under the home's releases directory.
 */
export function pruneReleases(homeInput: string, options: PruneOptions, deps: InventoryDeps = {}): PruneResult {
  const now = (deps.now ?? Date.now)();
  const inventory = listReleases(homeInput, deps);
  const candidates = pruneCandidates(inventory, options, now);
  const result: PruneResult = { ...inventory, candidates: candidates.map(entry => entry.path), removed: [], skipped: [], quarantined: [], applied: options.apply };
  if (!options.apply || !candidates.length) return result;
  const releases = join(inventory.home, "releases");
  let registry: Registry | undefined;
  try {
    registry = openRuntimeRegistry(inventory.home).registry;
    for (const entry of candidates) {
      const skip = (why: string) => { result.skipped.push({ path: entry.path, why }); };
      try {
        const fresh = observeRuntimeReferences(inventory.home, registry);
        // #2245: applying is Console authority, which never carries `skipProcessTable`, so the removal proof always reads the table the preview skipped.
        const table = (deps.processTable ?? readProcessTable)();
        const row: Raw = { path: entry.path, name: entry.name, kind: entry.kind, version: entry.version, digest: entry.digest, info: lstatSync(entry.path) };
        const now = holders(row, fresh, table, deps.executingRoot ?? currentRuntimeRoot(resolve(import.meta.dir, "../..")));
        if (now.length) { skip(`now referenced by ${now.join(", ")}`); continue; }
        const executable = entry.kind === "capture" && runtimeCaptureName(basename(entry.path))?.kind === "executable";
        if (executable && (!isExecutableCapture(row.info) || inspectExecutableRuntime(entry.path).digest !== entry.digest)) {
          skip("the executable capture failed identity or digest verification"); continue;
        }
        deps.beforeRecheck?.(entry);
        const staged = underRuntimeReferences(registry, fresh, () => {
          const info = lstatSync(entry.path);
          const sameContents = executable
            ? isExecutableCapture(info) && info.mode === row.info.mode && info.size === row.info.size && info.ctimeMs === row.info.ctimeMs
            : info.isDirectory() && JSON.stringify(readdirSync(entry.path).sort()) === JSON.stringify(entry.children);
          if (info.isSymbolicLink() || !sameContents || info.dev !== entry.identity.dev || info.ino !== entry.identity.ino || info.mtimeMs !== entry.identity.mtimeMs)
            throw new Error("the entry changed since it was listed; list again");
          if (info.mtimeMs > Date.now() - (options.olderThanDays === undefined ? DEFAULT_MIN_AGE_MS : options.olderThanDays * 86_400_000)) throw new Error("the entry is newer than the age floor");
          if (realPath(entry.path) !== entry.path || !contains(releases, entry.path) || entry.path === releases) throw new Error("the entry does not resolve under the releases directory");
          const parent = resolve(entry.path, ".."), container = join(parent, `.runtime-prune-${randomUUID()}`);
          mkdirSync(container, { mode: 0o700 });
          renameSync(entry.path, join(container, "entry"));
          return container;
        });
        result.removed.push(entry.path);
        try { rmSync(staged, { recursive: true }); }
        catch (error) { result.quarantined.push(staged); skip(`removed from releases but the quarantine ${staged} could not be deleted (${(error as Error).message}); delete it by hand, ahub doctor names it`); }
      } catch (error) { skip((error as Error).message); }
    }
  } catch (error) { for (const entry of candidates) if (!result.removed.includes(entry.path) && !result.skipped.some(item => item.path === entry.path)) result.skipped.push({ path: entry.path, why: (error as Error).message }); }
  finally { registry?.close(); }
  return result;
}
