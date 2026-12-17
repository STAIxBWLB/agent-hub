import { createHash } from "node:crypto";
import { chmodSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { SpecsEngine, stampFrontmatter, type SpecsConfig, type SpecsStampRow } from "../hub/specs.ts";
import { terminalText } from "./console-state.ts";
import { editJsonText } from "./init-settings.ts";

interface SpecsOutput { out(line: string): void; error(line: string): void }
const output: SpecsOutput = { out: line => console.log(line), error: line => console.error(line) };

/** Read-only repository inspection: no daemon connection or stamp mutation. */
export function runSpecs(args: readonly string[], root: string, config: SpecsConfig, io: SpecsOutput = output): number {
  const [command, ...rest] = args;
  const usage = "usage: ahub specs list [--json] | check [--require-fresh] [--base <ref>] [--json] | covers <file...>";
  if (!["list", "check", "covers"].includes(command ?? "")) { io.error(usage); return 1; }
  let json = false, requireFresh = false, base: string | undefined;
  const paths: string[] = [];
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index]!;
    if (arg === "--json" && command !== "covers" && !json) json = true;
    else if (arg === "--require-fresh" && command === "check" && !requireFresh) requireFresh = true;
    else if (arg === "--base" && command === "check" && base === undefined) {
      base = rest[++index];
      if (!base || base.startsWith("-")) { io.error("ahub: specs: --base needs a Git reference; name a commit or branch"); return 1; }
    } else if (command === "covers" && !arg.startsWith("-")) paths.push(arg);
    else { io.error(usage); return 1; }
  }
  if (command === "covers" && !paths.length) { io.error(usage); return 1; }
  try {
    const engine = new SpecsEngine(root, config);
    if (command === "list" || command === "covers") {
      const report = command === "list" ? engine.list() : engine.covers(paths);
      if (json) io.out(JSON.stringify(report));
      else {
        for (const spec of report.specs) io.out(terminalText(`${spec.id} (${spec.path}): ${spec.title}`));
        for (const item of report.items) io.error(terminalText(`ahub: specs: ${item.severity} ${item.code}: ${item.message}; ${item.nextSteps}`));
        if (report.truncated) io.error("ahub: specs: scan truncated; narrow specs.roots and run ahub specs check again");
      }
      return report.errors ? 1 : 0;
    }
    const report = engine.check({ ...(base === undefined ? {} : { base }), requireFresh });
    if (json) io.out(JSON.stringify(report));
    else if (report.specCount || report.freshness.length || report.items.length || report.truncated) {
      for (const item of report.items) io.out(terminalText(`specs: ${item.severity} ${item.code}: ${item.message}; ${item.nextSteps}`));
      for (const row of report.freshness) if (row.state === "stale") {
        io.out(terminalText(`specs: ${row.path}: stale (${row.commitsSince ?? "unknown"} source commits${row.dirty ? "; uncommitted source changes" : ""})`));
      }
      if (report.truncated) io.out("specs: scan truncated; narrow specs.roots and run ahub specs check again");
      io.out(`specs: ${report.specCount} specs, ${report.errors} errors, ${report.warnings} warnings, ${report.stale} stale`);
    }
    return report.errors || requireFresh && report.stale ? 1 : 0;
  } catch (error) {
    io.error(terminalText(`ahub: specs: ${error instanceof Error ? error.message : "inspection unavailable"}; check the repository and specs configuration, then run ahub specs check again`));
    return 1;
  }
}

