import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { newestControl, SOURCE_LEGS } from "../scripts/compat-publish.ts";
import { patchCompatSource, readCompatVerified } from "../scripts/compat-publish-files.ts";
import { reviewLine, reviewPath } from "../scripts/compat-source-publish.ts";
import { checkCommittedReview, verifySourceReviews } from "../scripts/compat-source-review.ts";
import type { ManifestEntry } from "../scripts/compat-receipts/types.ts";

const source = readFileSync(new URL("../src/adapters/compat.ts", import.meta.url), "utf8");
const manifest = readFileSync(new URL("../scripts/compat-receipts/manifest.json", import.meta.url), "utf8");
const entries: Record<string, ManifestEntry> = JSON.parse(manifest).entries;
const artifact = (version: string) => "sha512-" + Buffer.alloc(64, version === "99.0.0" ? 2 : 1).toString("base64");
function fixture(ids = ["qwen"]) {
  const to = "99.0.0", branch = "compat/" + ids.join("+") + "-" + to;
  let changed = source;
  const files = new Map<string, string>();
  const record = { reviewer: "agent-reviewer", entries: ids.map(id => {
    const entry = entries[id]!, from = newestControl(readCompatVerified(source, id))!;
    const path = "docs/verification/2026-11-07-compat-" + id + "-" + to + ".md";
    changed = patchCompatSource(changed, id, to, path);
    const row = { id, from, to, before: artifact(from), after: artifact(to),
      legs: entry.legs.filter(l => l.requiredForAdmission && SOURCE_LEGS.has(l.id)).map(l => ({ id: l.id, verdict: "pass", reason: "Reviewed the declared lifecycle changes." })) };
    files.set(path, "Artifact: " + entry.install.method + ", integrity `" + row.after + "`.\n" + reviewLine(row));
    return row;
  }) };
  const read = (path: string) => {
    if (path === "src/adapters/compat.ts") return changed;
    if (path === reviewPath(branch)) return JSON.stringify(record);
    const value = files.get(path); if (value === undefined) throw new Error("missing file"); return value;
  };
  const run = (head = read, fake = artifact) => verifySourceReviews(branch, p => p.endsWith(".json") ? manifest : source, head, async (_, v) => fake(v));
  return { run, read, record, branch, files };
}

test("the once-only required checks invoke source review and a deleted record fails", async () => {
  expect(readFileSync(new URL("../scripts/check.sh", import.meta.url), "utf8")).toContain('step "compatibility source review" bun scripts/compat-source-review.ts');
  const f = fixture();
  await expect(f.run(p => p === reviewPath(f.branch) ? "" : f.read(p))).rejects.toThrow();
});
test("a complete review binds all members, versions, artifact digests and required source legs", async () => {
  for (const ids of [["qwen"], ["pi", "qwen"]]) {
    const f = fixture(ids);
    const seen: string[] = [];
    await f.run(f.read, version => { seen.push(version); return artifact(version); });
    expect(seen).toEqual(f.record.entries.flatMap(row => [row.from, row.to]));
  }
});
for (const fault of ["omitted member", "duplicate", "id", "from", "to", "before", "after", "missing leg", "wrong leg", "duplicate leg", "fail", "blank reason", "blank reviewer", "forged receipt", "forged both", "old artifact changed", "new artifact changed", "unrelated source edit"]) {
  test("required source check refuses " + fault, async () => {
    const f = fixture(["pi", "qwen"]), item = f.record.entries[1]!, leg = item.legs[0]!;
    switch (fault) {
      case "omitted member": f.record.entries.shift(); break;
      case "duplicate": f.record.entries[0] = item; break;
      case "id": item.id = "jcode"; break;
      case "from": item.from = "0.0.0"; break;
      case "to": item.to = "100.0.0"; break;
      case "before": item.before = item.after; break;
      case "after": item.after = item.before; break;
      case "missing leg": item.legs = []; break;
      case "wrong leg": leg.id = "unrelated"; break;
      case "duplicate leg": item.legs.push(leg); break;
      case "fail": leg.verdict = "fail"; break;
      case "blank reason": leg.reason = " "; break;
      case "blank reviewer": f.record.reviewer = ""; break;
      case "forged both": item.after = item.before; break;
    }
    await expect(f.run(p => {
      const content = f.read(p);
      if (fault === "unrelated source edit" && p.endsWith(".ts")) return content + "// edited\n";
      if ((fault === "forged receipt" || fault === "forged both") && p.endsWith(".md")) return content.replaceAll(artifact(item.to), item.before);
      return content;
    }, v => fault === "old artifact changed" && v !== item.to || fault === "new artifact changed" && v === item.to ? "changed" : artifact(v))).rejects.toThrow();
  });
}

test("committed gate refuses pending, uncommitted and later removed records even on an identical tree under another ref", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "source-gate-"));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "pipe" });
  const put = (p: string, content: string) => {
    mkdirSync(dirname(join(cwd, p)), { recursive: true });
    writeFileSync(join(cwd, p), content, { mode: 0o644 });
  };
  const save = () => { git("add", "-A"); git("commit", "-qm", "fixture"); };
  const f = fixture(), sourcePath = "src/adapters/compat.ts", path = reviewPath(f.branch);
  const check = (ref: string) => checkCommittedReview(cwd, ref, async (_, v) => artifact(v));
  try {
    git("init", "-q"); put(sourcePath, source); put("scripts/compat-receipts/manifest.json", manifest); save();
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    put(sourcePath, f.read(sourcePath));
    for (const [file, text] of f.files) put(file, text);
    save();
    for (const ref of [f.branch, "topic/identical"]) await expect(check(ref)).rejects.toThrow();
    put(path, f.read(path));
    await expect(check(f.branch)).rejects.toThrow();
    save();
    await check(f.branch); await check("topic/identical");
    rmSync(join(cwd, path)); save();
    await expect(check(f.branch)).rejects.toThrow();
  } finally { rmSync(cwd, { recursive: true, force: true }); }
}, 20_000);
