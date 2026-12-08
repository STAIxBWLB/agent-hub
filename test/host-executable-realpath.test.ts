import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostExecutable } from "../src/hub/host-executable.ts";
import { realPath } from "../src/hub/project.ts";

// agent-hub#2036: callers fingerprint and lstat the identity hostExecutable returns, so a symlinked program (Homebrew git) still comes back as its real path.
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const scratch = () => { const d = realPath(mkdtempSync(join(tmpdir(), "ahub-hostexec-"))); dirs.push(d); return d; };

test("a symlinked git outside the project returns its real path, and one that resolves inside the project is refused", () => {
  const cellar = scratch(), bin = scratch(), project = scratch();
  writeFileSync(join(cellar, "git"), "#!/bin/sh\n"); chmodSync(join(cellar, "git"), 0o755);
  symlinkSync(join(cellar, "git"), join(bin, "git"));
  expect(hostExecutable("git", project, bin)).toBe(join(cellar, "git"));
  mkdirSync(join(project, "bin")); writeFileSync(join(project, "bin/git"), "#!/bin/sh\n"); chmodSync(join(project, "bin/git"), 0o755);
  const other = scratch(); symlinkSync(join(project, "bin/git"), join(other, "git"));
  expect(() => hostExecutable("git", project, other)).toThrow(/unavailable/);
});
