import { lstatSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { hostSkillDir, SKILL_HOSTS, type SkillHost } from "../adapters/definitions/native-cli-skills.ts";
import { realPath } from "./project.ts";

/** #1732 T2b: at most this many skill ids are reported from one host's root; a larger tree is unobserved, never truncated silently. */
// used-by: test/skill-roots.test.ts
export const SKILL_ROOT_LIMIT = 128;

// used-by: test/skill-roots.test.ts
export interface ResolvedSkillRoot {
  host: SkillHost;
  /** The host's skills directory, resolved without following a link in the skill tree. */
  root: string;
  /** Skill ids the hub can name: directories that hold a `SKILL.md`. */
  ids: string[];
}

/** A regular file, not a link and not a directory: a `SKILL.md` that is itself a link is not evidence of an installed skill. */
const isFile = (path: string): boolean => {
  try {
    const stat = lstatSync(path);
    return stat.isFile();
  } catch { return false; }
};

/**
 * #1732 T2b: the skill roots the hub already resolves and the ids it can name under them.
 *
 * Read-only and fail-closed: a host whose config home is absent, a skills directory that is a link (the install path
 * refuses one and so does this), an unreadable entry or a tree over `SKILL_ROOT_LIMIT` answers nothing for that host.
 * Only ids that hold a `SKILL.md` are named, so an id is never inferred from a name alone.
 */
// used-by: test/skill-roots.test.ts
export function skillRoots(home = homedir(), env: NodeJS.ProcessEnv = process.env): ResolvedSkillRoot[] {
  const roots: ResolvedSkillRoot[] = [];
  for (const host of SKILL_HOSTS) {
    let root: string;
    let entries: string[];
    try {
      root = hostSkillDir(host, home, env);
      const stat = lstatSync(root);
      if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
      root = realPath(root);
      entries = readdirSync(root);
    } catch { continue; }
    const ids = entries.filter(name => isFile(join(root, name, "SKILL.md"))).sort();
    if (!ids.length || ids.length > SKILL_ROOT_LIMIT) continue;
    roots.push({ host, root, ids });
  }
  return roots;
}
