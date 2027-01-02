import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { isDenied } from "../local/deny.ts";
import { grantablePath } from "./permission-paths.ts";

/** Host state, never tool input. The tree contains the actual conflict markers and Git's chosen file/directory names. */
export interface PreparedMerge {
  first: string;
  second: string;
  tree: string;
  conflicts: string[];
  updating?: true;
  landing?: string;
}

export interface WorktreeMergeInput {
  task: number;
  peer: string;
  action: "prepare" | "undo";
  confirm?: string;
  current: () => boolean;
}

export type WorktreeMergeResult =
  | { ok: true; conflicts: string[]; discard?: string[]; confirm?: string }
  | { ok: false; reason: string };

type Run = { status: number | null; stdout: string };
type Git = (args: string[]) => Run;
interface Port {
  path: string;
  head: string;
  merge?: PreparedMerge;
  git: Git;
  add: () => Promise<Run>;
  fetch: () => Promise<string | undefined>;
  current: () => boolean;
  save: (prepared?: PreparedMerge) => void;
  deny: string[];
  protect: boolean;
  limit: number;
}

const oid = /^[0-9a-f]{40}$/;
const pathName = (s: string) => !!s && !s.includes("\0") && !s.split("/").some(part => !part || part === "." || part === "..");
export function validMerge(m: PreparedMerge, head: string | undefined, limit: number): boolean {
  return !!m && m.first === head && [m.first, m.second, m.tree].every(s => typeof s === "string" && oid.test(s))
    && (m.updating === undefined || m.updating === true)
    && (m.landing === undefined || typeof m.landing === "string" && oid.test(m.landing))
    && Array.isArray(m.conflicts) && m.conflicts.length <= limit && m.conflicts.every(s => typeof s === "string" && pathName(s));
}

const fail = (reason: string): WorktreeMergeResult => ({ ok: false, reason });
const names = (files: string[]) => files.slice(0, 12).map(s => JSON.stringify(s).slice(0, 200)).join(", ");
const value = (run: Run) => run.status === 0 ? run.stdout.trim() : "";
function treeOf(git: Git, ref: string): string {
  const tree = value(git(["rev-parse", "--verify", ref + "^{tree}"]));
  return oid.test(tree) ? tree : "";
}

function changes(git: Git, before: string, after: string) {
  const run = git(["diff-tree", "-r", "--raw", "-z", "--no-renames", "--no-ext-diff", "--no-textconv", before, after]);
  if (run.status !== 0) return;
  const fields = run.stdout.split("\0");
  if (fields.pop() !== "" || fields.length % 2) return;
  const paths = new Map<string, string>();
  for (let i = 0; i < fields.length; i += 2) {
    const match = /^:([0-7]{6}) ([0-7]{6}) /.exec(fields[i]!), name = fields[i+1]!;
    if (!match || !pathName(name) || match[1] === "160000" || match[2] === "160000") return;
    paths.set(name, match[2]!);
  }
  return paths;
}

/** Called just before read-tree -u. Do not let even an ignored parent redirect a write.
 * Git does the actual transitions (including replacing a file with a directory) from a private index. */
function checkoutRefusal(port: Port, changed: Map<string, string>, conflicts: string[]): string | undefined {
  const paths = new Set([...changed.keys(), ...conflicts]);
  if (paths.size > port.limit) return "the merge exceeds the " + port.limit + " path limit. Split the change";
  for (const name of paths) {
    let at = port.path;
    for (const part of name.split("/")) {
      at = join(at, part);
      try {
        const st = lstatSync(at);
        if (st.isSymbolicLink() || st.isFile() && st.nlink > 1) return "merge path is linked. Inspect " + names([name]);
        if (!st.isDirectory()) break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") break;
        return "merge path could not be checked. Inspect the worktree";
      }
    }
    if (isDenied(name, port.deny) || !grantablePath(port.path, join(port.path, name), name, port.protect))
      return "protected merge path. Ask the person to review the change";
  }
}

/** The only merge. With -z, Git writes the tree id and a NUL-terminated list of unmerged names.
 * Status 1 means conflicts. No diagnostics, stages, labels or patch text are parsed as paths. */
function prepare(git: Git, first: string, second: string): PreparedMerge | undefined {
  const run = git(["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", first, second]);
  if (run.status !== 0 && run.status !== 1) return;
  const fields = run.stdout.split("\0"), tree = fields.shift();
  if (!tree || !oid.test(tree) || fields.pop() !== "") return;
  const conflicts = fields.filter(Boolean);
  if ((run.status === 1) !== (conflicts.length > 0) || !conflicts.every(pathName)) return;
  return { first, second, tree, conflicts };
}

