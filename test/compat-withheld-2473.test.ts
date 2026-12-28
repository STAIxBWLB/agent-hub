import { expect, test } from "bun:test";
import { dryRunKept, withheldBranches } from "../scripts/compat-publish-checks.ts";

const order = (a: string, b: string) => Number(a) - Number(b);
// A+B at 98 (old1), B+C at 99 (old2), newer C at 100 undispatched: planned A at 98 and B at 99 wait on the carrier or on each other.
const work = [{ action: { branch: "A98", version: "98" } }, { action: { branch: "B99", version: "99" } }];
const newer = (branch: string) => branch === "A98" ? ["B99"] : [];
const supersedes = [{ kind: "supersede-pr", number: 1, replacementBranch: "A98" }, { kind: "supersede-pr", number: 2, replacementBranch: "B99", carriedBy: [{ number: 9, branch: "C100" }] }];

test("#2473 an unmet carrier withholds its replacement and, through the newer prerequisite, the older one, so a dry run keeps both old PRs", async () => {
  const withheld = await withheldBranches(work, newer, async branch => branch === "B99" ? "C100" : undefined, order);
  expect([...withheld]).toEqual([["B99", "C100"], ["A98", "B99"]]);
  const unmet = async (row: { carriedBy?: { branch: string }[] }) => row.carriedBy?.[0]?.branch;
  const rows = await dryRunKept(supersedes, withheld, new Set(), unmet);
  expect(rows.map(row => [row.number, row.reason])).toEqual([[1, "replacement-changed"], [2, "replacement-changed"]]);
});

test("#2473 nothing is withheld when every carrier is met and every prerequisite is in the run; a prerequisite missing from the run withholds its dependent", async () => {
  expect([...await withheldBranches(work, newer, async () => undefined, order)]).toEqual([]);
  expect([...await withheldBranches(work.slice(0, 1), newer, async () => undefined, order)]).toEqual([["A98", "B99"]]);
  expect(await dryRunKept(supersedes, new Map(), new Set(), async () => undefined)).toEqual([]);
  expect((await dryRunKept(supersedes, new Map(), new Set(["A98"]), async () => undefined)).map(row => [row.number, row.reason])).toEqual([[1, "replacement-blocked"]]);
});
