import type { SdlcGh } from "./sdlc.ts";

type IssueState = "open" | "closed";

/** The GitHub label that marks an issue as deliberately open, so drift rule 2 leaves it alone (#2118). Fixed, never a setting. */
const TRACKING_LABEL = "tracking";

/** What one roadmap issue ref resolves to: its state, and whether it carries the tracking label (undefined when its label data is unreadable). */
interface IssueEvidence { state: IssueState; tracking: boolean | undefined }

const ROADMAP_ISSUE_CEILING = 1000;
export const GRAPHQL_CHUNK = 50;

interface GraphqlIssue { number: number; state: "OPEN" | "CLOSED"; milestone: number | null; tracking: boolean | undefined }

/** One literal read-only query for up to 50 integer issue aliases of one repository (`graphqlQueryOnly`-compatible). */
function graphqlIssueArgs(repo: string, numbers: readonly number[]): string[] {
  const slash = repo.indexOf("/");
  if (slash < 1 || numbers.length < 1 || numbers.length > GRAPHQL_CHUNK || numbers.some(n => !Number.isSafeInteger(n) || n < 1)) throw new Error("invalid graphql issue chunk");
  // #2118: labels ride in the same chunk as the state. `first: 50` is a hard bound; `pageInfo.hasNextPage` makes an issue whose label list was cut
  // unreadable for tracking rather than untracked, so a long-labelled issue can never pass for a plain one.
  const fields = numbers.map(n => `i${n}:issue(number:${n}){number url state milestone{number} labels(first:50){pageInfo{hasNextPage} nodes{name}}}`).join(" ");
  return ["api", "graphql", "--hostname", "github.com", "-f", `query=query($owner:String!,$name:String!){repository(owner:$owner,name:$name){${fields}}}`, "-f", `owner=${repo.slice(0, slash)}`, "-f", `name=${repo.slice(slash + 1)}`];
}

/**
 * #2118: the tracking flag from one issue's label data. Unreadable, malformed, cut by the page bound or absent data is undefined (rule 2 unknown for
 * that ref), never false: a chunk that cannot list the labels must not read as "this issue is not tracking".
 */
function trackingLabel(labels: unknown): boolean | undefined {
  if (!labels || typeof labels !== "object" || Array.isArray(labels)) return undefined;
  const row = labels as Record<string, unknown>, nodes = row.nodes, pageInfo = row.pageInfo;
  if (!Array.isArray(nodes) || !pageInfo || typeof pageInfo !== "object" || Array.isArray(pageInfo)) return undefined;
  if (typeof (pageInfo as Record<string, unknown>).hasNextPage !== "boolean") return undefined;
  if ((pageInfo as { hasNextPage: boolean }).hasNextPage) return undefined;
  if (!nodes.every(node => !!node && typeof node === "object" && !Array.isArray(node) && typeof (node as Record<string, unknown>).name === "string")) return undefined;
  // GitHub label names compare case-insensitively: `Tracking` marks the same issue as `tracking`.
  return nodes.some(node => (node as { name: string }).name.toLowerCase() === TRACKING_LABEL);
}

/**
 * Read one chunk. A null node (missing issue or a pull request) is absent from the map; a failed, oversized or malformed
 * chunk, or a node whose number or canonical URL differs, is undefined so no ref of the chunk is resolved.
 */
