import { createHash } from "node:crypto";
import { chmodSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { editJsonText } from "../cli/init-settings.ts";
import { SpecsEngine, stampFrontmatter, type SpecsConfig, type SpecsStampRow } from "./specs.ts";

interface PreparedStamp { path: string; absolute: string; original: Buffer; next: Buffer; mode: number }
/** The new bytes for every file a stamp would change, made without writing; a string is the reason one could not be made. A stamps file takes all of its entries in one write. */
export function prepareStamps(root: string, rows: readonly SpecsStampRow[]): PreparedStamp[] | string {
  const byFile = new Map<string, SpecsStampRow[]>();
  for (const row of rows) byFile.set(row.path, [...(byFile.get(row.path) ?? []), row]);
  const files: PreparedStamp[] = [];
  for (const [path, group] of byFile) {
    const absolute = resolve(root, path), original = readFileSync(absolute), mode = statSync(absolute).mode & 0o777; // the file keeps its own permissions
    if (group[0]!.kind === "stamps-file") {
      let text = original.toString("utf8");
      for (const row of group) text = editJsonText(text, ["documents", row.document!, "verifiedAgainst"], row.to);
      JSON.parse(text); // the edit must still be the JSON the engine reads
      files.push({ path, absolute, original, next: Buffer.from(text, "utf8"), mode });
    } else {
      const done = stampFrontmatter(original.toString("latin1"), group[0]!.to);
      if (!done.ok) return `${path}: ${done.error}`;
      files.push({ path, absolute, original, next: Buffer.from(done.text, "latin1"), mode });
    }
  }
  return files;
}

export const writeAtomic = (path: string, bytes: Buffer, mode: number): void => {
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temporary, bytes, { mode, flag: "wx" });
  chmodSync(temporary, mode);
  renameSync(temporary, path);
};

interface StampProof { digest: string; head: string; documents: number }
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

/**
 * Two 128-bit SHA-256 fingerprints in the exact form's 64 hex digits. The first commits to the
 * reviewed bytes. The second binds that fingerprint to the expected result, so after a successful
 * write a fresh instruction can verify a retry without storing a sidecar or rewriting a document.
 * Only an entirely current plan may use the supplied first half, and that path cannot write.
 */
export function stampPlanDigest(root: string, head: string, rows: readonly SpecsStampRow[], files: PreparedStamp[], retry?: string): string {
  const inputs = new Map<string, string>(), outputs = new Map<string, string>();
  for (const row of rows) for (const name of [row.path, row.document]) {
    if (name && !inputs.has(name)) inputs.set(name, hash(readFileSync(resolve(root, name))));
  }
  for (const file of files) {
    if (hash(file.original) !== inputs.get(file.path)) throw new Error("stamp input changed while preparing the review");
    outputs.set(file.path, hash(file.next));
  }
  const binding = { root, head, rows: rows.map(row => [row.target, row.kind, row.path, row.document, row.paths]) };
  const before = !files.length && retry ? retry.slice(0, 32) : hash(JSON.stringify([binding, [...inputs]])).slice(0, 32);
  const after = [...inputs].map(([name, bytes]) => [name, outputs.get(name) ?? bytes]);
  return before + hash(JSON.stringify([before, binding, after])).slice(0, 32);
}

/** One synchronous commit boundary. Reopen the planner to bypass caches, and derive all writes
 * from the reviewed inputs. No IPC or promise between the final authority check and publication. */
export function commitReviewedStamp(root: string, config: SpecsConfig, targets: readonly string[], proof: StampProof, current: () => void): void {
  const engine = new SpecsEngine(root, config);
  const plan = engine.stampPlan(targets);
  const changing = plan.rows.filter(row => row.from !== row.to);
  if (plan.refusals.length || plan.head !== proof.head || changing.length !== proof.documents)
    throw new Error("the reviewed targets, HEAD or covered paths changed");
  const files = prepareStamps(engine.rootPath, changing);
  // Authority can expire during Git inspection. Check it here, then read the complete set of bytes once more.
  current();
  if (typeof files === "string" || stampPlanDigest(engine.rootPath, plan.head, plan.rows, files, proof.digest) !== proof.digest)
    throw new Error("the plan changed since it was reviewed");
  // As in the offline writer, each replacement is atomic. Concurrent external filesystem
  // writers are not locked across multiple renames.
  for (const file of files) writeAtomic(file.absolute, file.next, file.mode);
}
