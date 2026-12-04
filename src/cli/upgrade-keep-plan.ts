import { join } from "node:path";
import { loadConfig } from "../hub/config.ts";
import type { RunCommand } from "./recovery-package.ts";
import type { KeptSession } from "../hub/recovery-kept-roster.ts";
import { negotiateProtocol, protocolWindow, type ProtocolWindow } from "../hub/protocol-window.ts";
import type { SessionContract } from "../hub/upgrade-session-contract.ts";
import type { RecoveryPeer } from "./upgrade.ts";

export interface KeepDecision {
  reason: string;
  kept?: KeptSession;
  contractChanged?: true;
}

export function planClaudeKeep(
  peer: RecoveryPeer,
  source: SessionContract | undefined,
  target: SessionContract | undefined,
  accepted: ProtocolWindow | undefined,
  recreate: boolean,
): KeepDecision {
  if (recreate) return { reason: "--recreate requested" };
  if (!peer.observation?.attached) return { reason: "session is not attached" };
  if (!peer.reportedClaudeSessionId) return { reason: "session id unknown" };
  if (!source || !target) return { reason: "session contract unknown" };
  if (source.claude !== target.claude) return { reason: "Claude session contract changed", contractChanged: true };
  const bridge = protocolWindow(peer.controlProtocol);
  if (!peer.claudeRelay && (!accepted || !bridge || negotiateProtocol(accepted, bridge) === undefined))
    return { reason: "attached bridge is outside the target protocol window" };
  return {
    reason: peer.claudeRelay ? "matching session contract and active relay" : "matching session contract and compatible bridge",
    kept: { peerId: peer.id, sessionId: peer.reportedClaudeSessionId, sessionContract: source.claude },
  };
}

export async function targetBridgeWindow(root: string, projectRoot: string, run: RunCommand): Promise<ProtocolWindow | undefined> {
  const config = loadConfig(projectRoot).upgrade;
  const probe = await run([process.execPath, "-e",
    `import { PROTOCOL, PROTOCOL_MIN } from ${JSON.stringify(join(root, "src/hub/control-client.ts"))};
     import { bridgeProtocolWindow, bridgeWindowSettings } from ${JSON.stringify(join(root, "src/hub/protocol-window.ts"))};
     const { vMin } = bridgeProtocolWindow(bridgeWindowSettings(${JSON.stringify(config ?? null)} ?? undefined), PROTOCOL_MIN, Date.now());
     console.log(JSON.stringify({ v: PROTOCOL, vMin }));`]);
  if (probe.code === 0) {
    const window = JSON.parse(probe.stdout);
    return protocolWindow(window.v, window.vMin);
  }
}
