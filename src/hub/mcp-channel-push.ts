// #1780 T2b: what a channel delivery becomes on the wire, moved unchanged out of the bridge's `push()` (src/adapters/claude-channel.ts) so the bridge and the daemon's MCP endpoint build one notification.
import { replyParent, sanitize, type Envelope } from "./envelope.ts";

/** The params of `notifications/claude/channel` for one delivery: one delivery is one notification, because every notification can cost Claude a turn. */
export function channelPush(envs: Envelope[], deliveryId?: string, generation?: string) {
  const parent = replyParent(envs); // reply_to on this id keeps the hop count honest
  const single = envs.length === 1;
  const channelBody = (body: string) => { const safe = sanitize(body); return safe.startsWith("/") ? `\\${safe}` : safe; };
  const content = single ? channelBody(parent.body) : envs.map((e) => `--- from ${e.from} (id ${e.id}, kind ${e.kind}) ---\n${channelBody(e.body)}`).join("\n\n");
  const meta = {
    source: single ? parent.from : "hub-digest",
    ...(single ? {} : { sources: [...new Set(envs.map((e) => e.from))].join(",") }),
    message_id: parent.id,
    ...(deliveryId && generation ? { delivery_id: deliveryId, delivery_generation: generation } : {}),
    kind: parent.kind,
    priority: envs.some((e) => e.priority === "important") ? "important" : "status",
    ts: new Date(parent.ts).toISOString(),
  };
  return { content, meta };
}
