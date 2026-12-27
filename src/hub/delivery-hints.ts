import { KINDS, sanitize, type Kind } from "./envelope.ts";

/** #1946: the reason an ACP session stop leaves on a row (src/adapters/acp.ts). It is the one needs_review reason that holds only its own row; the producer and the bus both use this constant. */
export const ACP_STOPPED_BEFORE_SETTLEMENT = "ACP session stopped before settlement";
export const HELD_DELIVERY_PAGE = 32;
export const MAX_HELD_HINT_ROWS = 32;
export const DELIVERY_RETRY_WARNING = sanitize("Hub redelivery warning: An earlier attempt of this delivery is uncertain; check for its effects before acting.");
interface HeldDeliveryHints {
  count: number;
  rows: { id: string; revision?: number; senders: string[]; kinds: Kind[]; createdAt: number; state?: "accepted" | "needs_review" }[];
  truncated: boolean;
}
export function heldDeliveryHints(rows: readonly HeldDeliveryHints["rows"][number][], count = rows.length): HeldDeliveryHints {
  const result: HeldDeliveryHints = { count, rows: [], truncated: count > rows.length };
  for (const row of rows) {
    const value = { ...row, senders: row.senders.map(sanitize) };
    if (result.rows.length >= HELD_DELIVERY_PAGE || Buffer.byteLength(JSON.stringify({ ...result, rows: [...result.rows, value] }), "utf8") > 3500) { result.truncated = true; break; }
    result.rows.push(value);
  }
  return result;
}
export function renderHeldHint(value: unknown, now = Date.now(), recipientRetry = true): string {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "";
  const held = value as HeldDeliveryHints;
  const kinds = new Set<string>(KINDS);
  try {
    if (!Number.isSafeInteger(held.count) || held.count < 1 || !Array.isArray(held.rows) || held.rows.length > MAX_HELD_HINT_ROWS || held.rows.length > held.count || typeof held.truncated !== "boolean" || Buffer.byteLength(JSON.stringify(held), "utf8") > 4096) return "";
    if (held.rows.some(row => !row || typeof row !== "object" || typeof row.id !== "string" || !row.id.length || row.id.length > 256 || !Number.isFinite(row.createdAt) || !Array.isArray(row.senders) || !Array.isArray(row.kinds) || row.senders.some(sender => typeof sender !== "string" || sender.length > 256) || row.kinds.some(kind => !kinds.has(kind)))) return "";
  } catch { return ""; }
  if (held.rows.some(row => row.state !== undefined && row.state !== "accepted" && row.state !== "needs_review")) return "";
  const rows = held.rows.map(row => `${sanitize(row.id)}${Number.isSafeInteger(row.revision) && row.revision! >= 0 ? ` revision ${row.revision}` : ""}${row.state === "accepted" ? " accepted" : ""} from ${row.senders.map(sanitize).join(",")} kind ${row.kinds.join(",")} age ${Math.max(0, Math.floor((now - row.createdAt) / 1000))}s`);
  const acceptedRows = held.rows.filter(row => row.state === "accepted");
  const heldRows = held.rows.filter(row => row.state !== "accepted");
  const hasRevision = (row: HeldDeliveryHints["rows"][number]) => Number.isSafeInteger(row.revision) && row.revision! >= 0;
  const resolvable = heldRows.some(hasRevision);
  const missing = held.rows.some(row => !hasRevision(row))
    ? "For any row with no usable revision, ask the person or conductor to inspect it with ahub queue show. Never guess a revision."
    : "";
  const awaiting = acceptedRows.length > 0;
  const action = resolvable
    ? `For rows with a revision, use hub_delivery_resolve {delivery_id, revision, action, reason} to confirm completion or discard your own held row. ${recipientRetry ? "Use hub_delivery_retry only to request its one uncertain redelivery; check for earlier effects." : "Retry remains person-only for this delivery mode."}`
    : "";
  const acceptedGuidance = acceptedRows.some(hasRevision)
    ? `For an accepted row with a revision, use hub_delivery_resolve {delivery_id: "<shown id>", revision: <shown revision>, action: "completed" or "discard", reason: "<your reason>"}. This records your disposition only, not native-read or task-approval proof.`
    : "";
  const status = `${awaiting ? "Unconfirmed" : "Held"} hub deliveries: ${held.count}${held.truncated ? " (metadata truncated)" : ""}`;
  const guidance = [awaiting && "Accepted rows are unconfirmed, so do not retry or replay them.", acceptedGuidance, action, missing].filter(Boolean).join(" ");
  const out = `${status}\n${rows.join("\n")}\n${guidance}`;
  return Buffer.byteLength(out, "utf8") <= 4096 ? out : `Held hub deliveries: ${held.count} (metadata truncated, ask the person or conductor to inspect the queue).`;
}
