// #1856 T2: `ahub sdlc check`, a read-only audit of the lifecycle's moving parts. Pure over injected reads: it never writes, every GitHub read shares one deadline, a private task is only counted.
import { requiredCheckNames, type SdlcConfig, type SdlcGh, type SdlcMode } from "./sdlc.ts";
import { renderLeanDelta, type LeanDelta } from "./lean-quality-delta.ts";

type CheckState = "ok" | "warn" | "fail" | "unknown";
type CheckSection = "config" | "repository" | "bindings" | "roadmap";
const CHECK_SECTIONS: readonly CheckSection[] = ["config", "repository", "bindings", "roadmap"];
/** A non-ok row always carries its cause and a runnable next step. */
interface SdlcCheckRow { section: CheckSection; id: string; state: CheckState; detail: string; cause?: string; next?: string }
interface SdlcCheckTask {
  id: number; state: string; /** Public title only (`Tasks.publicTitle`). */ title: string; pii: boolean; branch?: string;
  sdlc?: { repo?: string; issue?: number; pr?: number; localHead?: string };
}
interface RoadmapFinding { rule: number; milestone: number | null; items: string[]; cause: string; remedy: string }
interface SdlcCheckInput {
  /** Skips every GitHub read and every check that needs one (`ahub doctor` uses this). */
  offline: boolean;
  /** The mode and required checks the running hub loaded. */
  running: { mode: SdlcMode; requiredChecks: readonly string[]; /** The list that applies to this repository (a `repos` override included); defaults to requiredChecks. */ effectiveChecks?: readonly string[] };
  /** The file on disk: parsed, or the parse failure; `present` is false when the file does not exist. */
  file: () => { present: boolean; config: SdlcConfig };
  /** Rostered holders of each flow role as the loader settled them. */
  holders: Record<"planner" | "reviewer" | "conductor", readonly string[]>;
  repository: string | undefined;
  gh: SdlcGh;
  /** The check names the latest completed default-branch workflow run produced (init's bounded discovery). */
  discover: (gh: SdlcGh) => Promise<{ names: readonly string[]; source: string; reason?: string }>;
  securityScan: () => { configured: boolean; counts?: Record<string, number | null> };
  /** Unsettled tasks only; the caller lists proposed, in_progress, in_review and changes_requested. */
  tasks: readonly SdlcCheckTask[];
  /** Cache-only advice for a submitted review. A null result withdraws a no-longer-public review. */
  leanQuality?: (id: number) => LeanDelta | undefined | null;
  /** Present only when milestones or a tracked docs/roadmap.json exist. */
  roadmap?: {
    drift: () => Promise<{ findings: RoadmapFinding[]; unknown: number[]; truncated?: true }>;
    /** `Tasks.roadmapUnplaced`: milestone placement with issue inheritance already applied. */
    unplaced: () => Promise<{ tasks: readonly { id: number }[]; issues: readonly { ref: string }[]; partial: boolean; unavailable: readonly string[]; more: { issues: number; tasks: number } }>;
  };
  now?: () => number;
  deadlineMs?: number;
}
export interface SdlcCheckReport {
  /** True when no row failed; the control reply keeps its own `ok`. */ passed: boolean; offline: boolean; deadlineMs: number; rows: SdlcCheckRow[];
  counts: Record<CheckState, number>; /** Private unsettled tasks, never described. */ withheld: number;
}

