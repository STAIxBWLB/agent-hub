// #691: compare the published version of every public-source gated CLI with its verified set. #843 widened it from the
// three npm kinds to every COMPAT id that has a public source, npm or GitHub releases. agy has no public source and
// reports local drift only; pi is watched only once a COMPAT entry exists (#843 AC2).
// Prints a markdown report on stdout and exits 3 when some kind is ahead (1 is Bun's own crash code, so it is never a
// verdict). Model-free, no install, no account.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { assessVersion, COMPAT, describe, isCompatId, type CompatId, type CompatPolicy } from "../src/adapters/compat.ts";
import { readLatestTable } from "../src/cli/agents-latest-table.ts";
import { piInstallReport } from "../src/cli/agents.ts";
import { CompatDispatchError, compare, dispatchCandidate, MAX_COMPAT_IDS } from "./compat-publish.ts";
import { groupTitle, ownedBotPull, ownership, ownershipGroup, parseBranch } from "./compat-publish-run.ts";

export type { WatchSource } from "./compat-sources.ts";
import { SOURCES as SOURCE_TABLE, type WatchSource } from "./compat-sources.ts";
// The table lives in compat-sources.ts (data only); it is typed here by the ids COMPAT knows.
export const SOURCES = SOURCE_TABLE as Record<CompatId, WatchSource> & Record<string, WatchSource>;

const sourceLabel = (source: WatchSource): string =>
  source.kind === "npm" ? `npm ${source.pkg}` : source.kind === "github" ? `GitHub releases ${source.repo}` : "no public source";

export type FetchLike = (url: string, init?: { signal?: AbortSignal; headers?: Record<string, string> }) => Promise<{ json: () => Promise<unknown> } | Response>;

const fetchPublic = (url: string, fetchImpl: FetchLike) => fetchImpl(url, { signal: AbortSignal.timeout(15_000) });

/** The latest published version a source offers, or undefined when it cannot be read (an unreadable source is unknown, never a crash). */
export async function latestVersion(source: WatchSource, fetchImpl: FetchLike = fetch): Promise<string | undefined> {
  const url = source.kind === "npm" ? `https://registry.npmjs.org/${source.pkg}/latest`
    : source.kind === "github" ? `https://api.github.com/repos/${source.repo}/releases/latest` : undefined;
  if (!url) return undefined;
  try {
    const body = (await (await fetchPublic(url, fetchImpl)).json()) as { version?: unknown; tag_name?: unknown };
    const raw = source.kind === "npm" ? body.version : body.tag_name;
    // A GitHub release tag carries a leading v (v0.99.1); the version policy stores plain semver.
    const version = typeof raw === "string" ? raw.replace(/^v/, "") : undefined;
    return version && version.length <= 64 && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version) ? version : undefined;
  } catch { return undefined; }
}

