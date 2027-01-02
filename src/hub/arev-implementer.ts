// #2693: whose change a PR head is, and whether an AREV record counts for that change. The filing facts answer the first question and
// nothing a card says later does. The second repeats AREV's own independence rule for a peer the record may not name.
import { packetSettings, reviewProjectId, type ReviewRecordV1 } from "@staix/agent-review/core";
import { modelVendorOf } from "../adapters/registry.ts";
import type { Task } from "./board-types.ts";
import { childOutput } from "./child-output.ts";
import type { PeerId } from "./envelope.ts";
import { filingKind, heldHead } from "./filing-fact.ts";
import { sdlcGh, type SdlcGh } from "./sdlc.ts";

/** The board reads behind a PR review. `filers`: the peers whose accepted filings named this full head as a change. `cards`: the PR's tasks. */
export interface FilingLookup {
  filers: (repo: string, pr: number, head: string) => PeerId[];
  cards: (repo: string, pr: number) => Task[];
}

function sameFamilyAllowed(cwd: string, record: ReviewRecordV1): boolean {
  if (record.packet.subject.mergeBase === undefined) return false; // the rules come from a commit, never from a ref that happens to match
  try { return packetSettings(cwd, { packet: record.packet } as Parameters<typeof packetSettings>[1]).sameFamily === "allow"; }
  catch { return false; } // REVIEW.md cannot be read, so it permits nothing
}

// ponytail: the rule of `arev gate` in AREV 0.37, whose core does not export it. A parity test runs both; call the original once it is exported.
/** What `arev gate` would say about this record's reviewer if the record named `implementer`. */
export function independentOf(cwd: string, record: ReviewRecordV1, implementer: string): boolean {
  const { reviewer } = record, families = [modelVendorOf(reviewer.id), modelVendorOf(reviewer.modelFamily)], theirs = modelVendorOf(implementer);
  const same = reviewer.id === implementer || theirs !== undefined && families.includes(theirs);
  if (same && !reviewer.sameFamilyFallback) return false;
  return !same && !reviewer.sameFamilyFallback && families.some(name => name !== undefined) || sameFamilyAllowed(cwd, record);
}

/** Why a record gives no card a verdict: it names no implementer, or its reviewer is not independent of `of`. */
type RecordHold = { cause: "unnamed" } | { cause: "dependent"; of: string };
export function recordHold(cwd: string, record: ReviewRecordV1, implementer: string): RecordHold | undefined {
  const named = record.reviewer.implementer;
  if (named === undefined) return { cause: "unnamed" };
  const of = [implementer, named].find(peer => !independentOf(cwd, record, peer));
  return of === undefined ? undefined : { cause: "dependent", of };
}

/** The one peer that filed this head as a change, or why there is none, with the card whose owner can settle it. */
export function filedImplementer(filing: FilingLookup, task: Task, head: string): { peer?: PeerId; unknown?: { reason: string; card: Task; key: string } } {
  const { repo, pr } = task.sdlc ?? {};
  const by = repo && pr ? filing.filers(repo, pr, head) : [];
  if (by.length === 1) return { peer: by[0]! };
  const held = `AREV starts no run for PR #${pr} at ${head}, and no record there gives a task a verdict: `;
  const key = `${repo?.toLowerCase() ?? "none"}#${pr}:${head}:unknown:${by.join(",")}`;
  if (by.length) return { unknown: { key, card: task, reason: `${held}${by.join(" and ")} each filed this head as the change, and a filing is never rewritten. Push a new commit and file it from one task, or give the verdict through hub_review.` } };
  const cards = repo && pr ? filing.cards(repo, pr).filter(card => filingKind(card) === "change") : [];
  const filed = (card: Task) => card.state === "in_review" || card.state === "approved";
  // The hub accepts another full head for a filed task, so a new commit is needed only when it already holds this one.
  // `heldHead` is the rule hub_task_done applies; a head that is only recorded with hub_sdlc_record does not block the filing.
  const at = (card: Task) => /^[a-f0-9]{40}$/.test(card.refs.commit ?? "") ? `at ${card.refs.commit}, not at this head` : "without naming a full commit";
  const card = cards.find(card => card.refs.commit === head || filed(card) && heldHead(card) === head) ?? cards.find(card => !filed(card)) ?? cards[0];
  const next = !repo ? `task #${task.id} has no linked repository. Record it with hub_sdlc_record, then file the task with a new full commit in refs.commit, or give the verdict through hub_review.`
    : !card ? "no task of this PR files a change. Link the task that made the change to the PR and file it with hub_task_done and the full commit in refs.commit, or give the verdict through hub_review."
    : filed(card) && heldHead(card) !== head ? `task #${card.id} is filed ${at(card)}. File task #${card.id} again with hub_task_done and the full commit ${head} in refs.commit, or give the verdict through hub_review.`
    : filed(card) ? `task #${card.id} was filed without naming the full commit, or before the hub recorded filings. Push a new commit and file task #${card.id} with its full commit in refs.commit, or give the verdict through hub_review.`
    : `task #${card.id} has not filed it. File task #${card.id} with hub_task_done and the full commit ${head} in refs.commit.`;
  return { unknown: { key, card: card ?? task, reason: `${held}its implementer is unknown, because ${next}` } };
}

