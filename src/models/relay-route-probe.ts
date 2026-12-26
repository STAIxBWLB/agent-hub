import type { RouteProbe } from "../hub/pi-route-admission.ts";
import type { MlxHandle } from "./mlx.ts";
import type { ModelRelayOptions } from "./relay.ts";

export function createRelayRouteProbe(
  options: Pick<ModelRelayOptions, "omni" | "mlx" | "mlxModel" | "allowedDGXmodels">,
  url: string,
  mlxAlias: string,
  ensureMlxHandle: () => Promise<Pick<MlxHandle, "url" | "model" | "acquire">>,
): (alias: string) => RouteProbe {
  // Admission probes use the relay's captured upstream settings. They are synthetic health calls,
  // so they do not spend a peer's execution budget or update its turn journal or cooldown counters.
  return alias => {
    const model = options.allowedDGXmodels[alias];
    const managed = options.omni.managed;
    let probed: number | undefined;
    if (model && managed) return {
      key: `dgx:${model}`,
      generation: () => managed.probeGeneration(model),
      probedGeneration: () => probed,
      probe: async () => {
        const admitted = await managed.refresh();
        probed = admitted.generation;
        await managed.withGeneration(() => options.omni.checkModel(model));
        managed.assert(admitted);
        return "ok";
      },
    };
    if (model) return { key: `dgx:${model}`, skip: () => !options.omni.hasProbeConfiguration(), probe: () => options.omni.probeConfiguredModel(model) };
    return {
      key: `mlx:${url}`,
      probe: async () => {
        if (alias !== mlxAlias || !options.mlx) return "failed";
        const signal = AbortSignal.timeout(10_000);
        let release: (() => void) | undefined;
        try {
          const handle = await ensureMlxHandle();
          if (signal.aborted) return "failed";
          if (options.mlx.provider === "ollama" && options.mlxModel && options.mlxModel !== handle.model) return "failed";
          release = await handle.acquire(signal);
          const response = await fetch(`${handle.url.replace(/\/$/, "")}/chat/completions`, {
            method: "POST", redirect: "error", signal,
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              model: options.mlxModel ?? handle.model,
              messages: [{ role: "user", content: "Agent Hub route availability check. Reply OK." }],
              max_tokens: 1,
              stream: false,
              reasoning_effort: "none",
            }),
          });
          if (!response.ok) {
            await response.body?.cancel();
            return "failed";
          }
          await response.json();
          return "ok";
        } catch {
          return "failed";
        } finally {
          release?.();
        }
      },
    };
  };
}
