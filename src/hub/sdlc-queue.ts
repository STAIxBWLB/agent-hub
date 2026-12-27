import { effectiveCheckRuns } from "./ci-check-runs.ts";
import { publicTestIntegrity, parseIssueLabels, readTestIntegrity, testIntegrityBlockers, type TestIntegrity } from "./test-integrity.ts";
import { planConformance, planConformanceBlockers } from "./plan-conformance.ts";
import { evalGapBlockers, evalGateView, readEvalFor, type EvalGate } from "./eval-gate.ts";
import { findingsForHead, findingHead, findingTally, type ReviewFindingSet, type ReviewFindingTally } from "./review-findings.ts";
import { securityPassBlockers, securityPassView, type SecurityPassRecord, type SecurityPassView } from "./security-pass.ts";
import type { CriteriaView } from "./workflow.ts";
import { parsePrEvidence, readSdlcPr, sdlcGh, sdlcStatus, type PrEvidence, type SdlcConfig, type SdlcGh, type SdlcReceipt } from "./sdlc.ts";
export interface DeliveryTask {
  /** Latest owner-reported artifact head; omitted by older library callers. */
  latestHead?: string;
  /** Host-derived verdict binding, never inferred from a mutable lifecycle receipt. */
  approval?: { head?: string; latestHead?: string; mismatch: boolean; current: boolean };
  plan?: { paths?: string[]; out_of_scope?: string[]; revision: number; fingerprint: string; accepted: { repo: string; pr: number; head: string; revision: number; fingerprint: string; paths: string[] }[]; /** #1645 T4: the review scope the plan review recorded, compared against the tier's own minimum. */ planReview?: { scope?: string; reviewers?: number } };
  findings?: readonly ReviewFindingSet[]; id: number; after: number[]; private: boolean; receipt?: SdlcReceipt; phase?: CriteriaView;
  /** #1403 A2: the latest security pass an approving or rejecting verdict recorded, bound to the head it reviewed. */
  securityPass?: SecurityPassRecord;
}
interface MergeQueueRow { /** #1403 A2: required | recorded | not_required | unknown for this PR across its holders; the worst one wins. */ securityPass?: SecurityPassView; evalGate?: EvalGate; testIntegrity?: (TestIntegrity & { task?: number })[]; planConformance?: { task?: number; state: string; outside: number; untouched: number; accepted: boolean }[]; findings?: ReviewFindingTally; pr: number; tasks: number[]; head?: string; private?: true; ready: boolean; blockers: string[]; after: number[]; }
const SECURITY_ORDER: Record<SecurityPassView["state"], number> = { not_required: 0, recorded: 1, unknown: 2, required: 3 };
/** The stricter of two views of the same PR: a holder that left a required pass unrecorded decides the row. */
function worseSecurity(held: SecurityPassView | undefined, next: SecurityPassView): SecurityPassView { return held && SECURITY_ORDER[held.state] >= SECURITY_ORDER[next.state] ? held : next; }
interface MergeConflict { left: number; right: number; files: number; order: "dependency" | "person_required"; }
export interface MergeQueue { repo: string; rows: MergeQueueRow[]; order: number[]; unordered?: number[]; conflicts: MergeConflict[]; complete: boolean; truncated: boolean; }
const validRepo = (value: string) => /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value) && !value.startsWith("-");
const validId = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const parseSnapshot = (reply: { code: number; stdout: string }): { number: number; head: string; base: string; baseHead: string }[] | undefined => {
  try { const data = JSON.parse(reply.stdout); if (reply.code !== 0 || !Array.isArray(data) || data.length > 17 || data.some(p => !validId(p?.number) || typeof p.headRefOid !== "string" || !/^[0-9a-f]{40}$/.test(p.headRefOid) || typeof p.baseRefName !== "string" || !p.baseRefName || p.baseRefName.length > 200 || /[\x00-\x1f\x7f]/.test(p.baseRefName) || typeof p.baseRefOid !== "string" || !/^[0-9a-f]{40}$/.test(p.baseRefOid)) || new Set(data.map(p => p.number)).size !== data.length) return; return data.map(p => ({ number: p.number, head: p.headRefOid, base: p.baseRefName, baseHead: p.baseRefOid })).sort((a, b) => a.number - b.number); }
  catch { return; }
};
const gateIdentity = (p: PrEvidence) => JSON.stringify({ head: p.head, state: p.state, checks: [...p.checks].sort((a, b) => a.name.localeCompare(b.name) || a.state.localeCompare(b.state)), review: p.review, pending: p.pendingReviews, unresolved: p.unresolved, draft: p.draft, base: p.base, baseHead: p.baseHead, pathsComplete: p.pathsComplete, ...(p.issueLabels ? { issue: p.issueLabels.issue, bug: p.issueLabels.labels?.some(name => name.toLowerCase() === "bug") ?? "unknown" } : {}) });
/** The last remote read gathers both open identities and mutable gates in one bounded request. */
async function finalSnapshot(repo: string, evidence: Map<number, PrEvidence>, run: SdlcGh, issues: Map<number, TestIntegrity["applicability"]>): Promise<{ gatesStable: boolean; prs?: ReturnType<typeof parseSnapshot> }> {
  // ponytail: one snapshot verifies at most 32 linked issues; paginate within the same deadline if queues grow.
  if (issues.size > 32) return { gatesStable: false };
  const [owner, name] = repo.split("/");
  const fields = "headRefOid state isDraft baseRefName baseRefOid changedFiles reviewDecision reviewRequests(first:100){nodes{requestedReviewer{__typename}} pageInfo{hasNextPage}} reviewThreads(first:100){nodes{isResolved} pageInfo{hasNextPage}} statusCheckRollup{contexts(first:100){nodes{... on CheckRun{name conclusion status startedAt checkSuite{workflowRun{databaseId runAttempt workflow{resourcePath}}}} ... on StatusContext{context state}} pageInfo{hasNextPage}}}";
  const entries = [...evidence.entries()];
  const issueAlias = (issue: number) => {
    const primary = entries.find(([, value]) => value.issueLabels?.issue === issue);
    return primary ? `queue_i${primary[0]}` : `queue_issue${issue}`;
  };
  const extraIssues = [...issues.keys()].filter(issue => !entries.some(([, value]) => value.issueLabels?.issue === issue));
  const query = `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){pullRequests(first:17,states:OPEN){nodes{number headRefOid baseRefName baseRefOid} pageInfo{hasNextPage}} ${entries.map(([id, before]) => `queue_p${id}:pullRequest(number:${id}){${fields}}${before.issueLabels ? ` queue_i${id}:issue(number:${before.issueLabels.issue}){number labels(first:100){nodes{name} pageInfo{hasNextPage}}}` : ""}`).join(" ")} ${extraIssues.map(issue => `${issueAlias(issue)}:issue(number:${issue}){number labels(first:100){nodes{name} pageInfo{hasNextPage}}}`).join(" ")}}}`;
  try {
    const reply = await run(["api", "graphql", "-f", `query=${query}`, "-f", `owner=${owner}`, "-f", `name=${name}`]);
    if (reply.code !== 0) return { gatesStable: false };
    const data = JSON.parse(reply.stdout);
    if (data.errors || !data.data?.repository) return { gatesStable: false };
    const open = data.data.repository.pullRequests;
    const prs = parseSnapshot({ code: 0, stdout: JSON.stringify(open?.nodes) });
    if (!prs || open?.pageInfo?.hasNextPage !== false) return { gatesStable: false, prs };
    for (const [id, before] of entries) {
      const p = data.data.repository[`queue_p${id}`];
      const threads = p?.reviewThreads, reviews = p?.reviewRequests, checks = p?.statusCheckRollup === null ? { nodes: [], pageInfo: { hasNextPage: false } } : p?.statusCheckRollup?.contexts;
      if (threads?.pageInfo?.hasNextPage !== false || reviews?.pageInfo?.hasNextPage !== false || checks?.pageInfo?.hasNextPage !== false || !Array.isArray(threads.nodes) || threads.nodes.length > 100 || threads.nodes.some((n: { isResolved?: unknown }) => typeof n?.isResolved !== "boolean") || !Array.isArray(reviews.nodes) || !Array.isArray(checks.nodes) || checks.nodes.length > 100) return { gatesStable: false, prs };
      const after = parsePrEvidence({ ...p, files: before.paths.map(path => ({ path })), statusCheckRollup: effectiveCheckRuns(checks.nodes), reviewRequests: reviews.nodes, unresolvedThreads: threads.nodes.filter((n: { isResolved: boolean }) => !n.isResolved).length });
      if (before.issueLabels) after.issueLabels = { issue: before.issueLabels.issue, labels: parseIssueLabels(data.data.repository[`queue_i${id}`], before.issueLabels.issue) ?? null };
      if (gateIdentity(before) !== gateIdentity(after)) return { gatesStable: false, prs };
    }
    for (const [issue, expected] of issues) {
      const labels = parseIssueLabels(data.data.repository[issueAlias(issue)], issue);
      const current = labels === undefined ? "unknown" : labels.some(name => name.toLowerCase() === "bug") ? "bug" : "not_bug";
      if (current !== expected) return { gatesStable: false, prs };
    }
    return { gatesStable: true, prs };
  } catch { return { gatesStable: false }; }
}
/** Fixed metadata-only reads; local claims and unknown dependency evidence never become merge approval. */
export async function readMergeQueue(repo: string, config: SdlcConfig, tasks: DeliveryTask[], run: SdlcGh = sdlcGh, readableMetadata?: (path: string) => boolean): Promise<MergeQueue> {
  if (!validRepo(repo)) throw new Error("merge queue requires owner/repository");
  const result: MergeQueue = { repo, rows: [], order: [], conflicts: [], complete: false, truncated: false };
  const deadline = performance.now() + 20_000;
  const bounded: SdlcGh = (args, timeout, cwd, cap) => { const remaining = deadline - performance.now(); return remaining > 0 ? run(args, Math.min(timeout ?? 10_000, remaining), cwd, cap) : Promise.resolve({ code: 1, stdout: "" }); };
  const listArgs = ["pr", "list", "--repo", repo, "--state", "open", "--limit", "17", "--json", "number,headRefOid,baseRefName,baseRefOid"];
  const initialPrs = parseSnapshot(await bounded(listArgs)); if (!initialPrs) return result;
  result.truncated = initialPrs.length > 16; const ids = initialPrs.slice(0, 16).map(pr => pr.number);
  const sameRepo = (value: unknown) => typeof value === "string" && value.toLowerCase() === repo.toLowerCase();
  const evidence = new Map<number, PrEvidence>(), links = new Map<number, DeliveryTask[]>();
  const issueApplicability = new Map<number, TestIntegrity["applicability"]>();
  for (const pr of ids) {
    const holders = tasks.filter(t => sameRepo(t.receipt?.repo) && t.receipt?.pr === pr); links.set(pr, holders);
    const row: MergeQueueRow = { pr, tasks: holders.some(t => t.private) ? [] : holders.map(t => t.id), ready: false, blockers: [], after: [] }; result.rows.push(row);
    if (holders.some(t => t.private)) { row.private = true; if (config.mode !== "off") row.planConformance = [{ state: "unknown", outside: 0, untouched: 0, accepted: false }]; row.blockers.push("private lifecycle evidence unavailable"); continue; }
    const read = await readSdlcPr(holders[0]?.receipt ?? { stage: config.stages[0] ?? "spec", repo, pr }, bounded, config.mode !== "off");
    if (!read || read.state !== "OPEN") { row.blockers.push("current PR evidence unknown or no longer open"); continue; }
    evidence.set(pr, read); row.head = read.head;
    for (const holder of holders) {
      const items = findingsForHead(holder.findings ?? [], findingHead(holder.receipt, read));
      if (!items.length) continue;
      const tally = findingTally(items);
      row.findings ??= findingTally([]);
      for (const key of Object.keys(tally) as (keyof ReviewFindingTally)[]) row.findings[key] = (row.findings[key] ?? 0) + (tally[key] ?? 0);
    }
    if (!read.pathsComplete) row.blockers.push("PR file coverage is incomplete or unknown");
    if (read.draft !== false) row.blockers.push("PR is draft or draft status is unknown");
    if (!read.base) row.blockers.push("PR target branch is unknown");
    const linked = holders.length ? holders : [undefined];
    if (config.mode === "enforce" && row.findings?.openImportant) row.blockers.push("open important review findings: " + row.findings.openImportant);
    for (const holder of linked) {
      const conformance = holder?.plan ? { ...planConformance(holder.plan.paths, read, holder.plan.out_of_scope), accepted: holder.plan.accepted.some(item => item.repo === holder.receipt?.repo && item.pr === holder.receipt?.pr && item.head === read.head && item.revision === holder.plan!.revision && item.fingerprint === holder.plan!.fingerprint && JSON.stringify([...item.paths].sort()) === JSON.stringify([...read.paths].sort())) } : undefined;
      if (holder && conformance && config.mode !== "off") (row.planConformance ??= []).push({ task: holder.id, state: conformance.state, outside: conformance.outside.length, untouched: conformance.untouched.length, accepted: conformance.accepted });
      const rawIntegrity = config.mode !== "off" && holder?.receipt ? await readTestIntegrity(holder.receipt, read, bounded) : undefined;
      if (rawIntegrity && holder?.receipt?.issue) {
        const issue = holder.receipt.issue, before = issueApplicability.get(issue);
        issueApplicability.set(issue, before !== undefined && before !== rawIntegrity.applicability ? "unknown" : rawIntegrity.applicability);
      }
      const integrity = rawIntegrity ? publicTestIntegrity(rawIntegrity, readableMetadata) : undefined;
      if (integrity) (row.testIntegrity ??= []).push({ task: holder!.id, ...integrity });
      row.blockers.push(...sdlcStatus(config, holder?.receipt, read, holder?.phase).blockers);
      const approved = holder?.receipt?.reviewedHead, binding = holder?.approval;
      if (holder?.latestHead !== undefined && holder.latestHead !== approved) row.blockers.push("latest reported head differs from approved head");
      if (binding && (!binding.current || binding.mismatch || !binding.head || binding.head !== approved
        || holder?.latestHead !== undefined && binding.head !== holder.latestHead
        || binding.latestHead !== undefined && binding.head !== binding.latestHead)) row.blockers.push("approval is not current at the latest reported head");
      // #481 S5: the eval check itself is a required check inside sdlcStatus; its recorded pass rate and suite are read once per PR here.
      if (!row.evalGate) {
        const gate = evalGateView(config, read, await readEvalFor(config, read, repo, bounded));
        if (gate) { row.evalGate = gate; if (config.mode === "enforce") row.blockers.push(...evalGapBlockers(gate)); }
      }
      if (config.mode === "enforce") row.blockers.push(...planConformanceBlockers(conformance), ...testIntegrityBlockers(integrity));
      // #1403 A2: readable from the same complete inventory; a PR with several holders shows the strictest state. `unknown` is never softened to `not_required`.
      const security = config.mode !== "off" ? securityPassView(config.security, read, holder?.securityPass) : undefined;
      if (security) row.securityPass = worseSecurity(row.securityPass, security);
    }
  }
  if (config.mode === "enforce") for (const row of result.rows) row.blockers.push(...securityPassBlockers(row.securityPass));
  const dependencyEvidence = new Map<number, PrEvidence | undefined>(); let dependencyReads = 0;
  for (const row of result.rows) {
    if (row.private) continue;
    for (const holder of links.get(row.pr) ?? []) for (const id of holder.after) {
      const dependency = tasks.find(t => t.id === id);
      if (!dependency || dependency.private || !dependency.receipt || !sameRepo(dependency.receipt.repo) || !validId(dependency.receipt.pr)) { row.blockers.push("dependency merge evidence unknown or private"); continue; }
      const pr = dependency.receipt.pr;
      if (pr === row.pr) continue; // task dependency within this same artifact
      if (ids.includes(pr)) { row.after.push(pr); row.blockers.push("dependency PR is still open"); continue; }
      if (!dependencyEvidence.has(pr) && dependencyReads < 8) { dependencyReads++; dependencyEvidence.set(pr, await readSdlcPr(dependency.receipt, bounded)); }
      const read = dependencyEvidence.get(pr);
      if (!read || read.state !== "MERGED" || !read.mergeCommit) row.blockers.push("dependency PR merge is not verified");
    }
    row.after = [...new Set(row.after)].sort((a, b) => a - b);
  }
  const reaches = (from: number, target: number, seen = new Set<number>()): boolean => {
    if (seen.has(from)) return false; seen.add(from);
    return (result.rows.find(r => r.pr === from)?.after ?? []).some(before => before === target || reaches(before, target, seen));
  };
  for (let i = 0; i < result.rows.length; i++) for (const right of result.rows.slice(i + 1)) {
    const left = result.rows[i]!, a = evidence.get(left.pr), b = evidence.get(right.pr); if (!a || !b || !a.base || a.base !== b.base) continue;
    const files = new Set(a.paths.filter(path => b.paths.includes(path))).size; if (!files) continue;
    const ordered = reaches(left.pr, right.pr) || reaches(right.pr, left.pr);
    result.conflicts.push({ left: left.pr, right: right.pr, files, order: ordered ? "dependency" : "person_required" });
    if (!ordered) { left.blockers.push("touching PRs require a person order"); right.blockers.push("touching PRs require a person order"); }
  }
  const remaining = new Set(ids);
  while (remaining.size) {
    const next = result.rows.filter(r => remaining.has(r.pr) && r.after.every(pr => !remaining.has(pr))).map(r => r.pr).sort((a, b) => a - b);
    if (!next.length) { for (const row of result.rows.filter(r => remaining.has(r.pr))) row.blockers.push("artifact dependency cycle requires a person"); break; }
    for (const pr of next) { remaining.delete(pr); result.order.push(pr); }
  }
  const touchingCoverageUnknown = result.rows.some(row => evidence.get(row.pr)?.pathsComplete !== true || !evidence.get(row.pr)?.base);
  const personOrder = new Set(result.conflicts.filter(conflict => conflict.order === "person_required").flatMap(conflict => [conflict.left, conflict.right]));
  const unresolvedOrder = new Set([...remaining, ...personOrder]);
  for (const row of result.rows) if (result.truncated || touchingCoverageUnknown || [...personOrder].some(pr => reaches(row.pr, pr))) unresolvedOrder.add(row.pr);
  if (unresolvedOrder.size) { result.unordered = ids.filter(pr => unresolvedOrder.has(pr)); result.order = result.order.filter(pr => !unresolvedOrder.has(pr)); }
  for (const row of result.rows) { if (result.truncated) row.blockers.push("open PR coverage truncated; touching order unknown"); if (touchingCoverageUnknown) row.blockers.push("open PR file coverage incomplete; touching order unknown"); row.blockers = [...new Set(row.blockers)]; row.ready = !row.private && !row.blockers.length; }
  result.complete = !result.truncated && !remaining.size && !touchingCoverageUnknown && !personOrder.size;
  // Empty/private-only snapshots have no intervening remote reads and offer no private PR evidence.
  if (evidence.size) {
    const finalRead = await finalSnapshot(repo, evidence, bounded, issueApplicability);
    const gatesStable = finalRead.gatesStable;
    const finalPrs = finalRead.prs;
    if (!gatesStable || !finalPrs || JSON.stringify(finalPrs) !== JSON.stringify(initialPrs) || finalPrs.some(pr => evidence.has(pr.number) && (evidence.get(pr.number)?.head !== pr.head || evidence.get(pr.number)?.base !== pr.base || evidence.get(pr.number)?.baseHead !== pr.baseHead))) {
      result.complete = false; result.order = []; result.unordered = ids;
      for (const row of result.rows) { row.ready = false; row.blockers.push("open PR set changed or could not be reverified"); }
    }
  }
  return result;
}
