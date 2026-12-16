import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { hostSkillDir, SKILL_HOSTS, type SkillHost } from "../adapters/definitions/native-cli-skills.ts";
import { realPath } from "./project.ts";
import { MAX_SKILLS, skillId } from "./skills-telemetry.ts";
import { openSpecSha256, type SpecReadRow } from "./specs-telemetry.ts";
import { sha256Hex } from "../primitives.ts";

// used-by: test/skill-roots.test.ts
export const SKILL_ROOT_LIMIT = MAX_SKILLS;

export interface SkillRoot { root: string; ids: string[] }
interface ResolvedSkillRoot extends SkillRoot { host: SkillHost }

function manifest(root: string, id: string) {
  if (!lstatSync(join(root, id)).isDirectory()) return;
  const stat = lstatSync(join(root, id, "SKILL.md"), { throwIfNoEntry: false });
  return stat?.isFile() && stat.nlink === 1 ? stat : undefined;
}

// Bound directory work too, including unrelated entries. A known empty inventory is distinct from a failed scan.
export function scanSkills(directory: string): SkillRoot | undefined {
  try {
    if (!isAbsolute(directory) || !lstatSync(directory).isDirectory()) return;
    const root = realPath(directory), ids: string[] = [];
    const dir = opendirSync(root);
    try {
      let seen = 0;
      for (let entry; (entry = dir.readSync());) {
        if (++seen > SKILL_ROOT_LIMIT * 2) return;
        if (!manifest(root, entry.name)) continue;
        if (!skillId(entry.name) || ids.length === SKILL_ROOT_LIMIT) return;
        ids.push(entry.name);
      }
    } finally { dir.closeSync(); }
    return { root, ids: ids.sort() };
  } catch { return; }
}

// used-by: test/skill-roots.test.ts
export function skillRoots(home = homedir(), env: NodeJS.ProcessEnv = process.env): ResolvedSkillRoot[] {
  const roots: ResolvedSkillRoot[] = [];
  for (const host of SKILL_HOSTS) {
    const inventory = scanSkills(hostSkillDir(host, home, env));
    if (inventory) roots.push({ host, ...inventory });
  }
  return roots;
}

// Only open a manifest selected by the trusted snapshot. Never follow a peer-supplied target outside it.
export function skillRead(snapshot: SkillRoot, file: string, bytes?: Buffer): SpecReadRow | undefined {
  if (!file.endsWith("/SKILL.md") || !file.startsWith(snapshot.root + "/")) return;
  const id = file.slice(snapshot.root.length + 1, -"/SKILL.md".length);
  if (!snapshot.ids.includes(id) || !skillId(id) || file !== join(snapshot.root, id, "SKILL.md")) return;
  const before = manifest(snapshot.root, id);
  if (!before || realPath(file) !== file) return;
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.ino !== before.ino || opened.dev !== before.dev || opened.nlink !== 1) return;
    const sha256 = openSpecSha256(fd, opened.size, 4 * 1024 * 1024);
    if (!sha256 || bytes && sha256Hex(bytes) !== sha256) return;
    const after = manifest(snapshot.root, id);
    if (after && after.ino === opened.ino && after.dev === opened.dev && after.ctimeMs === opened.ctimeMs
      && after.size === opened.size && realPath(file) === file) return { id, sha256 };
  } finally { closeSync(fd); }
}
