import type { Activity } from "../hub/activity.ts";
import { permissionLine } from "./status-lines.ts";
import { paint, relative, stateTone, terminalText, wrap } from "./console-state.ts";

export function renderActivity(peer: string, item: Activity, columns: number, color: boolean, noThoughts = false): string[] {
  if (noThoughts && item.kind === "thought") return [];
  const width = Math.max(20, Math.floor(columns));
  const time = new Date(item.at).toISOString().slice(11, 19);
  const header = `${time} ${peer} ${item.kind} (turn ${item.turn})`;
  const tone = item.kind === "turn_end" ? stateTone("idle") : "info";
  return [...wrap(header, width).map(text => paint([{ text, tone }], color)),
    ...wrap(terminalText(item.text), width - 4, 0).map(text => paint([{ text: `    ${text}` }], color))];
}
// used-by: test/watch.test.ts
export interface WatchClient {
  request(msg: Record<string, unknown>): Promise<any>;
  onPush: (msg: any) => void;
  onClose: (code: number, reason: string) => void;
  close(): void;
}
/**
 * #2274: the live facts `ahub status` shows, read from the status reply this view already asks for and rendered by the same rules. A turn's own
 * clock sits beside its last observed activity, so a quiet turn reads as unknown rather than as a proved stall and a queued wait keeps its own
 * row. None of this subscribes to a second source, counts as progress or triggers anything: watch stays a reader.
 */
function watchFacts(row: Record<string, any>, now: number): string[] {
  const facts: string[] = [];
  if (typeof row.turnStartedAt === "number") {
    const activity = row.activity && typeof row.activity.kind === "string" && typeof row.activity.since === "number"
      ? `last observed ${row.activity.kind} ${relative(row.activity.since, now)}` : "last activity unknown";
    facts.push(`active turn ${relative(row.turnStartedAt, now)}; ${activity}`);
  }
  if (typeof row.approvalWaitingSince === "number") facts.push(`approval waiting ${relative(row.approvalWaitingSince, now)}`);
  // #2339: the declaration's own reading, from the same status row: watch states no boundary it was not handed.
  if (row.permissionNote || row.permissionSource) facts.push(`permission ${permissionLine(row)}`);
  if (typeof row.oldestQueuedAt === "number") facts.push(`work queued ${relative(row.oldestQueuedAt, now)}`);
  return facts;
}
/** This view only watches and reads status. No prompt, permission or command request exists here. */
export async function attachWatch(client: WatchClient, peer: string, write: (text: string) => void, options: { columns: () => number; color: boolean; noThoughts: boolean; now?: () => number }): Promise<void> {
  client.onPush = msg => {
    if (msg.t !== "activity" || msg.peer !== peer || !msg.item || typeof msg.item.text !== "string" || !Number.isFinite(msg.item.at) || !Number.isSafeInteger(msg.item.turn)) return;
    for (const line of renderActivity(peer, msg.item, options.columns(), options.color, options.noThoughts)) write(line);
  };
  const watched = await client.request({ t: "watch", peer });
  if (watched.ok !== true) throw new Error(watched.error ?? "hub does not support watch; upgrade it before using this view");
  const status = await client.request({ t: "status" });
  if (status.ok === false) throw new Error(status.error ?? "watch connection closed");
  const row = status.status?.peers?.[peer];
  if (row) for (const line of wrap(`${peer}: ${row.state ?? "unknown"}; context ${row.context?.used ?? "unknown"}; q or Ctrl+C quits (approvals: ahub console)`, options.columns())) write(line);
  if (row) for (const fact of watchFacts(row, options.now?.() ?? Date.now())) for (const line of wrap(`  ${fact}`, options.columns(), 2)) write(line);
}