const CHECK_DEADLINE_MS = 20_000;
const READ_MS = 8_000, READ_BYTES = 512 * 1024, LIST = 100, SHOWN = 8;
const short = (text: string, max = 160) => (text.length > max ? `${text.slice(0, max - 1)}…` : text).replace(/[\u0000-\u001f\u007f]/g, " ");
const ids = (list: readonly number[]) => `${list.slice(0, SHOWN).map(id => `#${id}`).join(", ")}${list.length > SHOWN ? ` and ${list.length - SHOWN} more` : ""}`;
/** Exactly one unqualified `#N` in a title; `owner/repo#N` and several numbers stay unnamed. */
function titleIssue(title: string): number | undefined {
  const found = [...title.matchAll(/(?<![A-Za-z0-9_/.-])#([1-9][0-9]*)\b/g)].map(match => Number(match[1]));
  const unique = [...new Set(found)];
  return unique.length === 1 && Number.isSafeInteger(unique[0]) ? unique[0] : undefined;
}

export async function runSdlcCheck(input: SdlcCheckInput): Promise<SdlcCheckReport> {
  const now = input.now ?? (() => performance.now()), deadlineMs = input.deadlineMs ?? CHECK_DEADLINE_MS, deadline = now() + deadlineMs;
  const rows: SdlcCheckRow[] = [];
  const add = (section: CheckSection, id: string, state: CheckState, detail: string, cause?: string, next?: string) => {
    if (state !== "ok" && (!cause || !next)) throw new Error(`sdlc check row ${id} needs a cause and a next step`);
    rows.push({ section, id, state, detail: short(detail, 240), ...(cause ? { cause: short(cause, 400) } : {}), ...(next ? { next: short(next, 240) } : {}) });
  };
  // One shared allowance for every GitHub read; an exhausted deadline is an unknown row, never a hang.
  const gh: SdlcGh = async (args, timeoutMs, cwd, maxBytes) => {
    if (input.offline) throw new Error("offline");
    const remaining = deadline - now();
    if (remaining <= 0) throw new Error("deadline");
    return input.gh(args, Math.min(timeoutMs ?? READ_MS, remaining), cwd, maxBytes);
  };
  const read = async (args: string[]): Promise<unknown | undefined> => {
    try { const reply = await gh(args, READ_MS, undefined, READ_BYTES); if (reply.code !== 0 || Buffer.byteLength(reply.stdout) >= READ_BYTES) return undefined; return JSON.parse(reply.stdout); }
    catch { return undefined; }
  };

  // 1. Lifecycle config and roles.
  let file: { present: boolean; config: SdlcConfig } | undefined, parseError: string | undefined;
  try { file = input.file(); } catch (error) { parseError = error instanceof Error ? error.message : "unreadable"; }
  if (!file) add("config", "sdlc.toml", "fail", ".agenthub/sdlc.toml does not parse", parseError!, "fix .agenthub/sdlc.toml, then run ahub restart; the running hub keeps its last good configuration until then");
  else if (!file.present) add("config", "sdlc.toml", "warn", "no .agenthub/sdlc.toml", "the lifecycle is off without the file", "ahub init --sdlc advise --dry-run");
  else add("config", "sdlc.toml", "ok", `parses; mode ${file.config.mode}`);
  if (file) {
    const mode = file.config.mode;
    if (mode === "off" && file.present) add("config", "mode", "warn", "mode is off", "no lifecycle gates or receipts run in mode off", "ahub init --sdlc advise --dry-run");
    else if (mode !== "off") add("config", "mode", "ok", `mode ${mode}`);
    const sameChecks = JSON.stringify([...file.config.requiredChecks]) === JSON.stringify([...input.running.requiredChecks]);
    if (mode !== input.running.mode || !sameChecks) add("config", "restart", "warn", `the running hub holds mode ${input.running.mode}, the file says ${mode}${sameChecks ? "" : " and other required_checks"}`, "an edit of .agenthub/sdlc.toml applies only after a restart", "ahub restart");
    else add("config", "restart", "ok", "the running hub matches the file");
  }
  for (const role of ["planner", "reviewer", "conductor"] as const) {
    const holders = input.holders[role];
    if (holders.length) add("config", `role ${role}`, "ok", `${role} ${holders.join(", ")}`);
    else if (role === "reviewer") add("config", `role ${role}`, "ok", "no reviewer is required; AREV handles task reviews and the role is audit-only");
    else add("config", `role ${role}`, "warn", `no rostered ${role}`,
      role === "conductor" ? "no rostered peer holds the conductor role, so the person conducts from ahub console" : "no rostered planner is eligible, so plan work falls back to the first eligible rostered kind or has none",
      "ahub roles, then ahub roster add <peer> for a peer that can hold it");
  }

  // 2. Repository and required checks (skipped offline).
  const enabled = input.running.mode !== "off", repo = input.repository;
  if (!input.offline) {
    if (!repo) add("repository", "origin", "warn", "no GitHub origin", "origin does not name a GitHub owner/repo, so CI, PR and issue reads cannot run", "git remote add origin <https://github.com/owner/repo.git>");
    else add("repository", "origin", "ok", repo);
    if (repo) {
      let auth: boolean | undefined;
      try { auth = (await gh(["auth", "status"], READ_MS)).code === 0; } catch { auth = undefined; }
      if (auth === true) add("repository", "gh auth", "ok", "gh is authenticated");
      else if (auth === false) add("repository", "gh auth", enabled ? "fail" : "warn", "gh is not authenticated", "gh auth status failed, so no GitHub read below can run", "gh auth login");
      else add("repository", "gh auth", "unknown", "gh auth could not be read", "the 20 s GitHub deadline passed or gh is missing", "gh auth status");
    }
    const required = input.running.effectiveChecks ?? input.running.requiredChecks;
    if (!required.length) add("repository", "required_checks", enabled ? "warn" : "ok", enabled ? "required_checks is empty" : "required_checks is empty (mode off)",
      "with no required check the merge and review gates have nothing to compare CI against", "ahub sdlc configure --required-checks check,lint");
    else if (repo) {
      let found: Awaited<ReturnType<SdlcCheckInput["discover"]>> | undefined;
      try { found = await input.discover(gh); } catch { found = undefined; }
      if (!found || !found.names.length) add("repository", "required_checks", "unknown", `${required.length} required, none compared`, found?.reason ?? "the default branch's check names could not be read", "gh run list --branch main --limit 1, or pass the names to ahub sdlc configure --required-checks");
      else {
        const names = new Set(found.names), unmatched = requiredCheckNames(repo, required).filter(name => !names.has(name));
        if (unmatched.length) add("repository", "required_checks", "warn", `${unmatched.length} of ${required.length} required checks not produced by ${found.source}`, `no completed default-branch job is named ${unmatched.map(name => `"${short(name, 60)}"`).join(", ")}; the gate would wait for a check that never reports`, `ahub sdlc configure --required-checks ${found.names.join(",")}`);
        else add("repository", "required_checks", "ok", `${required.length} required checks all produced (${found.source})`);
      }
    }
    const scan = input.securityScan();
    if (scan.configured) {
      const counts = scan.counts;
      if (!counts) add("repository", "security_scan", "unknown", "no recorded scan", "[security_scan] is configured and no scan has run yet", "ahub sdlc status shows the scan counts once one has run");
      else {
        const unknown = Object.entries(counts).filter(([, value]) => value === null || value === undefined).map(([source]) => source);
        if (unknown.length) add("repository", "security_scan", "warn", `${unknown.length} source${unknown.length === 1 ? "" : "s"} unknown`, `the latest scan could not read ${unknown.join(", ")}`, "ahub sdlc status");
        else add("repository", "security_scan", "ok", "all sources read in the latest scan");
      }
    }
  }

  // 3. Active task bindings (non-private, unsettled).
  const visible = input.tasks.filter(task => !task.pii), withheld = input.tasks.length - visible.length;
  const noIssue = visible.filter(task => !task.sdlc?.issue && titleIssue(task.title) !== undefined).map(task => task.id);
  if (noIssue.length) add("bindings", "issue binding", "warn", `${noIssue.length} task${noIssue.length === 1 ? "" : "s"} name an issue but record none: ${ids(noIssue)}`, "sdlc.issue is empty although the title names one #N, so milestone inheritance and issue links are missing",
    `ahub sdlc record ${noIssue[0]} '{"repo":"${repo ?? "owner/repo"}","issue":${titleIssue(visible.find(task => task.id === noIssue[0])!.title)}}'`);
  else add("bindings", "issue binding", "ok", visible.length ? "every task that names an issue records it" : "no unsettled task");
  if (input.offline) add("bindings", "pr binding", "unknown", "not read offline", "PR bindings need GitHub, and this view makes no network call", "ahub sdlc check");
  else if (!repo) add("bindings", "pr binding", "unknown", "not read", "no GitHub origin to read PRs from", "git remote add origin <https://github.com/owner/repo.git>");
  else {
    const prs = await read(["pr", "list", "--repo", repo, "--state", "all", "--limit", String(LIST), "--json", "number,state,headRefName,headRefOid"]) as { number: number; state: string; headRefName: string; headRefOid: string }[] | undefined;
    if (!Array.isArray(prs)) add("bindings", "pr binding", "unknown", "PRs not read", "the GitHub PR list was unavailable or past the deadline", `gh pr list --repo ${repo} --state all`);
    else {
      const byNumber = new Map(prs.map(pr => [pr.number, pr])), unbound: number[] = [], lagging: number[] = [], merged: { id: number; pr: number }[] = [];
      for (const task of visible) {
        const bound = task.sdlc?.pr === undefined ? undefined : byNumber.get(task.sdlc.pr);
        if (task.sdlc?.pr !== undefined && bound?.state === "MERGED" && task.state !== "approved") merged.push({ id: task.id, pr: task.sdlc.pr });
        if (bound?.state === "OPEN" && task.sdlc?.localHead !== undefined && task.sdlc.localHead !== bound.headRefOid) lagging.push(task.id);
        const open = task.branch ? prs.find(pr => pr.state === "OPEN" && pr.headRefName === task.branch) : undefined;
        if (open && task.sdlc?.pr === undefined) unbound.push(task.id);
      }
      const note = prs.length >= LIST ? ` (the latest ${LIST} PRs were read)` : "";
      if (unbound.length) add("bindings", "pr binding", "warn", `${unbound.length} open PR${unbound.length === 1 ? "" : "s"} not recorded on the task: ${ids(unbound)}${note}`, "the task's branch has an open PR and no sdlc.pr, so ci-watch observes nothing", `ahub sdlc record ${unbound[0]} '{"pr":<number>,"localHead":"<head sha>"}'`);
      else add("bindings", "pr binding", "ok", `every open PR of a task branch is recorded${note}`);
      if (lagging.length) add("bindings", "head binding", "warn", `${lagging.length} task${lagging.length === 1 ? "" : "s"} record an older head than the open PR: ${ids(lagging)}`, "sdlc.localHead lags the PR's head, so ci-watch watches a superseded commit", `ahub sdlc record ${lagging[0]} '{"localHead":"<current head sha>"}'`);
      else add("bindings", "head binding", "ok", "recorded heads match their open PRs");
      if (merged.length) add("bindings", "merged PR", "warn", `${merged.length} linked PR${merged.length === 1 ? "" : "s"} already merged: ${ids(merged.map(row => row.id))}`, "the PR merged on GitHub and the task still waits for adopt-merge", `ahub sdlc adopt-merge ${merged[0]!.id} --pr ${merged[0]!.pr}`);
      else add("bindings", "merged PR", "ok", "no linked PR is merged and waiting");
    }
  }
  if (withheld) add("bindings", "private tasks", "ok", `${withheld} private task${withheld === 1 ? "" : "s"} withheld`);

  // 4. Roadmap and issue hygiene, only when the project has one.
  if (input.roadmap && !input.offline) {
    let unplaced: Awaited<ReturnType<NonNullable<SdlcCheckInput["roadmap"]>["unplaced"]>> | undefined;
    try {
      const remaining = deadline - now();
      unplaced = remaining > 0 ? await Promise.race([input.roadmap.unplaced(), new Promise<undefined>(accept => setTimeout(() => accept(undefined), remaining))]) : undefined;
    } catch { unplaced = undefined; }
    if (!unplaced) {
      add("roadmap", "unplaced tasks", "unknown", "placement not read", "the roadmap placement read was unavailable or past the 20 s deadline", "ahub roadmap unplaced");
      add("roadmap", "unplaced issues", "unknown", "placement not read", "the roadmap placement read was unavailable or past the 20 s deadline", "ahub roadmap unplaced");
    } else {
      const visibleIds = new Set(visible.map(task => task.id)), taskIds = unplaced.tasks.map(task => task.id).filter(id => visibleIds.has(id));
      if (taskIds.length) add("roadmap", "unplaced tasks", "warn", `${taskIds.length} unsettled task${taskIds.length === 1 ? "" : "s"} in no milestone: ${ids(taskIds)}${unplaced.more.tasks ? " (at least; more were cut)" : ""}`, "no milestone holds the task directly or through its issue, so the roadmap omits it", "ahub roadmap unplaced");
      else add("roadmap", "unplaced tasks", "ok", "every unsettled task is in a milestone, directly or through its issue");
      if (unplaced.unavailable.includes("issues")) add("roadmap", "unplaced issues", "unknown", "open issues not read", "the GitHub issue list was unavailable or past the deadline", "ahub roadmap unplaced");
      else if (unplaced.issues.length) add("roadmap", "unplaced issues", "warn", `${unplaced.issues.length + unplaced.more.issues} open issue${unplaced.issues.length + unplaced.more.issues === 1 ? "" : "s"} in no milestone: ${unplaced.issues.slice(0, SHOWN).map(issue => issue.ref).join(", ")}${unplaced.partial ? " (partial read)" : ""}`, "the roadmap shows only issues linked to a milestone", "ahub roadmap unplaced");
      else if (unplaced.partial) add("roadmap", "unplaced issues", "unknown", "issue read was partial", "the issue list or placement read was partial", "ahub roadmap unplaced");
      else add("roadmap", "unplaced issues", "ok", "every open issue is in a milestone");
    }
    let drift: Awaited<ReturnType<NonNullable<SdlcCheckInput["roadmap"]>["drift"]>> | undefined;
    try {
      const remaining = deadline - now();
      drift = remaining > 0 ? await Promise.race([input.roadmap.drift(), new Promise<undefined>(accept => setTimeout(() => accept(undefined), remaining))]) : undefined;
    } catch { drift = undefined; }
    if (!drift) add("roadmap", "roadmap drift", "unknown", "drift not read", "the roadmap check was unavailable or past the 20 s deadline", "ahub roadmap check");
    else {
      const lagging = drift.findings.filter(finding => finding.rule === 2), mismatch = drift.findings.filter(finding => finding.rule === 8), other = drift.findings.filter(finding => ![2, 8].includes(finding.rule));
      if (lagging.length) add("roadmap", "settled issues open", "warn", `${lagging.length} merged task${lagging.length === 1 ? "" : "s"} with an issue still open past 24 h`, lagging[0]!.cause, lagging[0]!.remedy);
      else add("roadmap", "settled issues open", drift.unknown.some(rule => rule === 1 || rule === 2) ? "unknown" : "ok", "no merged task leaves its issue open past 24 h", ...(drift.unknown.some(rule => rule === 1 || rule === 2) ? ["an issue state or merge time was unavailable", "ahub roadmap check"] as const : []));
      if (mismatch.length) add("roadmap", "roadmap export", "warn", "docs/roadmap.json or docs/roadmap.md differs from the board", mismatch[0]!.cause, mismatch[0]!.remedy);
      else add("roadmap", "roadmap export", drift.unknown.includes(8) ? "unknown" : "ok", drift.unknown.includes(8) ? "export not compared" : "export matches the board", ...(drift.unknown.includes(8) ? ["the roadmap export could not be read", "ahub roadmap check"] as const : []));
      if (other.length) add("roadmap", "roadmap drift", "warn", `${other.length} other roadmap finding${other.length === 1 ? "" : "s"}${drift.truncated ? " (truncated)" : ""}`, other[0]!.cause, other[0]!.remedy);
    }
  }

  // Consult the live policy and binding after the last asynchronous check.
  if (input.leanQuality) for (const task of visible.filter(task => task.state === "in_review").slice(0, SHOWN)) {
    let delta: LeanDelta | undefined | null;
    try { delta = input.leanQuality(task.id); } catch { continue; }
    if (delta === null) continue;
    const id = `quality #${task.id}`, detail = renderLeanDelta(delta);
    if (delta?.quality.state === "known") add("bindings", id, "ok", detail);
    else add("bindings", id, "unknown", detail, "No verified quality report is cached for this review.", "ahub sdlc check");
  }
  const counts: Record<CheckState, number> = { ok: 0, warn: 0, fail: 0, unknown: 0 };
  for (const row of rows) counts[row.state]++;
  return { passed: counts.fail === 0, offline: input.offline, deadlineMs, rows, counts, withheld };
}

/** CLI output standard v1: exit 1 on a fail row; warn and unknown change nothing. */
export const sdlcCheckExitCode = (report: Pick<SdlcCheckReport, "counts">): 0 | 1 => report.counts.fail > 0 ? 1 : 0;