export async function readGraphqlIssueChunk(repo: string, numbers: readonly number[], gh: SdlcGh, timeout: number): Promise<Map<number, GraphqlIssue> | undefined> {
  try {
    const result = await gh(graphqlIssueArgs(repo, numbers), timeout, undefined, 2 * 1024 * 1024);
    if (Buffer.byteLength(result.stdout) > 2 * 1024 * 1024) return undefined;
    // gh exits 1 whenever an aliased issue is null and still prints the data: accept that only when every error is NOT_FOUND for a null member of this chunk.
    const root = JSON.parse(result.stdout) as { data?: { repository?: Record<string, unknown> | null }; errors?: unknown };
    const node = root?.data?.repository;
    if (!node || typeof node !== "object" || Array.isArray(node)) return undefined;
    const errors = root.errors === undefined ? [] : root.errors;
    if (!Array.isArray(errors) || result.code !== 0 && errors.length === 0) return undefined;
    for (const error of errors) {
      const path = (error as { path?: unknown })?.path, key = Array.isArray(path) && path.length === 2 && path[0] === "repository" ? path[1] : undefined;
      if ((error as { type?: unknown })?.type !== "NOT_FOUND" || typeof key !== "string" || !numbers.some(n => `i${n}` === key) || node[key] !== null) return undefined;
    }
    const out = new Map<number, GraphqlIssue>();
    for (const n of numbers) {
      const row = node[`i${n}`];
      if (row === null) continue;
      if (!row || typeof row !== "object" || Array.isArray(row)) return undefined;
      const r = row as Record<string, unknown>, ms = r.milestone;
      if (r.number !== n || typeof r.url !== "string" || r.url.toLowerCase() !== `https://github.com/${repo.toLowerCase()}/issues/${n}` || r.state !== "OPEN" && r.state !== "CLOSED") return undefined;
      if (ms !== null && (!ms || typeof ms !== "object" || !Number.isSafeInteger((ms as Record<string, unknown>).number))) return undefined;
      out.set(n, { number: n, state: r.state, milestone: ms === null ? null : (ms as { number: number }).number, tracking: trackingLabel(r.labels) });
    }
    return out;
  } catch { return undefined; }
}

/** The state-only projection `roadmapExport` renders: the generated page never carries label data (#2118). */
export function issueStateMap(states: ReadonlyMap<string, IssueEvidence>): Map<string, IssueState> {
  return new Map([...states].map(([ref, row]) => [ref, row.state] as const));
}

/** Live evidence for one roadmap snapshot. Missing keys are unknown. */
export async function roadmapIssueStates(refs: ReadonlySet<string>, gh: SdlcGh, current: () => void): Promise<Map<string, IssueEvidence>> {
  const pending = [...refs].sort().slice(0, ROADMAP_ISSUE_CEILING), states = new Map<string, IssueEvidence>();
  const groups = new Map<string, number[]>();
  for (const ref of pending) {
    const match = /^([A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100})#([1-9][0-9]*)$/.exec(ref);
    if (!match) continue;
    const key = match[1]!.toLowerCase(), list = groups.get(key) ?? [];
    list.push(Number(match[2])); groups.set(key, list);
  }
  const chunks: { repo: string; numbers: number[] }[] = [];
  for (const [repo, list] of groups) for (let i = 0; i < list.length; i += GRAPHQL_CHUNK) chunks.push({ repo, numbers: list.slice(i, i + GRAPHQL_CHUNK) });
  const deadline = performance.now() + 20_000;
  let next = 0, stopped = false;
  const worker = async () => {
    try {
      while (!stopped && next < chunks.length && performance.now() < deadline) {
        const chunk = chunks[next++]!;
        current();
        const left = deadline - performance.now();
        const found = left > 0 ? await readGraphqlIssueChunk(chunk.repo, chunk.numbers, gh, Math.min(10_000, left)) : undefined;
        current();
        if (found && performance.now() < deadline) for (const [n, issue] of found) {
          // Keys keep the caller's spelling: match by lowercase repo.
          for (const ref of pending) if (ref.toLowerCase() === `${chunk.repo}#${n}`) states.set(ref, { state: issue.state === "CLOSED" ? "closed" : "open", tracking: issue.tracking });
        }
      }
    } catch (error) {
      stopped = true;
      throw error;
    }
  };
  // Drain already started reads before surfacing a revoked snapshot.
  const results = await Promise.allSettled(Array.from({ length: Math.min(4, chunks.length) }, worker));
  for (const result of results) if (result.status === "rejected") throw result.reason;
  return states;
}
