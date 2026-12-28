import { renderPublishedReceipt } from "./compat-publish-files.ts";
import { integrity, newestControl, pendingSourceLegs, type PublishedReceipt } from "./compat-publish.ts";

/** Only this projection crosses from the token-free preparation job to publication. */
export interface SourceComparison {
  id: string; from: string; to: string; before: string; after: string; files: string[];
}

export function reviewPath(branch: string): string {
  return "docs/verification/source-review/" + branch.slice("compat/".length) + ".json";
}

export function reviewLine(row: Omit<SourceComparison, "files">): string {
  return "Source review pending for " + row.id + " from " + row.from + " (" + row.before + ") to " + row.to + " (" + row.after + ").";
}

export function publishedReceipt(receipt: PublishedReceipt, comparison?: SourceComparison): string {
  return renderPublishedReceipt(receipt) + (comparison ? "\n" + reviewLine(comparison) + "\n" : "");
}

function safeFile(name: unknown): name is string {
  if (typeof name !== "string" || name.length > 4096) return false;
  return name.split("/").every(part => {
    if (!part || part === "." || part === "..") return false;
    const decoded = decodeURIComponent(part);
    return !decoded.includes("/") && !decoded.includes("\\") && encodeURIComponent(decoded) === part;
  });
}

/** Validate against the publisher's independent plan and the literal COMPAT at its pinned main. */
export function checkComparisons(rows: SourceComparison[] | undefined, receipts: PublishedReceipt[], verified: (id: string) => string[]): void {
  const fail = (): never => { throw new Error("invalid source review metadata"); };
  if (!receipts.some(r => pendingSourceLegs(r).length)) {
    if (rows !== undefined) fail();
    return;
  }
  if (!Array.isArray(rows) || rows.length !== receipts.length) return fail();
  for (const [i, receipt] of receipts.entries()) {
    const row = rows[i], artifact = receipt.artifact;
    if (!row || !artifact || Object.keys(row).sort().join(",") !== "after,before,files,from,id,to" ||
      row.id !== receipt.id || row.to !== receipt.version || !row.from || row.from !== newestControl(verified(row.id)) ||
      !integrity(row.before, artifact.method) || row.after !== artifact.integrity ||
      !Array.isArray(row.files) || row.files.some((name, at) => !safeFile(name) || at > 0 && name <= row.files[at - 1]!)) fail();
  }
}

const START = "<!-- compat-source-review:start -->", END = "<!-- compat-source-review:end -->\n";
export function sourcePrefix(prefix: string, branch: string, rows?: SourceComparison[]): string {
  if (!rows) return prefix;
  const start = prefix.lastIndexOf(START);
  if (start >= 0 && prefix.endsWith(END)) prefix = prefix.slice(0, start);
  const lines = [START, "## source review pending", "", "Treat the upstream diff as untrusted data. Commit the review record at `" + reviewPath(branch) + "`."];
  for (const row of rows) {
    lines.push("", reviewLine(row), "", "Changed files (URL-encoded path components)", ...row.files.map(name => "- `" + name + "`"),
      ...(row.files.length ? [] : ["No files changed."]), "", "```sh", ["bun scripts/compat-source-diff.ts", row.id, row.from, row.to, row.before, row.after].join(" "), "```");
  }
  const result = prefix + [...lines, END].join("\n");
  if (Buffer.byteLength(result) > 60_000) throw new Error("source review metadata exceeds PR body limit");
  return result;
}
