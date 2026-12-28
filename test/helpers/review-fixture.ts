import { expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realPath } from "../../src/hub/project.ts";
import type { Board } from "../../src/hub/board.ts";

export function reviewScratch(cleanup: (() => void)[]): (prefix: string) => string {
  return prefix => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  };
}

export function reviewGit(dir: string, failure: "expect" | "throw"): (...args: string[]) => string {
  return (...args) => {
    const result = spawnSync("git", ["-C", dir, ...args], {
      encoding: "utf8",
      env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
    });
    if (failure === "expect") expect(result.status).toBe(0);
    else if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
    return result.stdout.trim();
  };
}

export function reviewBriefFixture(scratch: (prefix: string) => string, variant: "brief" | "packet", opts: { origin?: boolean } = {}) {
  const packet = variant === "packet";
  const dir = scratch(packet ? "ahub-brief-packet-" : "ahub-review-brief-");
  const git = reviewGit(dir, packet ? "throw" : "expect");
  git("init", "-q", "-b", "main");
  mkdirSync(join(dir, "src"));
  if (!packet) mkdirSync(join(dir, "docs"));
  writeFileSync(join(dir, "REVIEW.md"), "# Review\nROOT_RULES\n");
  if (packet) {
    writeFileSync(join(dir, "src-rules.md"), "SRC_RULES\n");
    writeFileSync(join(dir, ".gitattributes"), "gen.js linguist-generated\nsrc/** ahub-review-rules=src-rules.md\n");
  } else {
    writeFileSync(join(dir, "docs/src-review.md"), "SRC_RULES\n");
    writeFileSync(join(dir, ".gitattributes"), "gen.js linguist-generated\n*.gen.js linguist-generated\nsrc/** ahub-review-rules=docs/src-review.md\nlib/** ahub-review-rules=docs/lib-review.md\nnew-name.md ahub-review-rules=docs/missing.md\n");
    writeFileSync(join(dir, "docs/lib-review.md"), "LIB_RULES PII_RULE_TEXT\n");
    writeFileSync(join(dir, "old.gen.js"), "generated(1);\n".repeat(8));
  }
  writeFileSync(join(dir, "src/a.ts"), "export const a = 1;\n");
  if (!packet) writeFileSync(join(dir, "src/keep.ts"), "export const keep = 'reviewed source that moves under a generated name';\n".repeat(4));
  writeFileSync(join(dir, "old-name.md"), "moved text that stays the same across the rename\n".repeat(4));
  git("add", "."); git("commit", "-qm", "base");
  if (opts.origin !== false) git("update-ref", "refs/remotes/origin/main", "main");
  git("checkout", "-qb", "work");
  if (!packet) {
    // The head tries to lift its own obligations: everything generated, and weaker rules. Both are read from the base.
    writeFileSync(join(dir, ".gitattributes"), "* linguist-generated\n* -diff\n");
    writeFileSync(join(dir, "REVIEW.md"), "# Review\nHEAD_RULES\n");
    mkdirSync(join(dir, "lib")); writeFileSync(join(dir, "lib/x.ts"), "export const x = 1;\n");
    git("mv", "old.gen.js", "new.gen.js");
    git("mv", "src/keep.ts", "keep.gen.js"); // a reviewed, scoped file moved to a generated, unscoped name
  }
  writeFileSync(join(dir, "src/a.ts"), "export const a = 2;\nexport const b = 3;\n");
  if (packet) writeFileSync(join(dir, "src/b.ts"), "export const b = 1;\n");
  writeFileSync(join(dir, "gen.js"), "generated();\n");
  writeFileSync(join(dir, "bun.lock"), "{}\n");
  writeFileSync(join(dir, "private.txt"), "PRIVATE\n");
  writeFileSync(join(dir, "blob.bin"), Buffer.from([0, 1, 2, 0, 255, 0]));
  git("mv", "old-name.md", "new-name.md");
  git("add", "."); git("commit", "-qm", "work");
  const head = git("rev-parse", "HEAD");
  git("checkout", "-q", "main");
  return { dir, head, git };
}

export function inReview(board: Board, head: string, extra: Record<string, unknown> = {}) {
  const t = board.propose("codex", { title: "fixture", class: "implement", refs: { commit: head }, ...extra });
  board.update(t.id, "codex", "accepted", { state: "in_progress", owner: "codex" });
  board.update(t.id, "codex", "done", { state: "in_review", reviewer: "claude" }, "done");
  return t;
}

// Contract 4 refuses to create a historical approval that omitted a carried blocker.
// Only fixture writers use agent-review 0.25.0 (core contract 2.0.0), which predates contract 4. Readers use the installed core.
// The package has its own fixture because release N-1 moves with every minor and its agent-review now writes contract 4.
export function legacyReviewWriter(): Pick<typeof import("@staix/agent-review/core"), "recordReview" | "resolveFinding"> {
  const root = realPath(join(import.meta.dir, "../fixtures/review-contract-3"));
  try {
    const entry = Bun.resolveSync("@staix/agent-review/core", root);
    if (entry.startsWith(join(root, "node_modules") + "/") && require(join(entry, "../../package.json")).version === "0.25.0")
      return require(entry);
  } catch (cause) {
    throw new Error("Missing agent-review 0.25.0, the fixture writer from before contract 4. Run cd test/fixtures/review-contract-3 && bun install --frozen-lockfile", { cause });
  }
  throw new Error("Expected agent-review 0.25.0 inside test/fixtures/review-contract-3. Install its frozen lockfile.");
}
