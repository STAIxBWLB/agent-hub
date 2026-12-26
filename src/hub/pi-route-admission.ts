/** Pre-offer model route admission for Pi (#1973): one class-aware resolver and a freshness check, with no stored hold state. */
import type { TaskClass } from "./board.ts";

type FixedPiAlias = "dgx/coding" | "dgx/fast" | "mlx/fast";
type PiLaunchAlias = FixedPiAlias | "hub/auto";

interface PiLaunchRouteInput {
  readonly runtimeModel?: string;
  readonly model?: string;
  readonly backend: "auto" | "dgx" | "mlx";
  readonly taskClass?: string;
  readonly classBackend?: "dgx" | "mlx";
  readonly mlxEnabled: boolean;
  readonly models: readonly string[];
  readonly disabledMlxPolicyProblem?: () => string | undefined;
}

/** The alias a Pi turn uses, shared by delivery and by the offer-time check so they cannot drift. */
export function resolvePiLaunchAlias(input: PiLaunchRouteInput): PiLaunchAlias {
  if (input.runtimeModel !== undefined) {
    if (!input.models.includes(input.runtimeModel)) throw new Error("unknown Pi model alias");
    return input.runtimeModel as PiLaunchAlias;
  }
  if (input.model) {
    if (!input.models.includes(input.model)) throw new Error("unknown Pi model alias");
    return input.model as PiLaunchAlias;
  }
  if (input.backend !== "auto") return input.backend === "mlx" ? "mlx/fast" : "dgx/coding";
  if (input.classBackend === "mlx") {
    if (input.mlxEnabled) return "mlx/fast";
    const problem = input.disabledMlxPolicyProblem?.();
    if (problem) throw new Error(problem);
  }
  if (input.classBackend === "dgx") return input.taskClass === "bulk_edit" || input.taskClass === "test" ? "dgx/fast" : "dgx/coding";
  return "hub/auto";
}

/** The concrete routes an alias can reach: a fixed alias is itself, `hub/auto` is every route the relay serves. */
function piConcreteRoutes(alias: string, models: readonly string[]): readonly FixedPiAlias[] {
  const eligible: FixedPiAlias[] = ["dgx/coding", "dgx/fast", "mlx/fast"];
  if (alias !== "hub/auto") return eligible.filter(model => model === alias);
  return eligible.filter(model => models.includes(model));
}

export interface RouteProbe {
  readonly key: string;
  readonly generation?: () => number | undefined;
  readonly probedGeneration?: () => number | undefined;
  /** True when no gateway is configured at all: the route is not probed and does not hold an offer. */
  readonly skip?: () => boolean;
  readonly probe: () => Promise<"ok" | "skip" | "failed">;
}

interface PiRouteAdmissionPorts {
  readonly now: () => number;
  readonly successMs: number;
  readonly retryMs: number;
  readonly onSettled?: (key: string, result: "ok" | "skip" | "failed") => void;
}

/**
 * How long a success counts. The release pass runs every 60 s and is what offers a held task again, so a success must outlive
 * several passes: at 60 s it can expire just before the next one, and the three routes of `hub/auto` could expire in turn forever.
 */
export const PI_ROUTE_SUCCESS_MS = 4 * 60_000;

type ProbeEntry = { pending: true } | { pending: false; ok: boolean; expires: number; generation?: number };

/**
 * Verdicts are keyed by route and live in memory only. A route is ready only on a fresh success; none yet, a failure and an
 * expired success all count as not ready, and the check that finds one starts the probe. Nothing here writes the board.
 */
export function createPiRouteAdmission(ports: PiRouteAdmissionPorts) {
  const entries = new Map<string, ProbeEntry>();
  function ready(routes: readonly RouteProbe[]): boolean {
    if (routes.length === 0) return false;
    let verified = true;
    for (const route of routes) {
      if (route.skip?.()) continue;
      const entry = entries.get(route.key);
      if (entry?.pending) { verified = false; continue; }
      if (entry && entry.expires > ports.now() && (!route.generation ||
          ((!entry.ok || entry.generation !== undefined) && entry.generation === route.generation()))) {
        verified &&= entry.ok;
        continue;
      }
      verified = false;
      const pending: ProbeEntry = { pending: true };
      entries.set(route.key, pending);
      void Promise.resolve().then(route.probe).catch(() => "failed" as const).then(result => {
        if (entries.get(route.key) !== pending) return;
        if (result === "skip") entries.delete(route.key);
        else {
          const ok = result === "ok";
          entries.set(route.key, { pending: false, ok, generation: route.probedGeneration?.(), expires: ports.now() + (ok ? ports.successMs : ports.retryMs) });
        }
        ports.onSettled?.(route.key, result);
      });
    }
    return verified;
  }
  return { ready };
}

/**
 * The offer-time answer for one Pi peer and task. A resolver error or an empty route list is a configuration problem that delivery
 * reports as it always did, so it never reads as an unverified route (no probe would ever run): the peer stays eligible.
 */
function piOwnerRouteReady(ports: {
  resolve: () => string;
  models: readonly string[];
  probe: (alias: string) => RouteProbe;
  ready: (routes: readonly RouteProbe[]) => boolean;
}): boolean {
  let alias: string;
  try { alias = ports.resolve(); } catch { return true; }
  const routes = piConcreteRoutes(alias, ports.models);
  if (routes.length === 0) return true;
  return ports.ready(routes.map(ports.probe));
}

/** Build the Pi adapter's owner admission port without keeping its launch or relay state in the daemon. */
export function createPiOwnerRouteAdmissionPort(input: {
  readonly backend: "auto" | "dgx" | "mlx";
  readonly model?: string;
  readonly runtimeModel: () => string | undefined;
  readonly models: readonly string[];
  readonly probe: (alias: string) => RouteProbe;
  readonly ready: (routes: readonly RouteProbe[]) => boolean;
  readonly classBackend: (taskClass: TaskClass) => "dgx" | "mlx" | undefined;
  readonly mlxEnabled: () => boolean;
  readonly disabledMlxPolicyProblem: () => string | undefined;
}): (task: { readonly class: TaskClass }) => boolean {
  return task => piOwnerRouteReady({
    resolve: () => {
      const runtimeModel = input.runtimeModel(), classBackend = input.classBackend(task.class);
      return resolvePiLaunchAlias({
        backend: input.backend,
        ...(input.model ? { model: input.model } : {}),
        ...(runtimeModel !== undefined ? { runtimeModel } : {}),
        taskClass: task.class,
        ...(classBackend ? { classBackend } : {}),
        mlxEnabled: input.mlxEnabled(),
        models: input.models,
        disabledMlxPolicyProblem: input.disabledMlxPolicyProblem,
      });
    },
    models: input.models,
    probe: input.probe,
    ready: input.ready,
  });
}
