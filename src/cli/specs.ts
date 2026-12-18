import { readFileSync } from "node:fs";
import { SpecsEngine, type SpecsConfig } from "../hub/specs.ts";
import { terminalText } from "./console-state.ts";
import { commitReviewedStamp, prepareStamps, stampPlanDigest, writeAtomic } from "../hub/specs-stamp.ts";
import { stampTargets } from "../hub/specs-stamp-targets.ts";

interface SpecsOutput { out(line: string): void; error(line: string): void }
const output: SpecsOutput = { out: line => console.log(line), error: line => console.error(line) };
export { output as specsOutput };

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

const STAMP_PLAN_USAGE = "usage: ahub specs stamp-plan <id-or-document>...";
/** #2253: `ahub specs stamp-plan <id-or-document>...` shows what a stamp would write and the digest of that exact review. It never writes and talks to no hub, so any agent may run it. */
export function runSpecsStampPlan(args: readonly string[], root: string, config: SpecsConfig, io: SpecsOutput = output): number {
  if (!args.length || args.some(arg => arg.startsWith("-"))) { io.error(STAMP_PLAN_USAGE); return 1; }
  if (!stampTargets(args)) {
    io.error("ahub: specs: use distinct plain names for at most 32 documents, or run ahub specs stamp in your own terminal");
    return 1;
  }
  try {
    const engine = new SpecsEngine(root, config), plan = engine.stampPlan(args);
    if (plan.refusals.length) {
      for (const refusal of plan.refusals) io.error(terminalText(`ahub: specs: ${refusal}`));
      io.error("ahub: specs: no plan was made; nothing was written");
      return 1;
    }
    const short = (sha: string | null) => sha === null ? "none" : sha.slice(0, 12);
    io.out(terminalText(`stamp plan against HEAD ${plan.head}:`));
    for (const row of plan.rows) {
      io.out(terminalText(`  ${row.path}${row.document ? ` (${row.document})` : ""}: ${short(row.from)} -> ${short(row.to)}${row.from === row.to ? " (already this stamp)" : ""}`));
      io.out(terminalText(`    covers: ${row.paths.join(", ")}`));
    }
    const changing = plan.rows.filter(row => row.from !== row.to);
    if (!changing.length) { io.out("specs: every named document already holds this stamp; nothing to apply"); return 0; }
    const prepared = prepareStamps(engine.rootPath, changing);
    if (typeof prepared === "string") { io.error(terminalText(`ahub: specs: ${prepared}; nothing can be applied`)); return 1; }
    io.out(`plan digest: ${stampPlanDigest(engine.rootPath, plan.head, plan.rows, prepared)}`);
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
  authorize?(grant: { digest: string; head: string; documents: number; recheck?: true }): Promise<{ ok: true; peer: string; receipt: string; committed?: true } | { ok: false; error: string }>;
}

const STAMP_USAGE = "usage: ahub specs stamp <id-or-document>... [--yes] | stamp --apply <plan-digest> <id-or-document>...";
/**
 * #1064 offline terminal review and #2253 exact instructed review. The interactive writer
 * remains local. An instructed child has one IPC client for admission and commit.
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
  if (!targets.length || digest !== undefined && (yes || args[0] !== "--apply" || !stampTargets(targets))) { io.error(STAMP_USAGE); return 1; }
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
    io.out(terminalText(`stamp against HEAD ${digest ? plan.head : plan.head.slice(0, 12)}:`));
    for (const row of plan.rows) io.out(terminalText(`  ${row.path}${row.document ? ` (${row.document})` : ""}: ${short(row.from)} -> ${short(row.to)}${row.from === row.to ? " (already this stamp)" : ""}`));
    const changing = plan.rows.filter(row => row.from !== row.to);
    const prepared = prepareStamps(engine.rootPath, changing);
    if (typeof prepared === "string") { io.error(terminalText(`ahub: specs: ${prepared}; nothing was written`)); return 1; }
    if (digest !== undefined) {
      const proof = { digest, head: plan.head, documents: changing.length };
      if (stampPlanDigest(engine.rootPath, plan.head, plan.rows, prepared, digest) !== digest) {
        io.error("ahub: specs: the plan changed since it was reviewed; nothing was written; run ahub specs stamp-plan again");
        return 1;
      }
      const grant = await terminal.authorize!(proof);
      if (!grant.ok) { io.error(terminalText(`ahub: specs: ${grant.error}`)); return 1; }
      const final = changing.length ? await terminal.authorize!({ ...proof, recheck: true }) : grant;
      if (!final.ok || final.peer !== grant.peer || final.receipt !== grant.receipt) {
        io.error(terminalText(`ahub: specs: ${final.ok ? "the instruction changed" : final.error}. Check the working tree before retrying`));
        return 1;
      }
      // A connected instructed child requires the host's commit acknowledgement. An in-process
      // terminal port runs the same synchronous validation against its own grant.
      if (!final.committed) commitReviewedStamp(root, config, targets, proof, () => {});
      const result = changing.length ? `stamped ${changing.length} document${changing.length === 1 ? "" : "s"}` : "every named document already holds this stamp";
      io.out(terminalText(`specs: ${result} at ${plan.head}, run by ${grant.peer} on the person's instruction (receipt ${grant.receipt})`));
      return 0;
    }
    if (!changing.length) {
      io.out("specs: every named document already holds this stamp; nothing to write");
      return 0;
    }
    if (!yes && !await terminal.ask(`Record that you reviewed ${changing.length === 1 ? "this document" : `these ${changing.length} documents`} against HEAD ${plan.head.slice(0, 12)}?`)) {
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
    for (const file of prepared) writeAtomic(file.absolute, file.next, file.mode);
    io.out(`specs: stamped ${changing.length} document${changing.length === 1 ? "" : "s"} at ${plan.head.slice(0, 12)}; review the diff and commit it`);
    return 0;
  } catch (error) {
    io.error(terminalText(`ahub: specs: ${error instanceof Error ? error.message : "stamping unavailable"}; check the repository and specs configuration, then run ahub specs stamp again`));
    return 1;
  }
}
