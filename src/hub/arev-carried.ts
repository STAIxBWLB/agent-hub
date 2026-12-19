import type { readLedger } from "@staix/agent-review/core";

type LedgerEvents = ReturnType<typeof readLedger>;

/** Return only blocking ids proven open on this PR before the reviewed head and absent from its record. */
export function carriedBlockingIds(events: LedgerEvents, head: string, pr: number | undefined, effectiveOpen: readonly string[], gateOpen: readonly string[]): string[] {
  if (pr === undefined) return [];
  const summaries = gateOpen.filter(line => line.startsWith("blocking findings are open: "));
  if (gateOpen.length !== 1 || summaries.length !== 1) return [];
  const rawIds = summaries[0]!.slice("blocking findings are open: ".length).split(", ").filter(Boolean);
  if (!rawIds.length || rawIds.length > 32 || rawIds.some(id => !/^[A-Za-z0-9:._-]{1,120}$/.test(id)) || new Set(rawIds).size !== rawIds.length
    || summaries[0]!.slice("blocking findings are open: ".length) !== rawIds.join(", ")) return [];
  const ids = [...effectiveOpen].sort(), summary = [...rawIds].sort();
  if (ids.length !== summary.length || ids.some((id, i) => id !== summary[i])) return [];

  const reviewed = events.findLastIndex(e => e.type === "record" && e.record.packet.subject.pr === pr && e.record.packet.subject.head === head);
  if (reviewed < 0) return [];
  const earlierOpen = new Set<string>();
  for (const [index, event] of events.entries()) {
    if (event.type !== "record" || event.record.packet.subject.pr !== pr) continue;
    if (index > reviewed) return []; // The PR has another review after the filed head.
    for (const item of event.record.findings) {
      if (item.disposition !== "open" || !ids.includes(item.id)) continue;
      // An open advisory on this head can share an ID with a still-blocking earlier report.
      if (event.record.packet.subject.head === head) return [];
      if (item.severity === "blocking" && item.origin !== "pre_existing") earlierOpen.add(item.id);
    }
  }
  return ids.every(id => earlierOpen.has(id)) ? ids : [];
}

/** Fixed, text-free projection for every known AREV gate line. */
export function arevGateCause(line: string): string {
  const skipped = /^coverage:(.+?) was skipped/.exec(line);
  if (skipped) return `coverage:${skipped[1]!.replace(/[^\x20-\x7e]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 120)} was skipped`;
  if (/reviewer call failed/i.test(line)) return "the recorded review call failed";
  if (/reviewed no path/i.test(line)) return "the record reviewed no path";
  if (/names no implementer/i.test(line)) return "the record names no implementer";
  if (/model family .* is unknown, so independence cannot be checked/i.test(line)) return "the reviewer model family is unknown";
  if (/is the implementer|implementer's family|same-family fallback/i.test(line)) return "the reviewer is not independent of the implementer";
  if (/merge base/i.test(line) && /record made against/i.test(line)) return "the record was made against another merge base";
  if (/record subject is/i.test(line)) return "the record subject is not a range or PR review";
  if (/unsupported claim/i.test(line)) return "an unsupported claim is open";
  if (/no record for head/i.test(line)) return "no record exists for the head";
  if (/REVIEW\.md/.test(line)) return "REVIEW.md cannot be read at the merge base";
  if (/^blocking findings are open: /.test(line)) return "blocking findings remain open";
  if (/^review stopped for PR \d+ after \d+ heads with open blocking findings;/.test(line)) return "the AREV review rounds have stopped";
  return "the AREV gate is open for another reason";
}
