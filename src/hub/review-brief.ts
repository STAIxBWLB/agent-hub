import { spawnSync } from "node:child_process";
import { checkStructureBudget, updateStructureBaseline, type StructureRules } from "./structure-budget.ts";
import { parseStructureBaseline, scanStructureRevision } from "./structure-scan.ts";
import type { CodeFactResult, CodeSymbol } from "./code-facts.ts";
import { renderLeanDelta, type LeanDelta } from "./lean-quality-delta.ts";
import type { LeanReview } from "./lean-review.ts";
import { looksSecret } from "@staix/agent-mem";
import { CORE_CONTRACT, buildPacket, coverageGap as coreCoverageGap } from "@staix/agent-review/core";
import { assertArevContract } from "./arev-range.ts";
import { packetHasPrivatePath, recordHubReview, type HubReviewRecord, type LedgerOutcome } from "./review-ledger.ts";
import { sanitize } from "./envelope.ts";
import { childEnv } from "./child-process.ts";
import { hubGitSync } from "./git.ts";
import { symbolsOverlap } from "./symbol-normalizer.ts";
import type { SpecTaskReport } from "./board.ts";
import type { ReviewFinding } from "./review-findings.ts";
import type { ReviewAnchorStatus } from "./review-anchor.ts";

/** Read-time placement only; the stored finding and its selectors remain unchanged. */
export function renderFindingAnchor(finding: ReviewFinding, placement: ReviewAnchorStatus): string {
  const anchor = finding.anchor;
  if (!anchor) return "";
  if (placement.status === "unavailable") return "Anchor: unavailable; reopen the task review to inspect current public material.";
  const range = placement.status === "outdated" ? undefined : placement.range ?? anchor.selectors.find(selector => selector.kind === "lineRange");
  const location = anchor.path + (range ? `:${range.startLine}-${range.endLine}` : "");
  const quotes = anchor.selectors.flatMap(selector => selector.kind === "textQuote" ? [selector.exact] : []);
  return sanitize([`Anchor: ${location} (${placement.status})`, ...quotes.map(quote => `> ${quote.replace(/\n/g, "\n> ")}`)].join("\n"));
}

/**
 * #520: the review brief ahub builds itself, in place of `ocr delegate preview` and `rule`. Every reviewer gets the same
 * one: the changed files of the head against its review target, the files left out and why, the review rules
 * that apply to each file, and the files the plain name list shows that the brief does not. The head and the merge base are
 * full commit ids and the list does not depend on any checkout's state, so the same pair always gives the same brief. Only
 * git is read, bounded; nothing here touches the board.
 */
export interface BriefFile { path: string; status: string; oldPath?: string; insertions?: number; deletions?: number }
interface BriefExcluded { path: string; status: string; oldPath?: string; reason: string }
export interface ReviewBrief {
  /** Advise mode: alean guidance. Stored task symbols come from the same alean read, bound to the stored or staged head. */
  leanSymbols?: ReviewBrief["symbols"];
  leanQuality?: LeanDelta;
  symbols?: { state: "known" | "unknown"; provider?: "alean"; reason?: "unsupported version" | "shortened answer" | "tree too large"; version?: string; complete?: boolean; files: {path:string; symbols:CodeSymbol[]}[]; planned: string[]; unplanned: string[]; unseen: string[] };
  head: string;
  /** The reported PR target commit, or the default branch for an unlinked review or lifecycle off. */
  base: string;
  baseRef?: string;
  mergeBase: string;
  reviewable: BriefFile[];
  excluded: BriefExcluded[];
  /** Changes left out by the privacy policy, both sides of a move included; counted, never named. */
  withheld: number;
  /** The packet contains a policy-private path that makes the ledger skip the entire subject. */
  ledgerSkipsPrivatePaths?: true;
  /** Rule files by name (REVIEW.md, then `ahub-review-rules` attribute values) with their text at the merge base. */
  rules: { source: string; text: string }[];
  /** Configured rule files the brief could not load, with why: the reviewer reads them in the repository. */
  rulesMissing: { source: string; reason: string }[];
  /** Reviewable paths grouped by the rule sources that apply to them. */
  ruleGroups: { sources: string[]; paths: string[] }[];
  /** Paths in the plain name list of the range that the brief does not list: read them directly. */
  unlisted: string[];
  /** #1645 T4: the tier this head was filed at and what it still owes, already rendered by `risk-tier.ts`; absent without a `[risk]` table. */
  risk?: string;
  structure?: string[];
}

