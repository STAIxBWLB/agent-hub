import type { HistoryEntry, SpecRef, SpecTaskReport, Task } from "./board.ts";

export function specReportHistory(report: unknown, binding: unknown, event: string, task: Task): Pick<HistoryEntry, "specReport" | "specRefBinding"> {
  if (!report || typeof report !== "object" || Array.isArray(report) || !["done", "done (checking)", "spec acknowledged"].includes(event)
    || typeof binding !== "string" || !/^[a-f0-9]{64}$/.test(binding)) throw new Error("invalid task spec report metadata");
  const value = report as Record<string, unknown>;
  if (Object.keys(value).some(key => !["head", "complete", "errors", "unchanged", "changed", "truncated", "reason"].includes(key))
    || typeof value.head !== "string" || value.head !== "" && !/^[a-f0-9]{40}$/.test(value.head)
    || value.head === "" && value.complete !== false || typeof value.complete !== "boolean"
    || !Number.isSafeInteger(value.errors) || (value.errors as number) < 0 || (value.errors as number) > 1_000_000
    || value.truncated !== undefined && value.truncated !== true
    || value.reason !== undefined && (typeof value.reason !== "string" || value.reason.length > 500 || /[\p{Cc}\p{Cf}]/u.test(value.reason))
    || !Array.isArray(value.unchanged) || value.unchanged.length > 20 || !Array.isArray(value.changed) || value.changed.length > 20) throw new Error("invalid task spec report metadata");
  const ref = (raw: unknown): SpecRef => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("invalid task spec report metadata");
    const row = raw as Record<string, unknown>;
    if (Object.keys(row).some(key => !["id", "path", "title", "reason"].includes(key))
      || typeof row.id !== "string" || !row.id.trim() || row.id.length > 160 || /[\p{Cc}\p{Cf}]/u.test(row.id)
      || typeof row.path !== "string" || !row.path.trim() || row.path.length > 1000 || /[\p{Cc}\p{Cf}]/u.test(row.path)
      || typeof row.title !== "string" || !row.title.trim() || row.title.length > 1000 || /[\p{Cc}\p{Cf}]/u.test(row.title)
      || row.reason !== undefined && (typeof row.reason !== "string" || row.reason.length > 1000 || /[\p{Cc}\p{Cf}]/u.test(row.reason))) throw new Error("invalid task spec report metadata");
    return { id: row.id, path: row.path, title: row.title, ...(typeof row.reason === "string" ? { reason: row.reason } : {}) };
  };
  const specReport: SpecTaskReport = { head: value.head, complete: value.complete, errors: value.errors as number,
    unchanged: value.unchanged.map(ref), changed: value.changed.map(ref), ...(value.truncated === true ? { truncated: true } : {}), ...(typeof value.reason === "string" ? { reason: value.reason } : {}) };
  if (event === "spec acknowledged") {
    const index = task.history.findLastIndex(entry => entry.event === "done" || entry.event === "done (checking)");
    const filing = task.history[index];
    if (!filing || filing.specRefBinding !== binding || filing.specReport?.head !== specReport.head) throw new Error("filed spec report changed; read hub_task_show and retry hub_spec_ack");
    const reasons = new Map(specReport.unchanged.filter(spec => spec.reason).map(spec => [spec.id, spec.reason]));
    const unchanged = filing.specReport.unchanged.map(spec => !spec.reason?.trim() && reasons.has(spec.id) ? { ...spec, reason: reasons.get(spec.id) } : spec);
    task.history[index] = { ...filing, specReport: { ...filing.specReport, unchanged } };
    return {};
  }
  return { specReport, specRefBinding: binding };
}

/**
 * The rationale a filed spec report gave for one covering spec, read from the newest done row. It is null unless that row's report and binding
 * match the expected head and binding (as `currentSpecReport` requires) and the text is public by the caller's `isPublic` test. Nothing is written.
 */
// used-by: test/contract-evidence.test.ts
export function criterionRationale(history: readonly HistoryEntry[], specId: string, expected: { head: string; binding: string }, isPublic: (text: string) => boolean): string | null {
  const latest = history.findLast(entry => entry.event === "done" || entry.event === "done (checking)");
  const report = latest?.specReport;
  if (!latest || !report || !(report.head === expected.head || report.head === "" && !report.complete) || latest.specRefBinding !== expected.binding) return null;
  const spec = [...report.unchanged, ...report.changed].find(item => item.id === specId);
  const reason = spec?.reason?.trim();
  return reason && !/[\p{Cc}\p{Cf}]/u.test(reason) && isPublic(reason) ? reason : null;
}
