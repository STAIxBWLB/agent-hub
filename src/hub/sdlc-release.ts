import { isCompiledCli } from "../cli/self-command.ts";
import type { Task } from "./board.ts";
import type { Release } from "./planning.ts";
import { spawn } from "node:child_process";
import { existsSync, lstatSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { childEnv, stopOwnedProcess } from "./child-process.ts";
import { hubGitSync, hubGitEnv } from "./git.ts";
import { realPath } from "./project.ts";
import type { ReleaseDocsPolicy } from "./sdlc-release-policy.ts";
import type { SdlcGh } from "./sdlc.ts";
// Standalone document evidence does not need lifecycle/review code; load the default remote reader only when used.
let importDiagnosticShown = false;
const sdlcGh: SdlcGh = async (...args) => {
  let reader: typeof import("./sdlc.ts");
  try { reader = await import("./sdlc.ts"); }
  catch {
    if (!importDiagnosticShown) {
      importDiagnosticShown = true;
      try { console.warn("sdlc: release evidence reader unavailable (lifecycle import failed)"); } catch { /* a diagnostic cannot turn unknown evidence into an exception */ }
    }
    return { code: 1, stdout: "" };
  }
  try { return await reader.sdlcGh(...args); }
  catch { return { code: 1, stdout: "" }; }
};
export interface DocEvidence { schemaVersion: 1; head?: string; version?: string; documents: { path?: string; state: "fresh" | "stale" | "nonancestor" | "unknown"; verifiedAgainst?: string; commits?: number; dirty?: boolean }[]; errors: number; fresh: boolean; messages?: string[]; }
type ReleaseReportSource = "package.json" | "release-notes" | "none" | "unknown";
type ReleaseReportDocsSource = "checker" | "none" | "command" | "unknown";
type ProjectChecker = Extract<ReleaseDocsPolicy, { source: "command" }>;
type ReleaseReportAuthorizationState = "matched" | "missing" | "stale" | "unavailable";
export interface ReleaseReportPolicy {
  versionSource: ReleaseReportSource;
  docsSource: ReleaseReportDocsSource;
  authorization: ReleaseReportAuthorizationState;
  version?: string;
  /** Host-only checker selection. Public readiness copies only the policy summary. */
  checker?: ProjectChecker;
}
export interface ReleaseReadiness { /** #1403 A4: the newest security audit as counts only (ref, profile, partial, unit states, finding tallies); never a path, a finding or a blocker. */ securityAudit?: import("./security-audit.ts").AuditSummary; /** #481 AC12: interval, approval-to-release lead time and hotfix rate over shipped releases, filled by Tasks.releaseReadiness. */ releaseMetrics?: ReturnType<typeof releaseMetrics>; releasePolicy?: ReleaseReportPolicy; repo: string; head?: string; version?: string; tag?: string; tagCommit?: string; commits: string[]; mergedPrs: { pr: number; commit: string }[]; documents?: DocEvidence; liveIssues: { id: number; state: "open" | "closed" | "unknown" }[]; blockers: string[]; sourceReady: boolean; native: "unverified"; ready: false; }
export type ReleaseGit = (args: string[]) => { code: number; stdout: string };
interface ReleaseReaders { gh?: SdlcGh; git?: ReleaseGit; docs?: (root: string, timeoutMs: number) => Promise<DocEvidence | undefined>; /** Host-only selected authorization/config metadata; absent preserves standalone package.json behavior. */ reportPolicy?: (head: string, repo: string) => ReleaseReportPolicy | undefined; /** Test seam (#1120): the checker program the default docs reader spawns. */ checker?: string; }
const SHA = /^[0-9a-f]{40}$/;
const VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
/** One identity floor for initial and final remote tag observations. */
function tagMatches(target: unknown, commit: string): boolean {
  const parsed = target as { oid?: unknown; target?: { oid?: unknown } } | null | undefined;
  const oid = parsed?.oid ?? parsed?.target?.oid;
  return typeof oid === "string" && SHA.test(oid) && oid === commit;
}
/** The bundled checker or the candidate's verified regular project checker may run. */
/** #1120: why no evidence could be read, apart from evidence that says the documents are stale. */
type DocEvidenceRead = { evidence: DocEvidence } | { unavailable: string };
const CHECKER_PATH = fileURLToPath(new URL("../../scripts/check-docs.mjs", import.meta.url));
const CHECKER_MISSING = "the documentation checker scripts/check-docs.mjs is missing from the running hub (bundled checker); record consent from a hub started from a checkout or a release that carries the checker (docs/sdlc.md, release preparation)";
function checkerName(command?: ProjectChecker): string {
  return command ? `project checker ${command.path}` : "bundled checker";
}

async function checkerCommand(root: string, command?: ProjectChecker): Promise<string> {
  const { shellQuote } = await import("../cli/shell-quote.ts");
  return command
    ? `cd ${shellQuote(root)} && ${shellQuote(process.execPath)} ${shellQuote(join(root, command.path))} ${shellQuote(root)} --json --committed`
    : `cd ${shellQuote(dirname(dirname(CHECKER_PATH)))} && node scripts/check-docs.mjs --json --committed ${shellQuote(root)}`;
}

export async function documentationRefusal(root: string, evidence?: DocEvidence, command?: ProjectChecker): Promise<string> {
  const message = evidence?.messages?.[0];
  const reason = message ? (await import("./sdlc-release-diagnostics.ts")).releaseDiagnostic(message) : undefined;
  return `${checkerName(command)}${reason ? `: ${reason}` : ""}; run \`${await checkerCommand(root, command)}\`, restamp the stale documents in a committed change, then authorize again`;
}

export function verifiedProjectChecker(root: string, command: ProjectChecker): string | undefined {
  if (!command.blob || !SHA.test(command.blob)) return;
  try {
    const canonical = realPath(root), path = join(canonical, command.path);
    if (realPath(path) !== path || !lstatSync(path).isFile()) return;
    const hash = hubGitSync(["hash-object", "--no-filters", "--", path], {
      cwd: canonical, env: hubGitEnv(process.env, { repositoryIsolation: true }), encoding: "utf8",
      timeout: 1000, maxBuffer: 1024,
    });
    if (hash.status === 0 && hash.stdout?.trim() === command.blob) return path;
  } catch { /* unavailable checkout evidence */ }
}
// used-by: test/check-docs.test.ts (reached through a string run with `bun -e`)
export async function readDocEvidence(root: string, timeoutMs = 10_000): Promise<DocEvidence | undefined> {
  const read = await readDocEvidenceDetailed(root, timeoutMs);
  return "evidence" in read ? read.evidence : undefined;
}
export async function readDocEvidenceDetailed(root: string, timeoutMs = 10_000, checker: string | ProjectChecker = CHECKER_PATH): Promise<DocEvidenceRead> {
  if (isCompiledCli) return { unavailable: "release documentation evidence needs the source-based checker; run the npm build in the release checkout" };
  const command = typeof checker === "string" ? undefined : checker;
  const program = typeof checker === "string" ? checker : verifiedProjectChecker(root, checker);
  if (!program) return Promise.resolve({ unavailable: `project documentation checker ${command!.path} differs from the candidate commit; restore it before running ahub sdlc authorize-release` });
  if (!existsSync(program) && !command) return Promise.resolve({ unavailable: CHECKER_MISSING });
  const failureMessage = async (reason: string) => `${checkerName(command)} did not finish with readable evidence (${reason}). Run \`${await checkerCommand(root, command)}\` to see why, then retry`;
  return new Promise((resolve, reject) => {
    const failed = (reason = "it printed unreadable output") => { void failureMessage(reason).then(unavailable => resolve({ unavailable }), reject); };
    const child = spawn(process.execPath, [program, root, "--json", "--committed"], { cwd: root, env: childEnv(), detached: true, stdio: ["ignore", "pipe", "ignore"] });
    let output = "", stopped: string | undefined;
    const stop = (reason: string) => {
      if (stopped) return;
      stopped = reason; // The termination signal must not mask a timeout or the output limit.
      output = "";
      void stopOwnedProcess(child, { group: true }).catch(() => {});
    };
    const limit = Math.max(1, Math.min(10_000, timeoutMs));
    const timer = setTimeout(() => stop(`it timed out after ${limit} ms`), limit);
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", chunk => {
      if (stopped) return;
      output += chunk;
      if (Buffer.byteLength(output) > 256 * 1024) stop("it printed unreadable output exceeding 256 KiB");
    });
    child.once("error", () => { clearTimeout(timer); stopped ??= "it could not start"; });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      if (stopped) return failed(stopped);
      if (signal) return failed(`it crashed with signal ${signal}`);
      if (code !== 0 && code !== 1) return failed(`it crashed with exit code ${code}`);
      try {
        const data = JSON.parse(output);
        if (data.schemaVersion !== 1 || !Array.isArray(data.documents) || data.documents.length > 128 || !Number.isSafeInteger(data.errors) || data.errors < 0 || typeof data.fresh !== "boolean" || (data.head !== undefined && !SHA.test(data.head)) || (data.version !== undefined && !VERSION.test(data.version)) || data.documents.some((d: {state?:string}) => !["fresh","stale","nonancestor","unknown"].includes(d.state ?? ""))) return failed();
        if (data.messages !== undefined && (!Array.isArray(data.messages) || data.messages.length > 3
          || data.messages.some((message: unknown) => typeof message !== "string" || message.length > 300)))
          return failed();
        if (command && (!data.head || !data.version || data.documents.some((row: DocEvidence["documents"][number]) => typeof row.dirty !== "boolean")))
          return failed();
        resolve({ evidence: data });
      } catch { failed(); }
    });
  });
}
/** Read-only checklist. Native acceptance remains an explicit human/operational gate. */
export async function readReleaseReadiness(root: string, repo: string, liveIssues: number[], readers: ReleaseReaders = {}): Promise<ReleaseReadiness> {
  if (!REPO.test(repo) || repo.startsWith("-") || liveIssues.length > 32 || liveIssues.some(id => !Number.isSafeInteger(id) || id <= 0) || new Set(liveIssues).size !== liveIssues.length) throw new Error("release evidence requires owner/repository and bounded issue ids");
  const report: ReleaseReadiness = { repo, commits: [], mergedPrs: [], liveIssues: [], blockers: [], sourceReady: false, native: "unverified", ready: false };
  const deadline = performance.now() + 20_000;
  const gh: SdlcGh = args => { const left = deadline - performance.now(); return left > 0 ? (readers.gh ?? sdlcGh)(args, Math.min(left,10_000)) : Promise.resolve({code:1,stdout:""}); };
  const git: ReleaseGit = readers.git ?? (args => { const r = hubGitSync(args, { cwd: root, encoding: "utf8", timeout: Math.max(1, Math.min(1000, deadline - performance.now())), maxBuffer: 256 * 1024 }); return { code: r.status ?? 1, stdout: r.stdout ?? "" }; });
  const first = git(["rev-parse","--verify","HEAD"]); const head = first.stdout.trim();
  if (first.code !== 0 || !SHA.test(head)) { report.blockers.push("local HEAD unknown"); return report; } report.head = head;
  let releasePolicy: ReleaseReportPolicy | undefined;
  if (readers.reportPolicy) {
    try { releasePolicy = readers.reportPolicy(head, repo); } catch { releasePolicy = { versionSource: "unknown", docsSource: "unknown", authorization: "unavailable" }; }
    if (releasePolicy) {
      // Standalone document evidence runs without the control and role modules.
      const { PERSON_STEP_ROUTE } = await import("./sdlc-person-step.ts");
      report.releasePolicy = { versionSource: releasePolicy.versionSource, docsSource: releasePolicy.docsSource, authorization: releasePolicy.authorization };
      if (releasePolicy.versionSource === "package.json") {
        try { const r = git(["show",`${head}:package.json`]), pkg = JSON.parse(r.stdout); if (r.code === 0 && typeof pkg.version === "string" && VERSION.test(pkg.version)) report.version = pkg.version; else report.blockers.push("package version unknown"); } catch { report.blockers.push("package version unknown"); }
        if (releasePolicy.authorization === "unavailable") report.blockers.push("committed release policy unavailable; commit a valid release policy and authorize the candidate");
        else if (releasePolicy.authorization === "stale") report.blockers.push("release authorization source is stale; authorize the exact candidate version again");
        else if (releasePolicy.authorization === "missing") report.blockers.push(`release authorization not recorded for the committed package.json version. ${PERSON_STEP_ROUTE} If needed, run ahub sdlc authorize-release <version>`);
      } else if (releasePolicy.authorization === "matched" && typeof releasePolicy.version === "string" && VERSION.test(releasePolicy.version)) {
        report.version = releasePolicy.version;
      } else if (releasePolicy.authorization === "unavailable" || releasePolicy.versionSource === "unknown") {
        report.blockers.push("committed release policy unavailable; commit a valid release policy and authorize the candidate");
      } else if (releasePolicy.authorization === "stale") {
        report.blockers.push(releasePolicy.versionSource === "release-notes"
          ? "release-notes source is stale; commit the configured notes file and authorize the exact version"
          : "release authorization source is stale; authorize the exact candidate version again");
      } else {
        report.blockers.push(`release version undetermined from configured ${releasePolicy.versionSource} source. ${PERSON_STEP_ROUTE} If needed, run ahub sdlc authorize-release <version>`);
      }
    } else {
      // The committed package.json/checker default keeps its existing report shape.
      try { const r = git(["show",`${head}:package.json`]), pkg = JSON.parse(r.stdout); if (r.code === 0 && typeof pkg.version === "string" && VERSION.test(pkg.version)) report.version = pkg.version; else report.blockers.push("package version unknown"); } catch { report.blockers.push("package version unknown"); }
    }
  } else {
    try { const r = git(["show",`${head}:package.json`]), pkg = JSON.parse(r.stdout); if (r.code === 0 && typeof pkg.version === "string" && VERSION.test(pkg.version)) report.version = pkg.version; else report.blockers.push("package version unknown"); } catch { report.blockers.push("package version unknown"); }
  }
  const published = await gh(["release","list","--repo",repo,"--exclude-drafts","--order","desc","--limit","1","--json","tagName,isDraft,isPrerelease"]);
  let tag: string | undefined;
  try { const rows = JSON.parse(published.stdout), p = Array.isArray(rows) && rows.length === 1 ? rows[0] : undefined; if (published.code === 0 && p && typeof p.tagName === "string" && p.tagName.startsWith("v") && VERSION.test(p.tagName.slice(1)) && p.isDraft === false && typeof p.isPrerelease === "boolean") tag = p.tagName; } catch { /* unknown metadata */ }
  if (!tag) report.blockers.push("published release identity unknown");
  else {
    report.tag = tag; const local = git(["rev-parse","--verify",`refs/tags/${tag}^{commit}`]);
    const [owner,name] = repo.split("/");
    const ref = await gh(["api","graphql","-f","query=query($owner:String!,$name:String!,$ref:String!){repository(owner:$owner,name:$name){ref(qualifiedName:$ref){target{... on Commit{oid} ... on Tag{target{... on Commit{oid}}}}}}}","-f",`owner=${owner}`,"-f",`name=${name}`,"-f",`ref=refs/tags/${tag}`]);
    const commit = local.stdout.trim();
    let remoteMatches = false; try { remoteMatches = tagMatches(JSON.parse(ref.stdout)?.data?.repository?.ref?.target, commit); } catch { /* unknown */ }
    if (local.code !== 0 || ref.code !== 0 || !SHA.test(commit) || !remoteMatches) report.blockers.push("local and remote release tag identity differ or are unknown");
    else if (git(["merge-base","--is-ancestor",commit,head]).code !== 0) report.blockers.push("published release is not a verified ancestor");
    else {
      report.tagCommit = commit;
      const work = git(["rev-list","--first-parent","--max-count=1001",`${commit}..${head}`]); const commits = work.stdout.trim().split("\n").filter(Boolean);
      if (work.code !== 0 || commits.length > 1000 || commits.some(c => !SHA.test(c))) report.blockers.push("merged work coverage unknown or truncated"); else report.commits = commits;
      let advanced = false;
      try { advanced = !!report.version && Bun.semver.order(report.version, tag.slice(1)) > 0; } catch { /* invalid version remains blocked */ }
      if (!advanced && (!report.releasePolicy || report.releasePolicy.versionSource === "package.json")) report.blockers.push("package version has not advanced past published release");
      else if (!advanced && report.version) report.blockers.push("release version has not advanced past published release");
    }
  }
  if (report.tagCommit) {
    // Resolve only commits since the verified tag, never the repository's lifetime PR list.
    const [owner, name] = repo.split("/");
    for (let start = 0; start < report.commits.length; start += 100) {
      const batch = report.commits.slice(start, start + 100);
      const objects = batch.map((commit, i) => `c${i}:object(oid:"${commit}"){... on Commit{oid associatedPullRequests(first:10){nodes{number state mergeCommit{oid}} pageInfo{hasNextPage}}}}`).join(" ");
      const pulls = await gh(["api", "graphql", "-f", `query=query($owner:String!,$name:String!){repository(owner:$owner,name:$name){${objects}}}`, "-f", `owner=${owner}`, "-f", `name=${name}`]);
      try {
        const data = JSON.parse(pulls.stdout)?.data?.repository;
        if (pulls.code !== 0 || !data) throw new Error("unavailable");
        for (const [i, commit] of batch.entries()) {
          const object = data[`c${i}`], connection = object?.associatedPullRequests, rows = connection?.nodes;
          if (object?.oid !== commit || connection?.pageInfo?.hasNextPage !== false || !Array.isArray(rows) || rows.length > 10 || rows.some(p => !Number.isSafeInteger(p?.number) || p.number <= 0 || !["OPEN", "CLOSED", "MERGED"].includes(p.state) || (p.state === "MERGED" && !SHA.test(p.mergeCommit?.oid)))) throw new Error("incomplete");
          for (const p of rows) if (p.state === "MERGED" && p.mergeCommit.oid === commit && !report.mergedPrs.some(r => r.pr === p.number)) report.mergedPrs.push({ pr: p.number, commit });
        }
      } catch { report.blockers.push("merged PR coverage unknown or truncated"); break; }
    }
  }
  const skipDocs = report.releasePolicy?.docsSource === "none" || report.releasePolicy?.authorization === "unavailable"
    || !!report.releasePolicy && report.releasePolicy.versionSource !== "package.json" && report.releasePolicy.authorization !== "matched";
  const left = deadline - performance.now();
  const command = releasePolicy?.checker;
  let unavailable: string | undefined;
  if (!skipDocs && left > 0) {
    if (releasePolicy?.docsSource === "command" && !command) unavailable = "project checker identity unavailable; commit the checker and authorize again";
    else if (readers.docs && !command) report.documents = await readers.docs(root, Math.min(10_000, left));
    else {
      const read = await readDocEvidenceDetailed(root, Math.min(10_000, left), command ?? readers.checker);
      if ("unavailable" in read) unavailable = read.unavailable;
      else report.documents = read.evidence;
    }
  }
  if (unavailable) report.blockers.push("documentation checker unavailable in the running hub: " + unavailable);
  else if (!skipDocs && (!report.documents || report.documents.head !== head || command && report.documents.version !== report.version
    || !report.documents.fresh || report.documents.errors || report.documents.documents.some(d => d.state !== "fresh" || command && d.dirty))) {
    report.blockers.push(command || report.documents?.messages?.length
      ? `documentation freshness or ancestry is unknown or stale: ${await documentationRefusal(root, report.documents, command)}`
      : "documentation freshness or ancestry is unknown or stale");
  }
  if (report.documents) delete report.documents.messages;
  if (!liveIssues.length) report.blockers.push("native verification ledger unspecified");
  for (const id of liveIssues) {
    const reply = await gh(["issue","view",String(id),"--repo",repo,"--json","number,state"]); let state: "open"|"closed"|"unknown" = "unknown";
    try { const p = JSON.parse(reply.stdout); if (reply.code === 0 && p.number === id && ["OPEN","CLOSED"].includes(p.state)) state = p.state.toLowerCase(); } catch { /* unknown */ }
    report.liveIssues.push({id,state}); if (state !== "closed") report.blockers.push("native verification ledger open or unknown");
  }
  // The predecessor and tag can change while documents/issues are read. Recheck both in the last remote snapshot.
  if (report.tag && report.tagCommit) {
    const [owner, name] = repo.split("/");
    const ledgers = liveIssues.map(id => `ledger_${id}:issue(number:${id}){number state}`).join(" ");
    const query = `query($owner:String!,$name:String!,$ref:String!){repository(owner:$owner,name:$name){releases(first:100,orderBy:{field:CREATED_AT,direction:DESC}){nodes{tagName isDraft} pageInfo{hasNextPage}} ref(qualifiedName:$ref){target{... on Commit{oid} ... on Tag{target{... on Commit{oid}}}}} ${ledgers}}}`;
    const snapshot = await gh(["api", "graphql", "-f", `query=${query}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-f", `ref=refs/tags/${report.tag}`]);
    let stable = false, issuesStable = false;
    let finalIssues: ReleaseReadiness["liveIssues"] = report.liveIssues.map(issue => ({ id: issue.id, state: "unknown" }));
    try {
      const data = JSON.parse(snapshot.stdout), repository = data.data?.repository, rows = repository?.releases?.nodes;
      if (snapshot.code === 0 && !data.errors && Array.isArray(rows) && rows.length <= 100 && typeof repository.releases.pageInfo?.hasNextPage === "boolean" && rows.every(p => typeof p?.tagName === "string" && typeof p.isDraft === "boolean")) {
        finalIssues = report.liveIssues.map(issue => {
          const value = repository[`ledger_${issue.id}`];
          const state: "open" | "closed" | "unknown" = value?.number === issue.id && ["OPEN", "CLOSED"].includes(value.state) ? value.state.toLowerCase() : "unknown";
          return { id: issue.id, state };
        });
        issuesStable = finalIssues.every((issue, index) => issue.state === "closed" && issue.state === report.liveIssues[index]?.state);
        const newest = rows.find(p => !p.isDraft), target = repository.ref?.target;
        stable = newest?.tagName === report.tag && tagMatches(target, report.tagCommit);
      }
    } catch { /* unavailable predecessor remains blocked */ }
    if (!stable) report.blockers.push("published release or remote tag changed or could not be reverified");
    report.liveIssues = finalIssues;
    if (!issuesStable) report.blockers.push("live issue states changed or could not be reverified");
  }
  const last = git(["rev-parse","--verify","HEAD"]); if (last.code !== 0 || last.stdout.trim() !== head) report.blockers.push("local HEAD changed during release readback");
  if (report.releasePolicy?.authorization === "matched" && readers.reportPolicy) {
    let current: ReleaseReportPolicy | undefined;
    try { current = readers.reportPolicy(head, repo); } catch { /* a report recheck failure is stale authorization */ }
    const prior = report.releasePolicy;
    if (!current || current.authorization !== "matched" || current.versionSource !== prior.versionSource
      || current.docsSource !== prior.docsSource || current.version !== report.version
      || JSON.stringify(current.checker) !== JSON.stringify(command)) {
      report.releasePolicy = { ...prior, authorization: "stale" };
      if (prior.versionSource !== "package.json") report.version = undefined;
      report.sourceReady = false;
      report.blockers.push("release authorization source changed during release readback; authorize the exact candidate version again");
    }
  }
  report.blockers = [...new Set(report.blockers)]; report.sourceReady = report.blockers.length === 0;
  // Closed issue metadata is not a native receipt or permission to publish.
  report.blockers.push("native acceptance and person release decision unverified");
  return report;
}

export type HotfixCause = "loss" | "security_privacy" | "upgrade_start_blocked" | "core_flow_no_workaround";
export interface ReleaseTrainData {
  hotfix?: { cause: HotfixCause; reason: string };
  scope?: number[];
  history: { at: number; by: string; event: "configured" | "cut" | "shipped"; scope?: number[]; ciRuns?: number; reviews?: number; personStep?: { instructed: true } }[];
}
export const RELEASE_TRAIN_HISTORY_LIMIT = 256;
const HOTFIX_CAUSES: readonly string[] = ["loss", "security_privacy", "upgrade_start_blocked", "core_flow_no_workaround"];
const trainObject = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("release train: expected an object");
  return value as Record<string, unknown>;
};
const trainKeys = (value: Record<string, unknown>, keys: readonly string[]) => {
  if (Object.keys(value).some(key => !keys.includes(key))) throw new Error("release train: unknown field");
};
const trainScope = (value: unknown): number[] => {
  // ponytail: 1000 tasks per release; raise together with bounded report readers if larger trains are needed.
  if (!Array.isArray(value) || value.length > 1000 || value.some(id => !Number.isSafeInteger(id) || id < 1) || new Set(value).size !== value.length) throw new Error("release train: invalid scope");
  return [...value].sort((a, b) => a - b);
};

/** Structural validation only: the Tasks boundary screens reason text and establishes caller authority. */
export function releaseTrainData(input: unknown): ReleaseTrainData {
  const raw = trainObject(input); trainKeys(raw, ["hotfix", "scope", "history"]);
  const result: ReleaseTrainData = { history: [] };
  if (raw.hotfix !== undefined) {
    const hotfix = trainObject(raw.hotfix); trainKeys(hotfix, ["cause", "reason"]);
    if (typeof hotfix.cause !== "string" || !HOTFIX_CAUSES.includes(hotfix.cause) || typeof hotfix.reason !== "string" || !hotfix.reason.trim() || Buffer.byteLength(hotfix.reason) > 1000) throw new Error("release train: invalid hotfix cause or reason");
    result.hotfix = { cause: hotfix.cause as HotfixCause, reason: hotfix.reason.trim() };
  }
  if (raw.scope !== undefined) result.scope = trainScope(raw.scope);
  // ponytail: 256 recorded train events; archive settled release evidence before increasing this ceiling.
  if (!Array.isArray(raw.history) || raw.history.length > RELEASE_TRAIN_HISTORY_LIMIT) throw new Error("release train: invalid history");
  result.history = raw.history.map(value => {
    const row = trainObject(value); trainKeys(row, ["at", "by", "event", "scope", "ciRuns", "reviews", "personStep"]);
    if (!Number.isSafeInteger(row.at) || (row.at as number) < 1 || (row.at as number) > 8_640_000_000_000_000 || typeof row.by !== "string" || !/^[a-z][a-z0-9-]{0,63}$/.test(row.by) || !["configured", "cut", "shipped"].includes(String(row.event))) throw new Error("release train: invalid history event");
    const event: ReleaseTrainData["history"][number] = { at: row.at as number, by: row.by, event: row.event as "configured" | "cut" | "shipped" };
    if (row.personStep !== undefined) {
      const marker = trainObject(row.personStep); trainKeys(marker, ["instructed"]);
      if (marker.instructed !== true || row.by === "user" || row.by === "hub" || row.event === "shipped") throw new Error("release train: invalid person step marker");
      event.personStep = { instructed: true };
    }
    if (row.scope !== undefined) event.scope = trainScope(row.scope);
    for (const key of ["ciRuns", "reviews"] as const) if (row[key] !== undefined) {
      if (!Number.isSafeInteger(row[key]) || (row[key] as number) < 0 || (row[key] as number) > 1_000_000) throw new Error("release train: invalid resource count");
      event[key] = row[key] as number;
    }
    return event;
  });
  if (result.history.some((row, index) => index > 0 && row.at < result.history[index - 1]!.at)) throw new Error("release train: history dates are out of order");
  return result;
}

const storedTrain = (release: Release): ReleaseTrainData | undefined => {
  const raw = (release as Release & { train?: ReleaseTrainData }).train;
  if (raw === undefined) return undefined;
  try { return releaseTrainData(raw); } catch { return undefined; }
};

/** Board metadata only; a trigger is a request to cut, never release authorization or native readiness. */
export function releaseTrainReadiness(release: Release, tasks: Task[], now = Date.now()) {
  const train = storedTrain(release), assigned = tasks.filter(task => task.release === release.id), frozen = ["frozen", "shipped"].includes(release.state);
  const scope = frozen ? train?.scope : assigned.map(task => task.id);
  const blockers: string[] = [];
  if ((release as Release & { train?: ReleaseTrainData }).train !== undefined && !train) blockers.push("release train evidence unknown");
  if (!scope) blockers.push("release scope unknown");
  else if (!scope.length) blockers.push("release scope empty");
  if (frozen && scope && JSON.stringify([...scope].sort((a, b) => a - b)) !== JSON.stringify(assigned.map(task => task.id).sort((a, b) => a - b))) blockers.push("frozen release scope changed");
  const rows = new Map(tasks.map(task => [task.id, task]));
  const states = (scope ?? []).map(id => {
    const task = rows.get(id), state = task?.state ?? "unknown", ready = state === "approved";
    if (!task) blockers.push(`task #${id}: scope evidence unknown`);
    else if (task.release !== release.id) blockers.push(`task #${id}: release assignment changed`);
    if (!ready) blockers.push(`task #${id}: not approved`);
    return { id, state, ready };
  });
  const trigger: "tasks_approved" | "planned_date" | "waiting" = states.length && states.every(task => task.ready) && !blockers.length ? "tasks_approved"
    : release.cut !== null && Number.isFinite(now) && release.cut <= now ? "planned_date" : "waiting";
  return { trigger, tasks: states, blockers };
}

/** Counts are explicit recorded event deltas, not inferred from successful gates or absent history. */
export function releaseMetrics(releases: Release[], tasks: Task[]) {
  const unknown = new Set<number>(), shipped: { id: number; at: number }[] = [];
  const approvalToReleaseMs: { release: number; task: number; ms: number | null }[] = [];
  let hotfixCount = 0, knownKinds = 0, ciRuns = 0, reviews = 0, ciKnown = true, reviewsKnown = true;
  const byTask = new Map(tasks.map(task => [task.id, task]));
  const settled = releases.filter(release => release.state === "shipped");
  for (const release of settled) {
    const train = storedTrain(release);
    if (!train?.history.length) { unknown.add(release.id); ciKnown = false; reviewsKnown = false; continue; }
    knownKinds++;
    if (train.hotfix) hotfixCount++;
    for (const key of ["ciRuns", "reviews"] as const) {
      const recorded = train.history.flatMap(event => event[key] === undefined ? [] : [event[key]!]);
      if (!recorded.length) { unknown.add(release.id); if (key === "ciRuns") ciKnown = false; else reviewsKnown = false; }
      else if (key === "ciRuns") ciRuns += recorded.reduce((sum, value) => sum + value, 0);
      else reviews += recorded.reduce((sum, value) => sum + value, 0);
    }
    const event = [...train.history].reverse().find(row => row.event === "shipped");
    if (!event || release.shippedAt !== event.at) { unknown.add(release.id); continue; }
    shipped.push({ id: release.id, at: event.at });
    const scope = train.scope ?? [...train.history].reverse().find(row => row.event === "cut")?.scope;
    if (!scope) { unknown.add(release.id); continue; }
    for (const id of scope) {
      const task = byTask.get(id), approved = task?.history.findLast(row => row.at <= event.at && (row.event === "approved" || row.event === "merged outside the hub" || row.event === "done" && task.state === "approved" && task.reviewer === null))?.at ?? null;
      const ms = approved !== null && approved <= event.at ? event.at - approved : null;
      if (ms === null) unknown.add(release.id);
      approvalToReleaseMs.push({ release: release.id, task: id, ms });
    }
  }
  shipped.sort((a, b) => a.at - b.at || a.id - b.id);
  const intervals = shipped.length !== releases.filter(release => release.state === "shipped").length ? [] : shipped.slice(1).map((row, index) => ({ from: shipped[index]!.id, to: row.id, ms: row.at - shipped[index]!.at }));
  return { intervals, approvalToReleaseMs, hotfixCount: knownKinds === settled.length && knownKinds > 0 ? hotfixCount : null, hotfixRate: knownKinds === settled.length && knownKinds > 0 ? hotfixCount / knownKinds : null, ciRuns: ciKnown && settled.length ? ciRuns : null, reviews: reviewsKnown && settled.length ? reviews : null, unknown: [...unknown].sort((a, b) => a - b) };
}