/** A bounded, public summary of the design specs affected by one exact task head. */
export function renderSpecTaskReport(report: SpecTaskReport): string {
  const head = /^[0-9a-f]{40}$/.test(report.head) ? report.head : "unknown";
  const lines = [`Design specs at ${head}:`];
  if (!report.complete) lines.push(`Spec inspection incomplete${report.reason ? `: ${report.reason}` : "; coverage is unknown"}.`);
  if (report.errors > 0) lines.push(`spec errors: ${report.errors}; run ahub specs check.`);
  for (const spec of report.unchanged.slice(0, 20)) {
    const label = `${spec.id}${spec.path ? ` (${spec.path})` : ""}`;
    lines.push(`spec not updated: ${label}${spec.reason ? `; acknowledged: ${spec.reason}` : ""}`);
  }
  for (const spec of report.changed.slice(0, 20)) lines.push(`spec updated: ${spec.id}${spec.path ? ` (${spec.path})` : ""}`);
  if (report.truncated || report.unchanged.length > 20 || report.changed.length > 20) lines.push("Spec report truncated; run ahub specs check for the full report.");
  if (report.complete && report.errors === 0 && report.unchanged.length === 0 && report.changed.length === 0) lines.push("No covering specs were found for the changed files.");
  return sanitize(lines.join("\n"));
}
interface BriefPolicy { privatePath(path: string): boolean; nameable(text: string): boolean; structureRules?(config: unknown): StructureRules | undefined; lean?: LeanReview }

const MAX_FILES = 500, RULE_BYTES = 32_000, MAX_RULE_FILES = 8, CAUSE_CHARS = 200;
const LOCKFILES = new Set(["bun.lock", "bun.lockb", "package-lock.json", "yarn.lock", "pnpm-lock.yaml", "Cargo.lock", "poetry.lock", "uv.lock", "go.sum", "composer.lock", "Gemfile.lock"]);
const HEX = /^[0-9a-f]{7,40}$/i;

/** Every diff of the brief reads attributes from the trusted tree, never the checkout (a head's `* -diff` cannot mark its own files binary). */
const attrFrom = (source?: string) => source ? [`--attr-source=${source}`] : [];
const git = (cwd: string, args: string[]) => hubGitSync(["-C", cwd, ...args], { encoding: "utf8", env: childEnv(process.env), maxBuffer: 16 * 1024 * 1024, timeout: 15_000 });

/**
 * The changes of `HEAD...head` as groups: one path, or both sides of a rename or copy. A caller that must not show a
 * private file withholds a whole group when any side is private, so content never shows up under a public name.
 * ponytail: git's 50% similarity decides what counts as a move.
 */
export function changedPathGroups(cwd: string, head: string, base = "HEAD", attrSource?: string, scope: "cwd" | "repository" = "cwd"): { status: string; paths: string[] }[] | undefined {
  const r = git(cwd, [...attrFrom(attrSource), "diff", "--no-ext-diff", "--no-textconv", scope === "cwd" ? "--relative" : "--no-relative", "-M", "-C", "--find-copies-harder", "--name-status", "-z", `${base}...${head}`, "--"]);
  if (r.status !== 0 || typeof r.stdout !== "string") return undefined;
  const fields = r.stdout.split("\0"), groups: { status: string; paths: string[] }[] = [];
  for (let i = 0; i < fields.length - 1;) {
    const status = fields[i++]!, sides = /^[RC]/.test(status) ? 2 : 1;
    groups.push({ status, paths: fields.slice(i, i + sides) }); i += sides;
  }
  return groups;
}

interface ResolvedReviewRange { prefix: string; commit: string; from: string; baseHead: string; mergeBase: string }