export async function manageMerge(input: WorktreeMergeInput, port: Port): Promise<WorktreeMergeResult> {
  const { git, head, merge } = port;
  const undo = input.action === "undo";
  if (merge?.landing && !undo) return fail("the merge commit is pending. Retry hub_task_done");
  if (undo && !merge) return fail("no prepared merge to undo. Read hub_task_show");
  if (!undo && merge?.updating) return fail("the previous checkout was interrupted. Inspect the worktree and preview undo with hub_task_merge");
  if (!undo && merge) return { ok: true, conflicts: merge.conflicts };
  const base = treeOf(git, head);
  if (!base || git(["read-tree", merge?.tree ?? base]).status !== 0)
    return fail("cannot read the managed merge base. Inspect the worktree");
  if ((await port.add()).status !== 0) return fail("cannot stage a private snapshot. Inspect the worktree");
  const snapshot = value(git(["write-tree"]));
  if (!oid.test(snapshot) || !port.current()) return fail("task or worktree changed. Read hub_task_show");
  let target: string, prepared: PreparedMerge;
  if (merge) {
    const edited = changes(git, merge.tree, snapshot);
    if (!edited) return fail("cannot inspect resolution edits. Check the worktree");
    const automatic = changes(git, base, merge.tree), dirty = changes(git, snapshot, base);
    if (!automatic || !dirty) return fail("cannot identify the original merge paths. Inspect the worktree");
    const affected = new Set([...automatic.keys(), ...merge.conflicts]);
    const outside = [...edited.keys()].filter(name => automatic.has(name) && !merge.conflicts.includes(name)
      && (!merge.updating || dirty.has(name)));
    if (outside.length) return fail("save independent edits to merged paths before undoing: " + names(outside));
    // Rebuild only the affected part of a private snapshot. Never reset or clean the peer's checkout.
    const restore = [...dirty.keys()].filter(name => affected.has(name));
    if (restore.length && git(["--literal-pathspecs", "restore", "--staged", "--source=" + base, "--", ...restore]).status !== 0)
      return fail("cannot isolate the prepared paths. Save unrelated work before retrying undo");
    target = value(git(["write-tree"]));
    const reverted = oid.test(target) && changes(git, target, base);
    if (!reverted || [...reverted.keys()].some(name => affected.has(name)) || git(["read-tree", snapshot]).status !== 0)
      return fail("the recorded paths cannot be restored. Inspect the worktree before retrying undo");
    const removed = changes(git, snapshot, target);
    if (!removed || [...removed.keys()].some(name => !affected.has(name))) return fail("move unrelated files aside before undoing");
    prepared = merge;
  } else {
    if (snapshot !== base) return fail("uncommitted work. Save it or file it with hub_task_done first");
    const second = await port.fetch();
    if (!second || !oid.test(second)) return fail("cannot verify origin and the published head. Check origin and retry any pending push with hub_task_done");
    if (!port.current()) return fail("task or worktree changed during fetch. Read hub_task_show");
    if (git(["merge-base", "--is-ancestor", second, head]).status !== 1)
      return fail("the default branch is already included or ancestry is unavailable. Check the PR");
    const result = prepare(git, head, second);
    if (!result) return fail("Git could not prepare this merge. Check Git merge-tree support, repository and UTF-8 names");
    prepared = result;
    target = result.tree;
  }
  const changed = changes(git, snapshot, target);
  if (!changed) return fail("cannot inspect the merge paths. Check for submodules and invalid UTF-8 names");
  const refusal = checkoutRefusal(port, changed, prepared.conflicts);
  if (refusal) return fail(refusal);
  if (undo) {
    const discard = [...changed.keys()];
    const confirm = createHash("sha256").update(JSON.stringify([input.task, input.peer, prepared, snapshot])).digest("hex");
    if (!input.confirm) return { ok: true, conflicts: prepared.conflicts, discard, confirm };
    if (input.confirm !== confirm) return fail("the worktree or preparation changed. Preview undo again");
  }
  // Recheck all tracked and untracked edits after the network wait. A two-tree checkout also
  // refuses changes to affected files since staging. Never reset, clean or force a checkout.
  if (!port.current() || (await port.add()).status !== 0 || value(git(["write-tree"])) !== snapshot || !port.current())
    return fail("task or worktree changed. Inspect edits and retry");
  const finalCheck = checkoutRefusal(port, changed, prepared.conflicts);
  if (finalCheck) return fail(finalCheck);
  port.save({ ...prepared, updating: true });
  if (git(["read-tree", "--no-sparse-checkout", "-m", "-u", snapshot, target]).status !== 0)
    return fail("merge checkout did not complete. Inspect the worktree and preview undo with hub_task_merge");
  port.save(undo ? undefined : prepared);
  return { ok: true, conflicts: undo ? [] : prepared.conflicts };
}

/** Compare actual staged blobs, including marker widths selected by attributes. Never replay a merge. */
export function resolutionRefusal(git: Git, merge: PreparedMerge, tree: string): string | undefined {
  const edited = changes(git, merge.tree, tree);
  if (!edited) return "cannot inspect the staged resolution. Check UTF-8 names and submodules";
  const outside = [...edited.keys()].filter(name => !merge.conflicts.includes(name));
  if (outside.length) return "only conflicted files may change. Revert " + names(outside) + " and file those edits separately";
  const remaining: string[] = [];
  for (const file of merge.conflicts) {
    if (edited.get(file) === "000000") continue;
    const original = git(["cat-file", "blob", merge.tree + ":" + file]);
    const resolved = git(["cat-file", "blob", tree + ":" + file]);
    if (original.status !== 0 || resolved.status !== 0) return "cannot check markers in " + names([file]);
    const lines = new Set(resolved.stdout.split(/\r?\n/));
    const generated = original.stdout.split(/\r?\n/);
    // Git labels the opening marker with the first argument to merge-tree. A quote
    // or a Markdown underline of some other width is ordinary file content.
    const widths = new Set<number>();
    for (const line of generated) {
      const open = /^(<+) (.+)$/.exec(line);
      if (open?.[2] === merge.first || open?.[2]?.startsWith(merge.first + ":")) widths.add(open[1]!.length);
    }
    if (generated.some(line => {
      const marker = /^(<+|>+|[|]+|=+)(?: (.*))?\r?$/.exec(line);
      if (!marker || !widths.has(marker[1]!.length) || !lines.has(line)) return false;
      switch (line[0]) {
        case "<": return marker[2] === merge.first || marker[2]?.startsWith(merge.first + ":");
        case ">": return marker[2] === merge.second || marker[2]?.startsWith(merge.second + ":");
        case "=": return marker[2] === undefined;
        default: return true;
      }
    })) remaining.push(file);
  }
  if (remaining.length) return "remove remaining conflict markers in " + names(remaining) + " then retry hub_task_done";
}
