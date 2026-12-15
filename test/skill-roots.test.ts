import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SKILL_ROOT_LIMIT, skillRoots } from "../src/hub/skill-roots.ts";
import { realPath } from "../src/hub/project.ts";

const temp = () => realPath(mkdtempSync(join(tmpdir(), "ahub-skill-roots-")));
const skill = (dir: string, id: string) => { mkdirSync(join(dir, id), { recursive: true }); writeFileSync(join(dir, id, "SKILL.md"), "---\nname: x\n---\n"); };

// #1732 T2b: only ids under a root the hub already resolves are named, and an id needs its SKILL.md.
test("skill roots name only ids that hold a SKILL.md under a host the hub resolves", () => {
  const home = temp();
  try {
    const codex = join(home, ".codex", "skills");
    skill(codex, "beta"); skill(codex, "alpha");
    mkdirSync(join(codex, "no-manifest"), { recursive: true });          // a directory without SKILL.md is not an id
    writeFileSync(join(codex, "notes.md"), "x");                          // a plain file is not an id
    const roots = skillRoots(home, { HOME: home });
    expect(roots.map(row => row.host)).toEqual(["codex"]);                // absent hosts are absent, never empty lists
    expect(roots[0]!.ids).toEqual(["alpha", "beta"]);                     // sorted, and only the two that carry SKILL.md
    expect(roots[0]!.root).toBe(codex);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

// #1732 T2b: the install path refuses a linked skills directory, so naming ids through one would invent a root.
test("a linked skills directory answers nothing and a linked SKILL.md is not an id", () => {
  const home = temp();
  try {
    const real = join(home, "elsewhere");
    skill(real, "linked-root");
    mkdirSync(join(home, ".codex"), { recursive: true });
    symlinkSync(real, join(home, ".codex", "skills"));                    // the whole root is a link: skipped
    const pi = join(home, ".pi", "agent", "skills");
    skill(pi, "real"); mkdirSync(join(pi, "faked"), { recursive: true });
    writeFileSync(join(pi, "outside.md"), "x");
    symlinkSync(join(pi, "outside.md"), join(pi, "faked", "SKILL.md"));   // a link is not an installed manifest
    const roots = skillRoots(home, { HOME: home });
    expect(roots.map(row => row.host)).toEqual(["pi"]);
    expect(roots[0]!.ids).toEqual(["real"]);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

// #1732 T2b: a tree over the cap is unobserved rather than silently truncated.
test("a skills tree over the cap is unobserved", () => {
  const home = temp();
  try {
    const qwen = join(home, ".qwen", "skills");
    for (let i = 0; i <= SKILL_ROOT_LIMIT; i++) skill(qwen, `s${String(i).padStart(3, "0")}`);
    expect(skillRoots(home, { HOME: home })).toEqual([]);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

// #1732 T2b: an unreadable or missing home answers nothing and never throws.
test("an absent home answers nothing", () => {
  const home = join(tmpdir(), `ahub-skill-roots-absent-${process.pid}`);
  expect(skillRoots(home, { HOME: home })).toEqual([]);
});