/** The range `head` is reviewed against: the remote's default branch, or exactly `base` when the caller names one (#2134: the base a PR records). */
export function resolveReviewRange(cwd: string, head: unknown, base?: string): ResolvedReviewRange | { unavailable: string } {
  if (typeof head !== "string" || !HEX.test(head)) return { unavailable: "the task names no commit" };
  const full = git(cwd, ["rev-parse", "--show-prefix", "--verify", "-q", `${head}^{commit}`]);
  if (full.status !== 0 || typeof full.stdout !== "string") return { unavailable: `commit ${head} is not in this checkout` };
  const output = full.stdout.trimEnd();
  const separator = output.lastIndexOf("\n");
  const prefix = output.slice(0, separator);
  const commit = output.slice(separator + 1);
  if (separator < 0 || !HEX.test(commit)) return { unavailable: "Git returned an invalid review range" };
  // A reliable base only: the remote's default branch. This checkout may already be on the reviewed head.
  for (const from of base === undefined ? ["origin/HEAD", "origin/main", "origin/master"] : [base]) {
    const resolved = git(cwd, ["rev-parse", "--verify", "-q", `${from}^{commit}`]);
    if (resolved.status !== 0 || typeof resolved.stdout !== "string") continue;
    const baseHead = resolved.stdout.trim();
    const shared = git(cwd, ["merge-base", baseHead, commit]);
    if (shared.status !== 0 || typeof shared.stdout !== "string") return { unavailable: `commit ${head} shares no history with ${from}` };
    return { prefix, commit, from, baseHead, mergeBase: shared.stdout.trim() };
  }
  if (base !== undefined) return { unavailable: `base commit ${base} is not in this checkout` };
  return { unavailable: "no default branch (origin/HEAD, origin/main or origin/master) to compare with" };
}

/**
 * #1874 V4: the file list, exclusions and rule groups come from the AREV packet core for the same head and merge base, so a
 * hub brief and `arev packet` cannot disagree. The hub keeps its own inventory for what only it knows: the privacy policy
 * (a path it withholds is never named), the old name of a move, the plain name-list cross-check and the rule texts it screens.
 * A private task builds no packet: it keeps the hub-local classification below and nothing is read or written by AREV for it.
 * ponytail: the packet builds every file patch in memory (one git call per reviewable file, 8 MiB total), which the local
 * classification did not; a core export that lists the files without patches is the upgrade if brief latency shows it.
 */
// AREV 0.25 checks the literal branch name, but validPrBaseRef is not a core export.
function validTargetBranch(cwd: string, name: string): boolean {
  if (name.startsWith("-") || name.startsWith("@{-") || /[\p{Cc}\p{Cf}]/u.test(name)) return false;
  const checked = git(cwd, ["check-ref-format", "--branch", name]);
  return checked.status === 0 && checked.stdout.replace(/\r?\n$/, "") === name;
}

// AREV checks a named PR against origin/<branch>. Preserve the historical packet
// identity on the default branch, whose name was never part of the packet.
function packetBaseRef(cwd: string, name: string): string | undefined {
  for (const ref of ["origin/HEAD", "origin/main", "origin/master"]) {
    const resolved = git(cwd, ["rev-parse", "--symbolic-full-name", "--verify", "-q", ref]);
    if (resolved.status === 0) return resolved.stdout.trim() === `refs/remotes/origin/${name}` ? undefined : name;
  }
  return name;
}

interface BriefOptions { target?: HubReviewRecord["target"]; private?: boolean; pr?: number; buildPacket?: typeof buildPacket; contract?: string }