export function incompleteFiling(task: Task): string {
  return `AREV cannot review task #${task.id} for PR #${task.sdlc?.pr}: its filing names no full commit, so the implementer of the PR head is unknown. File it again with hub_task_done and the PR's full 40-character head commit in refs.commit. If the hub already holds that commit as the review head and refuses it, push a new commit and file that one, or give the verdict through hub_review.`;
}

/**
 * The GitHub repository whose ledger and PRs AREV uses in this checkout, in AREV's own words. Never read origin another way here: with two
 * origin URLs Git's answers differ, and the hub would compare one repository while AREV reviews the other.
 */
export function reviewRepository(root: string): string | undefined {
  try { return /^github\.com\/([^/]+\/[^/]+)$/i.exec(reviewProjectId(root))?.[1]?.toLowerCase(); } catch { return undefined; }
}

/**
 * #2134: AREV compares its base pin with the PR's `baseRefOid`, which stays behind the default branch's tip until the PR is updated. Only GitHub
 * knows that commit, so it is read through the hub's one gh call site, from the repository `origin` names, as AREV does.
 */
// used-by: test/arev-review-2004.test.ts
export const prBaseOf = (root: string, pr: number, signal?: AbortSignal, gh?: SdlcGh) => prCommit(root, pr, "baseRefOid", signal, gh);

/** One commit GitHub records for a PR of AREV's own repository. `git ls-remote origin` is no substitute: global Git config may rewrite that URL. */
export async function prCommit(root: string, pr: number, field: "baseRefOid" | "headRefOid", signal?: AbortSignal, gh: SdlcGh = sdlcGh): Promise<string | undefined> {
  const repository = reviewRepository(root);
  if (!repository || signal?.aborted) return undefined;
  let stop: (() => void) | undefined;
  // A daemon stop does not wait for gh; the call ends by itself at its own 10 s bound.
  const stopped = new Promise<undefined>(done => { stop = () => done(undefined); signal?.addEventListener("abort", stop, { once: true }); });
  try {
    const read = await Promise.race([gh(["pr", "view", String(pr), "--repo", repository, "--json", field], 10_000, undefined, 1024), stopped]);
    const sha: unknown = read?.code === 0 ? (JSON.parse(read.stdout) as Record<string, unknown> | null)?.[field] : undefined;
    return typeof sha === "string" && /^[a-f0-9]{40}$/.test(sha) ? sha : undefined;
  } catch { return undefined; }
  finally { if (stop) signal?.removeEventListener("abort", stop); }
}

/** The filing names a repository, and AREV reads and reviews the one origin names. Another one has another ledger and another PR. */
export function foreignOrigin(task: Task, root: string): string | undefined {
  const { repo, pr } = task.sdlc ?? {};
  return repo && reviewRepository(root) === repo.toLowerCase() ? undefined
    : `the origin of the task's checkout is not ${repo ?? "a linked repository"}, which the task names, so AREV would review another PR #${pr}. Correct origin or the task's repository link`;
}

