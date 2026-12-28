import type { CompatPublishAction } from "./compat-publish.ts";

export type SupersedeRow = Extract<CompatPublishAction, { kind: "supersede-pr" }>;
export const supersedeRows = (actions: readonly CompatPublishAction[]): SupersedeRow[] => actions.filter((row): row is SupersedeRow => row.kind === "supersede-pr");
export const replacementsOf = (row: SupersedeRow): string[] => row.replacementBranches ?? [row.replacementBranch];
/** The old-PR rows whose same-release replacement `branch` must wait for other replacements (newer PRs or open newer PRs that carry omitted members) to be re-read. */
export const rowsWaitingOn = (rows: readonly SupersedeRow[], branch: string, version: string): SupersedeRow[] =>
  rows.filter(row => row.version === version && replacementsOf(row).includes(branch) && (row.replacementBranches || row.carriedBy?.length));
/** Replacements of the same old PRs planned for another (newer) version: a same-release PR waits for each of them, so they publish first (versions descending) and a missing one blocks it. */
export const prerequisitesOf = (rows: readonly SupersedeRow[], actions: readonly CompatPublishAction[], branch: string, version: string): string[] =>
  [...new Set(rowsWaitingOn(rows, branch, version).flatMap(row => replacementsOf(row).filter(other => other !== branch && actions.some(a => a.kind !== "supersede-pr" && a.kind !== "update-drift" && a.branch === other && a.version !== row.version))))];
