type FixedPiAlias = "dgx/coding" | "dgx/fast" | "mlx/fast";
type PiLaunchAlias = FixedPiAlias | "hub/auto";

interface PiLaunchRouteInput {
  readonly model?: string;
  readonly backend: "auto" | "dgx" | "mlx";
  readonly taskClass?: string;
  readonly classBackend?: "dgx" | "mlx";
  readonly mlxEnabled: boolean;
  readonly models: readonly string[];
  readonly disabledMlxPolicyProblem?: () => string | undefined;
}

/** Resolve the same alias for the turn and its pre-offer check. */
export function resolvePiLaunchAlias(input: PiLaunchRouteInput): PiLaunchAlias {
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

export function piConcreteRoutes(alias: string, models: readonly string[]): readonly FixedPiAlias[] {
  const eligible: FixedPiAlias[] = ["dgx/coding", "dgx/fast", "mlx/fast"];
  if (alias !== "hub/auto") return eligible.filter(model => model === alias);
  return eligible.filter(model => models.includes(model));
}

export interface RouteProbe {
  readonly key: string;
  readonly skip?: () => boolean;
  readonly probe: () => Promise<"ok" | "skip" | "failed">;
}

interface PiRouteAdmissionPorts {
  readonly now: () => number;
  readonly successMs: number;
  readonly retryMs: number;
  readonly onSettled: (key: string) => void;
}

type ProbeEntry = { pending: true } | { pending: false; ok: boolean; expires: number };

/** Holds an offer while any concrete route is unverified. No stale success survives refresh. */
export function createPiRouteAdmission(ports: PiRouteAdmissionPorts) {
  const entries = new Map<string, ProbeEntry>();

  function ready(routes: readonly RouteProbe[]): boolean {
    if (routes.length === 0) return false;
    let verified = true;
    for (const route of routes) {
      if (route.skip?.()) continue;
      const entry = entries.get(route.key);
      if (entry?.pending) {
        verified = false;
        continue;
      }
      if (entry && entry.expires > ports.now()) {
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
          entries.set(route.key, { pending: false, ok, expires: ports.now() + (ok ? ports.successMs : ports.retryMs) });
        }
        ports.onSettled(route.key);
      });
    }
    return verified;
  }

  return { ready };
}