interface PreparedStamp { path: string; absolute: string; original: Buffer; next: Buffer; mode: number }
/** The new bytes for every file a stamp would change, made without writing; a string is the reason one could not be made. A stamps file takes all of its entries in one write. */
function prepareStamps(root: string, rows: readonly SpecsStampRow[]): PreparedStamp[] | string {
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

/** #2253: one digest over everything a stamp review covers: the full HEAD, every named document's row, and the exact bytes each changing file holds now. Any difference makes it another digest. */
function stampPlanDigest(root: string, head: string, rows: readonly SpecsStampRow[]): string {
  // The checkout root binds the review to one worktree, and every named document's bytes, an already-stamped one included, are hashed as they are now.
  // A stamps-file row names the manifest in `path` and the stamped document in `document`: both are hashed, and an unreadable one refuses the plan.
  const bytes = (path: string): string => createHash("sha256").update(readFileSync(resolve(root, path))).digest("hex");
  return createHash("sha256").update(JSON.stringify({ root, head, rows: rows.map(row => [row.path, row.document ?? null, row.from, row.to, bytes(row.path), row.document ? bytes(row.document) : null, row.paths]) })).digest("hex");
}

const STAMP_PLAN_USAGE = "usage: ahub specs stamp-plan <id-or-document>...";
/** #2253: `ahub specs stamp-plan <id-or-document>...` shows what a stamp would write and the digest of that exact review. It never writes and talks to no hub, so any agent may run it. */
export function runSpecsStampPlan(args: readonly string[], root: string, config: SpecsConfig, io: SpecsOutput = output): number {
  if (!args.length || args.some(arg => arg.startsWith("-"))) { io.error(STAMP_PLAN_USAGE); return 1; }
  // The conductor's apply form takes at most 32 documents, so a larger plan could never be applied by it: split it, or stamp it in the person's own terminal.
  if (args.length > 32) { io.error("ahub: specs: the conductor applies at most 32 documents in one plan; split the plan, or stamp these in your own terminal with ahub specs stamp"); return 1; }
  try {
    const engine = new SpecsEngine(root, config), plan = engine.stampPlan(args);
    if (plan.refusals.length) {
      for (const refusal of plan.refusals) io.error(terminalText(`ahub: specs: ${refusal}`));
      io.error("ahub: specs: no plan was made; nothing was written");
      return 1;
    }
    const short = (sha: string | null) => sha === null ? "none" : sha.slice(0, 12);
    io.out(terminalText(`stamp plan against HEAD ${plan.head}:`));
    for (const row of plan.rows) io.out(terminalText(`  ${row.path}${row.document ? ` (${row.document})` : ""}: ${short(row.from)} -> ${short(row.to)}${row.from === row.to ? " (already this stamp)" : ""}`));
    const changing = plan.rows.filter(row => row.from !== row.to);
    if (!changing.length) { io.out("specs: every named document already holds this stamp; nothing to apply"); return 0; }
    const prepared = prepareStamps(engine.rootPath, changing);
    if (typeof prepared === "string") { io.error(terminalText(`ahub: specs: ${prepared}; nothing can be applied`)); return 1; }
    io.out(`plan digest: ${stampPlanDigest(engine.rootPath, plan.head, plan.rows)}`);
    io.out("specs: nothing was written. Only the person's own review, confirmed to the conductor in its own session, applies this plan.");
    return 0;
  } catch (error) {
    io.error(terminalText(`ahub: specs: ${error instanceof Error ? error.message : "planning unavailable"}; check the repository and specs configuration, then run ahub specs stamp-plan again`));
    return 1;
  }
}

/** What `ahub specs stamp` needs from its surroundings: whether a person is at a terminal, and a yes/no question to ask them. Tests pass their own. */
// used-by: test/specs-stamp.test.ts
export interface SpecsStampTerminal {
  isTTY: boolean; ask(question: string): Promise<boolean>;
  /** #2253: the instructed run's route to the hub. Only an instruction the person gave the configured conductor yields `ok`; a terminal, `--yes` or a TTY never does. */
  authorize?(grant: { digest: string; head: string; documents: number; recheck?: true }): Promise<{ ok: true; peer: string; receipt: string } | { ok: false; error: string }>;
}

const STAMP_USAGE = "usage: ahub specs stamp <id-or-document>... [--yes] | stamp --apply <plan-digest> <id-or-document>...";
const writeAtomic = (path: string, bytes: Buffer, mode: number): void => {
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temporary, bytes, { mode, flag: "wx" });
  chmodSync(temporary, mode);
  renameSync(temporary, path);
};

/**
 * #1064 T3: `ahub specs stamp <id-or-document>... [--yes]`, a person's record that they reviewed a spec or stamped document against HEAD.
 * Person only, three ways: main.ts refuses any agent identity before this runs (the command is `console` class, and `--live-test` delegation is refused for it too), this refuses
 * a run without a terminal even with --yes, and nothing here talks to the hub. It shows what it would write (the old and new stamp per document), asks, and then changes only the
 * `verified-against` line of a spec, or the `verifiedAgainst` value of a stamps-file entry, keeping every other byte. It is refused, writing nothing, while a document's covered
 * paths have uncommitted changes. The new stamp is the full HEAD SHA, so it is an ancestor of HEAD.
 */