/** The notice of a held record. `hosts` is what `arev host` says about the next run. `next`: a round decision the retry has to wait for. */
export function heldNotice(task: Task, head: string, record: { id: string; record: ReviewRecordV1 }, hold: RecordHold, implementer: string, hosts: string, next?: string): string {
  const pr = task.sdlc?.pr, { reviewer } = record.record;
  const why = hold.cause === "unnamed" ? `names no implementer (reviewer.implementer is missing), so nobody can tell whether its reviewer ${reviewer.id} is independent of ${implementer}, who filed the change`
    : `is by ${reviewer.id}, which AREV cannot accept as independent of ${hold.of}${hold.of === implementer ? ", who filed the change" : `, whom the record names. ${implementer} filed the change`}`;
  return `PR #${pr} stays in review at ${head}: the AREV record ${record.id.slice(0, 8)} ${why}. It gives no task on this head a verdict, and the hub starts no other run by itself. ${hosts}`
    + `${next ? ` The AREV rounds stop is latched too, so a retry is refused until a person decides it. ${next} After that, to` : " To"} start exactly one more run, the person runs ahub task assign ${task.id} arev --role reviewer, or the conductor calls hub_task_assign with peer arev and role reviewer. hub_review is the override.`;
}

/** Read `arev host --worktree --json` into one line. Only known words leave it: host ids, two reasons and a time. */
export function hostLine(stdout: string | undefined, pr: number, implementer: string): string {
  const change = " arev host cooldown <host> --until <duration> skips a host, and --clear brings it back.";
  try {
    const answer = JSON.parse(stdout ?? "") as { host?: unknown; considered?: unknown; preview?: { run?: unknown; hosts?: Record<string, { executable?: unknown }> }; cooldowns?: unknown }, parts: string[] = [];
    const known = (value: unknown): value is string => typeof value === "string" && /^[a-z][a-z0-9-]{0,31}$/.test(value);
    const rows = (value: unknown) => Array.isArray(value) ? value as Record<string, unknown>[] : [];
    // The rotation stops at the first host it can use. The preview and the cooldown list cover the ones it did not reach.
    const unreached = [...rows(answer.cooldowns).map(row => ({ ...row, skipped: "cooldown" })),
      ...Object.entries(answer.preview?.hosts ?? {}).filter(([, host]) => host?.executable !== "found").map(([host]) => ({ host, skipped: "unavailable" }))] as Record<string, unknown>[];
    const seen = new Set<unknown>([answer.host]);
    for (const row of [...rows(answer.considered), ...unreached]) {
      if (seen.has(row?.host)) continue;
      seen.add(row?.host);
      if (!known(row?.host) || row.host === implementer || modelVendorOf(row.host) !== undefined && modelVendorOf(row.host) === modelVendorOf(implementer)) continue;
      if (row.skipped === "unavailable") parts.push(`${row.host} is not installed outside this worktree`);
      if (row.skipped === "cooldown") parts.push(`${row.host} is in a quota cooldown${typeof row.until === "string" && /^[0-9T:.-]{10,30}Z$/.test(row.until) ? ` until ${row.until}` : ""}`);
    }
    return `${parts.length ? `Refused independent hosts: ${parts.join(", ")}.` : "No independent host is refused now."} The next run would ${known(answer.host) ? answer.preview?.run === "refused" ? `be refused, because ${answer.host} finds no installed arev command` : `use ${answer.host}` : "find no host"}.${change}`;
  } catch { return `The host check gave no answer; arev host --pr ${pr} --implementer ${implementer} --worktree shows which hosts are refused.${change}`; }
}

/** `arev host` starts no reviewer and writes nothing. The bound is fixed, not a setting: the read is local, and past it the notice names the command instead. It exits nonzero with the same JSON when no host can run. */
export async function readHosts(executable: string | undefined, argv0: string, cwd: string, pr: number, implementer: string, signal: AbortSignal): Promise<string | undefined> {
  return executable && childOutput([executable, "host", "--pr", String(pr), "--implementer", implementer, "--worktree", "--json"], { argv0, cwd, anyExit: true }, 10_000, signal);
}
