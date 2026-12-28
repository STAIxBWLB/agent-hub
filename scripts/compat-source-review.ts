import { execFileSync } from "node:child_process";
import { autoAdmit, compatBranch, newestControl, parseBranch, SOURCE_LEGS } from "./compat-publish.ts";
import { patchCompatSource, readCompatReceipt, readCompatVerified, validVersion } from "./compat-publish-files.ts";
import { reviewLine, reviewPath } from "./compat-source-publish.ts";
import { readArtifact } from "./compat-source-diff.ts";
import type { ManifestEntry } from "./compat-receipts/types.ts";

interface SourceRecord {
  reviewer: string;
  entries: { id: string; from: string; to: string; before: string; after: string; legs: { id: string; verdict: string; reason: string }[] }[];
}
const sourceFile = "src/adapters/compat.ts";
const text = (value: unknown, max: number) => typeof value === "string" && value.trim().length > 0 && value.length <= max && !/[\p{Cc}\p{Cf}]/u.test(value);
const fields = (row: object, keys: string) => !!row && typeof row === "object" && Object.keys(row).sort().join(",") === keys;
function refuse(): never { throw new Error("missing or invalid source review"); }

/** Resolve the obligation from the base manifest and the branch, never the candidate's summary or the record. */
export async function verifySourceReviews(branch: string, base: (path: string) => string, head: (path: string) => string,
  digest = async (entry: ManifestEntry, version: string) => (await readArtifact(entry, version)).integrity): Promise<void> {
  const manifest: Record<string, ManifestEntry> = JSON.parse(base("scripts/compat-receipts/manifest.json")).entries;
  const release = parseBranch(branch, Object.keys(manifest));
  if (!release || !validVersion(release.version) || new Set(release.ids).size !== release.ids.length || compatBranch(release.ids, release.version) !== branch) refuse();
  const { ids, version } = release;
  const required = ids.map(id => manifest[id]!.legs.filter(l => l.requiredForAdmission && SOURCE_LEGS.has(l.id)).map(l => l.id));
  if (!required.some(legs => legs.length)) return;
  const record: SourceRecord = JSON.parse(head(reviewPath(branch)));
  if (!fields(record, "entries,reviewer") || !text(record.reviewer, 128) || !Array.isArray(record.entries) || record.entries.length !== ids.length) refuse();
  const original = base(sourceFile), changed = head(sourceFile);
  let expected = original;
  for (const [i, id] of ids.entries()) {
    const entry = manifest[id]!, from = newestControl(readCompatVerified(original, id)), legs = required[i]!;
    const item = record.entries.find(row => row.id === id);
    if (!autoAdmit(id, entry) || !from || readCompatVerified(original, id).includes(version) || !item ||
      !fields(item, "after,before,from,id,legs,to") || item.from !== from || item.to !== version ||
      !Array.isArray(item.legs) || item.legs.length !== legs.length) refuse();
    for (const name of legs) {
      const leg = item.legs.find(row => row.id === name);
      if (!leg || !fields(leg, "id,reason,verdict") || leg.verdict !== "pass" || !text(leg.reason, 2048)) refuse();
    }
    const path = readCompatReceipt(changed, id);
    if (!path.endsWith("-compat-" + id + "-" + version + ".md")) refuse();
    expected = patchCompatSource(expected, id, version, path);
    const lines = head(path).split("\n");
    if (!lines.includes(reviewLine(item)) || !lines.includes("Artifact: " + entry.install.method + ", integrity `" + item.after + "`.") ||
      item.before !== await digest(entry, from) || item.after !== await digest(entry, version)) refuse();
  }
  if (expected !== changed) refuse();
}

/** An identical tree can reuse another branch's CI run. Check new pending receipts on that branch too. */
export async function checkCommittedReview(cwd: string, branch: string, digest?: Parameters<typeof verifySourceReviews>[3]): Promise<void> {
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 4 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  const base = git("merge-base", "HEAD", "refs/remotes/origin/main").trim();
  const read = (rev: string) => (path: string) => {
    if (!git("ls-tree", rev, "--", path).startsWith("100644 blob ")) refuse();
    return git("show", rev + ":" + path);
  };
  const head = read("HEAD");
  const paths = git("diff", "--no-renames", "--name-only", "--diff-filter=AM", "-z", base, "HEAD", "--", "docs/verification/").split("\0");
  const pending: string[] = [];
  let version: string | undefined;
  for (const path of paths) {
    if (!/^docs\/verification\/\d{4}-\d\d-\d\d-compat-[a-z0-9.-]+\.md$/.test(path)) continue;
    const marker = /^Source review pending for ([a-z0-9-]+) from \S+ \(\S+\) to (\S+) /m.exec(head(path));
    if (!marker) continue;
    if (version && version !== marker[2]) refuse();
    version = marker[2];
    pending.push(marker[1]!);
  }
  if (version) {
    const expected = compatBranch(pending, version);
    if (branch.startsWith("compat/") && branch !== expected) refuse();
    branch = expected;
  }
  if (branch.startsWith("compat/")) await verifySourceReviews(branch, read(base), head, digest);
}

if (import.meta.main) {
  try {
    const branch = process.env.GITHUB_HEAD_REF || process.env.GITHUB_REF_NAME ||
      execFileSync("git", ["branch", "--show-current"], { encoding: "utf8" }).trim();
    if (branch.startsWith("compat/") || process.env.GITHUB_ACTIONS === "true") await checkCommittedReview(process.cwd(), branch);
  } catch {
    console.error("Source review pending. Check the base, exact artifacts and committed review record against docs/operations.md before retrying.");
    process.exitCode = 1;
  }
}