export async function runSpecsStamp(args: readonly string[], root: string, config: SpecsConfig, terminal: SpecsStampTerminal, io: SpecsOutput = output): Promise<number> {
  const targets: string[] = [];
  let yes = false, digest: string | undefined;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "--yes" && !yes) yes = true;
    else if (arg === "--apply" && digest === undefined) {
      digest = args[++index];
      if (!digest || !/^[a-f0-9]{64}$/.test(digest)) { io.error(STAMP_USAGE); return 1; }
    }
    else if (!arg.startsWith("-")) targets.push(arg);
    else { io.error(STAMP_USAGE); return 1; }
  }
  if (!targets.length || digest !== undefined && yes) { io.error(STAMP_USAGE); return 1; }
  if (digest !== undefined && !terminal.authorize) {
    io.error("ahub: specs: applying a reviewed plan needs the person's instruction to the configured conductor in its own session; --yes and a terminal do not stand in for it; nothing was written");
    return 1;
  }
  if (digest === undefined && !terminal.isTTY) {
    io.error("ahub: specs: stamping records a person's review and needs a terminal, even with --yes; run ahub specs stamp in your own terminal, or in ahub console; nothing was written");
    return 1;
  }
  try {
    const engine = new SpecsEngine(root, config);
    const plan = engine.stampPlan(targets);
    if (plan.refusals.length) {
      for (const refusal of plan.refusals) io.error(terminalText(`ahub: specs: ${refusal}`));
      io.error("ahub: specs: nothing was written");
      return 1;
    }
    const short = (sha: string | null) => sha === null ? "none" : sha.slice(0, 12);
    io.out(terminalText(`stamp against HEAD ${plan.head.slice(0, 12)}:`));
    for (const row of plan.rows) io.out(terminalText(`  ${row.path}${row.document ? ` (${row.document})` : ""}: ${short(row.from)} -> ${short(row.to)}${row.from === row.to ? " (already this stamp)" : ""}`));
    const changing = plan.rows.filter(row => row.from !== row.to);
    if (!changing.length) {
      // A retry of an applied review writes nothing, and its digest no longer matches (the stamped bytes changed), but it is still the conductor's own instruction: a caller the hub does not authorize gets no success.
      if (digest !== undefined) {
        const grant = await terminal.authorize!({ digest, head: plan.head, documents: 0 });
        if (!grant.ok) { io.error(terminalText(`ahub: specs: ${grant.error}; nothing was written`)); return 1; }
      }
      io.out("specs: every named document already holds this stamp; nothing to write");
      return 0;
    }
    // Every file's new bytes are made before anyone is asked, so a document that cannot be stamped is refused up front and no file is written for it, and what the person approves is
    // exactly what is written. `original` is what the new bytes were made from.
    const prepared = prepareStamps(engine.rootPath, changing);
    if (typeof prepared === "string") { io.error(terminalText(`ahub: specs: ${prepared}; nothing was written`)); return 1; }
    let authorized: { peer: string; receipt: string } | undefined;
    if (digest !== undefined) {
      // #2253: the digest names the exact review the person confirmed. A new HEAD, another target list, a changed document or a covered path that became dirty makes it another digest.
      if (stampPlanDigest(engine.rootPath, plan.head, plan.rows) !== digest) {
        io.error("ahub: specs: the plan changed since it was reviewed (HEAD, the named documents, their covered paths or their bytes); nothing was written; run ahub specs stamp-plan again and have the person review the new plan");
        return 1;
      }
      const grant = await terminal.authorize!({ digest, head: plan.head, documents: changing.length });
      if (!grant.ok) { io.error(terminalText(`ahub: specs: ${grant.error}; nothing was written`)); return 1; }
      authorized = grant;
    } else if (!yes && !await terminal.ask(`Record that you reviewed ${changing.length === 1 ? "this document" : `these ${changing.length} documents`} against HEAD ${plan.head.slice(0, 12)}?`)) {
      io.out("specs: not stamped; nothing was written");
      return 0;
    }
    // The answer may have taken minutes. Revalidate what the person was shown before any write: HEAD, every target's plan row (so a covered path that became dirty is refused), and each
    // file's bytes. Any difference refuses the whole run.
    const again = engine.stampPlan(targets);
    const changed = again.refusals.length ? again.refusals.map(refusal => `ahub: specs: ${refusal}`)
      : again.head !== plan.head || JSON.stringify(again.rows) !== JSON.stringify(plan.rows) ? ["ahub: specs: HEAD or a document's covered paths changed while you were deciding"]
      : prepared.filter(file => !readFileSync(file.absolute).equals(file.original)).map(file => `ahub: specs: ${file.path} changed while you were deciding`);
    if (changed.length) {
      for (const line of changed) io.error(terminalText(line));
      io.error("ahub: specs: nothing was written; review the current state and run ahub specs stamp again");
      return 1;
    }
    // ponytail: a change in the instant between this recheck and the renames below is not seen; each rename is atomic and the diff is the person's to review before committing, so there is no lock. A lock file if two people stamp one checkout.
    // The hub's grant is read again right before the first rename, so an instruction withdrawn or a conductor changed while the plan was rechecked writes nothing.
    if (digest !== undefined) {
      const still = await terminal.authorize!({ digest, head: plan.head, documents: changing.length, recheck: true });
      if (!still.ok || still.peer !== authorized?.peer || still.receipt !== authorized.receipt) { io.error(terminalText(`ahub: specs: ${still.ok ? "the instruction changed" : still.error}; nothing was written`)); return 1; }
    }
    for (const file of prepared) writeAtomic(file.absolute, file.next, file.mode);
    io.out(`specs: stamped ${changing.length} document${changing.length === 1 ? "" : "s"} at ${plan.head.slice(0, 12)}${authorized ? `, run by ${terminalText(authorized.peer)} on the person's instruction (receipt ${terminalText(authorized.receipt)})` : ""}; review the diff and commit it`);
    return 0;
  } catch (error) {
    io.error(terminalText(`ahub: specs: ${error instanceof Error ? error.message : "stamping unavailable"}; check the repository and specs configuration, then run ahub specs stamp again`));
    return 1;
  }
}
