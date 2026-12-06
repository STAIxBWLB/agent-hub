import { BROKER_CODEC_FEATURES_OPT_IN } from "../broker/protocol.ts";
import { accessServiceHeaders, type AccessServiceTokenConfig } from "../omniroute/access.ts";

/** The pinned Bun WebSocket client refuses non-101 responses without following redirects. */
export function openRoomSocket(url: URL, access?: AccessServiceTokenConfig): { ws: WebSocket; accessDenied(event: Event): boolean } {
  const accessHost = url.protocol === "wss:" && access?.access_hosts.includes(url.hostname) === true;
  const ws = new WebSocket(url.href, { headers: {
    "x-agent-hub-ephemeral": "1", "x-agent-hub-codecs": BROKER_CODEC_FEATURES_OPT_IN,
    ...(accessHost && access ? accessServiceHeaders(access, url) : {}),
  } });
  ws.binaryType = "arraybuffer";
  let upgraded = false;
  ws.addEventListener("open", () => { upgraded = true; }, { once: true });
  return {
    ws,
    accessDenied(event) {
      if (upgraded) return false;
      // Bun exposes the status in its error text, but does not expose the redirect destination.
      const message = (event as ErrorEvent).message;
      const status = typeof message === "string" ? /failed: Expected 101 status code: (401|403|3\d\d)$/.exec(message)?.[1] : undefined;
      return status === "401" || status === "403" || accessHost && status !== undefined;
    },
  };
}
