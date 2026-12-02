// #1856 T3: the board receipt repairs `ahub sdlc sync` plans. Pure over injected reads: it writes nothing, and the same function re-runs before an apply.
import { createHash } from "node:crypto";
import type { SdlcGh } from "./sdlc.ts";

type SyncState = "proposed" | "in_progress" | "in_review" | "changes_requested" | string;
interface SyncTask {
  id: number; state: SyncState; /** Public title only (`Tasks.publicTitle`); empty for a private task. */ title: string; pii: boolean;
  refsRepo?: string; /** The task's own branch and its instance worktree branch. */ branches: readonly string[]; historyLength: number;
  sdlc?: { repo?: string; issue?: number; pr?: number; localHead?: string; reviewedHead?: string };
}
type SyncOperation =
  | { kind: "link"; task: number; repo: string; issue: number; reason: string }
  | { kind: "bind"; task: number; repo: string; pr: number; localHead: string; reason: string }
  | { kind: "adopt"; task: number; repo: string; pr: number; reason: string };
interface SyncPlan {
  /** #1856 T4: the generated roadmap files to refresh in the caller's worktree (never a milestone state), and why it is not planned. */
  roadmap?: { files: string[]; digest: string }; roadmapSkipped?: string;
  /** Settled issues the preview would close, and the ones it skipped with the reason. */
  closes: { issue: number; repo: string; tasks: number[]; reason: string }[]; closeSkipped: { issue: number; reason: string }[];
  operations: SyncOperation[]; ambiguous: { task: number; reason: string }[]; headMoved: { task: number; pr: number; head: string; recorded: string }[];
  /** Reads that did not complete: no operation of that kind is planned from them. */ unavailable: string[];
  withheld: number; fingerprint: string; repository: string | undefined; deadlineMs: number;
}
interface SyncInput {
  repository: string | undefined; /** Names who may apply, so authority drift changes the fingerprint. */ authority: string;
  gh: SdlcGh; tasks: readonly SyncTask[]; now?: () => number; deadlineMs?: number;
  /** The caller's `--write-roadmap`: whether the generated files are tracked in its worktree, and the hub's rendering of them. */
  roadmap?: { tracked: boolean; render: () => Promise<{ json: string; markdown: string }> };
  /** The caller's `--close-settled-issues`, already admitted by roadmap apply authority. Every board card with an issue, private ones as blockers only. */
  closeSettled?: { cards: readonly { id: number; state: string; pii: boolean; repo?: string; issue?: number; pr?: number }[] };
}

const CLOSE_CAP = 20, SYNC_DEADLINE_MS = 30_000, READ_MS = 10_000, READ_BYTES = 1024 * 1024, ACTIVE = new Set(["in_progress", "in_review", "changes_requested"]), SHA = /^[a-f0-9]{40}$/;
const OPEN_PRS = (owner: string, name: string) => `query{repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}){pullRequests(states:OPEN,first:100,orderBy:{field:UPDATED_AT,direction:DESC}){nodes{number isDraft headRefName headRefOid url}}}}`;