export function buildReviewBrief(cwd: string, head: unknown, policy: BriefPolicy, options: BriefOptions = {}): ReviewBrief | { unavailable: string } {
  const target = options.target === "default" ? undefined : options.target;
  if (target === null || target && (!target.baseRef || !/^[a-f0-9]{40}$/.test(target.baseHead))) return { unavailable: "PR target is unknown. Refresh the task with ahub sdlc status <id>" };
  const range = resolveReviewRange(cwd, head, target?.baseHead);
  if ("unavailable" in range) return range;
  const { commit, from, baseHead, mergeBase } = range;
  // Unlike AREV 0.25, looksSecret does not exempt lowercase words ending in prose punctuation.
  if (target?.baseRef && looksSecret(target.baseRef))
    return { unavailable: "invalid PR target branch for hub review. The hub's secret screen is stricter than AREV's and can reject a valid name. Use a branch name without credential-like text, then refresh with ahub sdlc status <id>" };
  if (target?.baseRef && !validTargetBranch(cwd, target.baseRef))
    return { unavailable: "invalid PR target branch. Correct the PR base branch on GitHub, then refresh with ahub sdlc status <id>" };
  const baseRef = target?.baseRef && packetBaseRef(cwd, target.baseRef);
  if (target) {
    const tracked = resolveReviewRange(cwd, head, baseRef ? `refs/remotes/origin/${baseRef}` : undefined);
    if ("unavailable" in tracked || tracked.mergeBase !== mergeBase) return { unavailable: "fetch the PR target branch in this checkout and refresh status" };
  }
  const groups = changedPathGroups(cwd, commit, baseHead, mergeBase);
  if (!groups) return { unavailable: `the changes of ${head} could not be read` };
  if (!groups.length) return { unavailable: `commit ${head} has no changes against ${from}` };
  const shown = groups.filter(g => !g.paths.some(path => policy.privatePath(path) || !policy.nameable(path)));
  if (shown.length > MAX_FILES) return { unavailable: `${shown.length} changed files, over the brief's ${MAX_FILES}` };
  let withheld = groups.length - shown.length;
  const classified = options.private ? classifyLocally(cwd, commit, from, mergeBase, shown, head) : classifyWithPacket(cwd, commit, from, mergeBase, shown, head, policy, options, baseRef);
  if ("unavailable" in classified) return classified;
  const { reviewable, excluded, scopedRules, ledgerSkipsPrivatePaths } = classified;
  withheld += classified.withheld;
  const ruleText = new Map<string, string>(), rulesMissing = new Map<string, string>();
  const readRule = (source: string): boolean => {
    if (ruleText.has(source)) return true;
    if (rulesMissing.has(source)) return false;
    // A private or non-nameable rule path is not named either: it is left out silently.
    if (policy.privatePath(source) || !policy.nameable(source)) return false;
    if (ruleText.size >= MAX_RULE_FILES) { rulesMissing.set(source, `over the brief's ${MAX_RULE_FILES} rule files`); return false; }
    const r = git(cwd, ["show", `${mergeBase}:${source}`]);
    if (r.status !== 0 || typeof r.stdout !== "string") { rulesMissing.set(source, "not found at the merge base"); return false; }
    // Screened whole, before any cut: a rule file that matches a private-data pattern is named but not shown.
    if (!policy.nameable(r.stdout)) { ruleText.set(source, "(withheld: it matches a private-data pattern; read it in the repository)"); return true; }
    const bytes = Buffer.from(r.stdout, "utf8");
    ruleText.set(source, bytes.length > RULE_BYTES ? `${bytes.subarray(0, RULE_BYTES).toString("utf8")}\n[cut at ${RULE_BYTES} bytes]` : r.stdout);
    return true;
  };
  const root = readRule("REVIEW.md");
  const byKey = new Map<string, { sources: string[]; paths: string[] }>();
  for (const file of reviewable) {
    // The rules of every side apply, so a move out of a scoped directory keeps its rule file.
    const scoped = scopedRules(file);
    const sources = [...(root ? ["REVIEW.md"] : []), ...scoped.filter(readRule)];
    const key = sources.join("\0");
    (byKey.get(key) ?? byKey.set(key, { sources, paths: [] }).get(key)!).paths.push(file.path);
  }
  for (const m of classified.missing) if (!policy.privatePath(m.source) && policy.nameable(m.source) && !ruleText.has(m.source) && !rulesMissing.has(m.source)) rulesMissing.set(m.source, m.reason);
  // Cross-check with the plain name list (no rename detection), as OCR's list is checked against the PR's.
  const plain = git(cwd, [...attrFrom(mergeBase), "diff", "--relative", "--no-renames", "--name-only", "-z", `${from}...${commit}`, "--"]);
  if (plain.status !== 0 || typeof plain.stdout !== "string") return { unavailable: `the name list of ${head} could not be read` };
  const listed = new Set(shown.flatMap(g => g.paths)), hidden = new Set(groups.filter(g => !shown.includes(g)).flatMap(g => g.paths));
  const unlisted = plain.stdout.split("\0").filter(path => path && !listed.has(path) && !hidden.has(path));
  const structure = reviewStructure(cwd, mergeBase, commit, policy);
  return { ...(structure?.length ? { structure } : {}), head: commit, base: from, ...(baseRef && { baseRef }), mergeBase, reviewable, excluded, withheld, ...(ledgerSkipsPrivatePaths ? { ledgerSkipsPrivatePaths } : {}), rules: [...ruleText].map(([source, text]) => ({ source, text })), rulesMissing: [...rulesMissing].map(([source, reason]) => ({ source, reason })), ruleGroups: [...byKey.values()], unlisted };
}

