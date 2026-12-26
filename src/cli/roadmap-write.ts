import { constants, closeSync, fchmodSync, fstatSync, linkSync, lstatSync, openSync, renameSync, unlinkSync, writeFileSync, type Stats } from "node:fs";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { guardPath } from "../local/tools.ts";
import { fileOutputDecision } from "../hub/path-policy.ts";
import { realPath } from "../hub/project.ts";
import { hubGitSync } from "../hub/git.ts";

/** Bind the caller's working tree to the selected hub repository, never to an unrelated checkout. */
export function roadmapWorktree(project: string, caller: string): string {
  const rootResult = hubGitSync(["-C", caller, "rev-parse", "--show-toplevel"], { encoding: "utf8" });
  if (rootResult.status !== 0 || typeof rootResult.stdout !== "string" || !rootResult.stdout.trim()) throw new Error("roadmap export needs a Git worktree");
  const root = realPath(rootResult.stdout.trim());
  const common = (dir: string) => {
    const result = hubGitSync(["-C", dir, "rev-parse", "--git-common-dir"], { encoding: "utf8" });
    if (result.status !== 0 || typeof result.stdout !== "string" || !result.stdout.trim()) throw new Error("roadmap export repository identity is unavailable");
    return realPath(resolve(dir, result.stdout.trim()));
  };
  if (common(root) !== common(project)) throw new Error("roadmap export caller is in a different repository");
  return root;
}

const same = (a: Stats | undefined, b: Stats | undefined) => a === undefined ? b === undefined : !!b && a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
const nonPlainTarget = "roadmap export target is not a plain file";
function plainTarget(path: string): Stats | undefined {
  const leaf = lstatSync(path, { throwIfNoEntry: false });
  if (leaf && (!leaf.isFile() || leaf.isSymbolicLink() || leaf.nlink !== 1)) throw new Error(nonPlainTarget);
  return leaf;
}

/** Only the two fixed generated files are written. A changed or linked target refuses; partial completion is reported. */
export function writeRoadmap(root: string, files: { json: string; markdown: string }, policy: { deny: string[]; readOnly: string[]; pii: string[] }): void {
  if (typeof files.json !== "string" || typeof files.markdown !== "string") throw new Error("roadmap export is malformed");
  const base = realPath(root), directory = resolve(base, "docs"), folder = lstatSync(directory);
  if (!folder.isDirectory() || folder.isSymbolicLink()) throw new Error("roadmap docs directory is not a plain directory");
  const items = [["docs/roadmap.md", files.markdown], ["docs/roadmap.json", files.json]] as const;
  const currentDirectory = () => {
    const now = lstatSync(directory, { throwIfNoEntry: false });
    return now?.isDirectory() && now.dev === folder.dev && now.ino === folder.ino;
  };
  const inspect = (name: string) => {
    for (const paths of [policy.pii, policy.readOnly]) {
      const decision = fileOutputDecision(base, name, paths);
      if (decision === "protected") throw new Error("roadmap export path is protected");
      if (decision !== "clear") throw new Error("roadmap export " + decision);
    }
    if (!currentDirectory()) throw new Error("roadmap export target changed");
    const path = guardPath({ cwd: base, deny: policy.deny, readOnly: policy.readOnly }, name, "write");
    if (path !== resolve(base, name)) throw new Error("roadmap export path is linked");
    return { path, before: plainTarget(path) };
  };
  let written = 0;
  try {
    // A dangling second destination can interrupt policy discovery for the first.
    for (const [name] of items) plainTarget(resolve(base, name));
    const targets = items.map(([name, text]) => ({ name, text, ...inspect(name) }));
    const recheck = (target: typeof targets[number]) => {
      const now = inspect(target.name);
      if (now.path !== target.path || !same(target.before, now.before)) throw new Error("roadmap export target changed");
    };
    for (const target of targets) {
      recheck(target);
      // Staging is also a file write. A hidden temporary name could itself be protected.
      const { path: temp } = inspect(`docs/roadmap-${randomUUID()}.tmp`);
      let fd: number | undefined, owned: Stats | undefined;
      try {
        fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        owned = fstatSync(fd);
        writeFileSync(fd, target.text); fchmodSync(fd, target.before ? target.before.mode & 0o777 : 0o644); const created = fstatSync(fd);
        if (!created.isFile() || created.nlink !== 1) throw new Error("temporary export is not a plain file");
        closeSync(fd); fd = undefined;
        recheck(target);
        if (!same(created, lstatSync(temp, { throwIfNoEntry: false }))) throw new Error("roadmap export target changed");
        // ponytail: no portable conditional rename for an existing inode; a tiny compare-to-rename race remains. Use a kernel conditional replacement if one becomes available.
        if (target.before) renameSync(temp, target.path); else { linkSync(temp, target.path); unlinkSync(temp); }
        written++;
        owned = undefined;
      } finally {
        if (fd !== undefined) closeSync(fd);
        if (owned && currentDirectory()) {
          const left = lstatSync(temp, { throwIfNoEntry: false });
          if (left?.dev === owned.dev && left.ino === owned.ino) unlinkSync(temp);
        }
      }
    }
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error && typeof error.code === "string" && /^E[A-Z0-9]+$/.test(error.code) ? error.code : undefined;
    const message = error instanceof Error && [nonPlainTarget, "roadmap export target changed", "temporary export is not a plain file", "roadmap export path is protected", "roadmap export discovery-unavailable", "roadmap export discovery-limit"].includes(error.message) ? error.message : undefined;
    const denied = error instanceof Error && error.message.endsWith(" is on the secrets denylist");
    const cause = code ?? message ?? (denied ? "destination on the secrets denylist" : "unknown write failure");
    const result = written ? "partially written" : "was not written";
    const next = cause === nonPlainTarget
      ? "inspect both fixed destinations and move any directory or link aside before retrying"
      : written ? "inspect both files before retrying" : "inspect the paths before retrying";
    throw new Error(`roadmap export ${result} (${cause}). Next, ${next}.`);
  }
}
