import { type JcodePeer } from "../adapters/jcode.ts";
import { join } from "node:path";
import { type ModelRelay } from "../models/relay.ts";
import { type PiToolReceipts } from "../pi/tool-receipts.ts";
import { OmniRoute } from "../omniroute/client.ts";
import { Inference } from "./inference.ts";
import { type Routing } from "./routing.ts";
import { type Bus } from "./bus.ts";
import { type HubConfig } from "./config.ts";
import type { DaemonOptions } from "./daemon.ts";
import type { InstanceConfig } from "./instances.ts";

interface DaemonModelRuntimeScope {
  readonly activeRouting: () => Routing;
  readonly bus: Bus;
  readonly config: HubConfig;
  readonly declarations: Readonly<Record<string, InstanceConfig>>;
  inference: Inference | undefined;
  readonly log: (line: string) => void;
  readonly opts: DaemonOptions;
}

export function createDaemonModelRuntime(scope: DaemonModelRuntimeScope) {
  const omni = new OmniRoute(scope.config.omniroute, scope.log);
  let modelRelay: ModelRelay | undefined;
  const piReceiptLedgers = new Map<string, PiToolReceipts>();
  const modelRelays = new Map<string, ModelRelay>();
  /** #368: the owned Jcode launch of each Jcode peer, from creation (its MCP child connects while `start()` runs, before the bus has the peer). */
  const jcodeLaunches = new Map<string, JcodePeer>();
  /**
   * #1668: a rostered Jcode peer whose socket a server the hub did not start is serving, written from the tools hello that admission refused and
   * read by `ahub status`. A hub-owned launch of that peer clears it. ponytail: this daemon's memory, so a restart forgets it until that server's next
   * hello is refused; a durable record would need a state file the refusal path does not own.
   */
  const jcodeDetached = new Map<string, { cause: string; command: string }>();
  /** #1795: the last hub-tools hello refused while that peer's owned launch was live and attached. One entry per peer, display only; it never marks the peer detached. */
  const jcodeRefusedHello = new Map<string, { at: number; pid?: number; command?: string }>();
  // #1795: the refused-hello record means "the owned launch is serving and a stray process was refused"; it is shown only while that holds.
  const ownedLaunchServing = (id: string): boolean => { const owner = jcodeLaunches.get(id); return !!owner && owner.ownedLaunchId !== undefined && scope.bus.peers.get(id) === owner && ["idle", "busy", "paused"].includes(scope.bus.stateOf(id)); };
  const globalModelRelay = (relay: ModelRelay) => { modelRelay = relay; };
  const nativeStateDir = (peer: string) => scope.declarations[peer] ? join(scope.opts.stateDir, "instances", peer) : scope.opts.stateDir;
  const instanceAppPorts = new Map<string, number>();
  const instanceAppPort = (peer: string): number => {
    const prior = instanceAppPorts.get(peer);
    if (prior !== undefined) return prior;
    // The native server must bind its selected port itself. A competing bind is refused by its existing ownership probe.
    const held: { stop(closeActiveConnections?: boolean): void }[] = [];
    try {
      for (let attempt = 0; attempt <= instanceAppPorts.size + 2; attempt++) {
        const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
        held.push(listener);
        const port = listener.port;
        if (port !== undefined && port !== scope.opts.codexAppPort && port !== scope.opts.codexProxyPort && ![...instanceAppPorts.values()].includes(port)) {
          instanceAppPorts.set(peer, port); return port;
        }
      }
      throw new Error("no distinct instance app-server port available");
    } finally { for (const listener of held) listener.stop(true); }
  };
  const piCallsInFlight = () => [...piReceiptLedgers.values()].reduce((n, ledger) => n + ledger.inFlight, 0);
  /** PII needs a positively confirmed campus gateway; unknown never counts as on campus. */
  const onCampus = (): Promise<boolean> => omni.onCampus();
  scope.inference = new Inference(scope.config.inference, { omni, fixedModel: () => scope.activeRouting().local.fixed_model, log: scope.log });

  return {
    onCampus,
    omni,
    nativeStateDir,
    jcodeDetached,
    jcodeLaunches,
    ownedLaunchServing,
    piCallsInFlight,
    jcodeRefusedHello,
    modelRelays,
    get modelRelay() { return modelRelay; },
    set modelRelay(value: typeof modelRelay) { modelRelay = value; },
    piReceiptLedgers,
    instanceAppPort,
    globalModelRelay,
  };
}