/** Use the brief's changed-path inventory to decide whether its subject can be recorded. */
export function recordHubReviewFromBrief(cwd: string, input: HubReviewRecord, policy: BriefPolicy): LedgerOutcome {
  if (input.pr !== undefined && !input.target) return { kind: "skipped", why: `PR target is unknown. Refresh with ahub sdlc status ${input.task} before reviewing again.` };
  const brief = buildReviewBrief(cwd, input.head, policy, { pr: input.pr, target: input.target });
  if ("unavailable" in brief) throw new Error(`the review brief is unavailable (${brief.unavailable}); nothing was recorded`);
  // ponytail: public subjects build the packet again for recording. The upgrade is passing a validated brief packet bundle to the recorder.
  return recordHubReview(input, { cwd, base: brief.base, baseRef: brief.baseRef, privatePath: policy.privatePath, hasWithheldPaths: brief.withheld > 0 || brief.ledgerSkipsPrivatePaths === true });
}

interface Classified { reviewable: BriefFile[]; excluded: BriefExcluded[]; withheld: number; ledgerSkipsPrivatePaths?: true; scopedRules: (file: BriefFile) => string[]; missing: { source: string; reason: string }[] }
type Shown = { status: string; paths: string[] }[];

/** Hub-local classification, kept for a private task: no AREV packet is built for it. */
function classifyLocally(cwd: string, commit: string, from: string, mergeBase: string, shown: Shown, head: unknown): Classified | { unavailable: string } {
  const counts = numstat(cwd, commit, from, mergeBase);
  // Attributes and rules come from the merge base: a change cannot lift its own review obligations (a head that marks
  // everything generated, or edits REVIEW.md, is still reviewed under the rules it is merging into).
  // Both sides of a move: renaming a reviewed file to a generated or unscoped name must not shed its obligations.
  const attrs = attributes(cwd, mergeBase, [...new Set(shown.flatMap(g => g.paths))]);
  if (!counts || !attrs) return { unavailable: `the file details of ${head} could not be read` };
  const reviewable: BriefFile[] = [], excluded: BriefExcluded[] = [];
  for (const g of shown) {
    const path = g.paths.at(-1)!, count = counts.get(path);
    const sides = { status: g.status[0]!, ...(g.paths.length === 2 ? { oldPath: g.paths[0]! } : {}) };
    // Excluded only when every side is: a move keeps the source's obligation.
    const sideReason = (p: string) => attrs.get(p)?.generated ? "generated (linguist-generated)" : LOCKFILES.has(p.split("/").at(-1)!) ? "lockfile" : undefined;
    const reasons = g.paths.map(sideReason);
    const reason = count?.binary ? "binary" : reasons.every(Boolean) ? reasons.at(-1) : undefined;
    if (reason) { excluded.push({ path, ...sides, reason }); continue; }
    reviewable.push({ path, ...sides, ...(count && !count.binary ? { insertions: count.insertions, deletions: count.deletions } : {}) });
  }
  // The rules of every side apply, so a move out of a scoped directory keeps its rule file.
  const scopedRules = (file: BriefFile) => [...new Set([file.oldPath, file.path].flatMap(p => { const r = p ? attrs.get(p)?.rules : undefined; return r ? [r] : []; }))];
  return { reviewable, excluded, withheld: 0, scopedRules, missing: [] };
}

