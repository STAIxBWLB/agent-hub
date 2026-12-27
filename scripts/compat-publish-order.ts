import type { CompatPublishAction } from "./compat-publish.ts";

export type SupersedeRow = Extract<CompatPublishAction, { kind: "supersede-pr" }>;
export const supersedeRows = (actions: readonly CompatPublishAction[]): SupersedeRow[] => actions.filter((row): row is SupersedeRow => row.kind === "supersede-pr");
export const replacementsOf = (row: SupersedeRow): string[] => row.replacementBranches ?? [row.replacementBranch];
/** Branches planned for a newer version than the old PR they replace: they publish first. */
export function newerBranches(rows: readonly SupersedeRow[], actions: readonly CompatPublishAction[]): Set<string> {
  return new Set(rows.flatMap(row => replacementsOf(row).filter(branch => actions.some(a => a.kind !== "supersede-pr" && a.kind !== "update-drift" && a.branch === branch && a.version !== row.version))));
}
/** The old-PR rows whose same-release replacement `branch` must wait for other replacements (newer PRs or open newer PRs that carry omitted members) to be re-read. */
export const rowsWaitingOn = (rows: readonly SupersedeRow[], branch: string, version: string): SupersedeRow[] =>
  rows.filter(row => row.version === version && replacementsOf(row).includes(branch) && (row.replacementBranches || row.carriedBy?.length));