/** #1966: what the daily report says about the publisher itself, so a refusal that blocks it for days is visible in the report, not only in a red job. */
export interface OpenCompatPull { number: number; branch: string; id: string; ids?: string[]; version: string; state?: "open" | "merged" }
export interface PublisherHealth { lastPublish?: string; blocking: { number: number; branch: string; id: string; version: string; wide?: "bot-provenance" | "bot-marker" }[]; unknown?: true }
// #1968 advisory 4: the publisher names a bot branch `compat/<id>-<version>` and titles its PR from the same pair, so the
// report can say which version a blocked PR holds back instead of implying the whole publisher is stopped.
const COMPAT_BRANCH = /^compat\/([a-z][a-z0-9-]{0,63})-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/;
const HEALTH_PAGES = 25;
// Preparation reads the same bounded pull inventory as the publisher (100 pages of 100). Past it the read is unknown and nothing is prepared.
const HISTORY_PAGES = 100, MAX_FORWARDED_PULLS = 64;
// ponytail: the newest bot compat PR and the open list are found within 25 pages (2,500 pull requests, newest first).
// Past that the report says unknown, never a partial read (#1968 advisory 3). Upgrade: filter by head branch prefix once
// GitHub offers it on the list route.
async function pullPages(repo: string, state: "open" | "closed" | "all", fetchImpl: FetchLike, headers: Record<string, string>, stop: (rows: any[]) => boolean, pages = HEALTH_PAGES): Promise<any[] | undefined> {
  const all: any[] = [];
  for (let page = 1; page <= pages; page++) {
    const rows = await (await fetchImpl(`https://api.github.com/repos/${repo}/pulls?state=${state}&sort=created&direction=desc&per_page=100&page=${page}`, { signal: AbortSignal.timeout(15_000), headers })).json();
    if (!Array.isArray(rows)) return undefined;
    all.push(...rows);
    if (rows.length < 100 || stop(all)) return all;
  }
  // #1968 advisory 3: a full page at the bound means the newest bot compat PR, or an open one, may sit past it, so the
  // read is unknown; returning what was collected dated the last publish wrong and hid open PRs.
  return undefined;
}
const isBotCompat = (row: any): boolean => row?.user?.login === "github-actions[bot]" && typeof row?.head?.ref === "string" && row.head.ref.startsWith("compat/");
/** #1968 advisory 4: the publisher blocks only a bot compat PR it owns — same repository, the exact title its branch names, based on main, and a v1 marker whose head no longer matches. A fork head, a person's branch or another title is not that class. */
function blockedOwner(repo: string, row: any): PublisherHealth["blocking"][number] | undefined {
  const branch = String(row?.head?.ref ?? "");
  // #2473 E1: a group branch (`compat/a+b-1.2.3`) and a one-id group PR (a v2 marker on the single-id branch) are the publisher's own too; the same parser reads them.
  const parsed = branch.startsWith("compat/") ? parseBranch(branch, Object.keys(SOURCES)) : undefined, match = parsed && COMPAT_BRANCH.test(`compat/${parsed.ids[0]}-${parsed.version}`) ? parsed : undefined;
  if (!match || !isBotCompat(row) || row.user?.type !== "Bot" || row.head?.repo?.full_name !== repo) return;
  const number = Number(row.number), id = match.ids[0]!, version = match.version;
  if (!Number.isSafeInteger(number) || number <= 0) return;
  // botPull fails the whole run with bot-provenance for a same-repo bot compat PR whose title or base is not the publisher's own, before it looks at the head: that stops every id and version.
  // ponytail: only open rows are read here; a settled one with a changed title stops the publisher too and shows only as the red job. Upgrade: read the publisher's own pull inventory.
  if (row.title !== groupTitle(match.ids, version) || row?.base?.ref !== "main") return { number, branch, id, version, wide: "bot-provenance" };
  // The publisher's own parser decides: a body that fails its ownership parser throws bot-marker before planning and stops every candidate.
  let head: string; const body = String(row.body ?? "");
  try { head = (match.ids.length > 1 || body.includes("<!-- agent-compat-publisher:v2 ") ? ownershipGroup(body, match.ids, version) : ownership(body, id, version)).owner.head; } catch { return { number, branch, id, version, wide: "bot-marker" }; }
  if (head === row.head.sha) return;
  return { number, branch, id, version };
}
export async function publisherHealth(repo: string, fetchImpl: FetchLike = fetch, token?: string): Promise<PublisherHealth> {
  return (await publisherState(repo, fetchImpl, token, false)).health;
}
/** #2473 E1: the health plus the open bot compat PRs by branch, so preparation can plan against them. Data only, never verified here: the publisher verifies ownership. */
export async function publisherState(repo: string, fetchImpl: FetchLike = fetch, token?: string, inventory = true): Promise<{ health: PublisherHealth; open: OpenCompatPull[]; complete: boolean }> {
  const headers = { accept: "application/vnd.github+json", ...(token ? { authorization: `Bearer ${token}` } : {}) };
  // Two separate reads with separate outcomes. The health read (the newest bot PR, within 25 pages) only ever decides the report's health line. The planning inventory (the open list and the closed history to the publisher's bound) decides what preparation plans against.
  // An unreadable or incomplete health read is reported as unknown health and never touches the plan or a bundle.
  const read = (state: "open" | "closed" | "all", stop: (rows: any[]) => boolean, pages?: number) => pullPages(repo, state, fetchImpl, headers, stop, pages).catch(() => undefined);
  // The planning inventory is the publisher's own query (state=all to the same 100-page bound), so the two sides cannot disagree about whether the list can be read in full. The open list (25 pages) and the recent list serve only the health line.
  const open = await read("open", () => false), recent = await read("all", rows => rows.some(isBotCompat));
  const history = inventory ? await read("all", () => false, HISTORY_PAGES) : undefined;
  let health: PublisherHealth = { blocking: [], unknown: true };
  if (open && recent) {
    try {
      const dates = recent.filter(isBotCompat).map((row: any) => String(row.created_at ?? "").slice(0, 10)).filter(date => /^\d{4}-\d{2}-\d{2}$/.test(date)).sort();
      health = { ...(dates.length ? { lastPublish: dates.at(-1)! } : {}), blocking: open.map((row: any) => blockedOwner(repo, row)).filter((row): row is PublisherHealth["blocking"][number] => !!row) };
    } catch { health = { blocking: [], unknown: true }; }
  }
  if (!history) return { health, open: [], complete: false };
  try {
    // Preparation plans against the rows publication plans against: the publisher's own decision (ownedBotPull) over the publisher's own state=all list.
    // Only the highest merged version of each member matters to planning (already-published), so the merged rows are reduced to those; every open row is kept. Past a bound the inventory is incomplete.
    const seen = new Set<number>(), owned = history.flatMap((row: any): OpenCompatPull[] => {
      const pull = ownedBotPull(row, repo, Object.keys(SOURCES));
      if (!pull || seen.has(pull.number)) return [];
      seen.add(pull.number); return [pull];
    });
    const newest = new Map<string, OpenCompatPull>();
    for (const pull of owned) if (pull.state === "merged") for (const id of pull.ids ?? [pull.id]) { const held = newest.get(id); if (!held || compare(pull.version, held.version) > 0) newest.set(id, pull); }
    const keep = new Set([...newest.values()].map(pull => pull.number)), openPulls = owned.filter(pull => pull.state !== "merged" || keep.has(pull.number));
    return { health, open: openPulls, complete: openPulls.length <= MAX_FORWARDED_PULLS };
  } catch { return { health, open: [], complete: false }; }
}
export function renderPublisherHealth(health: PublisherHealth): string[] {
  if (health.unknown) return ["", "Publisher health: unknown (the pull request list could not be read, or the newest bot compat PR is past the 2,500-PR list bound)."];
  const wide = health.blocking.filter(row => row.wide), own = health.blocking.filter(row => !row.wide);
  const named = own.map(row => `${row.id} ${row.version} by #${row.number} (${row.branch})`).join(", ");
  const parts = [
    ...(wide.some(row => row.wide === "bot-provenance") ? [`publish refused for every id and version by ${wide.filter(row => row.wide === "bot-provenance").map(row => `#${row.number} (${row.branch})`).join(", ")}, an open bot PR whose title or base differs from the publisher's own (bot-provenance)`] : []),
    ...(wide.some(row => row.wide === "bot-marker") ? [`publish refused for every id and version by ${wide.filter(row => row.wide === "bot-marker").map(row => `#${row.number} (${row.branch})`).join(", ")}, an open bot PR whose body no longer holds the publisher's own marker (bot-marker)`] : []),
    ...(own.length ? [`publish refused for ${named}, an open bot PR whose head was changed by hand${wide.length ? "" : "; every id of its upstream release at that version is held with it, other ids and versions still publish"}`] : []),
  ];
  return ["", `Publisher health: last bot compat PR ${health.lastPublish ?? "never"}; ${parts.length ? parts.join("; ") : "no blocking PR"}.`];
}

export interface AheadCandidate { id: CompatId; version: string }
export interface HarnessCandidate extends AheadCandidate { runnerOS: "macos" | "linux"; runner: "macos-latest" | "ubuntu-latest" }
export type WatchVerdict = { code: 0 | 3; report: string; ahead: AheadCandidate[]; verified: CompatId[] };
/** Only an explicitly named supported native OS becomes a runnable matrix entry. */
export function harnessMatrix(ahead: readonly AheadCandidate[], manifest: { entries: Record<string, { runnerOS: string[] }> }): { include: HarnessCandidate[] } {
  if (ahead.length > MAX_COMPAT_IDS || new Set(ahead.map(row => row.id)).size !== ahead.length) throw Error("agent-compat: invalid candidate set");
  const include: HarnessCandidate[] = [];
  for (const row of ahead) {
    if (!isCompatId(row.id) || typeof row.version !== "string" || row.version.length > 64 || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(row.version)) throw Error("agent-compat: invalid matrix candidate");
    const entry = manifest.entries[row.id];
    if (!entry || !Array.isArray(entry.runnerOS)) throw Error("agent-compat: manifest runner unavailable");
    if (entry.runnerOS.includes("macos")) include.push({ ...row, runnerOS: "macos", runner: "macos-latest" });
    else if (entry.runnerOS.includes("linux")) include.push({ ...row, runnerOS: "linux", runner: "ubuntu-latest" });
    // Unspecified OS remains an explicit missing/unrunnable artifact for the publisher.
  }
  return { include };
}

// One drift row and the id it belongs to, so a caller (the test) can name which id is ahead without depending on the
// URL or the order of the fetches. `line` is the rendered report bullet.
export type DriftRow = { id: string; line: string };

/**
 * The report rows, split into the two kinds the exit code turns on (#843). `drift` holds the public-source kinds that
 * are ahead or unknown, and only those decide the exit code: every one verified means exit 0, so the workflow can close
 * the drift issue. `notices` holds the informational rows (agy-style no-public-source kinds), which are printed but
 * never make the watcher exit 3 — agy must never cause a failure.
 */
export async function watchRows(fetchImpl: FetchLike = fetch): Promise<{ drift: DriftRow[]; notices: string[]; ahead: AheadCandidate[]; verified: CompatId[] }> {
  const drift: DriftRow[] = [];
  const notices: string[] = [];
  const ahead: AheadCandidate[] = [];
  const verified: CompatId[] = [];
  for (const id of Object.keys(COMPAT) as CompatId[]) {
    const source = SOURCES[id] ?? { kind: "none" as const };
    // A no-public-source kind is an informational note, not drift: it can be neither ahead nor behind a public version.
    if (source.kind === "none") { notices.push(`- **${id}**: no public source; local drift only (${describe(id)}).`); continue; }
    const latest = await latestVersion(source, fetchImpl);
    const verdict = assessVersion(id, latest, []);
    if (verdict.ok && verdict.state === "verified") { verified.push(id); continue; }
    // #1808: a `referenceOnly` entry has no verified version. Its latest published version equal to the install reference is settled (nothing new to prove); a newer one is ahead like any other.
    const policy: CompatPolicy = COMPAT[id];
    if (policy.referenceOnly === true && latest !== undefined && policy.verified.includes(latest)) { verified.push(id); continue; }
    // A source that cannot be read reads as unknown, never as a refusal or a crash.
    const state = latest === undefined ? "unknown" : verdict.state;
    if (latest !== undefined) ahead.push({ id, version: latest });
    drift.push({ id, line: `- **${id}** (${sourceLabel(source)}): latest ${latest ?? "unknown"}, ${state}; ${describe(id)}; repeat the receipt in ${COMPAT[id].receipt} before adding the version.` });
  }
  return { drift, notices, ahead, verified };
}

/** #2473 E4: compare exact verifications only. The tagged table is public data, never a candidate input. */
async function pendingRelease(fetchImpl: FetchLike): Promise<string[]> {
  const table = await readLatestTable(async url => {
    const response = await fetchPublic(url, fetchImpl);
    if (!("text" in response)) throw Error("release response unavailable");
    return response;
  }).catch(() => undefined);
  if (!table || !Object.keys(table.entries).length) return ["", "Pending CLI verifications are unknown. Check the latest agent-hub release and its compatibility table."];

  const rows: string[] = [];
  for (const id of Object.keys(COMPAT) as CompatId[]) {
    const policy: CompatPolicy = COMPAT[id];
    if (policy.referenceOnly) continue;
    const released = table.entries[id];
    const pending = policy.verified.filter(version => !released || released.referenceOnly || !released.verified.includes(version));
    if (pending.length) rows.push(`- \`${id}\` ${pending.join(", ")}`);
  }
  if (!rows.length) return ["", `No pending CLI verifications for agent-hub ${table.release}.`];
  return ["", `Verified on main, missing from agent-hub ${table.release}`, "", ...rows, "",
    "A patch release of agent-hub delivers these versions. A person must authorize the release."];
}

/**
 * The watcher's verdict, importable so tests inject a fake fetch. Exit 0 when every public source is verified (only
 * informational notices remain); exit 3 when any public source is ahead or unknown, with the drift header the step
 * script keys on. Notices are always printed but never move the exit code on their own.
 */
export async function watch(fetchImpl: FetchLike = fetch, now = new Date(), health?: PublisherHealth): Promise<WatchVerdict> {
  const { drift, notices, ahead, verified } = await watchRows(fetchImpl);
  const pending = await pendingRelease(fetchImpl);
  const footer = [...pending, ...(health ? renderPublisherHealth(health) : []), "", `Checked ${now.toISOString().slice(0, 10)} by .github/workflows/agent-compat.yml.`];
  if (!drift.length) {
    // All public sources verified: exit 0 even when an informational notice (agy) remains, so the workflow closes the drift issue.
    const report = ["Every watched agent CLI's latest published version is verified.", ...(notices.length ? ["", "Informational:", ...notices] : []), ...footer];
    return { code: 0, report: report.join("\n"), ahead, verified };
  }
  const report = ["Published agent CLI versions ahead of their verified set (`src/adapters/compat.ts`).", "",
    ...drift.map(row => row.line),
    ...(notices.length ? ["", "Informational (no public source, not drift):", ...notices] : []), "",
    "Next step for each: a model-free receipt in `docs/verification/`, then add the version to `verified` in the same PR. Until then a person may run `ahub agents trust ID VERSION` on their machine.",
    ...footer].join("\n");
  return { code: 3, report, ahead, verified };
}

export async function runWatchCli(args: string[], fetchImpl: FetchLike = fetch, pair?: { id: string; version: string }): Promise<number> {
  try {
    const options: Record<string, string> = {};
    let json = false;
    for (let index = 0; index < args.length; index++) {
      const arg = args[index]!;
      if (arg === "--json") { json = true; continue; }
      if (!["--report", "--output", "--github-output"].includes(arg) || options[arg] !== undefined || !args[index + 1] || args[index + 1]!.startsWith("--")) throw Error("arguments");
      options[arg] = args[++index]!;
    }
    const manifest = JSON.parse(readFileSync(new URL("./compat-receipts/manifest.json", import.meta.url), "utf8"));
    const selected = pair && dispatchCandidate(pair.id, pair.version, manifest.entries);
    let verdict: WatchVerdict, report: string, openPulls: OpenCompatPull[] = [], pullsComplete = true;
    if (selected) {
      if (!isCompatId(selected.id)) throw Error("unknown id");
      report = "Single receipt only. Publication disabled.";
      verdict = { code: 0, report, ahead: [{ id: selected.id, version: selected.version }], verified: [] };
    } else {
      const repo = process.env.GITHUB_REPOSITORY, state = repo && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) ? await publisherState(repo, fetchImpl, process.env.GITHUB_TOKEN) : undefined, health = state?.health;
      verdict = await watch(fetchImpl, new Date(), health);
      openPulls = state?.complete === false ? [] : state?.open ?? []; pullsComplete = state?.complete !== false;
      // A hosted watch has no person's PATH Pi to check. Keep the credential-bearing step data-only.
      const pi = piInstallReport(!options["--github-output"]);
      report = [verdict.report, `Pi install: ${pi.detail}`, pi.command].filter(Boolean).join("\n\n");
    }
    const matrix = harnessMatrix(verdict.ahead, manifest), result = { schemaVersion: 1, ...verdict, report, matrix, ...(openPulls.length ? { openPulls } : {}), ...(pullsComplete ? {} : { openPullsUnknown: true }) };
    if (options["--report"]) writeFileSync(options["--report"], `${report}\n`);
    if (options["--output"]) writeFileSync(options["--output"], `${JSON.stringify(result)}\n`);
    if (options["--github-output"]) appendFileSync(options["--github-output"], `ahead=${verdict.code === 3}\nahead_json=${JSON.stringify(verdict.ahead)}\nverified_json=${JSON.stringify(verdict.verified)}\nmatrix=${JSON.stringify(matrix)}\nhas_runners=${matrix.include.length > 0}\n`);
    console.log(json ? JSON.stringify(result) : report);
    return options["--github-output"] ? 0 : verdict.code;
  } catch (error) {
    console.error(error instanceof CompatDispatchError ? error.message : "agent-compat: watcher input or output unavailable; next: inspect arguments, trusted manifest and runner filesystem before retrying.");
    return 1;
  }
}

if (import.meta.main) process.exitCode = await runWatchCli(process.argv.slice(2), fetch, { id: process.env.COMPAT_ID ?? "", version: process.env.COMPAT_VERSION ?? "" });