/** The AREV packet of the same head and merge base decides which files are reviewable, which are excluded and why (its reason names, verbatim), and which rules apply to each. */
function classifyWithPacket(cwd: string, commit: string, from: string, mergeBase: string, shown: Shown, head: unknown, policy: BriefPolicy, options: BriefOptions, baseRef?: string): Classified | { unavailable: string } {
  try { assertArevContract(options.contract ?? CORE_CONTRACT); }
  catch (error) { return { unavailable: (error as Error).message }; }
  let bundle: ReturnType<typeof buildPacket>;
  try { bundle = (options.buildPacket ?? buildPacket)(cwd, { kind: "range", base: from, head: commit, ...(baseRef && { baseRef }), ...(options.pr === undefined ? {} : { pr: options.pr }) }); }
  catch (error) {
    // AREV's own refusal (over its file or patch limit, an unreadable subject) is the cause a reviewer needs; it is screened first.
    const cause = sanitize(error instanceof Error ? error.message : "unknown error").slice(0, CAUSE_CHARS);
    return { unavailable: policy.nameable(cause) ? `the review packet of ${head} could not be built: ${cause}` : `the review packet of ${head} could not be built (AREV refused the subject ${from}..${commit}; run arev packet for that range in the repository to see why, arev packet --help lists its subject options)` };
  }
  const packet = bundle.packet;
  if (packet.subject.head !== commit || packet.subject.mergeBase !== mergeBase) return { unavailable: `the review packet of ${head} names another head or merge base` };
  const units = new Map(packet.units.map(unit => [unit.path, unit])), omitted = new Map(packet.excluded.map(item => [item.path, item.reason]));
  const reviewable: BriefFile[] = [], excluded: BriefExcluded[] = [];
  let withheld = 0;
  for (const g of shown) {
    const path = g.paths.at(-1)!, unit = units.get(path), reason = omitted.get(path);
    const sides = { status: g.status[0]!, ...(g.paths.length === 2 ? { oldPath: g.paths[0]! } : {}) };
    if (unit) { reviewable.push({ path, ...sides, insertions: unit.insertions, deletions: unit.deletions }); continue; }
    // The core's own deny list withholds a path the hub policy did not: counted, never named.
    if (reason === "denied") { withheld++; continue; }
    if (!reason) return { unavailable: `the review packet of ${head} does not account for every changed file` };
    excluded.push({ path, ...sides, reason });
  }
  // AGENTS.md is the reviewer's instructions in the core, not a hub review rule; REVIEW.md is read by the hub itself.
  const scoped = packet.rules.filter(rule => rule.name !== "REVIEW.md" && rule.name !== "AGENTS.md");
  const scopedRules = (file: BriefFile) => scoped.filter(rule => rule.appliesTo.includes(file.path)).map(rule => rule.name);
  const reasonOf = (reason: string) => reason.startsWith("not found as a file") ? "not found at the merge base" : /^over the limit of (\d+) rule files/.test(reason) ? reason.replace(/^over the limit of (\d+) rule files.*/, "over the brief's $1 rule files") : reason;
  const missing = bundle.rulesMissing.filter(item => item.source !== "REVIEW.md" && item.source !== "AGENTS.md").map(item => ({ source: item.source, reason: reasonOf(item.reason) }));
  return { reviewable, excluded, withheld, ...(packetHasPrivatePath(packet, policy.privatePath) ? { ledgerSkipsPrivatePaths: true } : {}), scopedRules, missing };
}

function reviewStructure(cwd: string, base: string, head: string, policy: BriefPolicy): string[] | undefined {
  if (!policy.structureRules) return;
  try {
    const config = git(cwd, ["show", `${base}:.agenthub/sdlc.toml`]);
    if (config.status !== 0 || typeof config.stdout !== "string") return;
    const rules = policy.structureRules(Bun.TOML.parse(config.stdout));
    if (!rules) return;
    const visible = (path: string) => !policy.privatePath(path) && policy.nameable(path);
    if (!visible(rules.baseline)) return;
    const baselineFile = git(cwd, ["show", `${base}:${rules.baseline}`]);
    const baseline = baselineFile.status === 0 ? parseStructureBaseline(baselineFile.stdout) : undefined;
    const run = (args: string[], input?: string) => {
      const result = hubGitSync(["-C", cwd, ...args], { input, env: childEnv(process.env), maxBuffer: 16 * 1024 * 1024, timeout: 15_000 });
      return result.status === 0 && Buffer.isBuffer(result.stdout) ? result.stdout : undefined;
    };
    const before = scanStructureRevision(rules, base, run, visible);
    const after = before && scanStructureRevision(rules, head, run, visible);
    if (!before || !after) return;
    const previous = updateStructureBaseline(rules, undefined, before);
    const result = checkStructureBudget(rules, previous, after);
    const rows = [...result.findings, ...result.warnings].filter(finding => {
      if (finding.kind === "growth") return baseline && Object.hasOwn(baseline.sizes, finding.path)
        && after.some(file => file.path === finding.path && file.lines > previous.sizes[finding.path]!.lines);
      return !finding.detail.startsWith("Stale ");
    }).map(finding => `- ${finding.path}: ${finding.detail}. ${finding.next}`)
      .filter(line => policy.nameable(line));
    if (!rows.length) return;
    const ripwire = policy.lean ? undefined : Bun.which("ripwire");
    if (ripwire) {
      const range = `--quality-delta=${base}..${head}`;
      const advisory = spawnSync(ripwire, [".", range], { cwd, env: childEnv(process.env), encoding: "utf8", timeout: 5_000, maxBuffer: 16 * 1024 });
      if (advisory.status === 0 && policy.nameable(advisory.stdout)) rows.push(`Ripwire advisory: ripwire . ${range}`);
    }
    return rows;
  } catch {
    return;
  }
}

