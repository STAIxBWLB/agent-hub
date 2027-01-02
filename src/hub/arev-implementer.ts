// #2693: whose change a PR head is, and whether an AREV record counts for that change. The filing facts answer the first question and
// nothing a card says later does. The second repeats AREV's own independence rule for a peer the record may not name.
import { packetSettings, type ReviewRecordV1 } from "@staix/agent-review/core";
import type { Task } from "./board-types.ts";
import { childOutput } from "./child-output.ts";
import type { PeerId } from "./envelope.ts";
import { filingKind } from "./filing-fact.ts";

/** The board reads behind a PR review. `filers`: the peers whose accepted filings named this full head as a change. `cards`: the PR's tasks. */
export interface FilingLookup {
  filers: (repo: string, pr: number, head: string) => PeerId[];
  cards: (repo: string, pr: number) => Task[];
}

// ponytail: a copy of family.ts in AREV 0.37, which its core does not export. The parity test runs both; import the original once it is exported.
const FAMILIES: Readonly<Record<string, string>> = {
  claude: "anthropic", anthropic: "anthropic", codex: "openai", openai: "openai", gpt: "openai",
  kimi: "moonshot", moonshot: "moonshot", qwen: "alibaba", alibaba: "alibaba",
};
function family(value: string): string | undefined {
  const lower = value.trim().toLowerCase(), dash = lower.indexOf("-");
  for (const part of dash > 0 ? [lower, lower.slice(0, dash)] : [lower]) {
    for (const name of [part, part.replace(/(?<=[a-z])[0-9][0-9.]*$/, "")]) if (Object.hasOwn(FAMILIES, name)) return FAMILIES[name];
  }
  return undefined;
}

function sameFamilyAllowed(cwd: string, record: ReviewRecordV1): boolean {
  if (record.packet.subject.mergeBase === undefined) return false; // the rules come from a commit, never from a ref that happens to match
  try { return packetSettings(cwd, { packet: record.packet } as Parameters<typeof packetSettings>[1]).sameFamily === "allow"; }
  catch { return false; } // REVIEW.md cannot be read, so it permits nothing
}

/** What `arev gate` would say about this record's reviewer if the record named `implementer`. */
export function independentOf(cwd: string, record: ReviewRecordV1, implementer: string): boolean {
  const { reviewer } = record, families = [family(reviewer.id), family(reviewer.modelFamily)], theirs = family(implementer);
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
  const card = cards.find(card => card.refs.commit === head) ?? cards.find(card => !filed(card)) ?? cards[0];
  const next = !repo ? `task #${task.id} has no linked repository. Record it with hub_sdlc_record, then file the task with a new full commit in refs.commit, or give the verdict through hub_review.`
    : !card ? "no task of this PR files a change. Link the task that made the change to the PR and file it with hub_task_done and the full commit in refs.commit, or give the verdict through hub_review."
    : filed(card) ? `task #${card.id} was filed without naming the full commit, or before the hub recorded filings. Push a new commit and file task #${card.id} with its full commit in refs.commit, or give the verdict through hub_review.`
    : `task #${card.id} has not filed it. File task #${card.id} with hub_task_done and the full commit ${head} in refs.commit.`;
  return { unknown: { key, card: card ?? task, reason: `${held}its implementer is unknown, because ${next}` } };
}

/** The notice of a held record. `hosts` is what `arev host` says about the next run. */
export function heldNotice(task: Task, head: string, record: { id: string; record: ReviewRecordV1 }, hold: RecordHold, implementer: string, hosts: string): string {
  const pr = task.sdlc?.pr, { reviewer } = record.record;
  const why = hold.cause === "unnamed" ? `names no implementer (reviewer.implementer is missing), so nobody can tell whether its reviewer ${reviewer.id} is independent of ${implementer}, who filed the change`
    : `is by ${reviewer.id}, which AREV cannot accept as independent of ${hold.of}${hold.of === implementer ? ", who filed the change" : `, whom the record names. ${implementer} filed the change`}`;
  return `PR #${pr} stays in review at ${head}: the AREV record ${record.id.slice(0, 8)} ${why}. It gives no task on this head a verdict, and the hub starts no other run by itself. ${hosts}`
    + ` To start exactly one more run, the person runs ahub task assign ${task.id} arev --role reviewer, or the conductor calls hub_task_assign with peer arev and role reviewer. hub_review is the override.`;
}

/** Read `arev host --json` into one line. Only known words leave it: host ids, two reasons and a time. */
export function hostLine(stdout: string | undefined, pr: number, implementer: string): string {
  const change = " arev host cooldown <host> --until <duration> skips a host, and --clear brings it back.";
  try {
    const answer = JSON.parse(stdout ?? "") as { host?: unknown; considered?: unknown }, parts: string[] = [];
    const known = (value: unknown): value is string => typeof value === "string" && /^[a-z][a-z0-9-]{0,31}$/.test(value);
    for (const row of Array.isArray(answer.considered) ? answer.considered as Record<string, unknown>[] : []) {
      if (!known(row?.host) || row.host === implementer || family(row.host) !== undefined && family(row.host) === family(implementer)) continue;
      if (row.skipped === "unavailable") parts.push(`${row.host} is not installed`);
      if (row.skipped === "cooldown") parts.push(`${row.host} is in a quota cooldown${typeof row.until === "string" && /^[0-9T:.-]{10,30}Z$/.test(row.until) ? ` until ${row.until}` : ""}`);
    }
    return `${parts.length ? `Refused independent hosts: ${parts.join(", ")}.` : "No independent host is refused now."} The next run would use ${known(answer.host) ? answer.host : "no host"}.${change}`;
  } catch { return `The host check gave no answer; arev host --pr ${pr} --implementer ${implementer} shows which hosts are refused.${change}`; }
}

/** `arev host` starts no reviewer and writes nothing. */
export async function readHosts(executable: string | undefined, argv0: string, cwd: string, pr: number, implementer: string, signal: AbortSignal): Promise<string | undefined> {
  return executable && childOutput([executable, "host", "--pr", String(pr), "--implementer", implementer, "--json"], { argv0, cwd }, 10_000, signal);
}