/** Every unqualified `#N` in a public title (not `owner/repo#N`, not part of a word). */
const titleIssues = (title: string): number[] => [...new Set([...title.matchAll(/(?<![\w/#-])#(\d{1,9})(?!\w)/g)].map(match => Number(match[1])))];

export async function planSdlcSync(input: SyncInput): Promise<SyncPlan> {
  const now = input.now ?? (() => performance.now()), deadlineMs = input.deadlineMs ?? SYNC_DEADLINE_MS, deadline = now() + deadlineMs;
  const gh = async (args: string[]) => {
    const remaining = deadline - now();
    if (remaining <= 0) throw new Error("deadline");
    return input.gh(args, Math.min(READ_MS, remaining), undefined, READ_BYTES);
  };
  const json = async (args: string[]): Promise<unknown | undefined> => {
    try { const reply = await gh(args); return reply.code === 0 && Buffer.byteLength(reply.stdout) < READ_BYTES ? JSON.parse(reply.stdout) : undefined; } catch { return undefined; }
  };
  const repo = input.repository, operations: SyncOperation[] = [], ambiguous: SyncPlan["ambiguous"] = [], headMoved: SyncPlan["headMoved"] = [], unavailable: string[] = [];
  const visible = input.tasks.filter(task => !task.pii), withheld = input.tasks.length - visible.length;

  // Title-primary issue link: exactly one unqualified #N in the title, whatever the detail cites.
  if (repo) for (const task of visible) {
    if (task.sdlc?.issue !== undefined || (task.refsRepo !== undefined && task.refsRepo.toLowerCase() !== repo.toLowerCase())) continue;
    const named = titleIssues(task.title);
    if (named.length === 1) operations.push({ kind: "link", task: task.id, repo, issue: named[0]!, reason: `the title names #${named[0]} and the task records no issue` });
    else if (named.length > 1) ambiguous.push({ task: task.id, reason: `the title names ${named.map(n => `#${n}`).join(" and ")}; record the right one with ahub sdlc record ${task.id} '{"repo":"${repo}","issue":<n>}'` });
  }

  const [owner, name] = repo?.split("/") ?? [];
  const wantsPrs = !!repo && visible.some(task => ACTIVE.has(task.state) || task.sdlc?.pr !== undefined);
  let open: { number: number; headRefName: string; headRefOid: string }[] | undefined, merged: { number: number; headRefOid: string }[] | undefined;
  const needMerged = !!repo && (visible.some(task => task.sdlc?.pr !== undefined) || !!input.closeSettled);
  if (owner && name && (wantsPrs || needMerged)) {
    if (wantsPrs) {
      const data = await json(["api", "graphql", "-f", `query=${OPEN_PRS(owner, name)}`]) as { data?: { repository?: { pullRequests?: { nodes?: unknown } } } } | undefined;
      const nodes = data?.data?.repository?.pullRequests?.nodes;
      if (Array.isArray(nodes)) open = nodes.filter((node): node is { number: number; headRefName: string; headRefOid: string } => !!node && typeof node.number === "number" && typeof node.headRefName === "string" && typeof node.headRefOid === "string" && SHA.test(node.headRefOid));
      else unavailable.push("open pull requests");
    }
    if (needMerged) {
      const list = await json(["pr", "list", "--repo", repo!, "--state", "merged", "--limit", "100", "--json", "number,headRefOid"]);
      if (Array.isArray(list)) merged = list.filter((row): row is { number: number; headRefOid: string } => !!row && typeof row.number === "number" && typeof row.headRefOid === "string");
      else unavailable.push("merged pull requests");
    }
  }

  if (open && repo) {
    const byNumber = new Map(open.map(pr => [pr.number, pr]));
    const claims = new Map<number, number[]>(), chosen = new Map<number, { number: number; headRefOid: string }>();
    for (const task of visible.filter(item => ACTIVE.has(item.state))) {
      const recorded = task.sdlc?.pr;
      if (recorded !== undefined) {
        const pr = byNumber.get(recorded), localHead = task.sdlc?.localHead;
        if (!pr || pr.headRefOid === localHead || (task.sdlc?.repo !== undefined && task.sdlc.repo.toLowerCase() !== repo.toLowerCase())) continue;
        // A review is bound to its reviewed head: report the movement and never write over it.
        if (task.state === "in_review") headMoved.push({ task: task.id, pr: pr.number, head: pr.headRefOid, recorded: localHead ?? "none" });
        else operations.push({ kind: "bind", task: task.id, repo, pr: pr.number, localHead: pr.headRefOid, reason: `PR #${pr.number} is open at a newer head than the recorded one` });
        continue;
      }
      const matches = open.filter(pr => task.branches.includes(pr.headRefName));
      if (matches.length > 1) ambiguous.push({ task: task.id, reason: `${matches.length} open PRs match its branch (${matches.map(pr => `#${pr.number}`).join(", ")}); record the right one with ahub sdlc record ${task.id} '{"pr":<n>,"localHead":"<head sha>"}'` });
      else if (matches.length === 1) { chosen.set(task.id, matches[0]!); claims.set(matches[0]!.number, [...claims.get(matches[0]!.number) ?? [], task.id]); }
    }
    for (const [taskId, pr] of chosen) {
      const rivals = claims.get(pr.number)!;
      if (rivals.length > 1) ambiguous.push({ task: taskId, reason: `PR #${pr.number} matches the branches of tasks ${rivals.join(", ")}; record the right owner with ahub sdlc record <task> '{"pr":${pr.number},"localHead":"${pr.headRefOid}"}'` });
      else operations.push({ kind: "bind", task: taskId, repo, pr: pr.number, localHead: pr.headRefOid, reason: `PR #${pr.number} is the one open PR on its branch` });
    }
  }

  if (merged && repo) {
    const byNumber = new Map(merged.map(pr => [pr.number, pr]));
    for (const task of visible) {
      const recorded = task.sdlc?.pr, head = task.sdlc?.reviewedHead ?? task.sdlc?.localHead;
      if (recorded === undefined || task.state === "approved" || !(task.state === "proposed" || ACTIVE.has(task.state))) continue;
      const pr = byNumber.get(recorded);
      if (pr && head && pr.headRefOid === head) operations.push({ kind: "adopt", task: task.id, repo: task.sdlc?.repo ?? repo, pr: recorded, reason: `PR #${recorded} merged at the recorded head` });
    }
  }

  // #1856 T4: close an issue only when a linked task is approved at a merged PR, none is unsettled and the live body has no open checklist item.
  const closes: SyncPlan["closes"] = [], closeSkipped: SyncPlan["closeSkipped"] = [];
  if (input.closeSettled && repo) {
    const mergedNumbers = new Set((merged ?? []).map(pr => pr.number)), here = (card: { repo?: string }) => card.repo === undefined || card.repo.toLowerCase() === repo.toLowerCase();
    const cards = input.closeSettled.cards.filter(card => card.issue !== undefined && here(card));
    const issues = [...new Set(cards.filter(card => !card.pii && card.state === "approved" && card.pr !== undefined && mergedNumbers.has(card.pr)).map(card => card.issue!))].sort((a, b) => a - b);
    for (const issue of issues.slice(0, CLOSE_CAP)) {
      const linked = cards.filter(card => card.issue === issue);
      const unsettled = linked.filter(card => card.state !== "approved" && card.state !== "cancelled");
      if (unsettled.length) { closeSkipped.push({ issue, reason: `${unsettled.length} linked task${unsettled.length === 1 ? " is" : "s are"} still unsettled` }); continue; }
      const view = await json(["issue", "view", String(issue), "--repo", repo, "--json", "body,state"]) as { body?: unknown; state?: unknown } | undefined;
      if (!view || typeof view.body !== "string") { closeSkipped.push({ issue, reason: "the live issue could not be read" }); unavailable.includes("issue bodies") || unavailable.push("issue bodies"); continue; }
      if (view.state !== "OPEN") continue;
      if (/^\s*(?:[-*+]|\d+[.)])\s+\[ \]/m.test(view.body)) { closeSkipped.push({ issue, reason: "the issue body has an unchecked item" }); continue; }
      closes.push({ issue, repo, tasks: linked.filter(card => !card.pii).map(card => card.id), reason: "linked tasks are approved with a merged PR and the body has no open item" });
    }
    if (issues.length > CLOSE_CAP) closeSkipped.push({ issue: 0, reason: `${issues.length - CLOSE_CAP} more candidates not read; rerun after these` });
    // A private card that names the issue blocks closing it without ever being described.
  }
  let roadmap: SyncPlan["roadmap"], roadmapSkipped: string | undefined;
  if (input.roadmap) {
    if (!input.roadmap.tracked) roadmapSkipped = "docs/roadmap.json is not tracked in this worktree";
    else {
      try { const files = await input.roadmap.render(); roadmap = { files: ["docs/roadmap.json", "docs/roadmap.md"], digest: createHash("sha256").update(JSON.stringify([files.json, files.markdown])).digest("hex") }; }
      catch { roadmapSkipped = "the roadmap could not be rendered; run ahub roadmap export"; unavailable.push("roadmap"); }
    }
  }

  operations.sort((left, right) => left.task - right.task || left.kind.localeCompare(right.kind));
  ambiguous.sort((left, right) => left.task - right.task); headMoved.sort((left, right) => left.task - right.task);
  // The fingerprint binds the plan, the origin, the authority and every considered card's history length, so board drift changes it.
  const board = visible.map(task => [task.id, task.state, task.historyLength]);
  const fingerprint = createHash("sha256").update(JSON.stringify({ repo: repo ?? null, authority: input.authority, operations, ambiguous, headMoved, withheld, board, roadmap: roadmap ?? null, closes })).digest("hex");
  return { operations, ambiguous, headMoved, unavailable, withheld, fingerprint, repository: repo, deadlineMs, closes, closeSkipped, ...(roadmap ? { roadmap } : {}), ...(roadmapSkipped ? { roadmapSkipped } : {}) };
}