function numstat(cwd: string, head: string, base: string, attrSource: string): Map<string, { insertions: number; deletions: number; binary: boolean }> | undefined {
  const out = new Map<string, { insertions: number; deletions: number; binary: boolean }>();
  const r = git(cwd, [...attrFrom(attrSource), "diff", "--no-ext-diff", "--no-textconv", "--relative", "-M", "-C", "--find-copies-harder", "--numstat", "-z", `${base}...${head}`, "--"]);
  if (r.status !== 0 || typeof r.stdout !== "string") return undefined;
  // -z: "ins\tdel\tpath\0", or for a move "ins\tdel\t\0old\0new\0"; a binary file has "-" counts.
  const fields = r.stdout.split("\0");
  for (let i = 0; i < fields.length - 1;) {
    const [ins = "", del = "", path = ""] = fields[i++]!.split("\t");
    const target = path || (i++, fields[i++] ?? "");
    out.set(target, { insertions: Number(ins) || 0, deletions: Number(del) || 0, binary: ins === "-" });
  }
  return out;
}

function attributes(cwd: string, source: string, paths: string[]): Map<string, { generated?: boolean; rules?: string }> | undefined {
  const out = new Map<string, { generated?: boolean; rules?: string }>();
  if (!paths.length) return out;
  const r = hubGitSync(["-C", cwd, "check-attr", "-z", "--stdin", `--source=${source}`, "linguist-generated", "ahub-review-rules"], { input: paths.join("\0") + "\0", encoding: "utf8", env: childEnv(process.env), maxBuffer: 4 * 1024 * 1024, timeout: 15_000 });
  if (r.status !== 0 || typeof r.stdout !== "string") return undefined;
  const f = r.stdout.split("\0");
  for (let i = 0; i + 2 < f.length; i += 3) {
    const [path, attr, value] = [f[i]!, f[i + 1]!, f[i + 2]!], entry = out.get(path) ?? {};
    if (attr === "linguist-generated" && (value === "set" || value === "true")) entry.generated = true;
    if (attr === "ahub-review-rules" && value !== "unspecified" && value !== "unset" && value !== "set" && !value.startsWith("/") && !value.split("/").includes("..")) entry.rules = value;
    out.set(path, entry);
  }
  return out;
}

/** One plan name against one changed name: a qualified pair must be equal, otherwise the last segments are. Shared with the console's task detail (#684 2b). */
export const planSymbolMatches = (left: string, right: string): boolean => symbolsOverlap(left, right);
/** Project derived names through the host metadata screen before comparing or rendering them. */
export function withCodeSymbols(brief:ReviewBrief,result:CodeFactResult<CodeSymbol[]>,plan:readonly string[]|undefined,publicMetadataText:(text:string)=>boolean):ReviewBrief {
  const attach = (symbols: NonNullable<ReviewBrief["symbols"]>): ReviewBrief => result.provider === "alean"
    ? { ...brief, leanSymbols: { ...symbols, provider: "alean", ...(result.state === "known" && result.version ? { version: result.version } : {}) } } : { ...brief, symbols };
  const unknown=attach({state:"unknown",files:[],planned:[],unplanned:[],unseen:[]});
  if(result.state!=="known")return result.reason && !result.provider ? attach({state:"unknown",reason:result.reason,files:[],planned:[],unplanned:[],unseen:[]}) : unknown;
  try {
    const paths=new Set(brief.reviewable.map(file=>file.path).filter(path => !result.provider || publicMetadataText(path)));
    const changed=result.value.filter(s=>!s.ambiguous && paths.has(s.path) && publicMetadataText(s.path) && publicMetadataText(s.name) && publicMetadataText(s.kind)
      && (!result.provider || publicMetadataText("symbol:" + s.name + "@" + s.path)));
    const planned=(plan??[]).filter(name=>publicMetadataText(name));
    const matches=planSymbolMatches;
    const names=[...new Set(changed.map(s=>s.name))];
    return attach({state:"known",complete:result.complete!==false && changed.length===result.value.length && brief.withheld===0 && (!result.provider || paths.size===brief.reviewable.length),files:[...paths].map(path=>({path,symbols:changed.filter(s=>s.path===path)})),
      planned:names.filter(name=>planned.some(p=>matches(p,name))),unplanned:names.filter(name=>!planned.some(p=>matches(p,name))),unseen:planned.filter(p=>!names.some(name=>matches(p,name)))});
  } catch { return unknown; }
}

