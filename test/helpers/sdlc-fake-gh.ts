// #1830 S5i: the fake GitHub shared by sdlc-merge.test.ts and sdlc-merge-recording.test.ts. The log of every argv stays per file (passed in), so a file reads only its own calls.
import type { SdlcGh } from "../../src/hub/sdlc.ts";

export const A = "a".repeat(40), B = "b".repeat(40), BASE = "c".repeat(40), MERGED = "d".repeat(40);

export interface World { head: string; draft: boolean; branch: string; state: "OPEN" | "MERGED"; review: "APPROVED" | "CHANGES_REQUESTED" | null; threads: number; requests: number | null; paths: string[]; checks: { name: string; conclusion?: string; status?: string }[] }
export const pr = (patch: Partial<World> = {}): World => ({ head: A, draft: false, branch: "feat/786", state: "OPEN", review: null, threads: 0, requests: 0, paths: ["src/a.ts"], checks: [{ name: "gate", conclusion: "SUCCESS" }], ...patch });

export function fakeGhWith(allCalls: string[][], prs: Record<number, World>, options: { mergeExit?: number; mergeLands?: boolean; hold?: Promise<void>; /** Runs before each call is answered: how a test moves GitHub between two reads. */ onCall?: (args: string[], index: number) => void } = {}) {
  const calls: string[][] = [];
  const view = (n: number) => { const p = prs[n]!; return { headRefOid: p.head, headRefName: p.branch, isDraft: p.draft, baseRefName: "main", baseRefOid: BASE, state: p.state, changedFiles: p.paths.length, statusCheckRollup: p.checks, reviewDecision: p.review, ...(p.requests === null ? {} : { reviewRequests: Array.from({ length: p.requests }, () => ({ requestedReviewer: { __typename: "User" } })) }), files: p.paths.map(path => ({ path, changeType: "MODIFIED" })), mergeCommit: p.state === "MERGED" ? { oid: MERGED } : undefined }; };
  const run: SdlcGh = async args => {
    await options.hold;
    options.onCall?.(args, calls.length);
    calls.push(args); allCalls.push(args);
    if (args[0] === "pr" && args[1] === "merge") {
      const n = Number(args[2]);
      if (options.mergeLands !== false && (options.mergeExit ?? 0) === 0) prs[n]!.state = "MERGED";
      return { code: options.mergeExit ?? 0, stdout: "" };
    }
    const open = Object.entries(prs).filter(([, p]) => p.state === "OPEN").map(([n, p]) => ({ number: Number(n), headRefOid: p.head, baseRefName: "main", baseRefOid: BASE }));
    if (args[0] === "pr" && args[1] === "list") return { code: 0, stdout: JSON.stringify(open) };
    if (args[0] === "pr" && args[1] === "view") return prs[Number(args[2])] ? { code: 0, stdout: JSON.stringify(view(Number(args[2]))) } : { code: 1, stdout: "" };
    const finalQuery = args.find(arg => arg.startsWith("query=") && arg.includes("queue_p"));
    if (finalQuery) {
      const repository: Record<string, unknown> = {};
      for (const match of finalQuery.matchAll(/queue_p([0-9]+):/g)) {
        const n = Number(match[1]), p = prs[n]!;
        repository[`queue_p${n}`] = { headRefOid: p.head, state: p.state, isDraft: p.draft, baseRefName: "main", baseRefOid: BASE, changedFiles: p.paths.length, reviewDecision: p.review,
          reviewRequests: { nodes: Array.from({ length: p.requests ?? 0 }, () => ({ requestedReviewer: { __typename: "User" } })), pageInfo: { hasNextPage: false } }, reviewThreads: { nodes: Array.from({ length: p.threads }, () => ({ isResolved: false })), pageInfo: { hasNextPage: false } },
          statusCheckRollup: { contexts: { nodes: p.checks, pageInfo: { hasNextPage: false } } } };
      }
      for (const match of finalQuery.matchAll(/queue_i([0-9]+):issue\(number:([0-9]+)\)/g)) repository[`queue_i${match[1]}`] = { number: Number(match[2]), labels: { nodes: [], pageInfo: { hasNextPage: false } } };
      repository.pullRequests = { nodes: open, pageInfo: { hasNextPage: false } };
      return { code: 0, stdout: JSON.stringify({ data: { repository } }) };
    }
    const n = Number(args.at(-1)?.split("=")[1]), issueArg = args.find(arg => arg.startsWith("issue="));
    const p = prs[n];
    if (!p) return { code: 1, stdout: "" };
    return { code: 0, stdout: JSON.stringify({ data: { repository: { pullRequest: { headRefOid: p.head, reviewThreads: { nodes: Array.from({ length: p.threads }, () => ({ isResolved: false })), pageInfo: { hasNextPage: false } } },
      ...(issueArg ? { issue: { number: Number(issueArg.split("=")[1]), labels: { nodes: [], pageInfo: { hasNextPage: false } } } } : {}) } } }) };
  };
  return { run, calls, merges: () => calls.filter(c => c[0] === "pr" && c[1] === "merge") };
}

