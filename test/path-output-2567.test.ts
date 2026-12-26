import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeRoadmap } from "../src/cli/roadmap-write.ts";
import { matchesPolicy } from "../src/hub/path-policy.ts";
import { realPath } from "../src/hub/project.ts";

const roots: string[] = [];
function fixture() {
  const root = realPath(mkdtempSync(join(tmpdir(), "policy-output-")));
  roots.push(root);
  mkdirSync(join(root, "docs/sub"), { recursive: true });
  writeFileSync(join(root, "docs/sub/.hidden"), "private");
  symlinkSync("sub/.hidden", join(root, "docs/alias"));
  return root;
}
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const files = { markdown: "public roadmap", json: "{}" };
const rules = { deny: [], readOnly: [], pii: ["docs/**/.*"] };

test("fixed roadmap outputs admit absent and existing plain files while references keep parent checks", () => {
  for (const pattern of ["docs/**/.*", "docs/*/.*"]) {
    const root = fixture(), pii = [pattern];
    expect(matchesPolicy(root, "docs/roadmap.md", pii, true)).toBe(true);
    expect(matchesPolicy(root, "docs/sub/fresh.md", pii, true)).toBe(pattern.includes("**"));
    for (const path of ["docs", "docs/sub", "docs/sub/.hidden", "docs/alias", "./docs/sub/../sub/.hidden"])
      expect(matchesPolicy(root, path, pii, true)).toBe(true);
    writeRoadmap(root, files, { ...rules, pii });
    expect(readFileSync(join(root, "docs/roadmap.json"), "utf8")).toBe(files.json);
    writeRoadmap(root, { ...files, markdown: "updated" }, { ...rules, pii });
    expect(readFileSync(join(root, "docs/roadmap.md"), "utf8")).toBe("updated");
  }
});