function renderCodeSymbols(brief:ReviewBrief):string[] {
  const symbols=brief.leanSymbols ?? brief.symbols;
  if(!symbols)return [];
  if(symbols.state === "unknown")return [symbols.provider === "alean" ? "Changed symbols: unknown (alean review facts unavailable)." : symbols.reason ? `Changed symbols: unknown (ripwire code facts: ${symbols.reason}).` : "Changed symbols: unknown (optional code facts unavailable)."];
  const lines=[
    symbols.provider === "alean" ? `Changed symbols (alean ${symbols.version ?? "unknown version"}, changed-lines; advisory; change: unknown):` : "Changed symbols (advisory; change: unknown):",
    ...symbols.files.flatMap(file=>file.symbols.length ? file.symbols.map(symbol=>`- ${file.path}: ${symbol.name} (${symbol.kind}, lines ${symbol.line}${symbol.endLine === undefined ? "..unknown" : `..${symbol.endLine}`}; change: unknown)`) : [`- ${file.path}: no changed symbol observed`]),
    `Changed and planned: ${symbols.planned.join(", ") || "none observed"}`,
    `Changed, not planned: ${symbols.unplanned.join(", ") || "none observed"}`,
    `Planned, not seen as changed: ${symbols.unseen.join(", ") || "none observed"}`,
    symbols.provider === "alean" ? "Ceiling: alean reports observed changed-head definitions only; these lists never establish absence, completeness or plan conformance." : "Ceiling: ripwire 0.6.7 does not report deleted symbols; these lists never establish plan conformance.",
  ];
  if(symbols.provider === "alean" && symbols.complete === false)lines.push("Evidence completeness: unknown (alean skipped input or metadata was withheld).");
  return Buffer.byteLength(lines.join("\n"))<=16000 ? lines : ["Changed symbols: unknown (advice exceeds 16000 bytes)."];
}

/** The brief as review text: what every reviewer reads and how it accounts for its coverage. */
export function renderReviewBrief(brief: ReviewBrief): string {
  const file = (f: BriefFile) => `- ${f.oldPath ? `${f.oldPath} -> ` : ""}${f.path} (${f.status}${f.insertions !== undefined ? `, +${f.insertions} -${f.deletions}` : ""})`;
  return [
    `Review brief: head ${brief.head} against ${brief.base} (merge base ${brief.mergeBase}); ${brief.reviewable.length} reviewable, ${brief.excluded.length} excluded${brief.withheld ? `, ${brief.withheld} withheld by the privacy policy` : ""}.`,
    ...(brief.risk ? [brief.risk] : []),
    ...(brief.reviewable.length ? ["Reviewable:", ...brief.reviewable.map(file)] : ["Reviewable: none (record why in the note)."]),
    ...(brief.excluded.length ? ["Excluded (still read their diff when it matters):", ...brief.excluded.map(e => `- ${e.oldPath ? `${e.oldPath} -> ` : ""}${e.path} (${e.status}): ${e.reason}`)] : []),
    ...renderCodeSymbols(brief),
    ...(brief.leanSymbols ? [renderLeanDelta(brief.leanQuality)] : []),
    ...(brief.unlisted.length ? ["Not in the brief's list, read directly:", ...brief.unlisted.map(path => `- ${path}`)] : []),
    ...brief.ruleGroups.filter(g => g.sources.length).map(g => `Rules ${g.sources.join(" + ")} apply to: ${brief.ruleGroups.length === 1 ? "every reviewable file" : g.paths.join(", ")}`),
    ...(brief.rulesMissing.length ? ["Configured rules not loaded (read them in the repository):", ...brief.rulesMissing.map(m => `- ${m.source}: ${m.reason}`)] : []),
    ...(brief.structure?.length ? ["Structure changes:", ...brief.structure] : []),
    ...brief.rules.map(r => `--- ${r.source} ---\n${r.text.trimEnd()}`),
    `Coverage: pass hub_review coverage {reviewed: [paths], skipped: [{path, reason}]} naming every reviewable path above. This is required for an approval recorded in the AREV ledger.`,
  ].join("\n");
}

/** The reviewable paths a verdict's coverage does not account for: reviewed, or skipped with a reason. The packet core defines the rule; the brief supplies its files. */
export function coverageGap(brief: ReviewBrief, coverage: unknown): string[] {
  return coreCoverageGap({ units: brief.reviewable.map(file => ({ path: file.path, status: file.status, insertions: file.insertions ?? 0, deletions: file.deletions ?? 0 })) }, coverage);
}
